import { inputScope, UserInputs } from "./user-inputs.js";
import { DispatchChain } from "./dispatch-chain.js";
import { continuationGate } from "./continuation-gate.js";
import { claimThread } from "./thread-claim.js";
import { randomUUID } from "node:crypto";
import { checkRoutineTaskRetry, OutcomeManager, routineIdForTask } from "@entra/cognition";
import { TaskSchema, type WakeSnapshot, type Turn, type Conversation, type ConversationThread, type Message, type Task, type TaskEvent, type TaskResult, type TaskRun } from "@entra/contracts";
import type { EntraDatabase, TaskFilter } from "@entra/storage";
import { dotProviderId } from "./agent-service.js";
import type { AssistantMessaging } from "./assistant-messaging.js";
import type { ChannelService } from "./channel-service.js";
import { queuedPrompt, type ConversationService } from "./conversation-service.js";
import { archiveCompletedThread, taskWaitingForWorkspaceInput, threadEvent } from "./conversation-threads.js";
import { EventJournal, taskUpdatedEvent, type AppendEvent } from "./event-journal.js";
import { ServiceError } from "./service-error.js";

export type CreateTaskInput = Pick<Task, "agentId" | "title" | "description">
  & Partial<Pick<Task, "priority" | "maxAttempts" | "outcomeId" | "conversationId" | "source">>
  & { autoStart?: boolean };

export interface TaskRunContext {
  task: Task;
  run: TaskRun;
  conversation: Conversation;
  signal: AbortSignal;
  resuming: boolean;
}

type WaitingStatus = "WAITING_USER" | "WAITING_APPROVAL" | "WAITING_EXTERNAL";

export interface TaskRunResult {
  status: "COMPLETED" | "FAILED" | WaitingStatus;
  errorMessage?: string;
  checkpointJson?: string | null;
}

export type TaskRunner = (context: TaskRunContext) => TaskRunResult | void | Promise<TaskRunResult | void>;

const wakeLimitReason = "Automatic dispatch limit reached. Awaiting user intervention.";

type ConversationExecutor = Pick<ConversationService, "startTaskRun" | "cancelTaskRun" | "expireTaskRun">;

const leaseDurationMs = 5 * 60_000;
const leasePollMs = 30_000;
const restartReason = "Daemon restarted while the task was active";
const legacyRestartReason = "Daemon restarted while run was active";
const waiting = new Set<Task["status"]>(["WAITING_USER", "WAITING_APPROVAL", "WAITING_EXTERNAL"]);
const startable = new Set<Task["status"]>(["CREATED", "QUEUED", "RETRYING"]);
const retryable = new Set<Task["status"]>(["FAILED", "CANCELLED", "WAITING_EXTERNAL"]);
const terminal = new Set<Task["status"]>(["COMPLETED", "FAILED", "CANCELLED"]);

export class TaskEngine {
  private readonly chain: DispatchChain;
  private readonly executions = new Map<string, AbortController>();
  private readonly renewals = new Map<string, ReturnType<typeof setInterval>>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly reportTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly inputs: UserInputs;
  constructor(
    private readonly database: EntraDatabase,
    private readonly journal: EventJournal,
    private readonly executor: ConversationExecutor | TaskRunner,
    private readonly outcomes = new OutcomeManager(database, (outcome) => journal.append({
      id: randomUUID(), type: "outcome_updated", payload: { outcome }, createdAt: outcome.updatedAt,
    })),
    private readonly assistantMessaging?: AssistantMessaging,
    private readonly channels?: ChannelService,
  ) { this.chain = new DispatchChain(database.sqlite); this.inputs=new UserInputs(database.sqlite); }

  createTask(
    { autoStart, ...input }: CreateTaskInput,
    { deferStart = false, externalMessage = false, outcomeActor = "user", origin, id = randomUUID(), checkpointJson, createdAt }: {
      origin?: Turn["source"]; deferStart?: boolean; externalMessage?: boolean; outcomeActor?: string; id?: string; checkpointJson?: string; createdAt?: string;
    } = {},
  ): Task {
    return this.journal.commit((append) => {
      const agent = this.requireAgent(input.agentId);
      if (agent.providerId === dotProviderId && !(externalMessage && deferStart)) throw new ServiceError(409, "Contact Dot using send_to_agent");
      if (input.conversationId != null) {
        this.requireConversation(input.conversationId, input.agentId);
        if (autoStart) this.checkThreadAllowsTask(this.database.getThread(input.conversationId));
      }
      if (input.outcomeId != null) {
        const outcome = this.database.getOutcome(input.outcomeId);
        if (!outcome || (outcome.agentId && outcome.agentId !== input.agentId)) {
          throw new ServiceError(404, `Outcome ${input.outcomeId} was not found for this Bot`);
        }
      }
      const now = new Date().toISOString();
      const parsed = TaskSchema.safeParse({
        ...input, id, status: autoStart ? "QUEUED" : "CREATED",
        attemptCount: 0, checkpointJson, createdAt: createdAt ?? now, updatedAt: now,
      });
      if (!parsed.success) throw new ServiceError(400, parsed.error.issues.map((issue) => issue.message).join(", "));
      const task = this.saveTask(append, parsed.data, undefined, origin);
      if (autoStart && task.conversationId) this.inputs.bind(task.id,inputScope(this.database,task.conversationId));
      if (task.outcomeId != null) this.outcomes.linkTask(task.outcomeId, task.id, outcomeActor);
      if (autoStart && !deferStart) this.database.afterCommit(() => task.conversationId && this.chain.lineage(task.id) !== task.id ? this.drainQueued(task.conversationId) : this.startIfReady(task.id));
      return task;
    });
  }

