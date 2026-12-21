import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { fieldSchema } from "@entra/contracts";
import {
  atomic,
  TurnScheduler,
  WorkReview,
  type Attempt,
  type ThreadScope,
} from "@entra/core";

const id = z.string().min(1).max(193);
const revision = z.number().int().positive();
const start = z
  .object({
    threadId: id,
    key: id,
    title: fieldSchema("title"),
    description: fieldSchema("description"),
  })
  .strict();
export const updateTaskInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("revise"),
      taskId: id,
      revision,
      message: fieldSchema("update"),
    })
    .strict(),
  z
    .object({
      action: z.literal("resume"),
      taskId: id,
      revision,
      runId: id,
      message: fieldSchema("update"),
    })
    .strict(),
  z.object({ action: z.literal("cancel"), taskId: id, revision }).strict(),
  z
    .object({
      action: z.literal("complete"),
      results: z
        .array(z.object({ taskId: id, revision, messageId: id }).strict())
        .min(1),
      body: fieldSchema("userContent"),
    })
    .strict(),
]);
type Context = {
  signal: AbortSignal;
  wake_parent?: (raw: unknown) => string;
  runId: string;
  inputs: ReturnType<TurnScheduler["inputs"]>;
  results: ReturnType<WorkReview["results"]>;
  status: (taskId: string) => ReturnType<WorkReview["status"]>;
  startTask: (args: unknown) => string;
  updateTask: (args: unknown) => string | number | void;
};
type Output =
  | { type: "answer" | "failed"; body: string }
  | { type: "silent" | "retry" | "requestApproval" };

