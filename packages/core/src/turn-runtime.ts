import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ExecutionEventSchema,
  ExecutionRunSchema,
  TurnSchema,
  TurnInputSchema,
  type Turn,
  type ExecutionRun,
} from "@entra/contracts";
import { transition } from "./turn.js";

export type ThreadScope = {
  agentId: string;
  conversationId: string;
  generation: number;
  scopeId: string;
};
export type Wake = ThreadScope & {
  source: Turn["source"];
  sourceId: string;
  eventId: string;
  body: string;
  priority?: Turn["priority"];
};
export type Attempt = { scope: ThreadScope; run: ExecutionRun; owner: string };
type Action = Parameters<typeof transition>[1];
type Decision = Exclude<Action["type"], "start" | "withdraw">;

// Nested operations join the caller's transaction. All callbacks here are
// synchronous. Provider I/O always happens outside the write transaction.
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export class TurnScheduler {
  constructor(
    readonly db: DatabaseSync,
    private readonly authorize: (scope: ThreadScope) => boolean,
  ) {
    if (
      db.prepare("pragma user_version").get()?.user_version !== 40 ||
      !db.prepare("pragma foreign_keys").get()?.foreign_keys
    )
      throw Error("Requires isolated execution schema");
  }
  check(s: ThreadScope) {
    if (
      !this.authorize(s) ||
      !this.db
        .prepare(
          `SELECT 1 FROM conversations c LEFT JOIN conversation_threads th ON th.id=c.id
 WHERE c.id=? AND c.agent_id=? AND th.archived_at IS NULL`,
        )
        .get(s.conversationId, s.agentId)
    )
      throw Error("Unavailable thread");
  }
  private read(id: string, s: ThreadScope) {
    this.check(s);
    const turn = TurnSchema.parse(
      this.db
        .prepare(
          `SELECT t.id,t.conversation_id conversationId,t.agent_id agentId,source,state,priority,
 attempt_count attemptCount,max_attempts maxAttempts,lease_owner leaseOwner,lease_expires_at leaseExpiresAt,
 created_at createdAt,finished_at finishedAt FROM turns t JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
 WHERE t.id=? AND t.legacy_id IS NULL AND t.agent_id=? AND t.conversation_id=? AND i.scope_id=? AND i.generation=?`,
        )
        .get(id, s.agentId, s.conversationId, s.scopeId, s.generation),
    );
    const runs = this.db
      .prepare(
        `SELECT id,turn_id turnId,attempt,provider_id providerId,session_id sessionId,state,started_at startedAt,
 finished_at finishedAt,end_reason endReason FROM runs WHERE turn_id=? ORDER BY attempt`,
      )
      .all(id)
      .map((r) => ExecutionRunSchema.parse(r));
    return { turn, runs };
  }
  private event(turn: Turn, run?: ExecutionRun) {
    const data = ExecutionEventSchema.parse({
      type: "execution.changed",
      turn,
      run,
    });
    this.db
      .prepare(
        "INSERT INTO execution_events(turn_id,run_id,payload) VALUES(?,?,?)",
      )
      .run(turn.id, run?.id ?? null, JSON.stringify(data));
  }
  private existing(w: Wake) {
    this.check(w);
    const old = this.db
      .prepare(
        `SELECT i.turn_id,i.source_kind,i.source_id,i.scope_id,p.body FROM turn_inputs i
 LEFT JOIN turn_payloads p USING(turn_id,ordinal) WHERE i.agent_id=? AND i.conversation_id=? AND i.generation=? AND i.event_id=?`,
      )
      .get(w.agentId, w.conversationId, w.generation, w.eventId);
    if (!old) return;
    if (
      old.source_kind !== w.source ||
      old.source_id !== w.sourceId ||
      old.scope_id !== w.scopeId ||
      old.body !== w.body
    )
      throw Error("Conflicting delivery");
    return String(old.turn_id);
  }
  private add(id: string, w: Wake, ordinal: number) {
    TurnInputSchema.parse({
      turnId: id,
      sourceKind: w.source,
      sourceId: w.sourceId,
      eventId: w.eventId,
      generation: w.generation,
      scopeId: w.scopeId,
      ordinal,
    });
    this.db
      .prepare(
        "INSERT INTO turn_inputs(turn_id,conversation_id,agent_id,generation,event_id,source_kind,source_id,ordinal,scope_id) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        w.conversationId,
        w.agentId,
        w.generation,
        w.eventId,
        w.source,
        w.sourceId,
        ordinal,
        w.scopeId,
      );
    this.db
      .prepare("INSERT INTO turn_payloads VALUES(?,?,?)")
      .run(id, ordinal, w.body);
  }
  enqueue(w: Wake): string {
    return atomic(this.db, () => {
      const old = this.existing(w);
      if (old) return old;
      if (
        w.source === "automation" &&
        !this.db
          .prepare(
            "SELECT 1 FROM routines WHERE id=? AND agent_id=? AND enabled=1",
          )
          .get(w.sourceId, w.agentId)
      )
        throw Error("Unavailable rule");
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO turns(id,conversation_id,agent_id,source,state,priority,attempt_count,max_attempts,created_at)
 VALUES(?,?,?,?,'QUEUED',?,0,3,?)`,
        )
        .run(
          id,
          w.conversationId,
          w.agentId,
          w.source,
          w.priority ?? "medium",
          now,
        );
      this.add(id, w, 0);
      if (w.source === "automation")
        this.db
          .prepare("INSERT INTO automation_runs VALUES(?,?,?)")
          .run(w.sourceId, w.eventId, id);
      this.event(this.read(id, w).turn);
      return id;
    });
  }
  private apply(state: ReturnType<TurnScheduler["read"]>, action: Action) {
    const next = transition(state, action);
    const t = next.turn;
    this.db
      .prepare(
        "UPDATE turns SET state=?,attempt_count=?,lease_owner=?,lease_expires_at=?,finished_at=? WHERE id=?",
      )
      .run(
        t.state,
        t.attemptCount,
        t.leaseOwner ?? null,
        t.leaseExpiresAt ?? null,
        t.finishedAt ?? null,
        t.id,
      );
    const r = next.runs.at(-1);
    if (r) {
      if (action.type === "start")
        this.db
          .prepare(
            "INSERT INTO runs(id,turn_id,attempt,provider_id,session_id,state,started_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(
            r.id,
            t.id,
            r.attempt,
            r.providerId,
            r.sessionId ?? null,
            r.state,
            r.startedAt,
          );
      else
        this.db
          .prepare(
            "UPDATE runs SET state=?,finished_at=?,end_reason=? WHERE id=?",
          )
          .run(r.state, r.finishedAt ?? null, r.endReason ?? null, r.id);
    }
    this.event(t, r);
    return next;
  }
  claim(
    s: ThreadScope,
    owner: string,
    providerId: string,
    sessionId?: string,
  ): Attempt | undefined {
    return atomic(this.db, () => {
      this.check(s);
      if (
        sessionId &&
        !this.db
          .prepare(
            "SELECT 1 FROM agent_sessions WHERE id=? AND agent_id=? AND provider_id=?",
          )
          .get(sessionId, s.agentId, providerId)
      )
        throw Error("Invalid session");
      const row = this.db
        .prepare(
          `SELECT t.id FROM turns t JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
 WHERE t.conversation_id=? AND t.agent_id=? AND i.scope_id=? AND i.generation=? AND t.legacy_id IS NULL AND t.state IN ('QUEUED','RETRYING')
 AND NOT EXISTS(SELECT 1 FROM turns busy WHERE busy.conversation_id=t.conversation_id AND busy.state IN ('RUNNING','WAITING'))
 ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,t.rowid LIMIT 1`,
        )
        .get(s.conversationId, s.agentId, s.scopeId, s.generation);
      if (!row) return;
      const original = this.db
        .prepare(
          "SELECT provider_id FROM parent_requests p JOIN runs r ON r.id=p.run_id WHERE resumed=?",
        )
        .get(row.id);
      if (original && original.provider_id !== providerId)
        throw Error("Resume requires original provider");
      const next = this.apply(this.read(String(row.id), s), {
        type: "start",
        owner,
        providerId,
        sessionId,
        runId: randomUUID(),
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      });
      return { scope: s, owner, run: next.runs.at(-1)! };
    });
  }
  current(a: Attempt) {
    const state = this.read(a.run.turnId, a.scope);
    if (state.turn.leaseOwner !== a.owner || state.runs.at(-1)?.id !== a.run.id)
      throw Error("Inactive attempt");
    return state;
  }
  inputs(a: Attempt) {
    this.current(a);
    return this.db
      .prepare(
        "SELECT i.event_id eventId,i.source_kind source,i.source_id sourceId,p.body FROM turn_inputs i JOIN turn_payloads p USING(turn_id,ordinal) WHERE turn_id=? ORDER BY ordinal",
      )
      .all(a.run.turnId);
  }
  append(a: Attempt, w: Wake) {
    atomic(this.db, () => {
      const { turn } = this.current(a);
      if (
        turn.state !== "RUNNING" ||
        w.source === "automation" ||
        w.agentId !== turn.agentId ||
        w.conversationId !== turn.conversationId ||
        w.generation !== a.scope.generation ||
        w.scopeId !== a.scope.scopeId
      )
        throw Error("Invalid steer");
      const old = this.existing(w);
      if (old && old !== turn.id) throw Error("Already queued");
      if (!old) this.add(turn.id, w, this.inputs(a).length);
    });
  }
  attachDependency(
    s: ThreadScope,
    id: string,
    messageId: string,
    body: string,
  ) {
    atomic(this.db, () => {
      if (this.read(id, s).turn.state !== "QUEUED")
        throw Error("Consumer already started");
      const w: Wake = {
        ...s,
        eventId: "dependency:" + id + ":" + messageId,
        source: "workspace",
        sourceId: messageId,
        body,
      };
      if (!this.existing(w))
        this.add(
          id,
          w,
          Number(
            this.db
              .prepare("SELECT count(*) n FROM turn_inputs WHERE turn_id=?")
              .get(id)?.n,
          ),
        );
    });
  }
  cancelWork(s: ThreadScope, id: string) {
    atomic(this.db, () => {
      const current = this.read(id, s);
      if (current.turn.state === "QUEUED")
        this.apply(current, { type: "withdraw" });
      else if (current.turn.state === "RETRYING") {
        // The previous failed Run is immutable. Only cancel its pending retry.
        this.db
          .prepare(
            "UPDATE turns SET state='CANCELLED',finished_at=? WHERE id=?",
          )
          .run(new Date().toISOString(), id);
        this.event(this.read(id, s).turn, current.runs.at(-1));
      } else if (["RUNNING", "WAITING"].includes(current.turn.state))
        this.apply(current, { type: "stop", runId: current.runs.at(-1)!.id });
    });
  }
  withdraw(s: ThreadScope, id: string) {
    return atomic(this.db, () =>
      this.apply(this.read(id, s), { type: "withdraw" }),
    );
  }
  finish(a: Attempt, type: Decision) {
    return atomic(this.db, () =>
      this.apply(this.current(a), { type, runId: a.run.id }),
    );
  }
  resumeApproval(
    scope: ThreadScope,
    turnId: string,
    runId: string,
    owner: string,
  ): Attempt {
    return atomic(this.db, () => {
      const state = this.read(turnId, scope);
      if (state.turn.state !== "WAITING" || state.runs.at(-1)?.id !== runId)
        throw Error("Stale approval");
      state.turn.leaseOwner = owner;
      state.turn.leaseExpiresAt = new Date(Date.now() + 300000).toISOString();
      const next = this.apply(state, { type: "approve", runId });
      return { scope, owner, run: next.runs.at(-1)! };
    });
  }
  runningAttempt(scope: ThreadScope): Attempt | null | false {
    this.check(scope);
    const rows = this.db
      .prepare(
        `SELECT t.id FROM turns t JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
      WHERE t.conversation_id=? AND t.agent_id=? AND i.scope_id=? AND i.generation=? AND t.legacy_id IS NULL AND t.state='RUNNING'`,
      )
      .all(
        scope.conversationId,
        scope.agentId,
        scope.scopeId,
        scope.generation,
      );
    if (!rows.length) return null;
    if (rows.length !== 1) return false;
    const { turn, runs } = this.read(String(rows[0].id), scope);
    const run = runs.at(-1);
    if (!run || !turn.leaseOwner || run.state !== "RUNNING") return false;
    return { scope, owner: turn.leaseOwner, run };
  }
  reconcileRunning(
    scope: ThreadScope,
    evidence?: (runId: string) => {
      health: "dead" | "alive" | "unknown";
      safeToRetry: boolean;
    },
  ) {
    const attempt = this.runningAttempt(scope);
    if (attempt === null) return true;
    if (!attempt || !evidence) return false;
    const { health, safeToRetry } = evidence(attempt.run.id);
    return this.recover(attempt, health, safeToRetry === true);
  }
  recover(
    a: Attempt,
    health: "dead" | "alive" | "unknown",
    safeToRetry = false,
  ) {
    return atomic(this.db, () => {
      const { turn } = this.current(a);
      if (
        !safeToRetry ||
        health !== "dead" ||
        turn.state !== "RUNNING" ||
        !turn.leaseExpiresAt ||
        Date.parse(turn.leaseExpiresAt) > Date.now()
      )
        return false;
      this.finish(a, "retry");
      return true;
    });
  }
  async execute(
    s: ThreadScope,
    owner: string,
    provider: string,
    runner: (
      ctx: Attempt & { inputs: ReturnType<TurnScheduler["inputs"]> },
    ) => Promise<Decision>,
  ) {
    const attempt = this.claim(s, owner, provider);
    if (!attempt) return;
    // A transport exception has unknown side effects. Leave ownership intact
    // until reconciliation confirms that replay is safe.
    const result = await runner({ ...attempt, inputs: this.inputs(attempt) });
    return this.finish(attempt, result);
  }
}