  dispatchTask(id: string, threadId: string): Task {
    return this.journal.commit(append => {
      const task = this.getTask(id);
      if (task.status !== "CREATED" || task.conversationId) throw this.invalidTransition("dispatch", task);
      this.requireConversation(threadId, task.agentId);
      this.checkThreadAllowsTask(this.database.getThread(threadId));
      const queued = this.saveTask(append, { ...task, conversationId: threadId, status: "QUEUED", updatedAt: new Date().toISOString() });
      this.database.afterCommit(() => this.drainQueued(threadId));
      return queued;
    });
  }

  respondToAssistantReply(reply: Message, sourceRunId?: string): void {
    const conversation = this.database.getConversation(reply.conversationId);
    const thread = this.database.getThread(reply.conversationId);
    const agent = conversation && this.database.getAgent(conversation.agentId);
    if (!conversation || !agent || agent.status === "paused" || thread?.archivedAt ||
        this.database.getTask(reply.id)) return;
    const link = reply.assistantInteraction;
    const db = this.database.sqlite;
    const report = db.prepare("SELECT json_extract(result,'$.peerTask') peer,json_extract(result,'$.direct') direct FROM workspace_inbox WHERE message_id=?").get(reply.id);
    const wait = link && !link.taskNeedsUserInput && link.workspaceActivity !== "progress" &&
      db.prepare(`SELECT w.id,json_extract(w.spec,'$.onComplete') AS mode FROM background_waits w
        WHERE conversation_id=? AND state='waiting' AND json_extract(w.spec,'$.condition') IS NOT 'success' AND (json_extract(w.spec,'$.requestId')=? OR EXISTS (
          SELECT 1 FROM json_each(w.spec,'$.taskIds') WHERE value IN (?,?,?)
        )) ORDER BY w.rowid LIMIT 1`).get(conversation.id, link.requestId, link.taskId ?? null,
          link.workspaceDelegationId ?? null, this.database.getAssistantMessage(link.requestId)?.taskId ?? link.requestId);
    const sent = link && this.database.getAssistantMessage(link.requestId);
    if (wait && wait.mode === "resume") {
      db.prepare("UPDATE wake_sources SET result=? WHERE wait_id=? AND source IN (?,?,?,?) AND result IS NULL")
        .run(reply.id, wait.id, link?.requestId ?? null, link?.taskId ?? null, link?.workspaceDelegationId ?? null, sent?.taskId ?? null);
    }
    if (wait && !report) return;
    const parentRun = sourceRunId ?? link?.traceRunId ?? sent?.senderRunId;
    const parent = parentRun ? this.database.getTaskRun(parentRun) : undefined;
    const dispatched = link && this.chain.requestParent(conversation.id, link.requestId);
    if (thread?.kind !== "channel") this.chain.link(reply.id, dispatched ?? parent?.taskId ?? sent?.taskId ?? reply.id, "normal");
    if (report && !report.peer && !report.direct) {
      // Only queued turns may absorb new mail. A running turn has already taken its snapshot.
      const queued = db.prepare(`SELECT w.wake_id FROM workspace_inbox w JOIN tasks t ON t.id=w.wake_id
        JOIN automatic_dispatches a ON a.dispatch_id=w.wake_id
        JOIN automatic_dispatches b ON b.dispatch_id=? AND a.causal_chain_id=b.causal_chain_id AND a.cycle=b.cycle
        WHERE t.conversation_id=? AND t.status='QUEUED' AND w.message_id=w.wake_id AND json_extract(w.result,'$.peerTask') IS NULL AND json_extract(w.result,'$.direct') IS NULL ORDER BY t.created_at LIMIT 1`).get(reply.id,conversation.id);
      const wake = wait && wait.mode === "resume" ? wait.id : queued?.wake_id;
      if (wake) {
        db.prepare("UPDATE workspace_inbox SET wake_id=? WHERE message_id=?").run(wake, reply.id);
        db.prepare("UPDATE automatic_dispatches SET merged_into=? WHERE dispatch_id=?").run(wake,reply.id);
        return;
      }
    }
    if (thread?.kind === "channel") {
      const request = reply.assistantInteraction?.requestId;
      const sent = request ? this.database.getAssistantMessage(request) : undefined;
      // Tracked legacy delegations are collected on the next user turn.
      const ownResult = sent?.route === "task" && sent.recipientAgentId === agent.id &&
        reply.assistantInteraction?.workspaceActivity === "completed";
      const runId = sourceRunId ?? (sent?.route === "message" || ownResult ? sent.senderRunId : undefined);
      const source = runId && this.database.getTaskRun(runId);
      if (source && source.conversationId === conversation.id && source.agentId === agent.id) this.channels?.resumeForReply(source, reply);
      return;
    }
    this.createTask({ agentId: agent.id, conversationId: conversation.id, autoStart: true,
      title: "Respond to a Bot reply", description: "Review the Bot's result and update the user in this conversation." },
    { id: reply.id, deferStart: !!report, origin: "resume" });
    if (report) this.database.afterCommit(() => {
      // Make the task durable immediately, even if the daemon exits during the short batching window.
      this.reportTimers.set(reply.id, setTimeout(() => {
        this.reportTimers.delete(reply.id);
        this.drainQueued(conversation.id);
      }, 200).unref());
    });
  }

