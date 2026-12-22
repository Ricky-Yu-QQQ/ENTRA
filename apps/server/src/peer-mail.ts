import { createHash } from "node:crypto";
import {
  ArtifactRefSchema,
  maxChatAttachmentBytes,
  parseWorkspaceItemId,
  WorkspaceItemIdSchema,
  type ArtifactRef,
} from "@entra/contracts";
import { ServiceError, type RunArtifacts } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "./workspace-hosts.js";

const uuid = z.string().uuid();
const manifest = ArtifactRefSchema.pick({ name: true, kind: true, mimeType: true }).extend({
  sizeBytes: z.number().int().min(0).max(maxChatAttachmentBytes),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
});
const letter = z
  .object({
    id: uuid,
    content: z.string().max(16000),
    author: z.string().max(193).nullable(),
    request: z.boolean(),
    quote: uuid.nullish(),
    files: z.array(manifest).max(8),
  })
  .strict();
const position = z.number().int().positive().safe();
const intent = z.object({ id: uuid, data: z.record(z.string(), z.unknown()) }).strict();
const envelope = z
  .object({
    workspace: z.string().max(128),
    target: WorkspaceItemIdSchema,
    scope: z.string().regex(/^(room|chat):[\w.-]{1,128}$/u),
    bound: position,
    rows: z.array(z.object({ position, body: letter })).max(32),
    intent: intent.optional(),
    file: z.object({ position, index: z.number().int().min(0).max(7), bytes: z.string().max(5592408) }).optional(),
  })
  .strict();
const decision = z.object({
  id: uuid,
  action: z.enum(["act", "withdraw", "ask", "merged"]),
  summary: z.string().max(4000),
  into: uuid.optional(),
});
export const reviewSchema = z.object({ summary: z.string().max(8000), requests: z.array(decision).max(256) });
type Review = z.infer<typeof reviewSchema>;
export type Letter = z.infer<typeof letter>;
export type ReadWindow = { previous: Review; messages: Letter[]; target: string; scope: string };
export type MailReader = (input: ReadWindow) => Promise<Review>;
const ack = z.object({
  through: z.number().int().nonnegative(),
  read: z.number().int().nonnegative(),
  activated: uuid.optional(),
  missing: z.object({ position, index: z.number().int().nonnegative() }).optional(),
});
const event = z
  .object({
    workspace: z.string(),
    kind: z.enum(["bot_note", "bot_reply", "result_ack", "channel_ack"]),
    payload: z.unknown(),
  })
  .strict();
type OutboxAction = "bot_note" | "bot_reply" | "result_ack" | "channel_ack" | "channel_write";
type Stream = {
  key: string;
  peer: string;
  scope: string;
  workspace: string;
  target: string;
  bound: number;
  received: number;
  reviewed: number;
  memo: string;
  tries: number;
  retry: number;
  blocked: number | null;
  reason: string | null;
  notified: string | null;
};
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Route = Pick<Stream, "peer" | "scope" | "target">;
const streamKey = (workspace: string, direction: string, r: Route) =>
  hash(JSON.stringify([workspace, direction, r.peer, r.scope, r.target]));
const windowSize = 32;

