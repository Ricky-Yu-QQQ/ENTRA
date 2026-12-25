import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PeerMail } from "./peer-mail.js";
import type { RunArtifacts } from "@entra/core";
import { ChannelCopies } from "./channel-copies.js";
import { ChannelMessageSchema, ChannelSchema, parseWorkspaceItemId, workspaceItemId, WorkspaceItemIdSchema, type ChannelMessage } from "@entra/contracts";
import { dotProviderId, ServiceError, type ChannelService, type ConversationService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "./workspace-hosts.js";

const candidate = z.object({
  messageId: z.string().min(1).max(200), seq: z.number().int().positive(),
  version: z.number().int().positive(),
});
const channelNotice = candidate.extend({
  count: z.number().int().positive(),
  candidates: z.object({ standard: candidate.optional(), active: candidate.optional() }).optional(),
  intent: z.enum(["ack", "progress", "attention", "result"]),
});

const request = z
  .object({
    thread: z.string().uuid(),
    prompt: z.string().uuid(),
    bound:z.number().int().positive(),
    agentId: WorkspaceItemIdSchema,
    title: z.string().max(160),
    content: z.string().max(16000),
    context: z
      .object({
        kind: z.enum(["direct", "broadcast", "open"]),
        depth: z.number().int().min(0).max(1000),
        members: z.array(z.object({ id: z.string().max(193), name: z.string().max(256) })).max(32),
        quote: z.object({
          seq: z.number().int().positive(), authorAgentId: z.string().max(193).nullable(), content: z.string().max(16000),
        }).optional(),
        recent: z
          .array(
            z.object({
              seq: z.number().int().positive(),
              authorAgentId: z.string().max(193).nullable(),
              content: z.string().max(8000),
            }),
          )
          .max(24),
      })
      .strict()
      .optional(),
  })
  .strict();
const receipt = z
  .object({ pending: z.boolean(), failed: z.boolean(), replies: z.array(z.string().max(16000)).max(3) })
  .strict();

// A remote task, native session and all tool output stay on the executing host.
// Only committed public replies travel back. Polls use the same durable request key.
// Message IDs survive replication. Page cursors are local to each transcript.
function channelView(value: unknown, from: string, to: string, parent = ""): unknown {
  const address = (id: string) => {
    const peer = parseWorkspaceItemId(id);
    return peer ? peer.hostId === to ? peer.id : id : id ? workspaceItemId(from, id) : id;
  };
  if (Array.isArray(value)) return value.map(item => channelView(item, from, to, parent));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (parent === "runs") return [address(key), channelView(item, from, to)];
    if (typeof item === "string" && (["agentId", "leadAgentId", "authorAgentId", "threadId", "workspaceId",
      "taskId", "channelId", "spaceId", "conversationId", "runId"].includes(key) ||
      key === "id" && ["channel", "channels", "targets", "artifacts", "approvalRefs"].includes(parent)))
      return [key, address(item)];
    if (["memberIds", "targetAgentIds", "taskIds"].includes(key) && Array.isArray(item))
      return [key, item.map(id => typeof id === "string" ? address(id) : id)];
    return [key, channelView(item, from, to, key)];
  }));
}