  listTasks({ status, ...filter }: TaskFilter = {}, view: "tracked" | "executions" = "tracked"): Task[] {
    if (view === "executions") return this.database.listTasks({ ...filter, status }).filter(({ id }) => !this.database.isInternalTask(id));
    return this.database.listTasks({ ...filter, source: "task" }).filter((task) => this.isTrackedTask(task)).map((task) => this.trackedTask(task, true))
      .filter((task) => status === undefined || (!task.reviewPending && task.status === status))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
  }

  isTrackedTask({ id, source }: Task): boolean {
    if (source !== "task") return false;
    const message = this.database.findAssistantMessage({ taskId: id });
    return !message?.targetTaskId && !this.database.isInternalTask(id) && !routineIdForTask(this.database, id);
  }

  taskExecutions(id: string): Task[] {
    const task = this.getTask(id);
    return [task, ...this.database.listWorkspaceTaskFollowUps(task)];
  }

  workspacesWaitingForInput(): string[] {
    // A request can outlive its run. A later follow-up can also settle it without removing the notice.
    const waiting = new Set<string>();
    for (const id of this.database.workspaceInputTaskIds()) {
      const task = this.database.getTask(id);
      if (!task?.conversationId || waiting.has(task.conversationId) || this.database.getThread(task.conversationId)?.archivedAt) continue;
      if (this.trackedTask(task).status === "WAITING_USER") waiting.add(task.conversationId);
    }
    return [...waiting];
  }

  taskSummary(id: string): Task {
    return this.trackedTask(this.getTask(id));
  }

  taskActionTarget(id: string): Task {
    return this.taskFocus(this.taskExecutions(id));
  }

  taskResult(id: string, options?: { fullText: boolean }): TaskResult | null {
    const run = this.database.listTaskRuns(id).at(-1);
    if (!run?.finishedAt) return null;
    const replies = this.database.listRunReplies(run.id);
    return {
      runId: run.id, conversationId: run.conversationId, messageId: replies.at(-1)?.id,
      summary: replies.at(-1)?.content.slice(0, options?.fullText ? undefined : 4000) ?? "",
      artifacts: run.artifacts, finishedAt: run.finishedAt,
    };
  }

  private taskFocus(work: Task[]): Task {
    return work.find(({ status }) => status === "WAITING_APPROVAL")
      ?? work.find(({ status }) => !terminal.has(status))
      ?? work.find(({ status }) => status === "FAILED")
      ?? work.find(({ status }) => status === "CANCELLED")
      ?? work.at(-1)!;
  }

  private trackedTask(task: Task, preview = false): Task & { preview?: string } {
    const work = [task, ...this.database.listWorkspaceTaskFollowUps(task)];
    const focus = this.taskFocus(work);
    const business = this.database.unified ? this.database.sqlite.prepare(
      "SELECT status FROM business_tasks WHERE id=?").get(task.id)?.status : undefined;
    const external = business === "WAITING_EXTERNAL";
    const reviewPending = business === "FOR_REVIEW" && focus.status === "COMPLETED";
    const status = business === "CANCELLED" ? "CANCELLED" : taskWaitingForWorkspaceInput(this.database, focus)
      ? external ? "WAITING_EXTERNAL" : "WAITING_USER" : focus.status;
    if (!preview && !reviewPending && work.length === 1 && status === task.status) return task;
    const { attemptCount, maxAttempts, errorMessage } = focus;
    const updatedAt = work.reduce((latest, item) => latest > item.updatedAt ? latest : item.updatedAt, task.updatedAt);
    const text = preview ? this.database.taskPreview(work.at(-1)!) : undefined;
    return { ...task, status, attemptCount, maxAttempts, errorMessage, updatedAt, ...(reviewPending && { reviewPending: true }),
      ...(text && text !== task.description && { preview: text.slice(0, 500) }) };
  }

  async cancelTrackedTask(id: string): Promise<Task> {
    if (this.database.unified && this.taskSummary(id).reviewPending) {
      return this.journal.commit(append => {
        const sql = this.database.sqlite;
        const revision = sql.prepare(`UPDATE business_tasks SET status='CANCELLED'
          WHERE id=? AND status='FOR_REVIEW' RETURNING revision`).get(id)?.revision;
        if (!revision) throw new ServiceError(409, "The review has changed");
        sql.prepare("UPDATE review_inbox SET handled=1 WHERE task_id=? AND revision=?").run(id,revision);
        sql.prepare(`UPDATE deliveries SET state='void' WHERE state='ready' AND id IN
          (SELECT delivery_id FROM delivery_items WHERE task_id=? AND revision=?)`).run(id,revision);
        const task = this.taskSummary(id);
        append(taskUpdatedEvent(task));
        return task;
      });
    }
    const pending = this.taskExecutions(id).filter(({ status }) => !terminal.has(status));
    if (!pending.length) {
      const focus = this.taskActionTarget(id);
      if (!taskWaitingForWorkspaceInput(this.database, focus)) return this.cancelTask(id);
      this.journal.commit((append) => {
        const updatedAt = new Date().toISOString();
        if (this.database.unified) {
          const sql = this.database.sqlite;
          const wake = sql.prepare(`SELECT substr(p.parent_turn,6) id FROM parent_requests p
            JOIN turns t ON t.id=p.parent_turn JOIN business_tasks b ON b.id=p.task_id AND b.revision=p.revision
            WHERE p.task_id=? AND p.resumed IS NULL AND t.state='QUEUED'`).get(id);
          const queued = wake && this.database.getTask(String(wake.id));
          if (queued?.status === "QUEUED") this.saveTask(append,{...queued,status:"CANCELLED",updatedAt});
          sql.prepare("UPDATE business_tasks SET status='CANCELLED' WHERE id=?").run(id);
        }
        this.saveTask(append, { ...focus, status: "CANCELLED", updatedAt });
      });
      return this.taskSummary(id);
    }
    // Cancel queued work first so finishing the current execution cannot start another member.
    const hasActiveRun = ({ status }: Task) => status === "RUNNING" || waiting.has(status);
    pending.sort((left, right) => Number(hasActiveRun(left)) - Number(hasActiveRun(right)));
    for (const execution of pending) {
      if (!terminal.has(this.getTask(execution.id).status)) await this.cancelTask(execution.id);
    }
    return this.taskSummary(id);
  }

