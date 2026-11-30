import { createHash, randomUUID } from "node:crypto";
import {
  MessageSchema, type A2uiSurface, type Agent, type AgentSession, type Approval, type Conversation, type Message,
  type Task, type TaskEvent, type TaskRun, type TraceStep,
} from "@entra/contracts";
import type { AgentProvider, AgentSessionHandle, ProviderEvent, SessionConfig, ToolStatus, Unsubscribe } from "@entra/providers";
import type { EntraDatabase } from "@entra/storage";
import { AgentService } from "./agent-service.js";
import { EventJournal } from "./event-journal.js";
import { openWorktree, RunArtifacts, type RunWorktree } from "./run-workspace.js";
import { ServiceError } from "./service-error.js";

export interface PromptRun {
  runId: string;
  taskId: string;
  conversationId: string;
}

export interface ApprovalResolution {
  approved: boolean;
  parameters?: Record<string, unknown>;
  note?: string;
}

type TerminalEvent = Extract<ProviderEvent, { type: "run_finished" | "run_failed" | "run_cancelled" }>;
type TerminalOutcome = ({ type: "run_finished"; stopReason?: string }
  | { type: "run_failed"; error: string }
  | { type: "run_cancelled" }) & { artifacts?: TaskRun["artifacts"] };

interface Execution {
  run: TaskRun;
  provider: AgentProvider;
  workspacePath: string;
  chunks: string[];
  surfaces: Map<string, A2uiSurface>;
  worktree?: RunWorktree;
  previousSessionId?: string;
  handle?: AgentSessionHandle;
  unsubscribe?: Unsubscribe;
  startup?: Promise<void>;
  cancellation?: Promise<boolean>;
  completion?: Promise<void>;
  submitted?: boolean;
}

const terminalStatuses = {
  run_finished: "COMPLETED",
  run_failed: "FAILED",
  run_cancelled: "CANCELLED",
} as const satisfies Record<TerminalEvent["type"], TaskRun["status"]>;

const toolStatuses = {
  pending: "waiting",
  running: "running",
  completed: "completed",
  failed: "failed",
  cancelled: "failed",
} as const satisfies Record<ToolStatus, TraceStep["status"]>;

export class ConversationService {
  constructor(
    private readonly database: EntraDatabase,
    private readonly agents: AgentService,
    private readonly execution: ExecutionCoordinator,
  ) {}

  listConversations(): Conversation[] {
    return this.database.listConversations();
  }

  createConversation(agentId: string, title: string): Conversation {
    const agent = this.agents.getAgent(agentId);
    const now = new Date().toISOString();
    return this.database.upsertConversation({
      id: randomUUID(), title: title.trim() || "New conversation", agentId,
      projectId: agent.projectId, workspacePath: agent.workspacePath, compactionEpoch: 0,
      createdAt: now, updatedAt: now,
    });
  }

  listMessages(conversationId: string): Message[] {
    this.getConversation(conversationId);
    return this.database.listMessages(conversationId).map((message) => MessageSchema.parse(message));
  }

  startPromptRun(conversationId: string, content: string): PromptRun {
    return this.execution.startPromptRun(this.getConversation(conversationId), content);
  }

  cancelRun(conversationId: string): Promise<boolean> {
    return this.execution.cancelRun(this.getConversation(conversationId).activeRunId);
  }

  resolveApproval(id: string, resolution: ApprovalResolution): Promise<Approval> {
    return this.execution.resolveApproval(id, resolution);
  }

  getRunTrace(id: string) {
    const run = this.database.getTaskRun(id);
    if (!run) throw new ServiceError(404, `Run ${id} was not found`);
    return { run, traceMetrics: run.traceMetrics ?? null, traceSteps: run.traceSteps };
  }

  private getConversation(id: string): Conversation {
    const conversation = this.database.getConversation(id);
    if (!conversation) throw new ServiceError(404, `Conversation ${id} was not found`);
    return conversation;
  }
}

export class ExecutionCoordinator {
  private readonly active = new Map<string, Execution>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly openedSessions = new Set<string>();
  private readonly artifacts: RunArtifacts;
  private stopping = false;

