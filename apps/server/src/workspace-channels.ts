import { randomUUID } from "node:crypto";
import { parseWorkspaceItemId, workspaceItemId, WorkspaceItemIdSchema, type ChannelMessage } from "@entra/contracts";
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
export class WorkspaceChannels {
  private stopped = false;
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private rooms: ChannelService,
    private conversations: ConversationService,
  ) {}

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
