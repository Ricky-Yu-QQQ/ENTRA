import { setTimeout as delay } from "node:timers/promises";
import {
  maxChatAttachmentBytes,
  maxChatAttachments,
  maxChatAttachmentTotalBytes,
  ReplyPartQuoteSchema,
  type ArtifactRef,
} from "@entra/contracts";
import type { RunArtifacts } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "../workspace-hosts.js";

const uuid = z.string().uuid();
const base = z.object({ id: uuid, sub: uuid, at: z.string().datetime() });
const entry = z.discriminatedUnion("kind", [
  base.extend({
    kind: z.literal("request"),
    origin: z.string().min(1).max(128),
    scope: z.enum(["direct", "assistant", "group", "handoff"]),
    text: z.string().max(65536),
    until: z.number().optional(),
    quote: uuid.optional(),
    part: ReplyPartQuoteSchema.optional(),
  }),
  base.extend({
    kind: z.literal("reply"),
    replyId: uuid,
    text: z.string().max(16000),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    tool: z.enum(["entra_reply", "entra_reply_files", "entra_reply_text_file"]),
  }),
  base.extend({ kind: z.literal("read") }),
  base.extend({ kind: z.literal("progress"), update: uuid, text: z.string().max(500) }),
  base.extend({ kind: z.literal("closed") }),
  base.extend({ kind: z.literal("delivered") }),
]);
export type Entry = z.infer<typeof entry>;
export type Answer = Extract<Entry, { kind: "reply" }>;
const seq = z.number().int().nonnegative().safe();
const query = z.object({ kind: z.enum(["dot-next", "dot-pull"]), owner: z.string(), seq });
const packet = z.object({
  seq,
  event: entry,
  files: z
    .array(
      z.object({
        id: uuid,
        name: z
          .string()
          .min(1)
          .max(512)
          .regex(/^[^\x00-\x1f/\\]+$/u),
        mimeType: z
          .string()
          .max(256)
          .regex(/^[^\r\n]+$/),
        bytes: z.string().max(Math.ceil(maxChatAttachmentBytes / 3) * 4),
      }),
    )
    .max(maxChatAttachments),
});
type Saved = { event: Entry; refs: ArtifactRef[]; ids: string[] };

