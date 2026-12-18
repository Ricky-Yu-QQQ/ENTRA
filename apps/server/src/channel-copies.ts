import { ChannelMessageSchema, ChannelSchema, parseWorkspaceItemId, type Channel, type ChannelMessage } from "@entra/contracts";
import { ServiceError, type ChannelService, type ConversationService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "./workspace-hosts.js";

const transfer = z.object({
  workspace: z.string().max(128),
  address: z.string().max(193),
  members: z.array(z.string().max(193)).min(1).max(32),
  messages: z.array(ChannelMessageSchema.extend({
    id: z.string().uuid(), content: z.string().max(16000), artifacts: z.array(z.never()).max(0),
    createdAt: z.string().datetime(), runId: z.null(),
  })).min(1).max(8),
}).strict();
const roster = (ids: string[]) => JSON.stringify([...ids].sort());
type Send = Parameters<ChannelService["send"]>[1];

// A public address stays stable across replicas. Local channel IDs, task IDs,
// native sessions and delivery queues never cross the replication boundary.
export class ChannelCopies {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private retry = new Map<string, number>();
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private rooms: ChannelService,
    private conversations: ConversationService,
    private translate: (value: unknown, from: string, to: string, parent?: string) => unknown,
  ) {
    this.timer = setInterval(() => void this.flush(), 1000).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  remember(channel: Channel, messages?: ChannelMessage[]) {
    const directory = this.hosts.connectorDirectory();
    const peer = parseWorkspaceItemId(channel.id);
    if (!peer || !directory.peers.some(p => p.id === peer.hostId)) return;
    const page = messages ? JSON.stringify(messages) : null;
    this.db.sqlite.prepare(`
      INSERT INTO channel_copies(workspace,address,definition,page) VALUES(?,?,?,coalesce(?,'[]'))
      ON CONFLICT(workspace,address) DO UPDATE SET definition=excluded.definition,page=coalesce(?,page)
      WHERE definition<>excluded.definition OR (? IS NOT NULL AND page<>excluded.page)
    `).run(directory.workspace, channel.id, JSON.stringify(channel), page, page, page);
  }

  // A lost RPC reply must not move a retry to a second execution queue.
  route(address: string, requestId: string | undefined, offline: boolean) {
    if (!requestId) return offline;
    const key = [this.hosts.connectorDirectory().workspace, address, requestId];
    this.db.sqlite.prepare("INSERT OR IGNORE INTO channel_send_routes VALUES(?,?,?,?)").run(...key, Number(offline));
    return this.db.sqlite.prepare(
      "SELECT local FROM channel_send_routes WHERE workspace=? AND address=? AND request=?",
    ).get(...key)?.local === 1;
  }

  unavailable(ids: string[], latest: Record<string,string>, visible: Record<string,string>) {
    if (!ids.length) return [];
    return this.db.sqlite.prepare("SELECT address,definition,local FROM channel_copies WHERE workspace=?")
      .all(this.hosts.connectorDirectory().workspace).flatMap(row => {
        if (!ids.includes(parseWorkspaceItemId(row.address)?.hostId ?? "")) return [];
        const channel = ChannelSchema.parse(JSON.parse(String(row.definition)));
        if (row.local && latest[String(row.local)] !== undefined) visible[channel.id] = latest[String(row.local)];
        const updated = row.local && this.db.getChannel(String(row.local))?.updatedAt;
        if (updated && String(updated) > channel.updatedAt) channel.updatedAt = String(updated);
        return [channel];
      });
  }

  private open(address: string) {
    const directory = this.hosts.connectorDirectory();
    const peer = parseWorkspaceItemId(address);
    if (!peer || !directory.peers.some(p => p.id === peer.hostId)) throw new ServiceError(403, "Workspace peer unavailable");
    const row = this.db.sqlite.prepare("SELECT * FROM channel_copies WHERE workspace=? AND address=?")
      .get(directory.workspace, address);
    if (!row) throw new ServiceError(503, "Channel has not synced yet");
    const channel = ChannelSchema.parse(JSON.parse(String(row.definition)));
    if (channel.archivedAt) throw new ServiceError(409, "Archived channel");
    if (row.local) {
      const copy = this.db.getChannel(String(row.local));
      if (!copy || roster(copy.memberIds) !== roster(channel.memberIds))
        throw new ServiceError(409, "Channel membership changed");
      const page = ChannelMessageSchema.array().parse(JSON.parse(String(row.page)));
      if (page.length && !this.db.getChannelMessage(page.at(-1)!.id))
        this.rooms.importTranscript(copy.id, page, true);
      return copy;
    }
    return this.db.transaction(() => {
      this.rooms.rememberPeers(this.hosts.cachedChannelMembers(channel.memberIds));
      const copy = this.rooms.create(channel, this.conversations);
      this.db.sqlite.prepare("UPDATE channel_copies SET local=? WHERE workspace=? AND address=?")
        .run(copy.id, directory.workspace, address);
      this.rooms.importTranscript(copy.id, ChannelMessageSchema.array().parse(JSON.parse(String(row.page))), true);
      return copy;
    });
  }

  async local(address: string, suffix: string, input?: Send, body?: unknown) {
    const copy = this.open(address);
    if (suffix === "/stop") return this.rooms.cancel(copy.id);
    if (suffix === "/retry") {
      const retry = z.object({ agentId: z.string(), prompt: z.string().uuid() }).parse(body);
      return this.rooms.retryMember(copy.id, retry.prompt, retry.agentId);
    }
    if (input) {
      if (input.attachments?.length) throw new ServiceError(409, "Attachments require a connected file host");
      const result = this.rooms.send(copy.id, input);
      void this.flush();
      return { ...result, message: { ...result.message, channelId: address } };
    }
    const view = this.rooms.read(copy.id, suffix ? Number(suffix.slice("?before=".length)) : undefined);
    return { ...view, replica: true, channel: { ...view.channel, id: address }, messages: view.messages.map(m => ({ ...m, channelId: address })) };
  }

  receive(origin: string, data: unknown) {
    const batch = transfer.parse(data);
    const directory = this.hosts.connectorDirectory();
    if (directory.workspace !== batch.workspace || !directory.peers.some(p => p.id === origin))
      throw new ServiceError(403, "Unknown workspace sender");
    const channel = parseWorkspaceItemId(batch.address) ? this.open(batch.address) :
      this.rooms.list().find(c => c.id === batch.address);
    if (batch.messages.some(m => m.channelId !== batch.address)) throw new ServiceError(409, "Wrong channel address");
    if (!channel || channel.archivedAt || roster(channel.memberIds) !== roster(batch.members))
      throw new ServiceError(409, "Channel membership changed");
    this.rooms.importTranscript(channel.id, batch.messages);
    return true;
  }

  private async flush() {
    if (!this.timer || this.busy) return;
    this.busy = true;
    try {
      if (!this.db.sqlite.prepare("SELECT 1 FROM channel_copy_log LIMIT 1").get()) return;
      const { workspace, peers } = this.hosts.connectorDirectory();
      const copies = this.db.sqlite.prepare(`
        SELECT address,local FROM channel_copies WHERE workspace=? AND EXISTS
          (SELECT 1 FROM channel_copy_log WHERE local=channel_copies.local)
      `).all(workspace);
      for (const { address, local } of copies) {
        if (!this.timer || this.hosts.connectorDirectory().workspace !== workspace) return;
        const home = parseWorkspaceItemId(address)?.hostId;
        if (!peers.some(p => p.id === home)) continue;
        const room = this.db.getChannel(String(local));
        if (!room) continue;
        const targets = new Set([home, ...room.memberIds.map(id => parseWorkspaceItemId(id)?.hostId)]);
        await Promise.allSettled(peers.filter(p => p.online && targets.has(p.id)).map(async ({id}) => {
          const key = local + "/" + id;
          if ((this.retry.get(key) ?? 0) > Date.now()) return;
          const rows = this.db.sqlite.prepare(`
            SELECT message,position FROM channel_copy_log WHERE local=? AND position>coalesce(
              (SELECT position FROM channel_copy_ack WHERE local=? AND peer=?),0)
            ORDER BY position LIMIT 8
          `).all(local, local, id);
          if (!rows.length) return;
          const messages = rows.map(r => ({ ...this.db.getChannelMessage(String(r.message))!, runId: null, channelId: address }));
          const view = this.translate({channelId:address,memberIds:room.memberIds,messages},this.hosts.id,id) as
            {channelId:string;memberIds:string[];messages:unknown};
          this.retry.set(key, Date.now() + 5000);
          const ack = await this.hosts.call(id, "channel_sync", {
            workspace, address:view.channelId, members:view.memberIds, messages:view.messages,
          });
          if (ack === true && this.timer && this.hosts.connectorDirectory().workspace === workspace) {
            this.retry.delete(key);
            this.db.sqlite.prepare("INSERT OR REPLACE INTO channel_copy_ack VALUES(?,?,?)")
              .run(local, id, rows.at(-1)!.position);
          }
        }));
      }
    } finally { this.busy = false; }
  }
}
