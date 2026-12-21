import { wakeContexts, checkpoint, type ReceiptService } from "./wake.js";
import type { ExecutionMail, Packet } from "./execution-mail.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  loadResult,
  fieldSchema,
  TraceStepSchema,
  type TraceStep,
} from "@entra/contracts";
import {
  atomic,
  TurnScheduler,
  WorkReview,
  type Attempt,
  type ThreadScope,
} from "@entra/core";

const id = z.string().min(1).max(193);
const revision = z.number().int().positive();
export const start = z
  .object({
    threadId: id,
    requestId: z.string().uuid().optional(),
    key: id,
    title: fieldSchema("title"),
    description: fieldSchema("description"),
  })
  .strict();
export const completeTaskInput = z
  .object({
    action: z.literal("complete"),
    results: z
      .array(z.object({ taskId: id, revision, messageId: id }).strict())
      .min(1),
    body: fieldSchema("userContent"),
    receipt: z.string().uuid().optional(),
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
  completeTaskInput,
]);
export type ExecutionContext = {
  reminder?: string;
  acknowledge?: (content: string) => string;
  beforeBusiness?: () => void;
  wakes: ReturnType<typeof wakeContexts>;
  signal: AbortSignal;
  peerMessages: Packet[];
  send_to_agent?: (raw: unknown) => ReturnType<ExecutionMail["send"]>;
  wake_parent?: (raw: unknown) => string;
  runId: string;
  inputs: ReturnType<TurnScheduler["inputs"]>;
  results: (ReturnType<WorkReview["results"]>[number] & {
    artifacts: { id: string; name: string }[];
    origin?: { from: string; requestId: string };
  })[];
  status: (taskId: string) => ReturnType<WorkReview["status"]>;
  startTask: (args: unknown) => string;
  updateTask: (args: unknown) => string | number | void;
};
type Output =
  | {
      type: "answer" | "failed";
      body: string;
      artifactIds?: string[];
      traceSteps?: TraceStep[];
    }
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
    private readonly mail?: ExecutionMail,
    private readonly files?: {
      resolve: (
        scope: ThreadScope,
        id: string,
      ) => { id: string; name: string } | undefined;
      maxBytes: (scope: ThreadScope) => number;
    },
    private readonly receipts?: ReceiptService,
    private readonly events?: {
      transaction: <T>(fn: () => T) => T;
      message: (key: string) => void;
      claimed?: (a: Attempt) => void;
      terminal?: (
        a: Attempt,
        type: "run_finished" | "run_failed" | "run_cancelled",
      ) => void;
    },
  ) {
    if (mail && mail.db !== db) throw Error("Wrong host");
    this.queue = new TurnScheduler(db, authorize);
    this.review = new WorkReview(
      this.queue,
      (key, proof, state) =>
        state === "accepted" &&
        ((proof !== key &&
          !!db
            .prepare(
              `SELECT 1 FROM peer_out o JOIN deliveries d ON d.id=? WHERE o.id=? AND o.status='accepted'
          AND json_extract(o.packet,'$.message')=d.body`,
            )
            .get(key, proof)) ||
          (proof === key &&
            !!db
              .prepare(
                `SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.id AND m.conversation_id=d.conversation_id
 JOIN execution_messages x ON x.message_id=m.id WHERE d.id=? AND m.content=d.body AND m.role='assistant'`,
              )
              .get(key))),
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
  private commit<T>(fn: () => T): T {
    return this.events ? this.events.transaction(fn) : atomic(this.db, fn);
  }
  private update(a: Attempt, raw: unknown) {
    const args = updateTaskInput.parse(raw);
    return this.commit(() => {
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
      // Recheck file access after provider I/O and before committing delivery.
      this.fullResults(a);
      const origins = args.results.map(
        (r) =>
          this.db
            .prepare("SELECT request_id FROM peer_tasks WHERE task_id=?")
            .get(r.taskId)?.request_id,
      );
      if (new Set(origins).size !== 1) throw Error("Mixed recipients");
      const original = origins[0];
      if (original) {
        if (!this.mail || !args.receipt)
          throw Error("Accepted peer reply required");
        for (const result of args.results) {
          if (
            !this.db
              .prepare(
                `SELECT 1 FROM peer_out o JOIN runs r ON r.id=o.run_id JOIN review_inbox i ON i.review_turn=r.turn_id
           JOIN peer_in p ON p.id=json_extract(o.packet,'$.replyTo') AND p.scope=o.scope
           WHERE o.id=? AND p.id=? AND i.task_id=? AND i.revision=? AND o.status='accepted' AND json_extract(o.packet,'$.message')=?`,
              )
              .get(
                args.receipt,
                original,
                result.taskId,
                result.revision,
                args.body,
              )
          )
            throw Error("Missing matching peer receipt");
        }
        this.mail.verify(a, String(original));
      } else if (args.receipt) throw Error("Unexpected peer receipt");
      const key = this.review.prepare(a, args.results, args.body);
      const message = this.review.take(a, key);
      if (message && !original) this.publish(a, key, message.body);
      this.review.confirm(key, args.receipt ?? key);
      this.review.close(a, key);
      if (message && !original) this.events?.message(key);
      return key;
    });
  }
  private fullResults(a: Attempt) {
    const rows = this.review.results(a).map((row) => {
      const artifacts = this.db
        .prepare(
          "SELECT file_id id,name FROM result_attachments WHERE message_id=? ORDER BY rowid",
        )
        .all(row.messageId)
        .map((file) => ({ id: String(file.id), name: String(file.name) }));
      const result = loadResult(
        {
          messageId: row.messageId,
          runId: row.runId,
          body: row.body,
          artifacts,
        },
        (id) => this.files?.resolve(a.scope, id)?.id === id,
        Infinity,
      );
      const source = this.db
        .prepare("SELECT request_id FROM peer_tasks WHERE task_id=?")
        .get(row.taskId);
      if (!source) return { ...row, ...result };
      if (!this.mail) throw Error("Missing authenticated mail adapter");
      return {
        ...row,
        ...result,
        origin: this.mail.verify(a, String(source.request_id)),
      };
    });
    if (
      rows.length &&
      !(
        Buffer.byteLength(JSON.stringify(rows)) <=
        (this.files?.maxBytes(a.scope) ?? Infinity)
      )
    )
      throw Error(
        "Insufficient capacity for results " +
          rows.map((r) => r.messageId).join(","),
      );
    return rows;
  }
  private validateInbox(a: Attempt) {
    const assignment = this.db
      .prepare("SELECT 1 FROM task_turns WHERE turn_id=? AND role='execute'")
      .get(a.run.turnId);
    if (!assignment) this.mail?.inbox(a);
    if (
      !this.mail &&
      this.db.prepare("SELECT 1 FROM peer_in WHERE turn=?").get(a.run.turnId)
    )
      throw Error("Missing authenticated mail adapter");
    this.fullResults(a);
    const tasks: string[] = [];
    for (const row of this.db
      .prepare("SELECT task_id FROM parent_requests WHERE parent_turn=?")
      .all(a.run.turnId))
      tasks.push(String(row.task_id));
    for (const id of tasks) {
      const source = this.db
        .prepare("SELECT request_id FROM peer_tasks WHERE task_id=?")
        .get(id);
      if (source) {
        if (!this.mail) throw Error("Missing authenticated mail adapter");
        this.mail.verify(a, String(source.request_id));
      }
    }
  }
  private readonly activeChats = new Map<
    string,
    { scope: ThreadScope; request: string; stop: () => void; attempt: Attempt }
  >();
  activeAttempt(scope: ThreadScope, id: string) {
    const live = this.activeChats.get(id);
    if (
      live?.scope === scope &&
      this.queue.current(live.attempt).turn.state === "RUNNING"
    )
      return live.attempt;
  }
  cancelChat(scope: ThreadScope, id: string) {
    for (const [run, active] of this.activeChats) {
      if ((run === id || active.request === id) && active.scope === scope) {
        active.stop();
        return true;
      }
    }
    return false;
  }
  // The external peer owns no runner lease. Claim and publish only once
  // the answer is present, in one transaction with its original input.
  dotReply(scope: ThreadScope, messageId: string, body: string) {
    return this.commit(() => {
      this.queue.check(scope);
      const prior = this.db
        .prepare(
          `SELECT m.content FROM turn_inputs i JOIN runs r ON r.turn_id=i.turn_id
        JOIN execution_messages x ON x.run_id=r.id JOIN messages m ON m.id=x.message_id
        WHERE i.conversation_id=? AND i.agent_id=? AND i.scope_id=? AND i.generation=? AND i.source_kind='chat'
        AND i.source_id=? AND r.provider_id='external-dot-mcp' AND r.state='COMPLETED' AND m.conversation_id=i.conversation_id`,
        )
        .get(
          scope.conversationId,
          scope.agentId,
          scope.scopeId,
          scope.generation,
          messageId,
        );
      if (prior) {
        if (prior.content !== body) throw Error("Conflicting reply");
        return { status: "duplicate" };
      }
      const attempt = this.queue.claim(scope, this.owner, "external-dot-mcp");
      if (!attempt) throw Error("No pending request");
      const inputs = this.queue.inputs(attempt);
      if (
        inputs.length !== 1 ||
        inputs[0].source !== "chat" ||
        inputs[0].sourceId !== messageId
      )
        throw Error("Unexpected message");
      this.events?.claimed?.(attempt);
      const key = randomUUID();
      this.publish(attempt, key, body);
      this.review.end(attempt);
      this.events?.message(key);
      this.events?.terminal?.(attempt, "run_finished");
      return { status: "delivered" };
    });
  }
  async runNext(
    scope: ThreadScope,
    providerId: string,
    runner: (ctx: ExecutionContext) => Promise<Output>,
  ) {
    const attempt = this.commit(() => {
      this.review.wake(scope);
      const claimed = this.queue.claim(scope, this.owner, providerId);
      if (claimed) {
        this.validateInbox(claimed);
        this.events?.claimed?.(claimed);
      }
      return claimed;
    });
    if (!attempt) return;
    return this.drive(attempt, runner);
  }
  // Called by the host only after verifying the approval decision and native
  // session continuity. Never exposed as a model tool.
  async resumeApproved(
    scope: ThreadScope,
    runId: string,
    runner: (ctx: ExecutionContext) => Promise<Output>,
  ) {
    const attempt = atomic(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT r.turn_id FROM runs r JOIN turns t ON t.id=r.turn_id
 WHERE r.id=? AND t.state='WAITING' AND r.state='WAITING_APPROVAL' AND r.attempt=t.attempt_count`,
        )
        .get(runId);
      if (!row) throw Error("Approval is no longer pending");
      const approved = this.queue.resumeApproval(
        scope,
        String(row.turn_id),
        runId,
        this.owner,
      );
      this.validateInbox(approved);
      return approved;
    });
    return this.drive(attempt, runner);
  }
  async finishRecorded(
    attempt: Attempt,
    read: (ctx: ExecutionContext) => Promise<Output>,
  ) {
    this.validateInbox(attempt);
    return this.drive(attempt, read);
  }
  private async drive(
    attempt: Attempt,
    runner: (ctx: ExecutionContext) => Promise<Output>,
  ) {
    const scope = attempt.scope;
    const { turn } = this.queue.current(attempt);
    const assignment = this.db
      .prepare("SELECT 1 FROM task_turns WHERE turn_id=? AND role='execute'")
      .get(turn.id);
    const peerMessages = assignment ? [] : (this.mail?.inbox(attempt) ?? []);
    const origins = peerMessages
      .filter((p) => !p.replyTo)
      .map((p) => p.requestId);
    const stop = new AbortController();
    let release!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined);
    });
    const inputs = this.queue.inputs(attempt);
    const wakes = wakeContexts(scope, inputs);
    const gate = checkpoint(this.queue, attempt, wakes, this.receipts);
    const context: ExecutionContext = {
      wakes,
      ...gate,
      signal: stop.signal,
      peerMessages,
      ...(!assignment &&
        this.mail && {
          send_to_agent: (raw: unknown) => {
            this.queue.current(attempt);
            gate?.beforeBusiness();
            return this.mail!.send(attempt, raw);
          },
        }),
      ...(assignment && {
        wake_parent: (raw: unknown) => {
          const receipt = this.review.interrupt(attempt, raw);
          release();
          stop.abort();
          return receipt;
        },
      }),
      runId: attempt.run.id,
      inputs,
      results: this.fullResults(attempt),
      status: (taskId) => {
        gate?.beforeBusiness();
        return this.review.status(attempt, taskId);
      },
      startTask: (raw) => {
        if (assignment)
          throw Error("Only the originating conversation can dispatch");
        const args = start.parse(raw);
        gate?.beforeBusiness();
        const workspace = this.resolveWorkspace(scope, args.threadId);
        if (workspace.conversationId !== args.threadId)
          throw Error("Workspace unavailable");
        const original = args.requestId ?? origins[0];
        if (
          (!args.requestId && origins.length > 1) ||
          (original && !origins.includes(original))
        )
          throw Error("Specify an authorized original request");
        return atomic(this.db, () => {
          const task = this.review.start(
            attempt,
            workspace,
            args.key,
            args.title,
            args.description,
          );
          if (original) {
            this.mail!.verify(attempt, original);
            this.db
              .prepare("INSERT OR IGNORE INTO peer_tasks VALUES(?,?)")
              .run(task, original);
            if (
              this.db
                .prepare("SELECT request_id FROM peer_tasks WHERE task_id=?")
                .get(task)?.request_id !== original
            )
              throw Error("Conflicting task origin");
          }
          return task;
        });
      },
      updateTask: (raw) => {
        gate?.beforeBusiness();
        return this.update(attempt, raw);
      },
    };
    if (turn.source === "chat" && !assignment) {
      this.activeChats.set(context.runId, {
        scope,
        attempt,
        request: String(inputs[0].eventId),
        stop: () => {
          this.commit(() => {
            this.queue.finish(attempt, "stop");
            this.events?.terminal?.(attempt, "run_cancelled");
          });
          this.activeChats.delete(context.runId);
          release();
          stop.abort();
        },
      });
    }
    try {
      let decision = await Promise.race([stopped, runner(context)]);
      if (
        decision?.type === "silent" &&
        this.receipts &&
        !assignment &&
        ["chat", "channel"].includes(turn.source) &&
        this.receipts.classify(wakes[0]) !== "silent"
      ) {
        const remind = atomic(this.db, () => {
          this.queue.current(attempt);
          return this.db
            .prepare(
              `INSERT OR IGNORE INTO reply_reminders(turn_id)
        SELECT ? WHERE NOT EXISTS(SELECT 1 FROM task_turns WHERE turn_id=?)
        AND NOT EXISTS(SELECT 1 FROM peer_out o JOIN runs r ON r.id=o.run_id WHERE r.turn_id=?)
        AND NOT EXISTS(SELECT 1 FROM execution_messages m JOIN runs r ON r.id=m.run_id WHERE r.turn_id=?)`,
            )
            .run(turn.id, turn.id, turn.id, turn.id).changes;
        });
        if (remind)
          decision = await Promise.race([
            stopped,
            runner({
              ...context,
              reminder:
                "原请求尚未收到答复。核对交付记录后补充答复，不重复执行已完成的动作。",
            }),
          ]);
      }
      if (!decision || stop.signal.aborted) return turn.id;
      return this.commit(() => {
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
          .prepare(
            "SELECT 1 FROM task_turns WHERE turn_id=? AND role='deliver'",
          )
          .get(turn.id);
        if (assignment) {
          if (output.type !== "answer" && output.type !== "failed")
            throw Error("Workspace result required");
          const key = randomUUID();
          this.publish(attempt, key, output.body);
          for (const id of new Set(output.artifactIds)) {
            const file = this.files?.resolve(attempt.scope, id);
            if (!file || file.id !== id || !file.name)
              throw Error("Unavailable workspace attachment");
            this.db
              .prepare("INSERT INTO result_attachments VALUES(?,?,?)")
              .run(key, file.id, file.name);
          }
          this.review.record(
            attempt,
            key,
            output.body,
            output.type === "failed",
          );
        } else {
          if (output.type === "answer" && !delivered) {
            const key = randomUUID();
            this.publish(attempt, key, output.body);
            if (output.traceSteps?.length)
              this.db
                .prepare("UPDATE messages SET trace_steps=? WHERE id=?")
                .run(
                  JSON.stringify(
                    TraceStepSchema.array().parse(output.traceSteps),
                  ),
                  key,
                );
            this.events?.message(key);
          }
          if (output.type === "failed") this.queue.finish(attempt, "fail");
          else this.review.end(attempt);
          this.events?.terminal?.(
            attempt,
            output.type === "failed" ? "run_failed" : "run_finished",
          );
        }
        return turn.id;
      });
    } finally {
      this.activeChats.delete(context.runId);
    }
  }
}