// Only the encrypted connector response ever carries content. A hint in the
// opposite direction lets the origin wait for a durable copy before the webhook.
export class DotReplica {
  private readonly pulls = new Map<string, Promise<number>>();
  constructor(
    private hosts: WorkspaceHosts,
    private db: EntraDatabase,
    private files: RunArtifacts,
    private owner: string,
    private active: () => boolean,
    private apply: (event: Entry, files: ArtifactRef[], save: () => void) => void,
  ) {
    db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS dot_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, kind TEXT,
        id TEXT, data TEXT, UNIQUE(owner,kind,id));
      CREATE INDEX IF NOT EXISTS dot_log_order ON dot_log(owner,seq);
      CREATE TABLE IF NOT EXISTS dot_ack (owner TEXT, peer TEXT, seq INTEGER, PRIMARY KEY(owner,peer));
      CREATE TABLE IF NOT EXISTS dot_cursor (owner TEXT, peer TEXT, seq INTEGER, PRIMARY KEY(owner,peer));
    `);
  }

  get(id: string, kind: Entry["kind"]): Saved | undefined {
    const row = this.db.sqlite.prepare("SELECT data FROM dot_log WHERE owner=? AND kind=? AND id=?").get(this.owner, kind, id);
    return row && JSON.parse(String(row.data));
  }

  save(event: Entry, refs: ArtifactRef[] = [], ids = refs.map((f) => f.id)) {
    this.db.sqlite
      .prepare("INSERT OR IGNORE INTO dot_log(owner,kind,id,data) VALUES (?,?,?,?)")
      .run(this.owner, event.kind, event.kind === "progress" ? event.update : event.id, JSON.stringify({ event, refs, ids }));
  }

  private confirm(peer: string, seq: number) {
    this.db.sqlite
      .prepare(
        `INSERT INTO dot_ack VALUES (?,?,?) ON CONFLICT(owner,peer)
      DO UPDATE SET seq=excluded.seq WHERE excluded.seq > dot_ack.seq`,
      )
      .run(this.owner, peer, seq);
  }

  copied(id: string, kind: "reply" | "request", peer?: string) {
    return !!this.db.sqlite
      .prepare(
        `SELECT 1 FROM dot_log l JOIN dot_ack a ON a.owner=l.owner AND a.seq>=l.seq
      WHERE l.owner=? AND l.kind=? AND l.id=? AND (? IS NULL OR a.peer=?) LIMIT 1`,
      )
      .get(this.owner, kind, id, peer ?? null, peer ?? null);
  }

  exchange(peer: string, input: unknown) {
    const q = query.parse(input);
    if (!this.active() || q.owner !== this.owner) return null;
    if (q.kind === "dot-pull") return this.pull(peer, q.seq);
    if (q.seq) this.confirm(peer, q.seq);
    const row = this.db.sqlite
      .prepare(
        "SELECT seq,data FROM dot_log WHERE owner=? AND seq>? AND NOT EXISTS (SELECT 1 FROM dot_activity a WHERE a.id=dot_log.id AND a.scope='assistant') ORDER BY seq LIMIT 1",
      )
      .get(this.owner, q.seq);
    if (!row) return null;
    const { event, refs, ids }: Saved = JSON.parse(String(row.data));
    return {
      seq: row.seq,
      event,
      files: refs.map(({ id, name, mimeType }, i) => ({
        id: ids[i],
        name,
        mimeType,
        bytes: this.files.read(id).content.toString("base64"),
      })),
    };
  }

  private async pull(peer: string, target = 0): Promise<number> {
    const existing = this.pulls.get(peer);
    if (existing) {
      const last = await existing;
      if (last >= target || !this.active()) return last;
    }
    const running = this.pulls.get(peer);
    if (running) return running;
    const run = this.receive(peer, target);
    this.pulls.set(peer, run);
    try {
      return await run;
    } finally {
      this.pulls.delete(peer);
    }
  }

  private async receive(peer: string, target: number) {
    let after = Number(
      this.db.sqlite.prepare("SELECT seq FROM dot_cursor WHERE owner=? AND peer=?").get(this.owner, peer)?.seq ?? 0,
    );
    for (let n = 0; n < 64 && this.active(); n++) {
      const raw = await this.hosts.connectorCall(peer, { kind: "dot-next", owner: this.owner, seq: after });
      if (!raw || !this.active()) break;
      const { seq, event, files } = packet.parse(raw);
      if (seq <= after) throw Error("Invalid Dot cursor");
      // Older peers may still advertise private Bot requests. Skip before importing any bytes.
      const request = event.kind === "request" ? event : this.get(event.id, "request")?.event;
      if (
        request?.kind === "request" &&
        request.scope !== "assistant" &&
        !this.get(event.kind === "progress" ? event.update : event.id, event.kind)
      ) {
        let total = 0;
        const buffers = files.map((file) => {
          const content = Buffer.from(file.bytes, "base64");
          total += content.length;
          if (
            content.length > maxChatAttachmentBytes ||
            total > maxChatAttachmentTotalBytes ||
            content.toString("base64") !== file.bytes
          )
            throw Error("Invalid Dot attachment");
          return content;
        });
        const refs = files.map((f, i) =>
          this.files.importArtifact(f.name, "file", buffers[i], f.mimeType, maxChatAttachmentBytes),
        );
        this.apply(event, refs, () =>
          this.save(
            event,
            refs,
            files.map((f) => f.id),
          ),
        );
      }
      this.db.sqlite.prepare("INSERT OR REPLACE INTO dot_cursor VALUES (?,?,?)").run(this.owner, peer, seq);
      after = seq;
      if (target && after >= target) break;
    }
    return after;
  }

  tick() {
    if (!this.active()) return;
    for (const peer of this.hosts.connectorDirectory().peers) {
      if (peer.online) void this.pull(peer.id).catch(() => {}); // Resume at the last durable cursor.
    }
  }

  async flush() {
    if (!this.active()) return;
    const peers = this.hosts.connectorDirectory().peers.filter((p) => p.online);
    if (!peers.length) return;
    const seq = Number(this.db.sqlite.prepare("SELECT MAX(seq) AS n FROM dot_log WHERE owner=?").get(this.owner)?.n);
    const copies = peers.map(async (peer) => {
      const ack = await this.hosts.connectorCall(peer.id, { kind: "dot-pull", owner: this.owner, seq });
      if (typeof ack !== "number" || ack < seq) throw Error("Dot replica unavailable");
      if (this.active()) this.confirm(peer.id, seq);
    });
    await Promise.race([Promise.any(copies).catch(() => {}), delay(3000, undefined, { ref: false })]);
  }
}