  constructor(
    private readonly database: EntraDatabase,
    private readonly agents: AgentService,
    private readonly journal: EventJournal,
    private readonly options: { worktrees?: boolean } = {},
  ) {
    this.artifacts = new RunArtifacts(agents.files);
  }

  startPromptRun(conversation: Conversation, content: string): PromptRun {
    if (this.stopping) throw new ServiceError(503, "The server is shutting down");
    if (!content.trim()) throw new ServiceError(400, "Prompt content is required");
    const agent = this.agents.getAgent(conversation.agentId);
    const provider = this.agents.getProvider(agent.providerId);
    const workspacePath = this.agents.getWorkspacePath(agent, conversation.workspacePath);
    const now = new Date().toISOString();
    const task: Task = {
      id: randomUUID(), conversationId: conversation.id, agentId: agent.id, title: conversation.title,
      description: content, status: "RUNNING", priority: "medium", attemptCount: 1, maxAttempts: 3,
      createdAt: now, updatedAt: now,
    };
    const run: TaskRun = {
      id: randomUUID(), taskId: task.id, conversationId: conversation.id, agentId: agent.id, providerId: provider.id,
      attempt: 1, status: "RUNNING", traceMetrics: null, traceSteps: [], artifacts: [], startedAt: now,
    };
    const execution: Execution = { run, provider, workspacePath, chunks: [], surfaces: new Map() };
    this.active.set(run.id, execution);
    try {
      this.journal.commit((append) => {
        // Re-read under the write lock so stale callers cannot start a second run.
        const current = this.database.getConversation(conversation.id);
        if (!current) throw new ServiceError(404, `Conversation ${conversation.id} was not found`);
        if (current.activeRunId) throw new ServiceError(409, "This conversation already has an active run");
        this.database.upsertTask(task);
        this.database.upsertTaskRun(run);
        this.database.upsertMessage({
          id: randomUUID(), conversationId: current.id, runId: run.id, role: "user", content, createdAt: now,
        });
        this.database.upsertConversation({ ...current, activeRunId: run.id, updatedAt: now });
        append(runEvent(run, "run_started", {}, now));
      });
    } catch (error) {
      this.active.delete(run.id);
      throw error;
    }
    execution.startup = this.openSession(execution, agent, conversation, content);
    return { runId: run.id, taskId: task.id, conversationId: conversation.id };
  }

  cancelRun(runId: string | null | undefined): Promise<boolean> {
    const execution = runId ? this.active.get(runId) : undefined;
    if (!execution) return Promise.resolve(false);
    return execution.cancellation ??= Promise.resolve().then(() => this.cancel(execution)).finally(() => {
      execution.cancellation = undefined;
    });
  }