// Isolated v40 composition root. The v39 daemon must not start a second
// scheduler. Scope and workspace resolution come from the authenticated host.
export class ExecutionRuntime {
  readonly queue: TurnScheduler;
  private readonly review: WorkReview;
  private readonly owner = randomUUID();
  constructor(
    private readonly db: DatabaseSync,
    authorize: (s: ThreadScope) => boolean,
    private readonly resolveWorkspace: (
      origin: ThreadScope,
      threadId: string,
    ) => ThreadScope,
  ) {
    this.queue = new TurnScheduler(db, authorize);
    this.review = new WorkReview(
      this.queue,
      (key, proof, state) =>
        state === "accepted" &&
        proof === key &&
        !!db
          .prepare(
            `SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.id AND m.conversation_id=d.conversation_id
 JOIN execution_messages x ON x.message_id=m.id WHERE d.id=? AND m.content=d.body AND m.role='assistant'`,
          )
          .get(key),
    );
  }
  private publish(a: Attempt, key: string, body: string) {
    const { turn } = this.queue.current(a);
    this.db
      .prepare(
        `INSERT INTO messages(id,conversation_id,seq,role,content,created_at)
 SELECT ?,?,coalesce(max(seq),0)+1,'assistant',?,? FROM messages WHERE conversation_id=?`,
      )
      .run(
        key,
        turn.conversationId,
        body,
        new Date().toISOString(),
        turn.conversationId,
      );
    this.db
      .prepare("INSERT INTO execution_messages VALUES(?,?)")
      .run(key, a.run.id);
  }
  private update(a: Attempt, raw: unknown) {
    const args = updateTaskInput.parse(raw);
    return atomic(this.db, () => {
      if (args.action === "resume")
        return this.review.resumeWork(
          a,
          args.taskId,
          args.revision,
          args.runId,
          args.message,
        );
      if (args.action === "revise")
        return this.review.revise(a, args.taskId, args.revision, args.message);
      if (args.action === "cancel")
        return this.review.cancel(a, args.taskId, args.revision);
      // The local conversation is the receipt authority. Insert and close in one
      // transaction so a failed write never consumes the delivery.
      const first = args.results[0];
      const previous = this.db
        .prepare(
          `SELECT d.id,d.body FROM deliveries d JOIN delivery_items i ON i.delivery_id=d.id
 WHERE i.task_id=? AND i.revision=? AND i.message_id=? AND d.state='closed'`,
        )
        .get(first.taskId, first.revision, first.messageId);
      if (previous) {
        const rows = this.db
          .prepare("SELECT * FROM delivery_items WHERE delivery_id=?")
          .all(previous.id);
        if (
          previous.body !== args.body ||
          args.results.length !== rows.length ||
          !rows.every((row) =>
            args.results.some(
              (r) =>
                r.taskId === row.task_id &&
                r.revision === row.revision &&
                r.messageId === row.message_id,
            ),
          )
        )
          throw Error("Conflicting delivery");
        this.review.close(a, String(previous.id));
        return String(previous.id);
      }
      const key = this.review.prepare(a, args.results, args.body);
      const message = this.review.take(a, key);
      if (message) this.publish(a, key, message.body);
      this.review.confirm(key, key);
      this.review.close(a, key);
      return key;
    });
  }
  async runNext(
    scope: ThreadScope,
    providerId: string,
    runner: (ctx: Context) => Promise<Output>,
  ) {
    const attempt = atomic(this.db, () => {
      this.review.wake(scope);
      return this.queue.claim(scope, this.owner, providerId);
    });
    if (!attempt) return;
    return this.drive(attempt, runner);
  }
  // Called by the host only after verifying the approval decision and native
  // session continuity. Never exposed as a model tool.
  async resumeApproved(
    scope: ThreadScope,
    runId: string,
    runner: (ctx: Context) => Promise<Output>,
  ) {
    const attempt = atomic(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT r.turn_id FROM runs r JOIN turns t ON t.id=r.turn_id
 WHERE r.id=? AND t.state='WAITING' AND r.state='WAITING_APPROVAL' AND r.attempt=t.attempt_count`,
        )
        .get(runId);
      if (!row) throw Error("Approval is no longer pending");
      return this.queue.resumeApproval(
        scope,
        String(row.turn_id),
        runId,
        this.owner,
      );
    });
    return this.drive(attempt, runner);
  }
  private async drive(
    attempt: Attempt,
    runner: (ctx: Context) => Promise<Output>,
  ) {
    const scope = attempt.scope;
    const { turn } = this.queue.current(attempt);
    const assignment = this.db
      .prepare("SELECT 1 FROM task_turns WHERE turn_id=? AND role='execute'")
      .get(turn.id);
    const stop = new AbortController();
    let release!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined);
    });
    const running = runner({
      signal: stop.signal,
      ...(assignment && {
        wake_parent: (raw: unknown) => {
          const receipt = this.review.interrupt(attempt, raw);
          release();
          stop.abort();
          return receipt;
        },
      }),
      runId: attempt.run.id,
      inputs: this.queue.inputs(attempt),
      results: this.review.results(attempt),
      status: (taskId) => this.review.status(attempt, taskId),
      startTask: (raw) => {
        if (assignment)
          throw Error("Only the originating conversation can dispatch");
        const args = start.parse(raw);
        const workspace = this.resolveWorkspace(scope, args.threadId);
        if (workspace.conversationId !== args.threadId)
          throw Error("Workspace unavailable");
        return this.review.start(
          attempt,
          workspace,
          args.key,
          args.title,
          args.description,
        );
      },
      updateTask: (raw) => this.update(attempt, raw),
    });
    const decision = await Promise.race([stopped, running]);
    if (!decision || stop.signal.aborted) return turn.id;
    return atomic(this.db, () => {
      // A final retry cannot be queued. Persist terminal failure evidence
      // through the same transaction as any other failed workspace run.
      const output: Output =
        assignment &&
        decision.type === "retry" &&
        turn.attemptCount >= turn.maxAttempts
          ? {
              type: "failed",
              body: "Workspace retry limit reached without a final answer.",
            }
          : decision;
      if (output.type === "retry" || output.type === "requestApproval")
        return this.queue.finish(attempt, output.type);
      const delivered = this.db
        .prepare("SELECT 1 FROM task_turns WHERE turn_id=? AND role='deliver'")
        .get(turn.id);
      if (assignment) {
        if (output.type !== "answer" && output.type !== "failed")
          throw Error("Workspace result required");
        const key = randomUUID();
        this.publish(attempt, key, output.body);
        this.review.record(attempt, key, output.body, output.type === "failed");
      } else {
        if (output.type === "answer" && !delivered)
          this.publish(attempt, randomUUID(), output.body);
        if (output.type === "failed") this.queue.finish(attempt, "fail");
        else this.review.end(attempt);
      }
      return turn.id;
    });
  }
}