  getTask(id: string): Task {
    const task = this.database.getTask(id);
    if (!task) throw new ServiceError(404, `Task ${id} was not found`);
    return task;
  }

  getTaskEvents(taskId: string): TaskEvent[] {
    return this.taskExecutions(taskId).flatMap(({ id }) => this.executionEvents(id)).sort((left, right) => left.seq - right.seq);
  }

  private executionEvents(taskId: string): TaskEvent[] {
    const runIds = new Set(this.database.listTaskRuns(taskId).map(({ id }) => id));
    const events = this.journal.listEventsSince(0, { taskId }).filter(({ runId }) => !runId || runIds.has(runId));
    for (const runId of runIds) {
      events.push(...this.journal.listEventsSince(0, { runId }).filter((event) => event.taskId == null));
    }
    return events;
  }

  /** Claim the task synchronously. Execution starts after the claim commits. */
  startTask(id: string): Task {
    return this.journal.commit((append) => {
      const task = this.getTask(id);
      if (!startable.has(task.status)) throw this.invalidTransition("start", task);
      return this.claim(append, task);
    });
  }

  verifyDelivery(id:string, outcome:"completed"|"not_executed", evidence:string){
    return this.journal.commit(append=>{
      const task=this.getTask(id);
      if(task.status!=="FAILED" || !evidence.trim() || !this.database.sqlite.prepare(
        "UPDATE mail_execution SET verification=?,evidence=? WHERE task=? AND verification='unknown'"
      ).run(outcome,evidence,id).changes) throw new ServiceError(409,"No unresolved external operation");
      if(outcome==="not_executed")return this.retryTask(id);
      return this.saveTask(append,{...task,status:"COMPLETED",errorMessage:null,
        checkpointJson:JSON.stringify({previous:task.checkpointJson,evidence}),updatedAt:new Date().toISOString()});
    });
  }

  retryTask(id: string): Task {
    return this.journal.commit((append) => {
      const task = this.getTask(id);
      if (this.database.sqlite.prepare("SELECT 1 FROM mail_execution WHERE task=? AND verification='unknown'").get(id))
        throw new ServiceError(409,"Verify the interrupted external operation before retrying");
      if (queuedPrompt(task)?.pendingSteer) throw new ServiceError(409, "Verify delivery before retrying");
      if (queuedPrompt(task)?.withdrawn) throw new ServiceError(409, "Withdrawn messages cannot be retried.");
      if (!retryable.has(task.status)) throw this.invalidTransition("retry", task);
      if (task.conversationId) this.checkThreadAllowsTask(this.database.getThread(task.conversationId));
      this.checkAttemptLimit(task);
      checkRoutineTaskRetry(this.database, id);
      const now = new Date().toISOString();
      this.interruptAttempt(append, task, "FAILED", "The task was retried", now);
      const retrying = this.saveTask(append, {
        ...task, status: "RETRYING", leaseOwner: null, leaseExpiresAt: null, errorMessage: null, updatedAt: now,
      });
      const queued = this.saveTask(append, { ...retrying, status: "QUEUED" });
      this.database.afterCommit(() => this.startIfReady(id));
      return queued;
    });
  }

  async cancelTask(id: string, options?: { acceptFinishedAttempt?: boolean }): Promise<Task> {
    const task = this.getTask(id);
    this.checkCancellable(task);
    const run = this.currentRun(task);
    if (typeof this.executor !== "function" && run && !run.finishedAt) {
      if (this.database.sqlite.isTransaction) {
        throw new ServiceError(409, "An active conversation run must be cancelled outside a database transaction");
      }
      await this.executor.cancelTaskRun(run.id);
    }
    return this.journal.commit((append) => {
      const current = this.getTask(id);
      // A group stop only needs this attempt to end. Never overwrite a result
      // that arrived while the provider was acknowledging cancellation.
      if (options?.acceptFinishedAttempt && current.attemptCount === task.attemptCount && terminal.has(current.status)) {
        return current;
      }
      this.checkCancellable(current);
      if (current.status === "CANCELLED") return current;
      if (current.attemptCount !== task.attemptCount || current.leaseOwner !== task.leaseOwner) {
        throw new ServiceError(409, "The task changed while cancellation was in progress");
      }
      const now = new Date().toISOString();
      const interrupted = this.interruptAttempt(append, current, "CANCELLED", "The task was cancelled", now);
      if (interrupted) this.drainAfterCommit(interrupted.conversationId);
      return this.saveTask(append, {
        ...current, status: "CANCELLED", leaseOwner: null, leaseExpiresAt: null, errorMessage: null, updatedAt: now,
      }, interrupted?.id);
    });
  }