  async resolveApproval(id: string, { approved, parameters, note }: ApprovalResolution): Promise<Approval> {
    const previous = this.database.getApproval(id);
    if (!previous) throw new ServiceError(404, `Approval ${id} was not found`);
    if (previous.status !== "pending") return previous;

    const execution = this.active.get(previous.runId);
    if (!execution?.handle || execution.cancellation || execution.completion || !execution.provider.resolveApproval) {
      throw new ServiceError(409, "This approval has no available provider session");
    }

    const decision = approved ? "approved" : "rejected";
    const approval = this.settleApproval(execution, previous, decision, note, { parameters });

    try {
      const providerApprovalId = previous.idempotencyKey.slice(previous.runId.length + 1);
      await execution.provider.resolveApproval(execution.handle.id, providerApprovalId, decision);
    } catch (cause) {
      this.fail(execution, cause);
      throw new ServiceError(502, "The provider could not receive the approval decision", { cause });
    }
    return approval;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.active.values()].map(async (execution) => {
      try {
        await this.cancelRun(execution.run.id);
      } catch {
        this.finish(execution, { type: "run_cancelled" });
      }
    }));
    await Promise.allSettled(this.closing.values());
  }

  private async openSession(
    execution: Execution, agent: Agent, conversation: Conversation, content: string,
  ): Promise<void> {
    const { provider, run, workspacePath } = execution;
    try {
      await this.closing.get(conversation.id)?.catch(() => undefined);
      if (!this.active.has(run.id) || execution.cancellation) return;
      const saved = this.findSession(run, conversation.compactionEpoch);
      const resumable = saved?.supportsResume && (saved.status === "idle" || saved.status === "closed")
        && (!saved.worktreePath || this.options.worktrees !== false)
        && this.database.getProvider(provider.id)?.capabilities.supportsResume;
      const validateRepository = (path: string) => this.agents.getWorkspacePath(agent, path);
      if (resumable && saved.worktreePath) {
        execution.worktree = await openWorktree(this.agents.files, workspacePath, validateRepository, saved.worktreePath)
          .catch(() => undefined);
        if (execution.worktree) execution.previousSessionId = saved.id;
      }
      const config: SessionConfig = {
        agentId: agent.id, modelName: agent.modelName,
        workspacePath, compactionEpoch: conversation.compactionEpoch,
        approvalPolicy: "on-request",
      };
      let handle: AgentSessionHandle | undefined;
      if (!this.active.has(run.id) || execution.cancellation) return;
      if (resumable) {
        try {
          if (saved.worktreePath && !execution.worktree) throw new Error("The saved worktree is unavailable");
          const id = this.openedSessions.has(saved.id) ? saved.id : saved.externalSessionId;
          handle = await provider.resume(id, { ...config, sessionId: saved.id, worktreePath: execution.worktree?.path });
        } catch {
          this.openedSessions.delete(saved.id);
          this.database.upsertAgentSession({ ...saved, status: "invalid", updatedAt: new Date().toISOString() });
        }
      }
      const resumed = handle !== undefined;
      if (!handle && this.active.has(run.id) && !execution.cancellation) {
        if (this.options.worktrees !== false) {
          execution.worktree ??= await openWorktree(this.agents.files, workspacePath, validateRepository);
        }
        if (!this.active.has(run.id) || execution.cancellation) return;
        handle = await provider.createSession({
          ...config, sessionId: randomUUID(), worktreePath: execution.worktree?.path,
        });
      }
      if (!handle) return;
      execution.handle = handle;
      this.openedSessions.add(handle.id);
      if (!this.active.has(run.id) || execution.cancellation) return;
      const sessionHandle = handle;
      execution.run = this.database.transaction(() => {
        this.database.upsertAgentSession({
          id: sessionHandle.id, externalSessionId: sessionHandle.externalSessionId, providerId: provider.id, agentId: agent.id,
          isolatedHomeDir: sessionHandle.isolatedHomeDir, worktreePath: execution.worktree?.path,
          supportsResume: sessionHandle.supportsResume, compactionEpoch: conversation.compactionEpoch,
          lastPromptHash: createHash("sha256").update(content).digest("hex"),
          status: "active", createdAt: resumed ? saved!.createdAt : run.startedAt, updatedAt: new Date().toISOString(),
        });
        return this.database.upsertTaskRun({ ...run, sessionId: sessionHandle.id, worktreePath: execution.worktree?.path });
      });
      execution.unsubscribe = await provider.subscribe(sessionHandle.id, (event) => {
        if (event.runId !== run.id || event.sessionId !== sessionHandle.id
          || !this.active.has(run.id) || execution.completion) return;
        try {
          this.onProviderEvent(execution, event);
        } catch (error) {
          this.fail(execution, error);
        }
      });
      if (!this.active.has(run.id) || execution.cancellation) return;
      execution.submitted = true;
      await provider.prompt(sessionHandle.id, { text: resumed ? content : this.addConversationContext(run, content), runId: run.id });
    } catch (error) {
      if (!execution.completion) this.fail(execution, error);
    }
  }

  private async cancel(execution: Execution): Promise<boolean> {
    if (!this.active.has(execution.run.id)) return false;
    if (execution.completion) {
      await execution.completion;
      return false;
    }
    if (execution.submitted && execution.handle) await execution.provider.cancel(execution.handle.id);
    if (!execution.completion && this.active.has(execution.run.id)) this.complete(execution, { type: "run_cancelled" });
    if (execution.completion) {
      await execution.completion;
    }
    return true;
  }

  private onProviderEvent(execution: Execution, event: ProviderEvent): void {
    const { type, runId: _runId, sessionId: _sessionId, ...payload } = event;
    const now = new Date().toISOString();
    const { run } = execution;
    let steps: StepUpdate[] | undefined;
    let traceMetrics = run.traceMetrics;

    switch (event.type) {
      case "run_finished":
      case "run_failed":
      case "run_cancelled":
        this.complete(execution, event);
        return;
      case "approval_requested":
        this.requestApproval(execution, event, now);
        return;
      case "approval_resolved": {
        const approval = this.database.getApprovalByIdempotencyKey(`${run.id}:${event.approvalId}`);
        if (approval?.status === "pending") {
          const cancelled = event.decision === "cancelled";
          this.settleApproval(execution, approval, event.decision === "approved" ? "approved" : "rejected",
            cancelled ? "The provider cancelled the approval request" : undefined, { decision: event.decision });
        }
        return;
      }
      case "message_delta":
        execution.chunks.push(event.delta);
        break;
      case "a2ui_surface":
        execution.surfaces.set(event.surface.surfaceId, event.surface);
        break;
      case "trace_metrics":
        traceMetrics = {
          ...event.metrics, cachedInputTokens: event.metrics.cachedInputTokens ?? 0,
          cacheHitRate: event.metrics.cacheHitRate ?? 0,
        };
        break;
      case "plan_updated":
        steps = event.plan.map((entry, index) => ({
          id: `plan-${index}`, kind: "thinking", label: entry.content,
          status: entry.status === "pending" ? "waiting" : entry.status === "in_progress" ? "running" : "completed",
          detail: event.explanation,
        }));
        break;
      case "tool_call":
        steps = [{
          id: event.toolCallId, kind: "tool", label: event.toolName,
          status: toolStatuses[event.status], detail: formatDetail(event.args),
        }];
        break;
      case "tool_update":
        steps = [{
          id: event.toolCallId, kind: "tool",
          status: event.status && toolStatuses[event.status], detail: formatDetail(event.output),
        }];
        break;
    }

    this.journal.commit((append) => {
      let trace: TaskEvent["payload"] = type === "trace_metrics" ? { metrics: traceMetrics } : {};
      if (steps || traceMetrics !== run.traceMetrics) {
        const traceSteps = steps ? replaceSteps(run.traceSteps, steps, now) : run.traceSteps;
        execution.run = this.database.upsertTaskRun({ ...run, traceSteps, traceMetrics });
        if (steps) {
          const changed = steps.map(({ id }) => traceSteps.find((step) => step.id === id)!);
          trace = type === "plan_updated" ? { traceSteps: changed } : { step: changed[0] };
        }
      }
      append(runEvent(run, type, { ...payload, ...trace }, now));
    });
  }

  private requestApproval(execution: Execution, event: Extract<ProviderEvent, { type: "approval_requested" }>, now: string) {
    const { run } = execution;
    const idempotencyKey = `${run.id}:${event.approvalId}`;
    this.journal.commit((append) => {
      if (this.database.getApprovalByIdempotencyKey(idempotencyKey)) return;
      const { toolName, summary, commandOrArgs, riskLevel, toolCallId } = event;
      const approval = this.database.createApproval({
        id: randomUUID(), taskId: run.taskId, runId: run.id, conversationId: run.conversationId,
        toolName, summary, commandOrArgs, riskLevel, idempotencyKey, status: "pending", createdAt: now,
      });
      const traceSteps = replaceSteps(run.traceSteps, [{
        id: approval.id, kind: "approval", label: summary, status: "waiting", detail: commandOrArgs,
      }], now);
      const waiting = { ...run, traceSteps, status: "WAITING_APPROVAL" } satisfies TaskRun;
      this.updateStatus(waiting, now);
      execution.run = waiting;
      append(runEvent(run, event.type, { approvalId: approval.id, approval, toolCallId }, now));
    });
  }

  private settleApproval(
    execution: Execution, previous: Approval, decision: "approved" | "rejected", note: string | undefined,
    payload: TaskEvent["payload"],
  ): Approval {
    const now = new Date().toISOString();
    return this.journal.commit((append) => {
      const approval = this.database.resolveApproval(previous.id, decision, note, now)!;
      const traceSteps = replaceSteps(execution.run.traceSteps, [{
        id: approval.id, kind: "approval", label: approval.summary, status: decision === "approved" ? "completed" : "failed",
      }], now);
      const status = this.database.listApprovals(approval.runId).some((item) => item.status === "pending")
        ? "WAITING_APPROVAL" : "RUNNING";
      const run = { ...execution.run, status, traceSteps } satisfies TaskRun;
      this.updateStatus(run, now);
      execution.run = run;
      append(runEvent(run, "approval_resolved", { ...payload, approvalId: approval.id, approval }, now));
      return approval;
    });
  }

  private complete(execution: Execution, outcome: TerminalOutcome): void {
    if ((!execution.worktree || !execution.submitted) && !outcome.artifacts?.length) {
      this.finish(execution, outcome);
      return;
    }
    execution.completion = Promise.resolve().then(async () => {
      const { provider, workspacePath, worktree } = execution;
      const simulatedHome = provider.id === "simulated" ? this.database.getProvider(provider.id)?.isolatedHomeDir : undefined;
      const artifacts = await this.artifacts.collect(outcome.artifacts ?? [], workspacePath, worktree, simulatedHome);
      this.finish(execution, { ...outcome, artifacts });
    }).catch((error: unknown) => this.fail(execution, error));
  }

  private finish(execution: Execution, outcome: TerminalOutcome): void {
    const { run } = execution;
    if (!this.active.has(run.id)) return;
    const { type } = outcome;
    const error = type === "run_failed" ? outcome.error : undefined;
    const stopReason = type === "run_finished" ? outcome.stopReason : undefined;
    const status = terminalStatuses[type];
    const now = new Date(Math.max(Date.now(), Date.parse(run.startedAt) + 1)).toISOString();
    const artifacts = outcome.artifacts ?? run.artifacts;
    const content = execution.chunks.join("");
    const a2uiSurfaces = [...execution.surfaces.values()];

    this.journal.commit((append) => {
      const pending = this.database.listApprovals(run.id).filter((approval) => approval.status === "pending");
      const traceSteps = run.traceSteps.map((step): TraceStep => {
        if (step.status === "completed" || step.status === "failed") return step;
        return {
          ...step, durationMs: Math.max(0, Date.parse(now) - Date.parse(step.startedAt)),
          status: status === "COMPLETED" && step.status === "running" ? "completed" : "failed",
        };
      });
      const message = this.database.upsertMessage({
        id: randomUUID(), conversationId: run.conversationId, runId: run.id, role: "assistant", content,
        traceSteps, traceMetrics: run.traceMetrics, artifacts, a2uiSurfaces, createdAt: now,
      });
      this.updateStatus({ ...run, status, traceSteps, artifacts, finishedAt: now }, now, error);
      const conversation = this.database.getConversation(run.conversationId)!;
      if (conversation.activeRunId === run.id) {
        this.database.upsertConversation({ ...conversation, activeRunId: null, updatedAt: now });
      }
      const session = run.sessionId && this.database.getAgentSession(run.sessionId);
      const keepSession = status !== "FAILED" && !!session && session.supportsResume;
      if (session) {
        const sessionStatus = keepSession ? "idle" : status === "FAILED" ? "invalid" : "closed";
        this.database.upsertAgentSession({ ...session, status: sessionStatus, updatedAt: now });
      }
      for (const item of pending) {
        const approval = this.database.resolveApproval(item.id, "rejected", "The run ended", now)!;
        append(runEvent(run, "approval_resolved", { approvalId: approval.id, approval }, now));
      }
      append(runEvent(run, type, { message, content, artifacts, error, stopReason }, now));
      this.database.afterCommit(() => {
        this.active.delete(run.id);
        this.closeSession(execution, keepSession);
      });
    });
  }

  private closeSession(execution: Execution, keepSession: boolean): void {
    const { conversationId } = execution.run;
    const previous = this.closing.get(conversationId);
    const close = Promise.resolve().then(async () => {
      await previous?.catch(() => undefined);
      try {
        await execution.startup;
        execution.unsubscribe?.();
        if (execution.handle) await execution.provider.close(execution.handle.id);
      } finally {
        const previousSession = execution.previousSessionId && this.database.getAgentSession(execution.previousSessionId);
        const preserveWorktree = !execution.run.sessionId && previousSession && previousSession.status !== "invalid";
        if (!keepSession && !preserveWorktree) {
          if (execution.handle) this.openedSessions.delete(execution.handle.id);
          if (execution.worktree) await execution.worktree.manager.remove(execution.worktree.path, { force: true });
        }
      }
    }).finally(() => {
      if (this.closing.get(conversationId) === close) this.closing.delete(conversationId);
    });
    this.closing.set(conversationId, close);
    void close.catch(() => undefined);
  }

  private findSession(run: TaskRun, epoch: number): AgentSession | undefined {
    const row = this.database.sqlite.prepare(`
      SELECT session.id
      FROM task_runs AS prior
      JOIN agent_sessions AS session ON session.id = prior.session_id
      WHERE prior.conversation_id = ? AND prior.agent_id = ? AND prior.provider_id = ?
        AND session.agent_id = prior.agent_id AND session.provider_id = prior.provider_id
        AND session.compaction_epoch = ?
      ORDER BY prior.started_at DESC, prior.rowid DESC
      LIMIT 1
    `).get(run.conversationId, run.agentId, run.providerId, epoch);
    return typeof row?.id === "string" ? this.database.getAgentSession(row.id) : undefined;
  }

  private addConversationContext(run: TaskRun, content: string): string {
    const recent = this.database.sqlite.prepare(`
      SELECT role, substr(content, 1, 1000) AS excerpt
      FROM messages
      WHERE conversation_id = ? AND run_id IS NOT ? AND content <> ''
      ORDER BY seq DESC
      LIMIT 12
    `).all(run.conversationId, run.id);
    if (!recent.length) return content;
    const summary = recent.reverse().map(({ role, excerpt }) => `${role}: ${excerpt}`).join("\n");
    return `Recent conversation history:\n${summary}\n\nCurrent user request:\n${content}`;
  }

  private updateStatus(run: TaskRun, now: string, errorMessage?: string): void {
    this.database.upsertTaskRun(run);
    const task = this.database.getTask(run.taskId)!;
    this.database.upsertTask({ ...task, status: run.status, updatedAt: now, errorMessage: errorMessage ?? null });
  }

  private fail(execution: Execution, error: unknown): void {
    this.finish(execution, { type: "run_failed", error: error instanceof Error ? error.message : String(error) });
  }
}

function runEvent(run: TaskRun, type: TaskEvent["type"], payload: TaskEvent["payload"], createdAt: string): Omit<TaskEvent, "seq"> {
  return { id: randomUUID(), type, payload, createdAt, runId: run.id, taskId: run.taskId, conversationId: run.conversationId };
}

type StepUpdate = Pick<TraceStep, "id" | "kind"> & Partial<Pick<TraceStep, "label" | "status" | "detail">>;

function replaceSteps(current: TraceStep[], changes: StepUpdate[], now: string): TraceStep[] {
  const steps = new Map(current.map((step) => [step.id, step]));
  for (const change of changes) {
    const previous = steps.get(change.id);
    const startedAt = previous?.startedAt ?? now;
    steps.set(change.id, {
      id: change.id, kind: change.kind, label: change.label ?? previous?.label ?? "Tool",
      status: change.status ?? previous?.status ?? "running", detail: change.detail ?? previous?.detail,
      startedAt, durationMs: Math.max(0, Date.parse(now) - Date.parse(startedAt)),
    });
  }
  return [...steps.values()];
}

function formatDetail(value: unknown): string | undefined {
  return typeof value === "string" ? value : JSON.stringify(value);
}