export class WorkspaceChannels {
  private stopped = false;
  private copies: ChannelCopies;
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private rooms: ChannelService,
    private conversations: ConversationService,
    private mail:PeerMail,private artifacts:RunArtifacts,
  ) {
    this.copies = new ChannelCopies(db, hosts, rooms, conversations, artifacts, channelView);
  }

  sync(origin: string, data: unknown) {
    return this.copies.receive(origin, data);
  }

  async index(previews: boolean, localOnly: boolean) {
    const channels = this.rooms.list();
    const latest = previews ? this.db.latestChannelPreviews() : {};
    const visible: Record<string, string> = {};
    for (const { id } of channels) if (latest[id] !== undefined) visible[id] = latest[id];
    const notifications: Record<string, z.infer<typeof channelNotice>> = {};
    if (previews) {
      const visibleIds = new Set(channels.filter(c => !c.archivedAt).map(c => c.id));
      // The first row is the read boundary. SQLite takes the message fields from
      // the unique maximum sequence per intent, at most four rows per room.
      for (const row of this.db.sqlite.prepare(`SELECT m.channel_id AS room, n.message_id AS messageId,
          n.intent, n.version, count(*) AS count, max(m.seq) AS seq
          FROM channel_notifications n JOIN channel_messages m ON m.id=n.message_id
          WHERE n.read_at IS NULL GROUP BY m.channel_id, n.intent ORDER BY seq DESC`).all()) {
        const id = String(row.room);
        if (!visibleIds.has(id)) continue;
        const item = channelNotice.parse(row);
        const latest = notifications[id];
        if (latest) latest.count += item.count;
        else notifications[id] = item;
        const candidates = notifications[id].candidates ??= {};
        if (item.intent === "ack") continue;
        const target = candidate.parse(item);
        candidates.active ??= target;
        if (item.intent !== "progress") candidates.standard ??= target;
      }
    }
    let unavailableHosts: string[] = [];
    if (!localOnly) {
      const directory = this.hosts.connectorDirectory();
      const peers = directory.peers.filter(peer => peer.online);
      for (const peer of directory.peers) if (!peer.online) unavailableHosts.push(peer.id);
      const results = await Promise.allSettled(peers.map(async ({ id }) => {
        const data = await this.hosts.relay(id, { method: "GET", resource: previews ? "channels?previews=1" : "channels", admin: false });
        const page = z.object({ channels: z.array(ChannelSchema), previews: z.record(z.string(), z.string()).optional(), notifications: z.record(z.string(), channelNotice).optional() }).parse(data);
        return page.channels.map(channel => ({
          channel: ChannelSchema.parse(channelView(channel, id, this.hosts.id, "channel")),
          preview: page.previews?.[channel.id],
          notice: page.notifications?.[channel.id],
        }));
      }));
      const current = this.hosts.connectorDirectory();
      const authorized = new Set(current.workspace === directory.workspace ? current.peers.map(peer => peer.id) : []);
      unavailableHosts = unavailableHosts.filter(host => authorized.has(host));
      for (const [index, result] of results.entries()) {
        const host = peers[index].id;
        if (!authorized.has(host)) continue;
        if (result.status === "rejected") {
          if (result.reason instanceof ServiceError && [502, 503, 504].includes(result.reason.statusCode))
            unavailableHosts.push(host);
          continue;
        }
        for (const { channel, preview, notice } of result.value) {
          this.copies.remember(channel);
          channels.push(channel);
          if (notice && !channel.archivedAt) notifications[channel.id] = notice;
          if (preview !== undefined) visible[channel.id] = preview;
        }
      }
      channels.push(...this.copies.unavailable(unavailableHosts, latest, visible));
      channels.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    }
    return { channels, ...(previews ? { previews: visible, notifications } : {}), ...(unavailableHosts.length ? { unavailableHosts } : {}) };
  }

  remote(id: string, method: "GET" | "POST" | "PATCH", suffix = "", body?: unknown, send?: Parameters<ChannelService["send"]>[1]) {
    const peer = parseWorkspaceItemId(id);
    if (!peer) {
      if (this.db.sqlite.prepare("SELECT 1 FROM channel_mirrors WHERE channel=? UNION SELECT 1 FROM channel_copies WHERE local=?").get(id,id))
        throw new ServiceError(404, "Channel not found");
      return;
    }
    const target = this.hosts.connectorDirectory().peers.find(p => p.id === peer.hostId);
    if (target && (send ? this.copies.route(id, send.requestId, !target.online) :
      !target.online && (method === "GET" || suffix === "/retry" || suffix === "/stop" || suffix === "/continue")))
      return this.copies.local(id, suffix, send, body);
    const input = { method, resource: "channels/" + peer.id + suffix, admin: false,
      body: channelView(body, this.hosts.id, peer.hostId) };
    return (send?.requestId ? this.mail.forward(peer.hostId,send.requestId,input) : this.hosts.relay(peer.hostId, input)).then(data => {
      const view = channelView(data, peer.hostId, this.hosts.id);
      if (method === "GET" && !suffix) {
        const page = z.object({channel:ChannelSchema, messages: ChannelMessageSchema.array()}).parse(view);
        if (page.channel.id === id) this.copies.remember(page.channel, page.messages);
      }
      return view;
    });
  }

  async resolve(ids?: string[]) {
    if (!ids?.some((id) => parseWorkspaceItemId(id))) return;
    const { hosts } = await this.hosts.overview();
    const entries = hosts
      .filter((h) => h.id !== this.hosts.id && h.online)
      .flatMap((h) =>
        h.agents
          .filter((a) => a.status !== "paused" && a.providerId !== dotProviderId)
          .map((a) => ({ id: workspaceItemId(h.id, a.id), name: a.name })),
      );
    for (const id of ids)
      if (parseWorkspaceItemId(id) && !entries.some((m) => m.id === id))
        throw new ServiceError(404, "Remote member unavailable. Check pairing and permissions.");
    this.rooms.rememberPeers(entries);
  }

  confirm(thread:string,member:string,id:string){ this.mail.confirmRoom(thread,member,id); }
  record(thread:string,member:string,message:ChannelMessage,request:boolean){
    this.mail.recordChannel(thread,member,message,request);
  }

  accept(origin: string, data: unknown, statusOnly=false) {
    const input = request.parse(data);
    const agent = this.db.getAgent(input.agentId);
    if (!agent || agent.status === "paused" || agent.providerId === dotProviderId)
      throw new ServiceError(403, "Unavailable remote member");
    const sql = this.db.sqlite;
    return this.db.transaction(() => {
      const key = [origin, input.thread, input.agentId];
      let channelId = sql
        .prepare("SELECT channel FROM channel_mirrors WHERE origin=? AND thread=? AND agent=?")
        .get(...key)?.channel;
      if (!channelId && statusOnly)throw new ServiceError(404,"Unknown group");
      if (!channelId) {
        const room = this.rooms.create(
          { title: input.title, instructions: "", memberIds: [agent.id] },
          this.conversations,
        );
        channelId = room.id;
        sql.prepare("INSERT INTO channel_mirrors VALUES(?,?,?,?)").run(...key, channelId);
      }
      const prior = sql
        .prepare("SELECT local_id FROM channel_receipts WHERE channel=? AND prompt=?")
        .get(channelId, input.prompt);
      const local = String(prior?.local_id ?? randomUUID());
      if (prior && this.db.getChannelMessage(local)?.content !== input.content)
        throw new ServiceError(409, "Channel delivery ID already used for a different message");
      if (!prior) {
        const stopped=this.mail.disposition(origin,input.thread,agent.id,input.prompt);
        if(stopped)return stopped;
        if(statusOnly)throw new ServiceError(404,"Unknown request");
        const review=this.mail.consume({peer:origin,scope:"room:"+input.thread,target:agent.id},input.prompt,input.bound,input.content);
        if(review.skip)return {pending:false,failed:false,replies:[]};
        if (review.choice.action==="ask") return {pending:false,failed:false,replies:[review.choice.summary]};
        if (!input.context) throw new ServiceError(409, "Missing channel context");
        const sent=this.rooms.send(String(channelId), { requestId: local, content: input.content, targetAgentIds: [agent.id],
          attachments:review.refs.map(id=>{
            const {artifact,content}=this.artifacts.read(id);
            return {name:artifact.name,mimeType:artifact.mimeType,bytes:content};
          }) });
        for(const task of sent.taskIds)this.mail.bind(review.key,input.prompt,task);
        sql
          .prepare("INSERT INTO channel_receipts VALUES(?,?,?,?)")
          .run(channelId, input.prompt, local, JSON.stringify({...input.context,review:{context:review.summary,latest:review.choice.summary}}));
      }
      const state = sql.prepare("SELECT state FROM channel_wakes WHERE prompt=?").get(local)?.state;
      const replies = sql
        .prepare(
          "SELECT content FROM channel_messages WHERE channel_id=? AND reply_to_message_id=? AND author_agent_id=? ORDER BY seq",
        )
        .all(channelId, local, agent.id)
        .map((row) => String(row.content));
      return { pending: state === "running" || state === "queued", failed: state !== "done", replies };
    });
  }

  stop() {
    this.stopped = true;
    this.copies.stop();
  }
  async deliver(
    id: string,
    thread: string,
    title: string,
    message: ChannelMessage,
    context: unknown,
    active: () => boolean,
  ) {
    const address = parseWorkspaceItemId(id)!;
    const route={peer:address.hostId,target:address.id,scope:"room:"+thread};
    this.mail.recordChannel(thread,id,message,true);
    // The owner retains the durable wake until the peer returns the result.
    // Disconnection must not exhaust execution attempts or bypass earlier mail.
    const workspace = this.hosts.connectorDirectory().workspace;
    let failures = 0;
    let offlineDelay = 250;
    let polls = 0;
    while (!this.stopped) {
      if (!active()) throw new ServiceError(409, "Delivery cancelled");
      const directory = this.hosts.connectorDirectory();
      const peer = directory.peers.find(entry => entry.id === address.hostId);
      if (directory.workspace !== workspace || !peer) throw new ServiceError(404, "Workspace host not found");
      if (!peer.online) {
        await delay(offlineDelay, undefined, { ref: false });
        offlineDelay = Math.min(offlineDelay * 2, 5000);
        continue;
      }
      offlineDelay = 250;
      try {
        const token=await this.mail.ready(route,message.id,{title,context});
        if(!token || !active())throw new ServiceError(409,"Delivery cancelled");
        const result = receipt.parse(await this.hosts.call(address.hostId, "channel_status", {
          bound:token.bound, thread, prompt: message.id, agentId: address.id, title, content: message.content,

        }));
        if (this.stopped || !active()) throw new ServiceError(409, "Delivery cancelled");
        const current = this.hosts.connectorDirectory();
        if (current.workspace !== workspace || !current.peers.some(entry => entry.id === address.hostId))
          throw new ServiceError(404, "Workspace host not found");
        failures = 0;
        if (!result.pending) {
          if (result.failed) throw new ServiceError(409, "Remote execution failed");
          return result.replies;
        }
        polls++;
      } catch (error) {
        if (!(error instanceof ServiceError) || ![502, 503, 504].includes(error.statusCode) )
          throw error;
        failures=Math.min(4,failures+1);
        // A lost acknowledgement is ambiguous. Only replay this idempotent
        // operation with its original ID, never start a fresh remote turn.
      }
      await delay(500 * 2 ** failures, undefined, { ref: false });
    }
    throw new ServiceError(504, "Remote turn timed out");
  }
}
