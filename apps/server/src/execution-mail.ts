import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  atomic,
  TurnScheduler,
  type Attempt,
  type ThreadScope,
} from "@entra/core";
import { executionInputs, parseAgentSend } from "@entra/contracts";

export type Packet = ReturnType<typeof parseAgentSend> & {
  requestId: string;
  from: string;
};
type Policy = {
  identity: (s: ThreadScope) => string;
  capabilities: (peer: string) => unknown;
  allow: (
    s: ThreadScope,
    direction: "in" | "out",
    from: string,
    target: Packet["target"],
    files: string[],
  ) => boolean;
  // Authenticated directory supplies a dedicated private peer context.
  incoming: (from: string, to: string) => ThreadScope;
  transport: (packet: Packet) => Promise<"accepted" | "rejected" | "unknown">;
};
const key = (s: ThreadScope) =>
  JSON.stringify({
    agentId: s.agentId,
    conversationId: s.conversationId,
    generation: s.generation,
    scopeId: s.scopeId,
  });
export class ExecutionMail {
  private queue: TurnScheduler;
  constructor(
    readonly db: DatabaseSync,
    private policy: Policy,
  ) {
    this.queue = new TurnScheduler(db, () => true);
  }
  private authorize(s: ThreadScope, d: "in" | "out", packet: Packet) {
    this.queue.check(s);
    const { from, target, artifactIds } = packet;
    if (
      this.policy.identity(s) !== (d === "in" ? target.id : from) ||
      !this.policy.allow(s, d, from, target, artifactIds ?? [])
    )
      throw Error("Unauthorized route or files");
  }
  private original(id: string, scope: ThreadScope) {
    const row = this.db
      .prepare(
        "SELECT packet FROM peer_in WHERE id=? AND scope=? AND turn IS NOT NULL",
      )
      .get(id, key(scope));
    if (!row) throw Error("Original request unavailable");
    const p: Packet = JSON.parse(String(row.packet));
    this.authorize(scope, "in", p);
    return p;
  }
  async send(a: Attempt, raw: unknown) {
    const parsed = executionInputs.send_to_agent
      .pick({ target: true })
      .strip()
      .parse(raw);
    const args = parseAgentSend(
      this.policy.capabilities(parsed.target.id),
      raw,
    );
    const packet = {
      ...args,
      requestId: args.requestId ?? randomUUID(),
      from: this.policy.identity(a.scope),
    };
    const id = packet.requestId;
    atomic(this.db, () => {
      this.queue.current(a);
      this.authorize(a.scope, "out", packet);
      if (
        packet.replyTo &&
        (packet.target.type !== "agent" ||
          this.original(packet.replyTo, a.scope).from !== packet.target.id)
      )
        throw Error("Reply target mismatch");
      const encoded = JSON.stringify(packet);
      const saved = this.db
        .prepare("SELECT * FROM peer_out WHERE id=?")
        .get(id);
      if (saved && (saved.packet !== encoded || saved.scope !== key(a.scope)))
        throw Error("Conflicting message");
      this.db
        .prepare("INSERT OR IGNORE INTO peer_out VALUES(?,?,?,?, 'unknown')")
        .run(id, key(a.scope), encoded, a.run.id);
    });
    return this.retry(id);
  }
  async retry(requestId: string) {
    const row = this.db
      .prepare("SELECT * FROM peer_out WHERE id=?")
      .get(requestId);
    if (!row) throw Error("Unknown outbound mail");
    const packet: Packet = JSON.parse(String(row.packet));
    const scope = JSON.parse(String(row.scope));
    this.authorize(scope, "out", packet);
    if (packet.replyTo) this.original(packet.replyTo, scope);
    const { from, ...args } = packet;
    parseAgentSend(this.policy.capabilities(packet.target.id), args);
    if (row.status === "unknown") {
      let status;
      try {
        status = await this.policy.transport(packet);
      } catch {
        status = "unknown";
      }
      if (status === "accepted" || status === "rejected")
        this.db
          .prepare(
            "UPDATE peer_out SET status=? WHERE id=? AND status='unknown'",
          )
          .run(status, requestId);
      // Keep the transport receipt for deduplication even if access expired in flight.
      this.authorize(scope, "out", packet);
      if (packet.replyTo) this.original(packet.replyTo, scope);
    }
    return {
      requestId,
      status: String(
        this.db.prepare("SELECT status FROM peer_out WHERE id=?").get(requestId)
          ?.status,
      ),
    };
  }
  receive(authenticated: string, wire: Packet) {
    const { from, ...raw } = wire;
    if (from !== authenticated || !raw.requestId)
      throw Error("Sender mismatch");
    const packet = {
      ...parseAgentSend(this.policy.capabilities(from), raw),
      requestId: raw.requestId,
      from,
    };
    if (packet.target.type !== "agent")
      throw Error("Use authorized channel transport");
    return atomic(this.db, () => {
      let s: ThreadScope;
      if (packet.replyTo) {
        const out = this.db
          .prepare("SELECT * FROM peer_out WHERE id=? AND status!='rejected'")
          .get(packet.replyTo);
        if (!out) throw Error("Unknown reply");
        const original: Packet = JSON.parse(String(out.packet));
        if (
          original.target.type !== "agent" ||
          original.target.id !== from ||
          original.from !== packet.target.id
        )
          throw Error("Wrong reply sender");
        s = JSON.parse(String(out.scope));
        this.authorize(s, "out", original);
      } else s = this.policy.incoming(from, packet.target.id);
      this.authorize(s, "in", packet);
      const encoded = JSON.stringify(packet);
      const old = this.db
        .prepare("SELECT * FROM peer_in WHERE id=?")
        .get(packet.requestId);
      if (old) {
        if (old.packet !== encoded || old.scope !== key(s))
          throw Error("Conflicting replay");
        return "accepted" as const;
      }
      const turn = packet.priority
        ? this.queue.enqueue({
            ...s,
            source: "peer",
            sourceId: packet.requestId,
            eventId: "peer:" + packet.requestId,
            body: packet.message,
          })
        : null;
      this.db
        .prepare("INSERT INTO peer_in VALUES(?,?,?,?)")
        .run(packet.requestId, key(s), encoded, turn);
      return "accepted" as const;
    });
  }
  verify(a: Attempt, id: string) {
    const { from, requestId } = this.original(id, a.scope);
    return { from, requestId };
  }
  inbox(a: Attempt) {
    this.queue.current(a);
    this.db
      .prepare("UPDATE peer_in SET turn=? WHERE turn IS NULL AND scope=?")
      .run(a.run.turnId, key(a.scope));
    return this.db
      .prepare("SELECT id FROM peer_in WHERE turn=? AND scope=? ORDER BY rowid")
      .all(a.run.turnId, key(a.scope))
      .map((r) => this.original(String(r.id), a.scope));
  }
}