  resumeTask(id: string): Task {
    return this.journal.commit((append) => {
      const task = this.getTask(id);
      if (task.status === "QUEUED" || task.status === "RETRYING") return this.claim(append, task);
      if (!waiting.has(task.status)) throw this.invalidTransition("resume", task);
      const run = this.currentRun(task);
      if (this.database.listTaskRuns(id).some((attempt) =>
        this.database.listApprovals(attempt.id).some((approval) => approval.status === "pending"))) {
        throw new ServiceError(409, "The task still has pending approvals");
      }
      if (typeof this.executor === "function" && run && !run.finishedAt) return this.claim(append, task, run);
      this.checkAttemptLimit(task);
      this.interruptAttempt(append, task, "FAILED", "The waiting session was interrupted", new Date().toISOString());
      return this.claim(append, task);
    });
  }

  /** Recover interrupted work before draining the queue. */
  reconcileStartup(keepExternal?: (task: Task) => boolean): Task[] {
    return this.journal.commit((append) => {
      const now = new Date().toISOString();
      return this.database.listTasks().flatMap((task) => {
        const { status, leaseOwner, leaseExpiresAt } = task;
        if (status === "WAITING_EXTERNAL" && (!leaseExpiresAt || leaseExpiresAt > now) && keepExternal?.(task)) return [];
        const hadLease = !!(leaseOwner || leaseExpiresAt);
        if (!startable.has(status) && status !== "RUNNING" && !waiting.has(status)) return [];
        if (!hadLease && (status === "CREATED" || status === "QUEUED")) return [];
        const run = this.currentRun(task);
        const legacy = !hadLease && (status === "RUNNING" || (waiting.has(status) && run?.status === "FAILED" && !!run.finishedAt));
        if (!legacy && !hadLease && status !== "RETRYING") return [];
        const reason = legacy ? legacyRestartReason : restartReason;
        this.interruptAttempt(append, task, "FAILED", reason, now, run);
        // Legacy startup cleanup may have already closed the attempt and its approvals.
        if (run?.status === "FAILED" && run.finishedAt &&
            !this.journal.listEventsSince(0, { runId: run.id }).some(({ type }) => type === "run_failed")) {
          for (const approval of this.database.listApprovals(run.id)) {
            if (approval.resolvedAt === run.finishedAt && approval.resolutionNote === legacyRestartReason) {
              this.appendRunEvent(append, run, "approval_resolved", run.finishedAt, { approvalId: approval.id, approval });
            }
          }
          this.appendRunEvent(append, run, "run_failed", run.finishedAt, { error: reason });
        }
        return [this.saveRecovery(append, task, run, reason, now, !legacy)];
      });
    });
  }

