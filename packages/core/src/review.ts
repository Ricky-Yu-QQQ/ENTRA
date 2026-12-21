import { randomUUID } from "node:crypto";
import {
  BusinessTaskSchema,
  checkField,
  executionInputs,
} from "@entra/contracts";
import {
  atomic,
  TurnScheduler,
  type Attempt,
  type ThreadScope,
} from "./turn-runtime.js";
type Ref = { taskId: string; revision: number; messageId: string };

// Only the delivery adapter supplies this verifier. Model output is never proof.
export class WorkReview {
  private readonly db;
  constructor(
    private readonly queue: TurnScheduler,
    private readonly verify: (
      id: string,
      receipt: string,
      outcome: "accepted" | "not_sent",
    ) => boolean,
  ) {
    this.db = queue.db;
  }
  private active(a: Attempt) {
    const { turn } = this.queue.current(a);
    if (turn.state !== "RUNNING") throw Error("Inactive reviewer");
    return turn;
  }
  status(a: Attempt, id: string) {
    const t = this.active(a);
    const row = this.db
      .prepare(
        `SELECT b.id,owner_agent_id ownerAgentId,origin_conversation_id originConversationId,
 workspace_id workspaceId,title,description,revision,status FROM business_tasks b JOIN work_origins o ON o.task_id=b.id
 WHERE b.id=? AND owner_agent_id=? AND origin_conversation_id=? AND scope_id=? AND generation=?`,
      )
      .get(
        id,
        t.agentId,
        t.conversationId,
        a.scope.scopeId,
        a.scope.generation,
      );
    if (!row) throw Error("Task unavailable");
    return BusinessTaskSchema.parse(row);
  }
  private open(a: Attempt, id: string, revision: number) {
    const job = this.status(a, id);
    if (
      job.revision !== revision ||
      !["IN_PROGRESS", "FOR_REVIEW"].includes(job.status)
    )
      throw Error("Inactive revision");
    return job;
  }
  private dispatch(
    id: string,
    revision: number,
    workspace: ThreadScope,
    body: string,
  ) {
    this.db
      .prepare("INSERT INTO requirements VALUES(?,?,?)")
      .run(id, revision, body);
    const turn = this.queue.enqueue({
      ...workspace,
      source: "workspace",
      sourceId: id,
      eventId: "work:" + id + ":" + revision,
      body,
    });
    this.db
      .prepare("INSERT INTO task_turns VALUES(?,?,'execute',?)")
      .run(id, turn, revision);
  }
  start(
    a: Attempt,
    workspace: ThreadScope,
    key: string,
    title: string,
    description: string,
  ) {
    return atomic(this.db, () => {
      const t = this.active(a);
      if (
        !key ||
        workspace.agentId !== t.agentId ||
        workspace.conversationId === t.conversationId
      )
        throw Error("Invalid workspace");
      checkField("title", title);
      checkField("description", description);
      const prior = this.db
        .prepare(
          "SELECT task_id FROM work_origins WHERE creator=? AND request_key=?",
        )
        .get(t.id, key);
      if (prior) {
        const job = this.status(a, String(prior.task_id));
        if (
          job.workspaceId !== workspace.conversationId ||
          job.title !== title ||
          job.description !== description
        )
          throw Error("Conflicting request");
        return job.id;
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO business_tasks(id,owner_agent_id,origin_conversation_id,workspace_id,revision,status,title,description)
 VALUES(?,?,?,?,1,'IN_PROGRESS',?,?)`,
        )
        .run(
          id,
          t.agentId,
          t.conversationId,
          workspace.conversationId,
          title,
          description,
        );
      this.db
        .prepare("INSERT INTO work_origins VALUES(?,?,?,?,?,?,?)")
        .run(
          id,
          t.id,
          key,
          a.scope.scopeId,
          a.scope.generation,
          workspace.scopeId,
          workspace.generation,
        );
      this.db
        .prepare("INSERT INTO task_turns VALUES(?,?,'create',1)")
        .run(id, t.id);
      this.dispatch(id, 1, workspace, description);
      return id;
    });
  }
  private invalidate(scope: ThreadScope, id: string, revision: number) {
    this.db
      .prepare(
        "UPDATE deliveries SET state='void' WHERE state='ready' AND id IN (SELECT delivery_id FROM delivery_items WHERE task_id=? AND revision=?)",
      )
      .run(id, revision);
    this.db
      .prepare(
        "UPDATE review_inbox SET handled=1 WHERE task_id=? AND revision=?",
      )
      .run(id, revision);
    // A higher-priority user turn can supersede a queued review. Keep
    // a shared batch intact until its last pending result is invalidated.
    const empty = this.db
      .prepare(
        `SELECT t.id FROM review_inbox i JOIN turns t ON t.id=i.review_turn
      WHERE i.task_id=? AND i.revision=? AND t.state='QUEUED' AND NOT EXISTS(
        SELECT 1 FROM review_inbox rest WHERE rest.review_turn=t.id AND rest.handled=0)`,
      )
      .get(id, revision);
    if (empty) this.queue.withdraw(scope, String(empty.id));
  }
  revise(a: Attempt, id: string, revision: number, description: string) {
    return atomic(this.db, () => {
      const job = this.open(a, id, revision);
      checkField("update", description);
      if (description === job.description) return revision;
      this.invalidate(a.scope, id, revision);
      this.stopLinked(a, id, false);
      this.db
        .prepare(
          "UPDATE business_tasks SET description=?,revision=revision+1,status='IN_PROGRESS' WHERE id=?",
        )
        .run(description, id);
      const origin = this.db
        .prepare("SELECT * FROM work_origins WHERE task_id=?")
        .get(id)!;
      this.db
        .prepare("INSERT INTO task_turns VALUES(?,?,'supplement',?)")
        .run(id, a.run.turnId, revision + 1);
      this.dispatch(
        id,
        revision + 1,
        {
          conversationId: job.workspaceId!,
          agentId: job.ownerAgentId,
          scopeId: String(origin.workspace_scope),
          generation: Number(origin.workspace_generation),
        },
        description,
      );
      return revision + 1;
    });
  }
  interrupt(a: Attempt, raw: unknown) {
    const args = executionInputs.wake_parent.parse(raw);
    return atomic(this.db, () => {
      this.queue.check(a.scope);
      const old = this.db
        .prepare(
          `SELECT p.parent_turn,body,i.agent_id,i.conversation_id,i.generation,i.scope_id
      FROM parent_requests p JOIN turn_inputs i ON i.turn_id=p.parent_turn AND i.ordinal=0
      JOIN turn_payloads d USING(turn_id,ordinal) JOIN runs r ON r.id=p.run_id JOIN business_tasks b ON b.id=p.task_id
      WHERE p.run_id=? AND r.turn_id=? AND b.status IN ('WAITING_USER','WAITING_EXTERNAL') AND p.resumed IS NULL`,
        )
        .get(a.run.id, a.run.turnId);
      if (old) {
        this.queue.check({
          agentId: String(old.agent_id),
          conversationId: String(old.conversation_id),
          generation: Number(old.generation),
          scopeId: String(old.scope_id),
        });
        const saved = JSON.parse(String(old.body));
        if (saved.message !== args.message || saved.reason !== args.reason)
          throw Error("Conflicting handoff");
        return String(old.parent_turn);
      }
      const turn = this.active(a);
      const row = this.db
        .prepare(
          `SELECT b.id,b.revision,b.origin_conversation_id,o.scope_id,o.generation
       FROM task_turns l JOIN business_tasks b ON l.task_id=b.id JOIN work_origins o ON o.task_id=b.id
       WHERE l.turn_id=? AND l.role='execute' AND l.revision=b.revision AND b.status='IN_PROGRESS'
       AND b.owner_agent_id=? AND b.workspace_id=? AND o.workspace_scope=? AND o.workspace_generation=?`,
        )
        .get(
          turn.id,
          turn.agentId,
          turn.conversationId,
          a.scope.scopeId,
          a.scope.generation,
        );
      if (!row) throw Error("Inactive workspace");
      const parent = this.queue.enqueue({
        agentId: turn.agentId,
        conversationId: String(row.origin_conversation_id),
        scopeId: String(row.scope_id),
        generation: Number(row.generation),
        source: "resume",
        sourceId: String(row.id),
        eventId: "blocked:" + a.run.id,
        body: JSON.stringify({
          taskId: row.id,
          revision: row.revision,
          runId: a.run.id,
          ...args,
        }),
      });
      this.db
        .prepare(
          "INSERT INTO parent_requests(run_id,task_id,revision,parent_turn,reason) VALUES(?,?,?,?,?)",
        )
        .run(a.run.id, row.id, row.revision, parent, args.reason);
      this.db
        .prepare("UPDATE business_tasks SET status=? WHERE id=?")
        .run(
          args.reason === "needs_decision"
            ? "WAITING_USER"
            : "WAITING_EXTERNAL",
          row.id,
        );
      this.queue.finish(a, "handoff");
      return parent;
    });
  }
  resumeWork(
    a: Attempt,
    id: string,
    revision: number,
    runId: string,
    message: string,
  ) {
    atomic(this.db, () => {
      const job = this.status(a, id);
      checkField("update", message);
      const row = this.db
        .prepare(
          `SELECT o.workspace_scope,o.workspace_generation FROM parent_requests p
        JOIN work_origins o ON o.task_id=p.task_id WHERE p.task_id=? AND revision=? AND run_id=? AND resumed IS NULL`,
        )
        .get(id, revision, runId);
      if (
        !row ||
        job.revision !== revision ||
        !["WAITING_USER", "WAITING_EXTERNAL"].includes(job.status)
      )
        throw Error("Inactive handoff");
      const next = this.queue.enqueue({
        agentId: job.ownerAgentId,
        conversationId: job.workspaceId!,
        scopeId: String(row.workspace_scope),
        generation: Number(row.workspace_generation),
        source: "workspace",
        sourceId: id,
        eventId: "continue:" + runId,
        body: JSON.stringify({ description: job.description, runId, message }),
      });
      this.db
        .prepare("UPDATE parent_requests SET resumed=? WHERE run_id=?")
        .run(next, runId);
      this.db
        .prepare("INSERT INTO task_turns VALUES(?,?,'execute',?)")
        .run(id, next, revision);
      this.db
        .prepare("UPDATE business_tasks SET status='IN_PROGRESS' WHERE id=?")
        .run(id);
    });
  }
  record(a: Attempt, messageId: string, body: string, failed = false) {
    return atomic(this.db, () => {
      const t = this.active(a);
      const link = this.db
        .prepare(
          `SELECT l.task_id,l.revision,b.revision current,b.status FROM task_turns l JOIN business_tasks b ON b.id=l.task_id
 WHERE turn_id=? AND role='execute' AND workspace_id=? AND owner_agent_id=?`,
        )
        .get(t.id, t.conversationId, t.agentId);
      if (!link || !messageId || !body.trim()) throw Error("Missing result");
      this.db
        .prepare("INSERT INTO work_results VALUES(?,?,?,?,?)")
        .run(link.task_id, link.revision, a.run.id, messageId, body);
      if (link.current === link.revision && link.status === "IN_PROGRESS")
        this.db
          .prepare("INSERT INTO review_inbox(task_id,revision) VALUES(?,?)")
          .run(link.task_id, link.revision);
      this.queue.finish(a, failed ? "fail" : "complete");
    });
  }
  wake(s: ThreadScope) {
    return atomic(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT i.task_id,i.revision FROM review_inbox i JOIN business_tasks b ON b.id=i.task_id
 JOIN work_origins o ON o.task_id=b.id WHERE i.review_turn IS NULL AND i.handled=0 AND b.revision=i.revision
 AND b.owner_agent_id=? AND b.origin_conversation_id=? AND o.scope_id=? AND o.generation=? ORDER BY i.rowid`,
        )
        .all(s.agentId, s.conversationId, s.scopeId, s.generation);
      if (!rows.length) return;
      const id = this.queue.enqueue({
        ...s,
        eventId: "review:" + rows[0].task_id + ":" + rows[0].revision,
        sourceId: String(rows[0].task_id),
        source: "resume",
        body: "Review pending results",
        priority: "low",
      });
      for (const r of rows) {
        this.db
          .prepare(
            "UPDATE review_inbox SET review_turn=? WHERE task_id=? AND revision=?",
          )
          .run(id, r.task_id, r.revision);
        this.db
          .prepare("INSERT INTO task_turns VALUES(?,?,'review',?)")
          .run(r.task_id, id, r.revision);
      }
      return id;
    });
  }
  results(a: Attempt) {
    const t = this.active(a);
    return this.db
      .prepare(
        `SELECT r.task_id taskId,r.revision,r.message_id messageId,r.body,r.run_id runId,(SELECT state FROM runs WHERE id=r.run_id) state FROM work_results r JOIN review_inbox i USING(task_id,revision)
 JOIN business_tasks b ON b.id=i.task_id WHERE i.handled=0 AND (review_turn=? OR b.status='FOR_REVIEW')
 AND b.origin_conversation_id=? AND b.owner_agent_id=? AND EXISTS(SELECT 1 FROM work_origins o WHERE o.task_id=b.id AND o.scope_id=? AND o.generation=?) ORDER BY i.rowid`,
      )
      .all(
        t.id,
        t.conversationId,
        t.agentId,
        a.scope.scopeId,
        a.scope.generation,
      )
      .map((row) => ({
        body: String(row.body),
        runId: String(row.runId),
        state: String(row.state),
        taskId: String(row.taskId),
        revision: Number(row.revision),
        messageId: String(row.messageId),
      }));
  }
  end(a: Attempt) {
    this.queue.finish(a, "complete");
  }
  handoff(
    a: Attempt,
    ref: Ref,
    workspace: ThreadScope,
    key: string,
    title: string,
    description: string,
  ) {
    return atomic(this.db, () => {
      this.open(a, ref.taskId, ref.revision);
      const item = this.results(a).find(
        (row) =>
          row.taskId === ref.taskId &&
          row.revision === ref.revision &&
          row.messageId === ref.messageId,
      );
      if (
        !item ||
        item.state !== "COMPLETED" ||
        this.db
          .prepare(
            "SELECT 1 FROM delivery_items i JOIN deliveries d ON d.id=i.delivery_id WHERE task_id=? AND revision=? AND state!='void'",
          )
          .get(ref.taskId, ref.revision)
      )
        throw Error("Unavailable dependency");
      const consumer = this.start(a, workspace, key, title, description);
      if (
        consumer === ref.taskId ||
        this.db
          .prepare("SELECT 1 FROM task_dependencies WHERE task_id=?")
          .get(consumer)
      )
        throw Error("Invalid consumer");
      const turn = this.db
        .prepare(
          "SELECT turn_id FROM task_turns WHERE task_id=? AND role='execute' AND revision=1",
        )
        .get(consumer)!;
      this.queue.attachDependency(
        workspace,
        String(turn.turn_id),
        ref.messageId,
        String(item.body),
      );
      this.db
        .prepare("INSERT INTO task_dependencies VALUES(?,?)")
        .run(consumer, ref.taskId);
      this.db
        .prepare("INSERT INTO internal_receipts VALUES(?,?,?,?)")
        .run(ref.taskId, ref.revision, ref.messageId, consumer);
      this.db
        .prepare("UPDATE business_tasks SET status='COMPLETED' WHERE id=?")
        .run(ref.taskId);
      this.db
        .prepare(
          "UPDATE review_inbox SET handled=1 WHERE task_id=? AND revision=?",
        )
        .run(ref.taskId, ref.revision);
      this.db
        .prepare("INSERT INTO task_turns VALUES(?,?,'deliver',?)")
        .run(ref.taskId, a.run.turnId, ref.revision);
      this.archiveIfSettled(ref.taskId);
      return consumer;
    });
  }
  retryDelivery(id: string, proof: string) {
    atomic(this.db, () => {
      if (
        !this.verify(id, proof, "not_sent") ||
        !this.db
          .prepare(
            "UPDATE deliveries SET state='ready' WHERE id=? AND state='unknown'",
          )
          .run(id).changes
      )
        throw Error("Unverified retry");
    });
  }
  prepare(a: Attempt, refs: Ref[], body: string) {
    return atomic(this.db, () => {
      checkField("userContent", body);
      if (
        !refs.length ||
        new Set(refs.map((r) => r.taskId)).size !== refs.length
      )
        throw Error("Missing or duplicate results");
      const pending = this.results(a);
      const prior = new Set<string>();
      for (const r of refs) {
        this.open(a, r.taskId, r.revision);
        if (
          !pending.some(
            (p) =>
              p.state === "COMPLETED" &&
              p.taskId === r.taskId &&
              p.revision === r.revision &&
              p.messageId === r.messageId,
          )
        )
          throw Error("Unavailable result");
        const found = this.db
          .prepare(
            `SELECT d.id FROM deliveries d JOIN delivery_items i ON d.id=i.delivery_id WHERE i.task_id=? AND i.revision=? AND d.state!='void'`,
          )
          .get(r.taskId, r.revision);
        if (found) prior.add(String(found.id));
      }
      if (prior.size) {
        const [id] = prior;
        const d = this.delivery(a, id);
        if (
          prior.size !== 1 ||
          d.items.length !== refs.length ||
          d.row.body !== body
        )
          throw Error("Delivery conflict");
        return id;
      }
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO deliveries VALUES(?,?,?,'ready',NULL)")
        .run(id, a.scope.conversationId, body);
      for (const ref of refs)
        this.db
          .prepare("INSERT INTO delivery_items VALUES(?,?,?,?)")
          .run(id, ref.taskId, ref.revision, ref.messageId);
      return id;
    });
  }
  private delivery(a: Attempt, id: string) {
    this.active(a);
    const row = this.db
      .prepare("SELECT * FROM deliveries WHERE id=? AND conversation_id=?")
      .get(id, a.scope.conversationId);
    if (!row || row.state === "void") throw Error("Unavailable delivery");
    const items = this.db
      .prepare("SELECT * FROM delivery_items WHERE delivery_id=?")
      .all(id);
    // A receipt may cover a batch whose membership changed while in flight.
    // Only settle still-current items. Never resend the original batch.
    const current = items.filter((item) => {
      const job = this.status(a, String(item.task_id));
      return job.revision === item.revision && job.status !== "CANCELLED";
    });
    if (
      !current.length ||
      (items.length !== current.length &&
        row.state !== "accepted" &&
        row.state !== "closed")
    )
      throw Error("Stale delivery");
    return { row, items: current };
  }
  take(a: Attempt, id: string) {
    return atomic(this.db, () => {
      const { row } = this.delivery(a, id);
      if (row.state !== "ready") return;
      this.db
        .prepare("UPDATE deliveries SET state='unknown' WHERE id=?")
        .run(id);
      return {
        id,
        body: String(row.body),
        conversationId: String(row.conversation_id),
      };
    });
  }
  confirm(id: string, proof: string) {
    atomic(this.db, () => {
      if (!this.verify(id, proof, "accepted")) throw Error("Invalid receipt");
      const result = this.db
        .prepare(
          "UPDATE deliveries SET receipt=?,state='accepted' WHERE id=? AND state='unknown'",
        )
        .run(proof, id);
      if (
        !result.changes &&
        !this.db
          .prepare("SELECT 1 FROM deliveries WHERE id=? AND receipt=?")
          .get(id, proof)
      )
        throw Error("Receipt conflict");
    });
  }
  close(a: Attempt, id: string) {
    atomic(this.db, () => {
      const { row, items } = this.delivery(a, id);
      if (row.state === "closed") return;
      if (row.state !== "accepted" || !row.receipt)
        throw Error("Delivery unconfirmed");
      for (const item of items) {
        if (
          this.db
            .prepare(
              `SELECT 1 FROM task_turns l JOIN turns t ON t.id=l.turn_id WHERE l.task_id=? AND l.role='execute'
 AND t.state NOT IN ('COMPLETED','CANCELLED','FAILED')`,
            )
            .get(item.task_id)
        )
          throw Error("Unfinished work");
        this.db
          .prepare("UPDATE business_tasks SET status='COMPLETED' WHERE id=?")
          .run(item.task_id);
        this.db
          .prepare(
            "UPDATE review_inbox SET handled=1 WHERE task_id=? AND revision=?",
          )
          .run(item.task_id, item.revision);
        this.db
          .prepare("INSERT INTO task_turns VALUES(?,?,'deliver',?)")
          .run(item.task_id, a.run.turnId, item.revision);
      }
      this.db
        .prepare("UPDATE deliveries SET state='closed' WHERE id=?")
        .run(id);
      for (const item of items) this.archiveIfSettled(String(item.task_id));
    });
  }
  private archiveIfSettled(taskId: string) {
    this.db
      .prepare(
        `UPDATE conversation_threads AS th SET archived_at=?
      WHERE th.id=(SELECT workspace_id FROM business_tasks WHERE id=?)
      AND kind='side' AND workspace_origin='bot' AND auto_archive=1 AND archived_at IS NULL
      AND branch_message_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM conversations c WHERE c.id=th.id AND c.active_run_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.conversation_id=th.id AND
        (t.state NOT IN ('COMPLETED','CANCELLED','FAILED') OR t.source='chat'))
      AND NOT EXISTS(SELECT 1 FROM business_tasks b WHERE b.workspace_id=th.id AND
        (b.status NOT IN ('COMPLETED','CANCELLED') OR EXISTS(
          SELECT 1 FROM review_inbox i WHERE i.task_id=b.id AND i.handled=0)))
      AND NOT EXISTS(SELECT 1 FROM background_waits w WHERE w.conversation_id=th.id AND w.state='waiting')
      AND NOT EXISTS(SELECT 1 FROM deliveries d JOIN delivery_items i ON i.delivery_id=d.id
        JOIN business_tasks b ON b.id=i.task_id WHERE b.workspace_id=th.id AND d.state IN ('ready','unknown','accepted'))`,
      )
      .run(new Date().toISOString(), taskId);
  }
  private stopLinked(a: Attempt, id: string, includeStarted: boolean) {
    const linked = this.db
      .prepare(
        `SELECT t.id,t.state,t.conversation_id,i.scope_id,i.generation FROM turns t
 JOIN task_turns l ON l.turn_id=t.id JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
 WHERE l.task_id=? AND l.role='execute' AND t.state IN ('QUEUED','RETRYING','RUNNING','WAITING')
 AND NOT EXISTS(SELECT 1 FROM task_turns other WHERE other.turn_id=t.id AND other.task_id!=l.task_id)`,
      )
      .all(id);
    for (const t of linked)
      if (includeStarted || t.state === "QUEUED" || t.state === "RETRYING")
        this.queue.cancelWork(
          {
            agentId: a.scope.agentId,
            conversationId: String(t.conversation_id),
            scopeId: String(t.scope_id),
            generation: Number(t.generation),
          },
          String(t.id),
        );
  }
  cancel(a: Attempt, id: string, revision: number) {
    atomic(this.db, () => {
      const job = this.status(a, id);
      if (job.revision !== revision) throw Error("Inactive revision");
      if (["WAITING_USER", "WAITING_EXTERNAL"].includes(job.status)) {
        const row = this.db
          .prepare(
            "SELECT parent_turn FROM parent_requests WHERE task_id=? AND revision=? AND resumed IS NULL",
          )
          .get(id, revision);
        if (row && row.parent_turn !== a.run.turnId)
          this.queue.cancelWork(a.scope, String(row.parent_turn));
      } else this.open(a, id, revision);
      this.invalidate(a.scope, id, revision);
      this.stopLinked(a, id, true);
      this.db
        .prepare("UPDATE business_tasks SET status='CANCELLED' WHERE id=?")
        .run(id);
    });
  }
}
