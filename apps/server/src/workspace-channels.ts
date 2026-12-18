import { randomUUID } from "node:crypto";
import { ChannelSchema, parseWorkspaceItemId, workspaceItemId, WorkspaceItemIdSchema, type ChannelMessage } from "@entra/contracts";
import { dotProviderId, ServiceError, type ChannelService, type ConversationService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "./workspace-hosts.js";

const request = z
  .object({
    thread: z.string().uuid(),
    prompt: z.string().uuid(),
    agentId: WorkspaceItemIdSchema,
    title: z.string().max(160),
    content: z.string().max(16000),
    context: z
      .object({
        kind: z.enum(["direct", "broadcast", "open"]),
        depth: z.number().int().min(0).max(3),
        members: z.array(z.object({ id: z.string().max(193), name: z.string().max(256) })).max(32),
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
// A channel has one authoritative log. Message UUIDs and page cursors are
// scoped to it. Only references that leave the channel need host addresses.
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
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private rooms: ChannelService,
    private conversations: ConversationService,
  ) {}

  async index(previews: boolean, localOnly: boolean) {
    const channels = this.rooms.list();
    const latest = previews ? this.db.latestChannelPreviews() : {};
    const visible: Record<string, string> = {};
    for (const { id } of channels) if (latest[id] !== undefined) visible[id] = latest[id];
    if (!localOnly) {
      const peers = this.hosts.connectorDirectory().peers.filter(peer => peer.online);
      const results = await Promise.allSettled(peers.map(async ({ id }) => {
        const data = await this.hosts.relay(id, { method: "GET", resource: previews ? "channels?previews=1" : "channels", admin: false });
        const page = z.object({ channels: z.array(ChannelSchema), previews: z.record(z.string(), z.string()).optional() }).parse(data);
        return page.channels.map(channel => ({
          channel: ChannelSchema.parse(channelView(channel, id, this.hosts.id, "channel")),
          preview: page.previews?.[channel.id],
        }));
      }));
      for (const result of results) if (result.status === "fulfilled") {
        for (const { channel, preview } of result.value) {
          channels.push(channel);
          if (preview !== undefined) visible[channel.id] = preview;
        }
      }
      channels.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    }
    return { channels, ...(previews ? { previews: visible } : {}) };
  }

  remote(id: string, method: "GET" | "POST" | "PATCH", suffix = "", body?: unknown) {
    const peer = parseWorkspaceItemId(id);
    if (!peer) {
      if (this.db.sqlite.prepare("SELECT 1 FROM channel_mirrors WHERE channel=?").get(id))
        throw new ServiceError(404, "Channel not found");
      return;
    }
    const input = { method, resource: "channels/" + peer.id + suffix, admin: false,
      body: channelView(body, this.hosts.id, peer.hostId) };
    return this.hosts.relay(peer.hostId, input).then(data => channelView(data, peer.hostId, this.hosts.id));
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

  accept(origin: string, data: unknown) {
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
      if (!prior) {
        if (!input.context) throw new ServiceError(409, "Missing channel context");
        this.rooms.send(String(channelId), { requestId: local, content: input.content, targetAgentIds: [agent.id] });
        sql
          .prepare("INSERT INTO channel_receipts VALUES(?,?,?,?)")
          .run(channelId, input.prompt, local, JSON.stringify(input.context));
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
    if (message.artifacts.length) throw new ServiceError(400, "Remote attachments require separate authorization");
    for (let attempt = 0; attempt < 600 && !this.stopped; attempt++) {
      if (!active()) throw new ServiceError(409, "Delivery cancelled");
      const result = receipt.parse(
        await this.hosts.call(address.hostId, "channel_turn", {
          thread,
          prompt: message.id,
          agentId: address.id,
          title,
          content: message.content,
          context: attempt === 0 ? context : undefined,
        }),
      );
      if (!result.pending) {
        if (result.failed) throw new ServiceError(409, "Remote execution failed");
        return result.replies;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new ServiceError(504, "Remote turn timed out");
  }
}