  startLeaseRecovery(): void {
    if (this.recoveryTimer || this.stopped) return;
    this.recoveryTimer = setInterval(() => {
      try {
        this.recoverExpiredLeases();
        this.drainQueued();
      } catch (error) {
        console.error("Could not recover task leases", error);
      }
    }, leasePollMs).unref();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.reportTimers.values()) clearTimeout(timer);
    this.reportTimers.clear();
    clearInterval(this.recoveryTimer);
    for (const timer of this.renewals.values()) clearInterval(timer);
    this.renewals.clear();
  }

  recoverExpiredLeases(): Task[] {
    const now = new Date().toISOString();
    return this.journal.commit((append) => {
      const expired = this.database.sqlite.prepare(`
        SELECT id, lease_owner, lease_expires_at FROM tasks
        WHERE status IN ('RUNNING', 'WAITING_APPROVAL', 'WAITING_USER', 'WAITING_EXTERNAL')
          AND lease_expires_at <= ?
      `).all(now) as { id: string; lease_owner: string | null; lease_expires_at: string }[];
      const recovered: Task[] = [];
      const released = new Set<string | undefined>();
      for (const candidate of expired) {
        const task = this.database.getTask(candidate.id);
        if (!task || task.leaseOwner !== candidate.lease_owner || task.leaseExpiresAt !== candidate.lease_expires_at) continue;
        const reason = task.status === "WAITING_EXTERNAL" && this.database.getAssistantMessage(String(task.leaseOwner))
          ? "Bot delivery timeout" : "The task execution lease expired";
        const run = this.interruptAttempt(append, task, "FAILED", reason, now);
        recovered.push(this.saveRecovery(append, task, run, reason, now));
        released.add(task.conversationId ?? undefined);
      }
      for (const conversationId of released) this.drainAfterCommit(conversationId);
      return recovered;
    });
  }

  automaticWakes(limit?: number) {
    if (limit !== undefined) this.chain.setLimit(limit);
    return { limit: this.chain.limit, paused: this.chain.pending() };
  }

  // Called only after the workspace transport verifies the original sending
  // host and delegation. A reconnect can skip the pause notification.
  syncWakeOrigin(chain: string, self: string, origin: string, update: WakeSnapshot) {
    return this.database.transaction(() => {
      const current = this.chain.snapshot(chain, self);
      if (current.state !== "stopped" && update.cycle === current.cycle + 1) {
        this.database.sqlite.prepare("UPDATE wake_cycles SET state='paused' WHERE chain=? AND state='active'").run(chain);
        this.controlWake(chain, current.cycle, "continue", "peer:" + chain + ":" + current.cycle);
      }
      const cycle = this.chain.snapshot(chain, self);
      if (update.state === "stopped" && cycle.state !== "stopped" && update.cycle === cycle.cycle)
        this.controlWake(chain, cycle.cycle, "stop", "stop:" + chain + ":" + cycle.cycle);
      // The outer transaction defers queue admission until all claims are present.
      this.chain.merge(chain, self, update, origin);
      return this.chain.snapshot(chain, self);
    });
  }

  controlWake(chain: string, cycle: number, action: "continue" | "stop", requestId: string) {
    return this.journal.commit(append => {
      const db = this.database.sqlite;
      const previous = db.prepare("SELECT 1 FROM wake_controls WHERE request=?").get(requestId);
      const result = this.chain.control(chain, cycle, action, requestId);
      if (previous) return {cycle:result};
      const pending = db.prepare(`SELECT dispatch_id FROM automatic_dispatches
        WHERE causal_chain_id=? AND cycle=? AND claimed=0`).all(chain, result);
      for (const {dispatch_id} of pending) {
        const task = this.database.getTask(String(dispatch_id));
        if (action === "stop") db.prepare("UPDATE background_waits SET state='cancelled' WHERE id=? AND state='waiting'").run(dispatch_id);
        if (task?.status !== "QUEUED") continue;
        if (action === "stop") this.saveTask(append, {...task, status:"CANCELLED", errorMessage:null, updatedAt:new Date().toISOString()});
        else if (task.errorMessage === wakeLimitReason) this.saveTask(append, {...task,errorMessage:null,updatedAt:new Date().toISOString()});
      }
      if (action === "continue") this.drainAfterCommit();
      return {cycle:result};
    });
  }

  drainQueued(conversationId?: string): void {
    if (this.stopped) return;
    const agentId = conversationId ? this.database.getConversation(conversationId)?.agentId : undefined;
    const queued = this.database.queuedTurns(agentId ? { agentId } : { conversationId }, true)
      .map(task => ({task, rank: this.chain.order(task.id, task.conversationId ?? "")}))
      .sort((a,b) => Number(!!queuedPrompt(b.task)) - Number(!!queuedPrompt(a.task)) ||
        a.rank - b.rank || a.task.createdAt.localeCompare(b.task.createdAt))
      .map(item => item.task);
    for (const task of queued) {
      if (!conversationId || task.conversationId === conversationId || this.database.findAssistantMessage({ taskId: task.id })) {
        this.startIfReady(task.id);
      }
    }
  }

  private drainAfterCommit(conversationId?: string): void {
    this.database.afterCommit(() => this.drainQueued(conversationId));
  }

  private saveRecovery(
    append: AppendEvent, task: Task, run: TaskRun | undefined, reason: string, now: string, durable = true,
  ): Task {
    const operation=run?.traceSteps?.findLast(step=>step.kind==="tool" || step.kind==="command");
    if (operation && this.database.sqlite.prepare(
      "UPDATE mail_execution SET verification='unknown',operation=?,run=? WHERE task=?"
    ).run(operation.id,run!.id,task.id).changes) {
      durable=false;
      reason="External operation outcome unknown. Check its receipt before retrying.";
    }
    return this.saveTask(append, {
      ...task, status: durable && task.attemptCount < task.maxAttempts ? "QUEUED" : "FAILED",
      leaseOwner: null, leaseExpiresAt: null, errorMessage: reason, updatedAt: now,
      checkpointJson: task.checkpointJson ?? JSON.stringify({ attempt: task.attemptCount, runId: run?.id, errorMessage: reason }),
    }, run?.id);
  }

  private blocked(task: Task) {
    const request = this.database.findAssistantMessage({ taskId: task.id });
    if (request?.dedupeKey.startsWith("background:") && this.database.sqlite.prepare(
      "SELECT 1 FROM background_waits WHERE id=? AND state='waiting'").get(task.id)) return true;
    if (request?.promptMessageId) return false;
    return this.database.taskDependencies(request?.targetTaskId ?? task.id).some(id => {
      const dependency = this.taskSummary(id);
      return dependency.status !== "COMPLETED" || !!dependency.reviewPending;
    });
  }

  private claim(append: AppendEvent, task: Task, resumed?: TaskRun): Task {
    if (this.stopped) throw new ServiceError(503, "The task engine is shutting down");
    if (!resumed && this.blocked(task)) throw new ServiceError(409, "Finish prerequisite tasks before starting this task.");
    if (!resumed) this.checkAttemptLimit(task);
    const agent = this.requireAgent(task.agentId);
    const now = new Date().toISOString();
    const main = task.conversationId == null ? this.database.defaultConversation(agent.id) : undefined;
    const conversation = task.conversationId != null
      ? this.requireConversation(task.conversationId, agent.id)
      : this.database.upsertConversation({
        id: randomUUID(), agentId: agent.id, title: task.title.trim() || "New conversation",
        projectId: agent.projectId, workspacePath: agent.workspacePath, compactionEpoch: 0,
        createdAt: now, updatedAt: now,
      }, { kind: "task", spaceId: main && this.database.getThread(main.id)?.spaceId, parentThreadId: main?.id });
    if ((conversation.activeRunId && conversation.activeRunId !== resumed?.id) || this.recipientBusy(task, resumed?.id)) {
      throw new ServiceError(409, "This conversation already has an active run");
    }
    const thread = this.database.getThread(conversation.id);
    this.checkThreadAllowsTask(thread);
    if (thread?.archivedAt) {
      append(threadEvent(this.database.archiveThread(thread.id, null)!));
    }
    if (!resumed && !queuedPrompt(task) && !this.chain.claim(task.id,conversation.id))
      throw new ServiceError(409,wakeLimitReason);
    const leaseOwner = randomUUID();
    const { running, run, linked } = claimThread(this.database, task, conversation,
      conversation.runtimeOverride?.providerId ?? agent.providerId, now, resumed?.id ?? randomUUID(),
      { owner: leaseOwner, expiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString() }, resumed);
    append(taskUpdatedEvent(running, run.id));
    if (!resumed) this.appendRunEvent(append, run, "run_started", now);
    this.database.afterCommit(() => this.execute(running, run, linked, !!resumed, leaseOwner));
    return running;
  }

  private startIfReady(id: string): void {
    if (this.stopped || this.reportTimers.has(id)) return;
    this.journal.commit((append) => {
      const task = this.database.getTask(id);
      if (!task || task.status !== "QUEUED") return;
      const pendingUser = !!task.conversationId && !queuedPrompt(task) &&
        this.database.queuedTurns({conversationId:task.conversationId},true).some(candidate => !!queuedPrompt(candidate));
      const prerequisite=this.blocked(task);
      if (continuationGate({
        pendingUser, prerequisite,
        active: !!(task.conversationId && this.database.getConversation(task.conversationId)?.activeRunId) || this.recipientBusy(task),
      }).decision !== "allow") return;
      const uncertain = this.assistantMessaging?.interruptedSteer(task);
      if (uncertain) {
        this.saveTask(append, { ...task, status: "FAILED", errorMessage: uncertain, updatedAt: new Date().toISOString() });
        return;
      }
      if (this.database.assistantReplyForTask(task.id) && (this.database.getAgent(task.agentId)?.status === "paused" ||
          task.conversationId && this.database.getThread(task.conversationId)?.archivedAt)) {
        this.saveTask(append, { ...task, status: "CANCELLED", updatedAt: new Date().toISOString() });
        return;
      }
      if (task.attemptCount >= task.maxAttempts) {
        this.saveRecovery(append, task, this.currentRun(task), "The task has reached its attempt limit", new Date().toISOString());
        return;
      }
      if (!queuedPrompt(task) && !this.chain.claim(task.id,task.conversationId ?? undefined)) {
        const reason = wakeLimitReason;
        if (task.errorMessage !== reason) this.saveTask(append,{...task,errorMessage:reason,updatedAt:new Date().toISOString()});
        return;
      }
      this.claim(append, task);
    });
  }

  private recipientBusy(task: Task, resumedRunId?: string): boolean {

    return !!this.assistantMessaging && this.database.findAssistantMessage({ taskId: task.id })?.route === "legacy" &&
      this.database.listConversations(task.agentId).some(({ activeRunId }) => !!activeRunId && activeRunId !== resumedRunId);
  }

  private checkThreadAllowsTask(thread: ConversationThread | undefined): void {
    if (thread?.archivedAt && thread.kind !== "task") {
      throw new ServiceError(409, "Reopen this workspace before starting the task.");
    }
  }

  private execute(task: Task, run: TaskRun, conversation: Conversation, resuming: boolean, leaseOwner: string): void {
    if (!this.hasLease(this.database.getTask(task.id), leaseOwner)) return;
    const executor = this.executor;
    const controller = new AbortController();
    this.executions.set(leaseOwner, controller);
    this.renewals.set(leaseOwner, setInterval(() => {
      try {
        this.database.transaction(() => {
          const current = this.database.getTask(task.id);
          if (!this.hasLease(current, leaseOwner)) {
            this.clearRenewal(leaseOwner);
            return;
          }
          this.database.upsertTask({
            ...current, leaseExpiresAt: new Date(Date.now() + leaseDurationMs).toISOString(),
          });
        });
      } catch (error) {
        console.error("Could not renew task lease", error);
      }
    }, leaseDurationMs / 3).unref());

    let work: Promise<void>;
    if (typeof executor === "function") {
      work = Promise.resolve().then(async () => {
        if (controller.signal.aborted || !this.hasLease(this.database.getTask(task.id), leaseOwner)) return;
        let result: TaskRunResult | void;
        try {
          result = await executor({ task, run, conversation, resuming, signal: controller.signal });
          if (result && result.status !== "COMPLETED" && result.status !== "FAILED" && !waiting.has(result.status)) {
            throw new Error("Task runner returned an invalid status");
          }
        } catch (error) {
          result = this.failure(error);
        }
        this.finishAttempt(task.id, run.id, leaseOwner, result ?? { status: "COMPLETED" });
      });
    } else {
      try {
        work = executor.startTaskRun(task, run);
      } catch (error) {
        this.clearRenewal(leaseOwner);
        this.executions.delete(leaseOwner);
        this.finishAttempt(task.id, run.id, leaseOwner, this.failure(error));
        return;
      }
    }
    void work.finally(() => {
      this.clearRenewal(leaseOwner);
      this.executions.delete(leaseOwner);
    }).catch((error: unknown) => console.error("Could not persist task execution result", error));
  }

  private clearRenewal(owner: string): void {
    clearInterval(this.renewals.get(owner));
    this.renewals.delete(owner);
  }

  private hasLease(task: Task | undefined, owner: string): task is Task {
    return task?.leaseOwner === owner && !!task.leaseExpiresAt && Date.parse(task.leaseExpiresAt) > Date.now();
  }

  private finishAttempt(id: string, runId: string, leaseOwner: string, result: TaskRunResult): void {
    this.journal.commit((append) => {
      const task = this.database.getTask(id);
      const run = this.database.getTaskRun(runId);
      if (!this.hasLease(task, leaseOwner) || !run || run.finishedAt) return;
      const now = new Date().toISOString();
      const hasPendingApproval = this.database.listApprovals(run.id).some((approval) => approval.status === "pending");
      const status = hasPendingApproval && result.status !== "FAILED" ? "WAITING_APPROVAL" : result.status;
      if (waiting.has(status)) {
        this.database.upsertTaskRun({ ...run, status });
      } else {
        this.closeAttempt(append, run, status === "COMPLETED" ? "COMPLETED" : "FAILED", now, result.errorMessage);
        this.drainAfterCommit(run.conversationId);
      }
      this.saveTask(append, {
        ...task, status, leaseOwner: null, leaseExpiresAt: null, updatedAt: now,
        checkpointJson: result.checkpointJson === undefined ? task.checkpointJson : result.checkpointJson,
        errorMessage: result.errorMessage ?? null,
      }, run.id);
    });
  }

  private interruptAttempt(
    append: AppendEvent, task: Task, status: "FAILED" | "CANCELLED", reason: string, now: string,
    run = this.currentRun(task),
  ): TaskRun | undefined {
    const owner = task.leaseOwner;
    if (owner) this.database.afterCommit(() => {
      this.clearRenewal(owner);
      this.executions.get(owner)?.abort(reason);
      this.executions.delete(owner);
    });
    if (run && !run.finishedAt && run.status !== "COMPLETED" && run.status !== "FAILED" && run.status !== "CANCELLED") {
      this.closeAttempt(append, run, status, now, reason);
      if (owner && typeof this.executor !== "function") {
        const executor = this.executor;
        this.database.afterCommit(() => executor.expireTaskRun(run.id, owner, status));
      }
    }
    return run;
  }

  private closeAttempt(
    append: AppendEvent, run: TaskRun, status: "COMPLETED" | "FAILED" | "CANCELLED", now: string, reason?: string,
  ): void {
    this.database.upsertTaskRun({ ...run, status, finishedAt: now });
    const conversation = this.database.getConversation(run.conversationId);
    if (conversation?.activeRunId === run.id) {
      this.database.upsertConversation({ ...conversation, activeRunId: null, updatedAt: now });
    }
    const session = run.sessionId ? this.database.getAgentSession(run.sessionId) : undefined;
    if (session?.status === "active") {
      this.database.upsertAgentSession({ ...session, status: "invalid", updatedAt: now });
    }
    for (const item of this.database.listApprovals(run.id)) {
      if (item.status !== "pending") continue;
      const approval = this.database.resolveApproval(item.id, "rejected", reason ?? "The run ended", now)!;
      this.appendRunEvent(append, run, "approval_resolved", now, { approvalId: approval.id, approval });
    }
    const type = status === "COMPLETED" ? "run_finished" : status === "FAILED" ? "run_failed" : "run_cancelled";
    this.appendRunEvent(append, run, type, now, reason ? { error: reason } : {});
  }

  private currentRun(task: Task): TaskRun | undefined {
    return this.database.listTaskRuns(task.id).find(({ attempt }) => attempt === task.attemptCount);
  }

  private saveTask(append: AppendEvent, task: Task, runId?: string, origin?: Turn["source"]): Task {
    const saved = this.database.upsertTask(task, origin);
    const mail=this.database.sqlite.prepare("SELECT * FROM mail_execution WHERE task=?").get(saved.id);
    if(mail){
      const done=["COMPLETED","FAILED","CANCELLED"].includes(saved.status);
      this.database.sqlite.prepare("UPDATE mail_entry SET processing=?,result=? WHERE stream=? AND id=?")
        .run(mail.verification==="unknown"?"verify":saved.status,done?"pending":"none",mail.stream,mail.request);
    }
    append(taskUpdatedEvent(saved, runId));
    this.assistantMessaging?.settle(saved, append);
    this.channels?.settle(saved, append);
    archiveCompletedThread(this.database, saved, append);
    return saved;
  }

  private appendRunEvent(
    append: AppendEvent, run: TaskRun, type: TaskEvent["type"], createdAt: string, payload: TaskEvent["payload"] = {},
  ): void {
    append({ id: randomUUID(), runId: run.id, taskId: run.taskId, conversationId: run.conversationId, type, payload, createdAt });
  }

  private requireAgent(id: string) {
    const agent = this.database.getAgent(id);
    if (!agent) throw new ServiceError(404, `Agent ${id} was not found`);
    return agent;
  }

  private requireConversation(id: string, agentId: string): Conversation {
    const conversation = this.database.getConversation(id);
    if (!conversation) throw new ServiceError(404, `Conversation ${id} was not found`);
    if (conversation.agentId !== agentId) throw new ServiceError(403, "The conversation belongs to another agent");
    return conversation;
  }

  private checkCancellable(task: Task): void {
    if (task.status === "COMPLETED" || task.status === "FAILED") throw this.invalidTransition("cancel", task);
  }

  private checkAttemptLimit(task: Task): void {
    if (task.attemptCount >= task.maxAttempts) {
      throw new ServiceError(409, `Task ${task.id} has reached its attempt limit (${task.maxAttempts})`);
    }
  }

  private invalidTransition(action: string, task: Task): ServiceError {
    return new ServiceError(409, `Cannot ${action} task ${task.id} in state ${task.status}`);
  }

  private failure(error: unknown): TaskRunResult {
    return { status: "FAILED", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}