export class PeerMail {
  onReady?: (route: Route, body: Letter, bound: number, data: Record<string, unknown>) => unknown;
  private running = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private get sql() {
    return this.db.sqlite;
  }
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private files: RunArtifacts,
    private read: MailReader,
    private now = () => Date.now(),
  ) {}

  start() {
    this.timer = setInterval(() => this.tick(), 1000).unref();
    this.tick();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  private ensure(r: Route, direction: string) {
    const workspace = this.hosts.connectorDirectory().workspace;
    const key = streamKey(workspace, direction, r);
    this.sql
      .prepare("INSERT OR IGNORE INTO mail_stream(key,workspace,peer,direction,scope,target) VALUES(?,?,?,?,?,?)")
      .run(key, workspace, r.peer, direction, r.scope, r.target);
    return key;
  }
  private stream(key: string) {
    return this.sql.prepare("SELECT * FROM mail_stream WHERE key=?").get(key) as unknown as Stream;
  }
  private check(s: Stream, inbound: boolean) {
    const directory = this.hosts.connectorDirectory();
    if (directory.workspace !== s.workspace || !directory.peers.some((p) => p.id === s.peer))
      throw new ServiceError(403, "Pairing revoked");
    const agent = inbound && this.db.getAgent(s.target);
    if (inbound && (!agent || agent.status === "paused" || agent.providerId === "external-dot-mcp"))
      throw new ServiceError(403, "Recipient unavailable");
    if (!inbound && s.scope.startsWith("room:")) {
      const member = this.sql
        .prepare("SELECT channel_id FROM channel_members WHERE thread_id=? AND agent_id=?")
        .get(s.scope.slice(5), s.peer + "~" + s.target);
      const room = member && this.db.getChannel(String(member.channel_id));
      if (!room || room.archivedAt) throw new ServiceError(403, "Channel access revoked");
    }
  }
  append(route: Route, message: Omit<Letter, "files">, ids: string[] = []) {
    return this.db.transaction(() => {
      const key = this.ensure(route, "out");
      const files = ids.map((id) => {
        const { artifact, content } = this.files.read(id);
        return manifest.parse({ ...artifact, hash: hash(content) });
      });
      const body = JSON.stringify(letter.parse({ ...message, files }));
      const prior = this.sql.prepare("SELECT body FROM mail_entry WHERE stream=? AND id=?").get(key, message.id);
      if (prior && prior.body !== body) throw new ServiceError(409, "Conflicting mail ID");
      if (!prior) {
        this.sql.prepare("UPDATE mail_stream SET bound=bound+1 WHERE key=?").run(key);
        this.sql
          .prepare(
            "INSERT INTO mail_entry(stream,position,id,body,refs) SELECT key,bound,?,?,? FROM mail_stream WHERE key=?",
          )
          .run(message.id, body, JSON.stringify(ids), key);
      }
      return key;
    });
  }
  recordChannel(
    thread: string,
    member: string,
    row: {
      id: string;
      content: string;
      authorAgentId: string | null;
      replyToMessageId: string | null;
      artifacts: ArtifactRef[];
    },
    request: boolean,
  ) {
    const peer = parseWorkspaceItemId(member);
    if (peer)
      this.append(
        { peer: peer.hostId, target: peer.id, scope: "room:" + thread },
        {
          id: row.id,
          content: row.content,
          author: row.authorAgentId,
          quote: row.replyToMessageId,
          request,
        },
        row.artifacts.map((f) => f.id),
      );
  }
  private row(key: string, n: number) {
    return this.sql.prepare("SELECT * FROM mail_entry WHERE stream=? AND position=?").get(key, n);
  }
  receiveEvent(peer: string, raw: unknown) {
    const packet = event.parse(raw);
    const directory = this.hosts.connectorDirectory();
    if (packet.workspace !== directory.workspace || !directory.peers.some((p) => p.id === peer))
      throw new ServiceError(403, "Pairing revoked");
    return packet;
  }
  receive(peer: string, raw: unknown) {
    const input = envelope.parse(raw);
    if (input.workspace !== this.hosts.connectorDirectory().workspace)
      throw new ServiceError(403, "Workspace mismatch");
    return this.db.transaction(() => {
      const key = this.ensure({ ...input, peer }, "in");
      const s = this.stream(key);
      this.check(s, true);
      if (s.reason === "rejected") throw new ServiceError(403, "Receiver stopped delivery");
      if (input.bound > s.bound) this.sql.prepare("UPDATE mail_stream SET bound=? WHERE key=?").run(input.bound, key);
      for (const item of input.rows) {
        if (item.position > input.bound) throw new ServiceError(400, "Position outside batch");
        const body = JSON.stringify(item.body);
        this.sql
          .prepare("INSERT OR IGNORE INTO mail_entry(stream,position,id,body) VALUES(?,?,?,?)")
          .run(key, item.position, item.body.id, body);
        if (this.row(key, item.position)?.body !== body) throw new ServiceError(409, "Mail conflict");
      }
      if (input.intent) {
        const { id, data } = input.intent;
        const row = this.sql.prepare("SELECT body FROM mail_entry WHERE stream=? AND id=?").get(key, id);
        if (row && JSON.parse(String(row.body)).request) {
          this.sql
            .prepare("UPDATE mail_entry SET intent=coalesce(intent,?) WHERE stream=? AND id=?")
            .run(JSON.stringify(data), key, id);
        }
      }
      if (input.file) {
        const { position, index, bytes } = input.file;
        const row = this.row(key, position);
        const file = row && (JSON.parse(String(row.body)) as Letter).files[index];
        const content = Buffer.from(bytes, "base64");
        if (!row || !file || content.length !== file.sizeBytes || hash(content) !== file.hash)
          throw new ServiceError(422, "Attachment checksum mismatch");
        const refs = JSON.parse(String(row.refs));
        if (!refs[index]) {
          refs[index] = this.files.importArtifact(
            file.name,
            file.kind,
            content,
            file.mimeType,
            maxChatAttachmentBytes,
          ).id;
          this.sql
            .prepare("UPDATE mail_entry SET refs=? WHERE stream=? AND position=?")
            .run(JSON.stringify(refs), key, position);
        }
      }
      let through = s.received;
      let missing;
      while (through < Math.max(s.bound, input.bound)) {
        const item = this.row(key, through + 1);
        if (!item) break;
        const refs = JSON.parse(String(item.refs));
        const index = (JSON.parse(String(item.body)) as Letter).files.findIndex((_, i) => !refs[i]);
        if (index !== -1) {
          missing = { position: through + 1, index };
          break;
        }
        through++;
      }
      this.sql.prepare("UPDATE mail_stream SET received=? WHERE key=?").run(through, key);
      const activated =
        input.intent &&
        this.sql.prepare("SELECT activated FROM mail_entry WHERE stream=? AND id=?").get(key, input.intent.id)
          ?.activated;
      if (s.retry <= this.now() && (through > s.reviewed || (input.intent && !activated)))
        this.db.afterCommit(() => this.schedule(key, true));
      return { through, read: s.reviewed, missing, activated: activated ? input.intent?.id : undefined };
    });
  }
  private schedule(key: string, inbound: boolean) {
    if (this.running.has(key)) return this.running.get(key)!;
    const job = Promise.resolve()
      .then(() => (inbound ? this.review(key) : this.transmit(key)))
      .catch((e) => {
        if (this.sql.isOpen) this.block(key, e);
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, job);
    return job;
  }
  async review(key: string) {
    for (;;) {
      const s = this.stream(key);
      this.check(s, true);
      if (s.reviewed >= s.received) {
        if (s.bound !== s.reviewed || !this.onReady) return;
        // Persist the original delivery context with the letter. The sender
        // may be unreachable by the time the last read window finishes.
        const row = this.sql
          .prepare(
            "SELECT * FROM mail_entry WHERE stream=? AND intent IS NOT NULL AND activated=0 ORDER BY position LIMIT 1",
          )
          .get(key);
        if (!row) return;
        const body: Letter = JSON.parse(String(row.body));
        await this.onReady(s, body, s.bound, JSON.parse(String(row.intent)));
        if (!this.sql.isOpen) return;
        this.sql.prepare("UPDATE mail_entry SET activated=1 WHERE stream=? AND id=?").run(key, body.id);
        continue;
      }
      const rows = this.sql
        .prepare("SELECT body FROM mail_entry WHERE stream=? AND position>? AND position<=? ORDER BY position LIMIT ?")
        .all(key, s.reviewed, s.received, windowSize);
      const messages: Letter[] = [];
      let length = 0;
      for (const row of rows) {
        const body = String(row.body);
        if (messages.length && length + body.length > 48000) break;
        length += body.length;
        messages.push(JSON.parse(body));
      }
      const previous: Review = JSON.parse(s.memo);
      const prior = { summary: previous.summary ?? "", requests: previous.requests ?? [] };
      const reviewed = reviewSchema.parse(
        await this.read({ previous: prior, messages, target: s.target, scope: s.scope }),
      );
      if (!this.sql.isOpen) return;
      this.check(s, true);
      const expected = new Set([
        ...prior.requests.map((r) => r.id),
        ...messages.filter((m) => m.request).map((m) => m.id),
      ]);
      if (
        reviewed.requests.length !== expected.size ||
        new Set(reviewed.requests.map((r) => r.id)).size !== expected.size ||
        reviewed.requests.some(
          (r) =>
            !expected.has(r.id) ||
            (r.action === "merged" && !reviewed.requests.some((t) => t.id === r.into && t.action === "act")),
        )
      )
        throw new ServiceError(422, "Invalid review coverage");
      this.db.transaction(() => {
        for (const m of messages)
          if (!m.request)
            this.sql.prepare("UPDATE mail_entry SET processing='read' WHERE stream=? AND id=?").run(key, m.id);
        for (const r of reviewed.requests)
          this.sql
            .prepare("UPDATE mail_entry SET decision=? WHERE stream=? AND id=? AND processing='waiting'")
            .run(JSON.stringify(r), key, r.id);
        this.sql
          .prepare("UPDATE mail_stream SET reviewed=?,memo=?,tries=0,retry=0 WHERE key=?")
          .run(s.reviewed + messages.length, JSON.stringify(reviewed), key);
        this.recovered(key);
      });
    }
  }
  private async transmit(key: string) {
    let file;
    for (let page = 0; page < 64; page++) {
      const s = this.stream(key);
      this.check(s, false);
      const pending = this.sql
        .prepare(
          "SELECT id,intent FROM mail_entry WHERE stream=? AND intent IS NOT NULL AND activated=0 ORDER BY position LIMIT 1",
        )
        .get(key);
      if (s.reviewed >= s.bound && !pending) return;
      if (!this.hosts.connectorDirectory().peers.find((p) => p.id === s.peer)?.online)
        throw new ServiceError(503, "Offline");
      const rows = file
        ? []
        : this.sql
            .prepare("SELECT position,body FROM mail_entry WHERE stream=? AND position>? ORDER BY position LIMIT ?")
            .all(key, s.received, windowSize)
            .map((r) => ({ position: r.position, body: JSON.parse(String(r.body)) }));
      const response = ack.parse(
        await this.hosts.call(s.peer, "mail", {
          workspace: s.workspace,
          scope: s.scope,
          target: s.target,
          bound: s.bound,
          rows,
          file,
          intent: pending ? { id: pending.id, data: JSON.parse(String(pending.intent)) } : undefined,
        }),
      );
      if (!this.sql.isOpen) return;
      this.check(s, false);
      if (response.through > s.bound || response.read > response.through || response.through < s.received)
        throw new ServiceError(409, "Invalid peer cursor");
      this.sql
        .prepare("UPDATE mail_stream SET received=?,reviewed=max(reviewed,?),retry=0,tries=0 WHERE key=?")
        .run(response.through, response.read, key);
      if (pending && response.activated === pending.id)
        this.sql.prepare("UPDATE mail_entry SET activated=1 WHERE stream=? AND id=?").run(key, pending.id);
      file = undefined;
      if (response.missing) {
        const { position, index } = response.missing;
        if (position !== response.through + 1 || position > s.bound)
          throw new ServiceError(409, "Invalid attachment request");
        const row = this.row(key, position)!;
        const id = JSON.parse(String(row.refs))[index];
        if (!id) throw new ServiceError(409, "Unknown attachment");
        const bytes = this.files.read(id).content;
        if (hash(bytes) !== JSON.parse(String(row.body)).files[index].hash)
          throw new ServiceError(422, "Attachment changed");
        file = { position, index, bytes: bytes.toString("base64") };
      } else if (response.through === s.bound) {
        this.recovered(key);
        return;
      }
    }
  }
  private notice(key: string, kind: string, reason: string) {
    this.sql
      .prepare("INSERT INTO mail_notice(stream,kind,reason,created) VALUES(?,?,?,?)")
      .run(key, kind, reason, this.now());
    this.sql.prepare("UPDATE mail_stream SET notified=? WHERE key=?").run(kind, key);
  }
  private block(key: string, error: unknown) {
    const s = this.stream(key);
    const denied = error instanceof ServiceError && [400, 403, 404, 409, 413].includes(error.statusCode);
    const reason = denied
      ? "rejected"
      : error instanceof ServiceError && error.statusCode === 422
        ? "incomplete"
        : error instanceof ServiceError && error.message === "Offline"
          ? "queued"
          : "unknown";
    const now = this.now();
    this.db.transaction(() => {
      this.sql
        .prepare("UPDATE mail_stream SET blocked=coalesce(blocked,?),tries=tries+1,reason=?,retry=? WHERE key=?")
        .run(
          now,
          reason,
          denied ? Number.MAX_SAFE_INTEGER : now + Math.min(60000, 500 * 2 ** Math.min(7, s.tries)),
          key,
        );
      if (denied && s.notified !== "rejected")
        this.notice(key, "rejected", "Access or content rejected. Check recipient and permissions.");
      else if (!s.notified && s.blocked !== null && now - s.blocked >= 120000)
        this.notice(key, "delayed", reason + " — wait or retry the same request");
    });
  }
  private recovered(key: string) {
    const s = this.stream(key);
    if (s.notified && s.received === s.bound) this.notice(key, "recovered", "Confirmed through " + s.received);
    if (s.received === s.bound)
      this.sql.prepare("UPDATE mail_stream SET blocked=NULL,reason=NULL,notified=NULL WHERE key=?").run(key);
  }
  tick() {
    const dir = this.hosts.connectorDirectory();
    for (const row of this.sql
      .prepare(
        "SELECT * FROM mail_outbox WHERE workspace=? AND state IN ('queued','unknown') AND retry<=? ORDER BY rowid LIMIT 16",
      )
      .all(dir.workspace, this.now()))
      void this.sendStored(
        dir.workspace,
        String(row.peer),
        row.action as OutboxAction,
        String(row.id),
        String(row.payload),
      );
    for (const row of this.sql
      .prepare(
        `SELECT key,direction FROM mail_stream WHERE workspace=? AND retry<=? AND
      ((direction='out' AND reviewed<bound) OR (direction='in' AND reviewed<received) OR (reviewed=bound AND EXISTS (SELECT 1 FROM mail_entry WHERE stream=key AND intent IS NOT NULL AND activated=0))) ORDER BY retry LIMIT 64`,
      )
      .all(dir.workspace, this.now()))
      this.schedule(String(row.key), row.direction === "in");
  }
  async ready(r: Route, id: string, data?: Record<string, unknown>) {
    const key = streamKey(this.hosts.connectorDirectory().workspace, "out", r);
    const s = this.stream(key);
    if (!s) throw new ServiceError(409, "Missing source log");
    this.check(s, false);
    if (s.reason === "rejected") throw new ServiceError(403, "Mail rejected");
    const waiting = () =>
      data && !this.sql.prepare("SELECT activated FROM mail_entry WHERE stream=? AND id=?").get(key, id)?.activated;
    if (data)
      this.sql
        .prepare("UPDATE mail_entry SET intent=? WHERE stream=? AND id=? AND activated=0")
        .run(JSON.stringify(data), key, id);
    if (s.reviewed < s.bound || waiting()) {
      if (
        s.retry > this.now() &&
        (s.reason !== "queued" || !this.hosts.connectorDirectory().peers.find((p) => p.id === s.peer)?.online)
      )
        throw new ServiceError(503, "Retry pending");
      await this.schedule(key, false);
      const next = this.stream(key);
      if (next.received === next.bound && (next.reviewed < next.bound || waiting())) await this.schedule(key, false);
    }
    const current = this.stream(key);
    if (current.reviewed !== current.bound || waiting()) throw new ServiceError(503, "Waiting for mail review");
    return { scope: r.scope, bound: current.bound, id };
  }
  consume(route: Route, id: string, bound: number, content: string) {
    const key = streamKey(this.hosts.connectorDirectory().workspace, "in", route);
    const s = this.stream(key);
    if (!s || s.bound !== bound || s.reviewed !== bound) throw new ServiceError(503, "Unreviewed messages");
    this.check(s, true);
    const row = this.sql.prepare("SELECT * FROM mail_entry WHERE stream=? AND id=?").get(key, id);
    if (row && !["waiting", "withdraw", "merged"].includes(String(row.processing)))
      throw new ServiceError(409, "Request already started");
    if (!row?.decision || JSON.parse(String(row.body)).content !== content)
      throw new ServiceError(409, "Message not approved for execution");
    const choice = z
      .object({ action: decision.shape.action, summary: z.string() })
      .parse(JSON.parse(String(row.decision)));
    const skip = choice.action === "withdraw" || choice.action === "merged";
    this.sql
      .prepare("UPDATE mail_entry SET processing=? WHERE stream=? AND id=? AND processing='waiting'")
      .run(skip ? choice.action : "started", key, id);
    const previous = reviewSchema.parse(JSON.parse(s.memo));
    this.sql
      .prepare("UPDATE mail_stream SET memo=? WHERE key=?")
      .run(
        JSON.stringify({ ...previous, requests: previous.requests.filter((r) => r.id !== id && r.into !== id) }),
        key,
      );
    return { key, skip, choice, refs: JSON.parse(String(row.refs)) as string[], summary: previous.summary };
  }
  bind(key: string, request: string, task: string) {
    this.sql.prepare("INSERT INTO mail_execution(task,stream,request) VALUES(?,?,?)").run(task, key, request);
  }
  private sending = new Map<string, Promise<string>>();
  stage(peer: string, action: OutboxAction, id: string, payload: unknown) {
    const workspace = this.hosts.connectorDirectory().workspace;
    const key = [workspace, peer, action, id];
    const serialized = JSON.stringify(payload);
    this.sql
      .prepare(
        "INSERT OR IGNORE INTO mail_outbox(workspace,peer,action,id,payload,state,retry) VALUES(?,?,?,?,?,'queued',?)",
      )
      .run(...key, serialized, this.now() + 5000);
    const row = this.sql
      .prepare("SELECT payload,state FROM mail_outbox WHERE workspace=? AND peer=? AND action=? AND id=?")
      .get(...key)!;
    if (row.payload !== serialized) throw new ServiceError(409, "Conflicting message payload");
    return { workspace, serialized, state: row.state };
  }
  commitAck(peer: string, action: "channel_ack" | "result_ack", id: string, payload: unknown) {
    this.stage(peer, action, id, payload);
    this.db.afterCommit(() => void this.queue(peer, action, id, payload));
  }
  private revoked(workspace: string, peer: string) {
    return this.hosts.connectorDirectory().workspace !== workspace ||
      this.hosts.revokedConnectorHosts?.().has(peer) === true;
  }
  private paired(workspace: string, peer: string) {
    const current = this.hosts.connectorDirectory();
    return current.workspace === workspace && current.peers.some(p => p.id === peer);
  }
  async forward(peer: string, id: string, input: { method: string; resource: string; admin: boolean }) {
    const { workspace } = this.stage(peer, "channel_write", id, input);
    try {
      if (!this.paired(workspace, peer)) throw new ServiceError(403, "Pairing unavailable");
      const result = await this.hosts.relay(peer, input);
      if (!this.paired(workspace, peer)) throw new ServiceError(503, "Unverified channel delivery");
      if (this.sql.isOpen)
        this.sql
          .prepare(
            "UPDATE mail_outbox SET state='delivered' WHERE workspace=? AND peer=? AND action='channel_write' AND id=?",
          )
          .run(workspace, peer, id);
      return result;
    } catch (e) {
      const rejected = this.revoked(workspace, peer) || this.paired(workspace, peer) && e instanceof ServiceError && [400, 403, 404, 409, 413, 422].includes(e.statusCode);
      if (this.sql.isOpen)
        this.sql
          .prepare(
            "UPDATE mail_outbox SET state=? WHERE workspace=? AND peer=? AND action='channel_write' AND id=? AND state!='delivered'",
          )
          .run(rejected ? "rejected" : "unknown", workspace, peer, id);
      throw e;
    }
  }
  queue(peer: string, action: OutboxAction, id: string, payload: unknown) {
    const row = this.stage(peer, action, id, payload);
    const { workspace, serialized } = row;
    if (row.state === "delivered") return Promise.resolve("duplicate");
    if (row.state === "rejected") return Promise.resolve("rejected");
    return this.sendStored(workspace, peer, action, id, serialized);
  }
  private sendStored(workspace: string, peer: string, action: OutboxAction, id: string, payload: string) {
    const key = [workspace, peer, action, id];
    const serialized = JSON.stringify(key);
    const active = this.sending.get(serialized);
    if (active) return active;
    const task = (async () => {
      const dir = this.hosts.connectorDirectory();
      const endpoint = dir.peers.find((p) => p.id === peer);
      let status = "unknown";
      try {
        if (dir.workspace !== workspace || !endpoint) status = "rejected";
        else if (!endpoint.online) status = "queued";
        else {
          const data = JSON.parse(payload);
          const reply =
            action === "channel_write"
              ? await this.hosts.relay(peer, data).then(() => true)
              : await this.hosts.call(peer, "mail", { workspace, kind: action, payload: data });
          if (reply === "delivered" || reply === "duplicate" || reply === true) status = "delivered";
          else if (reply === "rejected" || reply === "cancelled") status = reply;
        }
      } catch (error) {
        // A receiver may still be recording its terminal state. Retry only
        // the same acknowledgement, never the original business request.
        const earlyAck = (action === "result_ack" || action === "channel_ack") &&
          error instanceof ServiceError && error.statusCode === 409;
        if (!earlyAck && error instanceof ServiceError && [400, 403, 404, 409, 413].includes(error.statusCode)) status = "rejected";
      }
      if (this.sql.isOpen) {
        // A missing pairing is not a terminal receipt. Recheck after transport
        // yields, including on retries after a daemon restart.
        if (this.revoked(workspace, peer)) status = "rejected";
        else if (!this.paired(workspace, peer)) status = "unknown";
        this.sql
          .prepare(
            `UPDATE mail_outbox SET state=CASE WHEN state='delivered' THEN state ELSE ? END,
          attempts=attempts+1, retry=?+min(60000,500 << min(7,attempts))
          WHERE workspace=? AND peer=? AND action=? AND id=?`,
          )
          .run(status === "cancelled" ? "rejected" : status, this.now(), ...key);
        if ((action === "bot_note" || action === "bot_reply") && ["delivered","cancelled","rejected"].includes(status)) {
          this.sql.prepare(`UPDATE bot_receipts SET status=CASE WHEN deadline<=? THEN 'timeout' ELSE ? END
            WHERE kind='internal' AND request=? AND substr(target,1,instr(target,'~')-1)=? AND status='pending' AND notify!=-2`)
            .run(this.now(),status,id,peer);
        }
        if (action === "bot_reply" && status === "delivered")
          this.sql
            .prepare(
              `UPDATE workspace_reply_log SET status='delivered'
          WHERE origin=task AND task IN (SELECT task_id FROM workspace_incoming WHERE host_id=? AND id=?)`,
            )
            .run(peer, id);
      }
      return status === "unknown" || status === "queued" ? "pending" : status;
    })().finally(() => this.sending.delete(serialized));
    this.sending.set(serialized, task);
    return task;
  }
  disposition(peer: string, thread: string, target: string, id: string) {
    const key = streamKey(this.hosts.connectorDirectory().workspace, "in", { peer, scope: "room:" + thread, target });
    const row = this.sql
      .prepare("SELECT decision FROM mail_entry WHERE stream=? AND id=? AND processing!='waiting'")
      .get(key, id);
    if (!row?.decision) return;
    const choice = decision.parse(JSON.parse(String(row.decision)));
    if (choice.action !== "act")
      return { pending: false, failed: false, replies: choice.action === "ask" ? [choice.summary] : [] };
  }
  acknowledgeRoom(peer: string, raw: unknown) {
    const { thread, target, id } = z
      .object({ thread: uuid, target: WorkspaceItemIdSchema, id: uuid })
      .strict()
      .parse(raw);
    const key = streamKey(this.hosts.connectorDirectory().workspace, "in", { peer, scope: "room:" + thread, target });
    return !!this.sql
      .prepare(
        "UPDATE mail_entry SET result='confirmed' WHERE stream=? AND id=? AND processing IN ('COMPLETED','withdraw','merged','started')",
      )
      .run(key, id).changes;
  }
  confirmRoom(thread: string, member: string, id: string) {
    const remote = parseWorkspaceItemId(member)!;
    const key = streamKey(this.hosts.connectorDirectory().workspace, "out", {
      peer: remote.hostId,
      scope: "room:" + thread,
      target: remote.id,
    });
    this.sql
      .prepare("UPDATE mail_entry SET processing='COMPLETED',result='confirmed' WHERE stream=? AND id=?")
      .run(key, id);
    this.commitAck(remote.hostId, "channel_ack", key + id, { thread, target: remote.id, id });
  }
  mark(peer: string, id: string, direction: "in" | "out", processing: string, result: string) {
    this.sql
      .prepare(
        `UPDATE mail_entry SET processing=?,result=? WHERE id=? AND stream IN
      (SELECT key FROM mail_stream WHERE workspace=? AND peer=? AND direction=?)`,
      )
      .run(processing, result, id, this.hosts.connectorDirectory().workspace, peer, direction);
  }
  notifyPending(notify: (thread: string, owner: string, text: string) => void) {
    const workspace = this.hosts.connectorDirectory().workspace;
    const rows = this.sql
      .prepare(
        `SELECT n.*,s.scope,s.target,s.peer,s.received,s.bound,s.direction FROM mail_notice n
      JOIN mail_stream s ON s.key=n.stream WHERE s.workspace=? AND n.handled=0 ORDER BY n.id LIMIT 32`,
      )
      .all(workspace);
    for (const row of rows)
      this.db.transaction(() => {
        const latest = this.sql
          .prepare(
            "SELECT id,body FROM mail_entry WHERE stream=? AND json_extract(body,'$.request')=1 ORDER BY position DESC LIMIT 1",
          )
          .get(row.stream);
        const thread = String(row.scope).slice(5);
        const owner = latest && JSON.parse(String(latest.body)).author;
        const incoming = row.direction === "in";
        const reply =
          latest &&
          this.sql
            .prepare("SELECT json_extract(state,'$.replyMessageId') AS reply FROM workspace_outgoing WHERE id=?")
            .get(latest.id);
        if (row.kind === "recovered" && !reply?.reply && this.now() - Number(row.created) < 2500) return;
        if (!incoming && latest && owner && !(row.kind === "recovered" && reply?.reply)) {
          const chat = String(row.scope).startsWith("chat:")
            ? this.db.getConversation(thread)
            : this.db.defaultConversation(owner);
          if (chat && chat.agentId === owner && !this.db.getThread(chat.id)?.archivedAt)
            notify(
              chat.id,
              owner,
              JSON.stringify({
                event: "entra.delivery",
                kind: row.kind,
                reason: row.reason,
                peer: row.peer,
                target: row.target,
                request: latest.id,
                confirmed: row.received,
                through: row.bound,
              }),
            );
        }
        this.sql.prepare("UPDATE mail_notice SET handled=1 WHERE id=?").run(row.id);
      });
  }
  outbox() {
    return this.sql
      .prepare(
        "SELECT peer,id,action,state,attempts,retry FROM mail_outbox WHERE workspace=? ORDER BY rowid DESC LIMIT 500",
      )
      .all(this.hosts.connectorDirectory().workspace);
  }
  notices() {
    return this.sql
      .prepare(
        `SELECT n.id,n.kind,n.reason,n.created,s.target,s.peer,s.scope FROM mail_notice n
      JOIN mail_stream s ON n.stream=s.key WHERE workspace=? ORDER BY n.id DESC LIMIT 100`,
      )
      .all(this.hosts.connectorDirectory().workspace);
  }
  retry(key: string) {
    const s = this.stream(key);
    if (!s) throw new ServiceError(404, "Unknown stream");
    const input = this.sql.prepare("SELECT direction FROM mail_stream WHERE key=?").get(key)?.direction === "in";
    this.check(s, input);
    this.sql.prepare("UPDATE mail_stream SET reason=NULL,tries=0,retry=0 WHERE key=?").run(key);
    this.schedule(key, input);
  }
  status() {
    const dir = this.hosts.connectorDirectory();
    return this.sql
      .prepare(
        `SELECT x.task,x.run,x.operation,x.verification,s.key,s.direction,s.scope,s.target,s.peer,s.bound,s.received,s.reviewed,s.reason,s.retry,
      e.id,e.position,e.processing,e.result,json_array_length(e.refs) attachments,
      json_array_length(e.body,'$.files') required FROM mail_stream s JOIN mail_entry e ON s.key=e.stream
      LEFT JOIN mail_execution x ON x.stream=e.stream AND x.request=e.id WHERE s.workspace=? ORDER BY e.rowid DESC LIMIT 500`,
      )
      .all(dir.workspace);
  }
}
