import { inputScope, UserInputs } from "./user-inputs.js";
import type { ReviewSelection } from "./local-review.js";
import { claimThread } from "./thread-claim.js";
import { dotProviderId } from "./agent-service.js";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  budgetPromptMemories, composePromptPrefix, encodePromptData, MemoryService, PromptComposer, recallPromptMemories, routineIdForTask, SkillEngine,
  type DreamAgent, type PromptMemory,
} from "@entra/cognition";
import {
  approvalAnswers, forgetMemoryApprovalTool, maxA2uiSurfaces, maxChatAttachmentBytes, TaskSchema, MessageSchema, parseWorkspaceItemId, validateA2uiSurface,
  type A2uiSurface, type ArtifactRef, type Agent, type AgentSession, type Approval, type AssistantInteraction, type Conversation,
  type ConversationRuntime, type ConversationThread, type Message, type QueuedChatPrompt, type ReplyPartQuote, type ReplyPosition,
  type Skill, type Task, type TaskEvent, type TaskRun, type TraceStep,
} from "@entra/contracts";
import { dockerIsolatedHome, SteerUnavailableError, type AgentProvider, type AgentSessionHandle, type NativeForkPoint, type NativeTurnPosition,
  type ProviderEvent, type SessionConfig, type ToolStatus, type Unsubscribe } from "@entra/providers";
import type { AssistantMessageRecord, ChannelDelivery, EntraDatabase, MessageRecord } from "@entra/storage";
import { AgentService } from "./agent-service.js";
import { interactionMessageId, type AssistantInboxItem, type AssistantMessaging, type AssistantMessageTools } from "./assistant-messaging.js";
import type { ChannelService, ChannelToolset } from "./channel-service.js";
import { archiveCompletedThread, threadEvent } from "./conversation-threads.js";
import { EventJournal, taskUpdatedEvent, type AppendEvent } from "./event-journal.js";
import { RunHistory } from "./run-history.js";
import { loadProjectPromptRules, prepareRunPromptSkills, promptAgentProfile, sessionPromptBudget, sessionPromptSections,
  withDelegationReminder, withSideConversationContext, type RunPromptSkills } from "./run-prompt.js";
import { openWorktree, RunArtifacts, type RunWorktree } from "./run-workspace.js";
import { ServiceError } from "./service-error.js";
import { ThreadCompactions, type ThreadSummarizer, type ThreadSummary } from "./thread-compactions.js";

export interface PromptRun {
  runId: string;
  taskId: string;
  conversationId: string;
}

export interface ApprovalResolution {
  rememberConnector?: boolean;
  approved: boolean;
  parameters?: Record<string, unknown>;
  note?: string;
}

export const localUserId = "user";

interface MemoryForgetRequest {
  preview(): { title: string; content: string };
  forget(): void;
}

type LocalApproval = Pick<Approval, "toolName" | "summary" | "commandOrArgs" | "riskLevel">;

interface PendingLocalApproval {
  remember?: () => void;
  memory?: MemoryForgetRequest;
  resolve(approved: boolean): void;
}

export interface RunMcpContext {
  run: TaskRun;
  userId: string;
  historyAfterSeq: number;
  authorize(call: boolean): boolean;
  requestForgetMemory(request: MemoryForgetRequest, signal: AbortSignal): Promise<boolean>;
  connectorFence?: () => () => boolean;
  requestConnectorApproval(request: LocalApproval, signal: AbortSignal, remember?: () => void): Promise<boolean>;
  recordSkillRead?(skill: Skill): void;
  assistantTools?: AssistantMessageTools;
  channelTools?: ChannelToolset;
  publishUser?(content:string, kind:"ack"|"progress"|"final", to?:"dm", reviews?:ReviewSelection[], intent?:"progress"|"attention"|"result"): {messageId:string};
  publishChannel?(id:string,content:string): {messageId:string};
  fromAssistant?: boolean;
  readThreadHistory?: (threadId: string) => number;
  historyThreads?: () => { floor: number; id: string; title: string; kind: ConversationThread["kind"]; archived: boolean }[];
}

interface RunMcpBinding {
  server: NonNullable<SessionConfig["mcpServers"]>[number];
  catalog?(): Promise<{version:string;connectors:string}>;
  revoke(): void;
}

export interface ExecutionCoordinatorOptions {
  worktrees?: boolean;
  userId?: string;
  promptComposer?: Pick<PromptComposer, "compose">;
  memoryService?: Pick<MemoryService, "listMemories"> & Partial<Pick<MemoryService, "autonomousIds">>;
  loadAuthoritativeProjectRules?: (workspacePath: string) => string;
  dreamAgent?: Pick<DreamAgent, "run">;
  onDreamError?: (error: unknown) => void;
  skills?: SkillEngine;
  assistantMessaging?: AssistantMessaging;
  channels?: ChannelService;
  summarizeThread?: ThreadSummarizer;
  checkNativeAction?: (run: TaskRun) => void;
  toolCatalogVersion?: () => string;
  mountMcp?: (context: RunMcpContext) => RunMcpBinding;
  permissionMode?: (id: string) => SessionConfig["permissionMode"];
  runtimeConnectorsAsk?: (providerId: string) => boolean;
  runtimeConnectorsDisabled?: (providerId: string) => boolean;
  workspaceInbox?: (run: TaskRun, historyAfterSeq: number) => { request?: AssistantInboxItem; replies: AssistantInboxItem[] };
  workspaceInteraction?: (run: TaskRun) => AssistantInteraction | undefined;
  onConversationReleased?: (conversationId: string) => void;
  isTrackedTask?: (task: Task) => boolean;
  enqueueChatPrompt?: (conversation: Conversation, content: string, options: {
    id: string; checkpointJson: string; createdAt: string;
  }) => Task;
}

function agyModelFailure(providerId: string, error?: string | null) {
  return providerId === "antigravity-acp" && !!error &&
    /Antigravity model (configuration unavailable|not listed)|failed to get model config|loadCodeAssist.*EOF|unknown model key MODEL_PLACEHOLDER_|^EOF$/iu.test(error);
}

type TerminalEvent = Extract<ProviderEvent, { type: "run_finished" | "run_failed" | "run_cancelled" }>;
type TerminalOutcome = ({ type: "run_finished"; stopReason?: string; nativeTurn?: NativeTurnPosition }
  | { type: "run_failed"; error: string }
  | { type: "run_cancelled" }) & { artifacts?: TaskRun["artifacts"] };

type ReplyContext = { message: Message; part?: ReplyPartQuote };

interface PromptOptions {
  runId?: string;
  trackWorkspaceUpdate?: boolean;
  followUpMode?: "steer" | "queue";
  attachments?: { name: string; mimeType: string; content: Buffer }[];
}

type ChatSubmission = PromptRun
  | (PromptRun & { requestId: string; delivery: "steered" })
  | { requestId: string; taskId: string; conversationId: string; delivery: "queued" | "unconfirmed" };

type QueuedPrompt = {
  pendingSteer?: string;
  withdrawn?: boolean;
  steerUnsupported?: boolean;
  type: "chat-prompt";
  artifacts: ArtifactRef[];
  replyToMessageId?: string;
  replyToContent?: string;
  replyToPart?: ReplyPartQuote;
};

function isSteerImage(file: { mimeType: string }) {
  return /^image\/(?:png|jpeg|gif|webp)$/u.test(file.mimeType);
}

export function queuedPrompt(task?: Task): QueuedPrompt | undefined {
  if (!task?.checkpointJson) return;
  try {
    const entry = JSON.parse(task.checkpointJson) as QueuedPrompt | null;
    if (entry?.type === "chat-prompt" && Array.isArray(entry.artifacts)) return entry;
  } catch {
    // Other task checkpoints may use a different format.
  }
}

function withReplyContext(content: string, replyTo?: ReplyContext) {
  if (!replyTo) return content;
  return [
    "<reply_context>",
    encodePromptData({ messageId: replyTo.message.id, role: replyTo.message.role, partIndex: replyTo.part?.index,
      content: replyTo.part?.content ?? replyTo.message.content.slice(0, 4000) }),
    "</reply_context>",
    "Use the quoted text to understand what the user is referring to. Answer the request below in this conversation.",
    ...(!replyTo.part ? ["If you need the full quoted message, use history_read with its messageId when the tool is available."] : []),
    "", content,
  ].join("\n");
}

const pendingStopLifetimeMs = 60_000;
const maxPendingStops = 1024;

type RunBoundary =
  | { kind: "reply"; itemId: string }
  | { kind: "user"; messageId: string; stepEnd: number };

interface Execution {
  newUserRequest?: boolean;
  run: TaskRun;
  replyTo?: ReplyContext;
  attachments?: ArtifactRef[];
  disposePromptAttachments?: () => void;
  leaseOwner?: string;
  provider: AgentProvider;
  workspacePath: string;
  home: string;
  steerEvents?: ProviderEvent[];
  replyBoundary?: string;
  backgroundInput?: boolean;
  preempted?: "preempted_by_user" | "preempted_by_immediate";
  acceptedMainInput?: boolean;
  pendingDispatchInput?: string;
  channelSteerDeclined?: boolean;
  replies: Map<string, { messageId: string; stepEnd: number; chunks: string[]; position: ReplyPosition }>;
  boundaries: RunBoundary[];
  surfaces: Map<string, A2uiSurface>;
  worktree?: RunWorktree;
  previousSessionId?: string;
  handle?: AgentSessionHandle;
  unsubscribe?: Unsubscribe;
  startup?: Promise<void>;
  cancellation?: Promise<boolean>;
  completion?: Promise<void>;
  closing?: Promise<void>;
  submitted?: boolean;
  recall?: PromptMemory[];
  profileDelivery?: { ids:string; hash:string };
  recallChanged?: boolean;
  contextFull?: boolean;
  historyScope?: { key: string; floor: number };
  settled?: () => void;
  promptSkills?: RunPromptSkills;
  commands?: Map<string, { command: string; output: string }>;
  skillReadCalls?: Map<string, string[]>;
  toolSkillReads?: Set<string>;
  mcpSkillReads?: Map<string, Skill>;
  mcp?: RunMcpBinding;
  localApprovals?: Map<string, PendingLocalApproval>;
  approvalDelivery?: { id: string; events: ProviderEvent[]; promise: Promise<Approval> };
  assistantRequest?: AssistantMessageRecord;
  channelDelivery?: ChannelDelivery;
  explicitChannel?: boolean;
  privateReview?: boolean;
  sent?: Map<string,string>;
  formal?: {id:string;final:boolean};
  reminded?: boolean;
  hasCommentary?: boolean;
  commentary?: Map<string,string>;
  disposeAssistantInbox?: () => void;
  inboxReplyIds?: ReadonlySet<string>;
}

interface PromptBaseline {
  epoch: number;
  access_key: string;
  system_prompt: string;
  prefix_hash: string;
  session_id: string | null;
  recall: string;
  history_after_seq: number;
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
    private readonly journal?: EventJournal,
  ) {}

  listConversations(): Conversation[] {
    return this.database.listConversations();
  }

  createConversation(agentId: string, title: string, scope?: {
    kind: ConversationThread["kind"]; id?: string; spaceId?: string; parentThreadId?: string; branchMessageId?: string;
    workspaceOrigin?: NonNullable<ConversationThread["workspaceOrigin"]>;
    runtimeOverride?: ConversationRuntime | null;
  }): Conversation {
    const agent = this.agents.getAgent(agentId);
    if (agent.providerId === dotProviderId && scope?.kind !== "channel" && this.database.defaultConversation(agentId))
      throw new ServiceError(409, "Dot uses one main conversation");
    const explicitRuntime = scope?.runtimeOverride !== undefined;
    if (explicitRuntime) {
      if (agent.providerId === dotProviderId) throw new ServiceError(409, "External Bots cannot switch runtimes");
      if (scope.runtimeOverride) this.agents.getProvider(scope.runtimeOverride.providerId);
    }
    const runtimeOverride = explicitRuntime
      ? (scope.runtimeOverride && { ...scope.runtimeOverride, reasoningEffort: scope.runtimeOverride.reasoningEffort ?? null })
      : undefined;
    const now = new Date().toISOString();
    return this.database.transaction(() => {
      const conversation = this.database.upsertConversation({
        id: scope?.id ?? randomUUID(), title: title.trim() || "New conversation", agentId,
        projectId: agent.projectId, workspacePath: agent.workspacePath, compactionEpoch: 0,
        ...(explicitRuntime ? { runtimeOverride } : {}),
        createdAt: now, updatedAt: now,
      }, scope ? {
        kind: scope.kind, spaceId: scope.spaceId, parentThreadId: scope.parentThreadId,
        branchMessageId: scope.branchMessageId, workspaceOrigin: scope.workspaceOrigin, explicitRuntime,
      } : undefined);
      this.journal?.append(threadEvent(this.database.getThread(conversation.id)!));
      return conversation;
    });
  }

  createSideThread(parentId: string, title: string, branchMessageId?: string, options?: {
    id?: string; workspaceOrigin?: NonNullable<ConversationThread["workspaceOrigin"]>;
    runtimeOverride?: ConversationRuntime | null;
  }) {
    return this.database.transaction(() => {
      const parent = this.getConversation(parentId);
      const parentThread = this.database.getThread(parent.id)!;
      if (branchMessageId !== undefined && parentThread.kind !== "side") {
        throw new ServiceError(409, "Only workspace chats can branch from a message.");
      }
      // Only internal task dispatch can create a fresh, history-free child of a channel thread.
      const dispatch = options?.workspaceOrigin === "bot" && !!options.id && !branchMessageId;
      if ((parentThread.kind === "channel" && !dispatch) || (parentThread.archivedAt &&
        (parentThread.kind !== "main" || branchMessageId !== undefined))) {
        throw new ServiceError(409, "Open a private thread before creating a side thread.");
      }
      const boundary = branchMessageId === undefined ? undefined : this.database.getMessage(branchMessageId);
      if (branchMessageId && (!boundary || boundary.conversationId !== parent.id || this.database.isHiddenBackgroundWaitPrompt(boundary.id))) {
        throw new ServiceError(404, "The branch point was not found in this thread.");
      }
      const floor = boundary ? this.execution.branchHistoryFloor(parent) : 0;
      if (boundary && boundary.seq <= floor) throw new ServiceError(403, "The branch point is outside this thread's available history.");
      const summary = boundary ? this.execution.branchSummary(parent, boundary.seq) : undefined;
      const conversation = this.createConversation(parent.agentId, title, {
        kind: "side", ...options, spaceId: parentThread.spaceId, parentThreadId: parentId, branchMessageId,
      });
      const sources = new Map<string, string>();
      if (boundary) {
        for (const item of this.database.listMessages(parent.id)) {
          if (item.seq <= floor || item.seq > boundary.seq || item.assistantInteraction?.approvalId) continue;
          const id = randomUUID();
          const replyToMessageId = item.replyToMessageId ? sources.get(item.replyToMessageId) : undefined;
          this.database.upsertMessage({
            id, conversationId: conversation.id, role: item.role, content: item.content,
            createdAt: item.createdAt, artifacts: item.artifacts, assistantInteraction: item.assistantInteraction,
            replyToMessageId, replyToPart: replyToMessageId ? item.replyToPart : undefined,
          });
          this.database.recordBranchSource(id, item.id);
          sources.set(item.id, id);
        }
      }
      if (summary) this.execution.inheritSummary(conversation, summary, sources);
      return { conversation, thread: this.database.getThread(conversation.id)! };
    });
  }

  setThreadArchive(id: string, { archived, autoArchive }: { archived?: boolean; autoArchive?: boolean }): ConversationThread {
    return this.database.transaction(() => {
      const thread = this.database.getThread(this.getConversation(id).id)!;
      if (thread.kind === "channel") throw new ServiceError(409, "Manage channel threads from their channel.");
      if (thread.kind === "main" && archived) throw new ServiceError(409, "Main conversations cannot be archived.");
      if (autoArchive !== undefined && (thread.kind !== "side" || thread.workspaceOrigin !== "bot")) {
        throw new ServiceError(409, "Automatic archiving is only available for Bot-created workspaces.");
      }
      if (archived && (this.database.getConversation(id)?.activeRunId ||
        this.database.listTasks({ conversationId: id }).some(({ status }) =>
          status !== "CREATED" && status !== "COMPLETED" && status !== "FAILED" && status !== "CANCELLED"))) {
        throw new ServiceError(409, "Finish or cancel the queued and active work before archiving.");
      }
      const archivedAt = archived === undefined ? thread.archivedAt
        : archived ? thread.archivedAt ?? new Date().toISOString() : null;
      const updated = this.database.archiveThread(id, archivedAt, autoArchive)!;
      this.journal?.append(threadEvent(updated));
      return updated;
    });
  }

  listMessages(conversationId: string): Message[] {
    this.getConversation(conversationId);
    return this.database.listMessages(conversationId).map((message) => MessageSchema.parse(message));
  }

  latestEditableMessageId(conversationId: string): string | undefined {
    return this.execution.latestEditableMessageId(conversationId);
  }

  startPromptRun(conversationId: string, content: string, replyToMessageId?: string, replyToPartIndex?: number,
    options?: PromptOptions): PromptRun {
    const { conversation, replyTo } = this.promptContext(conversationId, replyToMessageId, replyToPartIndex);
    return this.execution.startPromptRun(conversation, content, replyTo, options);
  }

  submitChatPrompt(conversationId: string, content: string, replyToMessageId?: string, replyToPartIndex?: number,
    options?: PromptOptions): Promise<ChatSubmission> {
    return this.execution.submitChatPrompt(conversationId, content,
      () => this.promptContext(conversationId, replyToMessageId, replyToPartIndex), options);
  }

  queuedChatPrompts(conversationId: string, visibleIds: ReadonlySet<string>): QueuedChatPrompt[] {
    const steerRunId = this.execution.steerableRunId(conversationId);
    return this.database.listTasks({ conversationId }).sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .flatMap((task): QueuedChatPrompt[] => {
      const queued = queuedPrompt(task);
      if (!queued || queued.withdrawn) return [];
      const { id, description: content, status } = task;
      // A saved quote can outlive the visible history. Never expose checkpoint text.
      const quote = queued.replyToMessageId && visibleIds.has(queued.replyToMessageId)
        ? { replyToMessageId: queued.replyToMessageId, replyToPartIndex: queued.replyToPart?.index }
        : {};
      if (queued.pendingSteer && status === "FAILED")
        return [{ ...quote, id, content, artifacts:queued.artifacts, status:"failed", deliveryUnknown:true}];
      if (status === "QUEUED") return [{
        ...quote, id, content, artifacts: queued.artifacts, status: "queued", steerUnsupported: queued.steerUnsupported,
        steerRunId: queued.artifacts.every(isSteerImage) ? steerRunId : undefined,
      }];
      if ((status === "FAILED" || status === "CANCELLED") && !this.database.getMessage(id)) {
        return [{ ...quote, id, content, artifacts: queued.artifacts, status: status === "FAILED" ? "failed" : "cancelled" }];
      }
      return [];
    });
  }

  promptContext(conversationId: string, replyToMessageId?: string, replyToPartIndex?: number) {
    if (this.database.getThread(conversationId)?.kind === "channel") {
      throw new ServiceError(409, "Send messages from the channel.");
    }
    const conversation = this.getConversation(conversationId);
    const target = replyToMessageId ? this.database.getMessage(replyToMessageId) : undefined;
    if (replyToMessageId && (target?.conversationId !== conversation.id || this.database.isHiddenBackgroundWaitPrompt(target.id))) {
      throw new ServiceError(404, "The reply target was not found in this conversation.");
    }
    if (target && target.seq <= this.execution.branchHistoryFloor(conversation)) {
      throw new ServiceError(403, "The reply target is outside this thread's available history.");
    }
    let part: ReplyPartQuote | undefined;
    if (replyToPartIndex !== undefined) {
      const quoted = target && this.database.listReplyParts(conversation.id, target.id)[target.id]?.[replyToPartIndex];
      if (quoted === undefined) throw new ServiceError(404, "The selected reply part was not found in this conversation.");
      part = { index: replyToPartIndex, content: quoted.slice(0, 4000) };
    }
    return { conversation, replyTo: target ? { message: target, part } : undefined };
  }

  reprocessMessage(conversationId: string, messageId: string, expectedRunId: string, content: string): Promise<PromptRun> {
    return this.execution.reprocessMessage(this.getConversation(conversationId), messageId, expectedRunId, content);
  }

  dispatchA2uiAction(conversationId: string, content: string, enqueue: (conversation: Conversation) => Task) {
    const conversation = this.getConversation(conversationId);
    const thread = this.database.getThread(conversationId);
    if (!(thread?.kind === "task" && thread.archivedAt)) {
      if (!conversation.activeRunId) return this.startPromptRun(conversationId, content);
      this.execution.checkPrompt(conversation, content);
    }
    return { taskId: enqueue(conversation).id, queued: true as const };
  }

  startTaskRun(task: Task, run: TaskRun): Promise<void> {
    return this.execution.startTaskRun(this.getConversation(run.conversationId), task, run);
  }

  expireTaskRun(runId: string, leaseOwner: string, status: "FAILED" | "CANCELLED"): void {
    this.execution.expireTaskRun(runId, leaseOwner, status);
  }

  yieldForImmediate(runId:string) {
    return this.execution.yieldForImmediate(runId);
  }

  cancelTaskRun(runId: string): Promise<boolean> {
    return this.execution.cancelRun(runId);
  }

  cancelRun(conversationId: string, runId?: string): Promise<boolean> {
    const conversation = this.getConversation(conversationId);
    return runId ? this.execution.stopPrompt(conversation, runId) : this.execution.cancelRun(conversation.activeRunId);
  }

  resolveApproval(id: string, resolution: ApprovalResolution): Promise<Approval> {
    return this.execution.resolveApproval(id, resolution);
  }

  getMemoryApprovalPreview(id: string) {
    return this.execution.getMemoryApprovalPreview(id);
  }

  getRunTrace(id: string) {
    const run = this.database.getTaskRun(id);
    if (!run) throw new ServiceError(404, `Run ${id} was not found`);
    const traceSteps = this.database.runSteps(run);
    return { run: { ...run, traceSteps }, traceMetrics: run.traceMetrics ?? null, traceSteps };
  }

  private getConversation(id: string): Conversation {
    const conversation = this.database.getConversation(id);
    if (!conversation) throw new ServiceError(404, `Conversation ${id} was not found`);
    return conversation;
  }
}

export class ExecutionCoordinator {
  private readonly userInputs: UserInputs;
  private readonly active = new Map<string, Execution>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly reprocessing = new Set<string>();
  private readonly pendingStops = new Map<string, number>();
  private readonly dreaming = new Set<Promise<void>>();
  private readonly openedSessions = new Set<string>();
  private readonly artifacts: RunArtifacts;
  private readonly history: RunHistory;
  private readonly compactions: ThreadCompactions;
  private readonly memoryService: Pick<MemoryService, "listMemories"> & Partial<Pick<MemoryService, "autonomousIds">>;
  private readonly userId: string;
  private readonly skills: SkillEngine;
  private readonly ownsSkills: boolean;
  private readonly chatSubmissions = new Map<string, Promise<unknown>>();
  private stopping = false;

  constructor(
    private readonly database: EntraDatabase,
    private readonly agents: AgentService,
    private readonly journal: EventJournal,
    private readonly options: ExecutionCoordinatorOptions = {},
  ) {
    this.artifacts = new RunArtifacts(agents.files);
    this.history = new RunHistory(database);
    this.compactions = new ThreadCompactions(database, options.summarizeThread);
    this.memoryService = options.memoryService ?? new MemoryService(database, agents.files);
    this.userId = options.userId ?? localUserId;
    this.skills = options.skills ?? new SkillEngine(database, agents.files);
    this.ownsSkills = !options.skills;
    if (options.channels) {
      options.channels.appendToMember = (taskId, threadId, text) => {
        const id = this.database.getConversation(threadId)?.activeRunId;
        const current = id && this.active.get(id);
        if (!current || current.run.taskId !== taskId || !current.channelDelivery || current.channelSteerDeclined ||
            !current.handle?.supportsSteer || !current.provider.steer || !current.historyScope ||
            !this.canUseRun(current, current.historyScope.key, true)) return;
        return current.provider.steer(current.handle.id, { runId: current.run.id, text }).catch(error => {
          // A refused input keeps its queue position. A later message or a late
          // prompt() resolution must not resubmit it to this same turn.
          current.channelSteerDeclined = true;
          throw error;
        });
      };
    }
    this.userInputs = new UserInputs(database.sqlite);
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS prompt_snapshots(
        conversation TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        prefix_hash TEXT NOT NULL, rules_hash TEXT NOT NULL, profile_ids TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivered_profiles(
        conversation TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        session TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_notifications(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        intent TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, read_at TEXT);
      CREATE TABLE IF NOT EXISTS notification_attempts(
        message_id TEXT NOT NULL REFERENCES message_notifications(message_id) ON DELETE CASCADE,
        device TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(message_id,device));
      CREATE TABLE IF NOT EXISTS cognition_prompt_baselines (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL,
        access_key TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        prefix_hash TEXT NOT NULL,
        session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
        recall TEXT NOT NULL DEFAULT '[]',
        history_after_seq INTEGER NOT NULL DEFAULT 0
      )
    `);
    if (!database.sqlite.prepare("PRAGMA table_info(cognition_prompt_baselines)").all()
      .some(({ name }) => name === "history_after_seq")) {
      database.sqlite.exec("ALTER TABLE cognition_prompt_baselines ADD COLUMN history_after_seq INTEGER NOT NULL DEFAULT 0");
    }
  }

  async reprocessMessage(conversation: Conversation, messageId: string, expectedRunId: string, content: string): Promise<PromptRun> {
    const id = conversation.id;
    if (this.reprocessing.has(id)) throw new ServiceError(409, "This conversation is already reprocessing a message");
    this.checkPrompt(conversation, content);
    const previous = this.editableMessage(id, messageId, expectedRunId);
    if (previous.seq <= this.branchHistoryFloor(conversation)) {
      throw new ServiceError(403, "The message is outside this thread's available history.");
    }
    if (conversation.activeRunId && conversation.activeRunId !== expectedRunId) {
      throw new ServiceError(409, "Wait for the current run to finish before editing.");
    }
    this.reprocessing.add(id);
    try {
      if (conversation.activeRunId) await this.cancelRun(expectedRunId);
      const current = this.database.getConversation(id)!;
      const source = previous.replyToMessageId ? this.database.getMessage(previous.replyToMessageId) : undefined;
      return this.startPromptRun(current, content, source ? { message: source, part: previous.replyToPart ?? undefined } : undefined,
        {}, previous);
    } finally {
      this.reprocessing.delete(id);
      if (!this.stopping && !this.database.getConversation(id)?.activeRunId) this.options.onConversationReleased?.(id);
    }
  }

  latestEditableMessageId(conversationId: string): string | undefined {
    const thread = this.database.getThread(conversationId);
    if (thread?.kind === "channel" || thread?.archivedAt) return;
    const latest = this.database.sqlite.prepare(
      `SELECT id, run_id FROM messages WHERE conversation_id = ? AND role = 'user' AND ${this.database.visibleMessagesFilter("messages")} ORDER BY seq DESC LIMIT 1`,
    ).get(conversationId);
    if (typeof latest?.run_id !== "string" || typeof latest.id !== "string") return;
    // Direct prompts record run_started before their initial task update. Scheduled tasks record the claim first.
    const firstEvent = this.database.sqlite.prepare(
      "SELECT type FROM task_events WHERE run_id = ? AND type IN ('run_started', 'task_updated') ORDER BY seq LIMIT 1",
    ).get(latest.run_id);
    if (firstEvent?.type === "run_started") {
      const first = this.database.sqlite.prepare(
        `SELECT id FROM messages WHERE run_id = ? AND role = 'user' AND ${this.database.visibleMessagesFilter("messages")} ORDER BY seq LIMIT 1`,
      ).get(latest.run_id);
      if (first?.id === latest.id) return latest.id;
    }
  }

  private editableMessage(conversationId: string, messageId: string, expectedRunId: string): MessageRecord {
    const message = this.database.getMessage(messageId);
    if (message?.runId !== expectedRunId || this.latestEditableMessageId(conversationId) !== messageId) {
      throw new ServiceError(409, "Only the latest unchanged message you sent can be edited.");
    }
    return message;
  }

  stopPrompt(conversation: Conversation, runId: string): Promise<boolean> {
    if (conversation.activeRunId === runId) return this.cancelRun(runId);
    if (this.database.getTaskRun(runId)) return Promise.resolve(false);

    // The cancel can arrive ahead of its prompt on another HTTP connection.
    const now = Date.now();
    for (const [key, expires] of this.pendingStops) {
      if (expires <= now) this.pendingStops.delete(key);
    }
    const key = `${conversation.id}:${runId}`;
    if (!this.pendingStops.has(key) && this.pendingStops.size >= maxPendingStops) {
      throw new ServiceError(429, "Too many pending stops. Try again shortly.");
    }
    this.pendingStops.set(key, now + pendingStopLifetimeMs);
    return Promise.resolve(true);
  }

  startPromptRun(conversation: Conversation, content: string, replyTo?: ReplyContext, options: PromptOptions = {},
    replacement?: MessageRecord): PromptRun {
    if (!replacement && this.reprocessing.has(conversation.id)) {
      throw new ServiceError(409, "This conversation is reprocessing a message");
    }
    const hasAttachments = !!(replacement?.artifacts?.length || options.attachments?.length);
    const prompt = content.trim() ? content : hasAttachments ? "See the attached files." : content;
    const { agent, workspacePath, accessKey, provider, home } = this.prepareExecution(conversation, prompt);
    const now = new Date().toISOString();
    const task: Task = {
      id: randomUUID(), conversationId: conversation.id, agentId: agent.id, title: conversation.title,
      description: content, status: "QUEUED", priority: "medium", attemptCount: 0, maxAttempts: 3, source: "chat",
      createdAt: now, updatedAt: now,
    };
    const runId = options.runId ?? randomUUID();
    this.journal.commit((append) => {
      // Re-read under the write lock so stale callers cannot start a second run.
      const current = this.database.getConversation(conversation.id);
      if (!current) throw new ServiceError(404, `Conversation ${conversation.id} was not found`);
      if (this.database.getThread(current.id)?.archivedAt) throw new ServiceError(409, "Reopen this workspace before sending.");
      if (current.activeRunId) throw new ServiceError(409, "This conversation already has an active run");
      if (this.database.getTaskRun(runId)) throw new ServiceError(409, "This run ID has already been used.");
      this.userInputs.record(current.id,runId);
      this.userInputs.bind(task.id,inputScope(this.database,current.id));
      const { running: savedTask, run } = claimThread(this.database, task, current, provider.id, now, runId);
      const execution: Execution = { run, provider, home, workspacePath, replies: new Map(), boundaries: [], surfaces: new Map(), replyTo };
      execution.newUserRequest = !replacement || replacement.content !== content;
      execution.attachments = replacement?.artifacts ?? options.attachments?.map(({ name, content, mimeType }) =>
        this.artifacts.importArtifact(name, "file", content, mimeType, maxChatAttachmentBytes));
      let message: MessageRecord;
      if (replacement) {
        this.editableMessage(current.id, replacement.id, replacement.runId!);
        message = this.database.upsertMessage({ ...replacement, content, runId: run.id });
        const previous = this.database.getTaskRun(replacement.runId!);
        const retryModel = previous?.status === "FAILED" && replacement.content === content &&
          agyModelFailure(previous.providerId, this.database.getTask(previous.taskId)?.errorMessage);
        if (!retryModel) this.database.sqlite.prepare("UPDATE cognition_prompt_baselines SET session_id = NULL WHERE conversation_id = ?").run(current.id);
      } else {
        message = this.savePrompt(run, content, { replyTo, artifacts: execution.attachments });
      }
      const replacedRun = replacement?.runId ? this.database.getTaskRun(replacement.runId) : undefined;
      const replacedUpdate = replacedRun && this.database.findAssistantMessage({ taskId: replacedRun.taskId });
      const root = replacedUpdate?.promptMessageId && replacedUpdate.targetTaskId
        ? this.database.getTask(replacedUpdate.targetTaskId) : this.workspacePromptTask(current, options);
      if (root) this.options.assistantMessaging?.linkWorkspacePrompt(savedTask, root, message.id, run);
      append(runEvent(run, "run_started", {}, now));
      append(taskUpdatedEvent(savedTask, run.id));
      this.database.afterCommit(() => {
        this.active.set(run.id, execution);
        const key = `${current.id}:${run.id}`;
        const stopped = (this.pendingStops.get(key) ?? 0) > Date.now();
        this.pendingStops.delete(key);
        if (stopped) this.complete(execution, { type: "run_cancelled" });
        else this.launch(execution, agent, current, accessKey, prompt);
      });
    });
    return { runId, taskId: task.id, conversationId: conversation.id };
  }

  submitChatPrompt(conversationId: string, content: string, context: () => { conversation: Conversation; replyTo?: ReplyContext },
    options: PromptOptions = {}): Promise<ChatSubmission> {
    return this.serializeSubmission(conversationId, () => {
      const { conversation, replyTo } = context();
      return this.deliverChatPrompt(conversation, content, replyTo, options);
    });
  }

  steerableRunId(conversationId: string) {
    if (this.database.getThread(conversationId)?.kind === "main") return;
    const id = this.database.getConversation(conversationId)?.activeRunId;
    const active = id && this.active.get(id);
    return active && active.handle?.supportsSteer !== false && active.provider.steer && !active.cancellation && !active.completion ? active.run.id : undefined;
  }

  steerQueuedPrompt(conversationId: string, requestId: string, runId: string) {
    return this.serializeSubmission(conversationId, () => {
      const conversation = this.database.getConversation(conversationId);
      const task = this.database.getTask(requestId);
      const queued = queuedPrompt(task);
      if (!conversation || task?.conversationId !== conversationId || task.source !== "chat" || !queued)
        throw new ServiceError(404, "Queued message not found.");
      if (task.status !== "QUEUED" || conversation.activeRunId !== runId || this.steerableRunId(conversationId) !== runId)
        throw new ServiceError(409, "The message or active turn changed.");
      const replyTo = this.queuedReplyContext(conversation, queued);
      const attachments = queued.artifacts.map(({ id, name, mimeType }) => ({
        name, mimeType, content: this.artifacts.read(id).content,
      }));
      return this.deliverChatPrompt(conversation, task.description, replyTo,
        { runId: requestId, followUpMode: "steer", attachments }, queued);
    });
  }

  // Serialize with promotion: a provider may already be accepting an item still marked QUEUED.
  withdrawQueuedPrompt(conversationId: string, requestId: string) {
    return this.serializeSubmission(conversationId, async () => this.journal.commit(append => {
      const task = this.database.getTask(requestId);
      const queued = queuedPrompt(task);
      if (!task || task.conversationId !== conversationId || task.source !== "chat" || !queued)
        throw new ServiceError(404, "Queued message not found.");
      if (task.status === "CANCELLED" && queued.withdrawn) return { withdrawn: true };
      if (task.status !== "QUEUED" || task.attemptCount !== 0 || this.database.getMessage(requestId))
        throw new ServiceError(409, "The message has left the queue.");
      const saved = this.database.upsertTask({
        ...task, status: "CANCELLED", updatedAt: new Date().toISOString(),
        checkpointJson: JSON.stringify({ ...queued, withdrawn: true }),
      });
      append(taskUpdatedEvent(saved));
      return { withdrawn: true };
    }));
  }

  resolveSteer(conversationId: string, requestId: string, received: boolean) {
    return this.serializeSubmission(conversationId, async () => this.journal.commit(append => {
      const task = this.database.getTask(requestId);
      const pending = queuedPrompt(task);
      if (!task || task.source !== "chat" || task.conversationId !== conversationId || !pending)
        throw new ServiceError(404, "Message not found");
      const runId = pending.pendingSteer;
      const run = runId && this.database.getTaskRun(runId);
      if (!run || run.conversationId !== conversationId || task.status !== "FAILED")
        throw new ServiceError(409, "Delivery was already resolved");
      const now = new Date().toISOString();
      if (received) {
        const record = this.database.findAssistantMessage({taskId:requestId});
        if (record) this.database.updateAssistantMessage(record.id, {steeredRunId:run.id});
        const message = this.database.upsertMessage({ id:requestId, conversationId, runId:run.id, role:"user",
          content:task.description, createdAt:task.createdAt, artifacts:pending.artifacts,
          replyToMessageId:pending.replyToMessageId, replyToPart:pending.replyToPart });
        const active = this.active.get(run.id);
        const stepEnd = active ? active.run.traceSteps.length : undefined;
        append(runEvent(run, "message_added", { message, ...(stepEnd !== undefined && { stepEnd }) }, now));
        if (active && stepEnd !== undefined) {
          active.boundaries.push({ kind: "user", messageId: message.id, stepEnd });
          if (this.database.getThread(conversationId)?.kind !== "main") active.replyBoundary = requestId;
        }
      }
      const saved = this.database.upsertTask({ ...task, status:received ? "COMPLETED" : "QUEUED",
        errorMessage:null, updatedAt:now, checkpointJson:JSON.stringify({...pending,pendingSteer:undefined}) });
      append(taskUpdatedEvent(saved));
      if (!received) this.database.afterCommit(() => this.options.onConversationReleased?.(conversationId));
      return {received};
    }));
  }

  private serializeSubmission<T>(conversationId: string, submit: () => Promise<T>) {
    const predecessor = this.chatSubmissions.get(conversationId);
    const pending = (predecessor ? predecessor.catch(() => undefined) : Promise.resolve()).then(submit).finally(() => {
      if (this.chatSubmissions.get(conversationId) === pending) this.chatSubmissions.delete(conversationId);
    });
    this.chatSubmissions.set(conversationId, pending);
    return pending;
  }

  private workspacePromptTask(conversation: Conversation, options: PromptOptions): Task | undefined {
    const { assistantMessaging, isTrackedTask } = this.options;
    if (options.trackWorkspaceUpdate && isTrackedTask) return assistantMessaging?.workspacePromptTask(conversation, isTrackedTask);
  }

  private async deliverChatPrompt(conversation: Conversation, content: string, replyTo: ReplyContext | undefined,
    options: PromptOptions, promotion?: QueuedPrompt): Promise<ChatSubmission> {
    const { id: conversationId } = conversation;
    const requestId = options.runId ?? randomUUID();
    const inputFiles = options.attachments ?? [];
    this.checkPrompt(conversation, content.trim() || (inputFiles.length ? "See the attached files." : ""));
    if (this.reprocessing.has(conversationId)) throw new ServiceError(409, "This conversation is reprocessing a message");

    const queueReceipt = (task: Task) => ({ requestId, taskId: task.id, conversationId, delivery: queuedPrompt(task)?.pendingSteer ? "unconfirmed" as const : "queued" as const });
    const queuedTask = this.database.getTask(requestId);
    const queued = queuedPrompt(queuedTask);
    const priorRun = this.database.getTaskRun(requestId);
    const priorMessage = this.database.getMessage(requestId) ?? (priorRun &&
      this.database.listMessages(conversationId).find((message) => message.role === "user" && message.runId === priorRun.id));
    if (!promotion && (queuedTask || priorRun || priorMessage)) {
      const record = queued && queuedTask ? { ...queued, content: queuedTask.description, conversationId: queuedTask.conversationId }
        : priorMessage;
      const files = record?.artifacts ?? [];
      if (record?.conversationId !== conversationId || record.content !== content ||
          (record.replyToMessageId ?? undefined) !== replyTo?.message.id ||
          record.replyToPart?.index !== replyTo?.part?.index || files.length !== inputFiles.length ||
          !files.every((file, index) => file.name === inputFiles[index].name && file.mimeType === inputFiles[index].mimeType &&
            this.artifacts.read(file.id).content.equals(inputFiles[index].content))) {
        throw new ServiceError(409, "This message request ID has already been used");
      }
      if (queued && queuedTask && !priorMessage) return queueReceipt(queuedTask);
      // A queued prompt may already be running by the time its HTTP receipt is retried.
      // A separate run with the reservation as its task is not a native steer.
      if (queuedTask && priorMessage?.runId && this.database.getTaskRun(priorMessage.runId)?.taskId===requestId)
        return queueReceipt(queuedTask);
      if (priorRun) return { runId: priorRun.id, taskId: priorRun.taskId, conversationId };
      const run = this.database.getTaskRun(priorMessage?.runId ?? "");
      if (!run || priorMessage?.role !== "user") throw new ServiceError(409, "This message request ID has already been used");
      return { requestId, runId: run.id, taskId: run.taskId, conversationId, delivery: "steered" };
    }

    const waiting = () => this.database.listTasks({ conversationId, status: "QUEUED" });
    const active = conversation.activeRunId ? this.active.get(conversation.activeRunId) : undefined;
    if (!conversation.activeRunId && !waiting().length) {
      return this.startPromptRun(conversation, content, replyTo, { ...options, runId: requestId });
    }

    // Older clients expect tracked workspace updates to have their own terminal result.
    const mode = options.followUpMode;
    const kind = this.database.getThread(conversationId)?.kind;
    const workspace = kind === "side";
    // Explicit queue requests and already queued messages preserve FIFO.
    // A pending approval on a user turn is not an invitation to steer its answer.
    const mainCanSteer = kind === "main" && mode !== "queue" && active?.handle?.supportsSteer &&
      (active.backgroundInput && !active.acceptedMainInput || this.database.getTaskRun(active.run.id)?.status !== "WAITING_APPROVAL") &&
      !active.formal?.final && !waiting().some(task => queuedPrompt(task));
    const queueOnly = (kind === "main" && !mainCanSteer) ||
      (workspace && (mode === "queue" || (!mode && !!this.workspacePromptTask(conversation, options))));
    // Explicit steering can refine the active turn even with later tasks already queued.
    const canAppend = () => mode === "steer" || !workspace || !waiting().length;
    const attachments = () => promotion?.artifacts ?? inputFiles.map(({ name, mimeType, content }) =>
      this.artifacts.importArtifact(name, "file", content, mimeType, maxChatAttachmentBytes));
    const enqueue = (files: ArtifactRef[]) => this.database.transaction(() => {
      if (promotion) throw new ServiceError(409, "The current turn cannot accept this message.");
      const current = this.database.getConversation(conversationId);
      if (!current) throw new ServiceError(404, "The conversation was not found");
      this.checkPrompt(current, content.trim() || (files.length ? "See the attached files." : ""));
      if (!this.options.enqueueChatPrompt) throw new ServiceError(503, "The conversation queue is unavailable");
      const latest = Math.max(0, ...waiting().map(({ createdAt }) => Date.parse(createdAt)));
      const meta: QueuedPrompt = {
        type: "chat-prompt", artifacts: files,
        steerUnsupported: (workspace || !queueOnly) && active && (!active.provider.steer || active.handle?.supportsSteer === false) ? true : undefined, replyToMessageId: replyTo?.message.id,
        replyToContent: replyTo?.message.content.slice(0, 4000), replyToPart: replyTo?.part,
      };
      this.userInputs.record(conversationId,requestId);
      const task = this.options.enqueueChatPrompt(current, content, {
        id: requestId, checkpointJson: JSON.stringify(meta), createdAt: new Date(Math.max(Date.now(), latest + 1)).toISOString(),
      });
      const tracked = this.workspacePromptTask(current, options);
      if (tracked) this.options.assistantMessaging?.linkWorkspacePrompt(task, tracked, task.id, active?.run);
      if (!current.activeRunId) this.database.afterCommit(() => this.options.onConversationReleased?.(conversationId));
      return queueReceipt(task);
    });
    const preemptForUser = async <T>(receipt:T, rejected=false) => {
      // A text follow-up cannot implicitly dismiss a human decision.
      if (active && this.database.getTaskRun(active.run.id)?.status === "WAITING_APPROVAL") return receipt;
      if (active && !promotion && mode !== "queue" && !active.formal?.final && !active.completion && !active.cancellation &&
          (rejected || !active.provider.steer || active.handle?.supportsSteer===false || (active.backgroundInput && !active.acceptedMainInput))) {
        active.preempted = "preempted_by_user";
        await this.cancelRun(active.run.id);
      }
      return receipt;
    };
    if (queueOnly) return preemptForUser(enqueue(attachments()));
    if (active?.provider.steer && !active.submitted && !active.cancellation && canAppend()) {
      await active.startup;
    }
    if (active?.handle && active.historyScope && this.canUseRun(active, active.historyScope.key, true) &&
        active.handle.supportsSteer !== false && active.provider.steer && canAppend() && (!inputFiles.length || active.handle.supportsMediaInput &&
        inputFiles.every(isSteerImage))) {
      if (promotion && this.database.getTask(requestId)?.status !== "QUEUED")
        throw new ServiceError(409, "The message has left the queue.");
      const files = attachments();
      // Persist before handing bytes to the CLI. Even after a daemon restart the
      // scheduler must not pick up a message whose receipt is unknown.
      const now = new Date().toISOString();
      const checkpoint: QueuedPrompt = promotion ?? {
        type:"chat-prompt", artifacts:files, replyToMessageId:replyTo?.message.id,
        replyToPart:replyTo?.part, replyToContent:replyTo?.message.content.slice(0,4000),
      };
      const reservation = this.database.transaction(() => {
        this.userInputs.record(conversationId,requestId);
        return this.database.upsertTask(TaskSchema.parse({
        id:requestId, agentId:conversation.agentId, conversationId, title:conversation.title,
        description:content, source:"chat", attemptCount:0, createdAt:now, ...queuedTask,
        status:"FAILED", errorMessage:"Steer delivery unconfirmed", updatedAt:now,
        checkpointJson:JSON.stringify({...checkpoint,pendingSteer:active.run.id}),
        }));
      });
      // Some transports deliver the acknowledgement and the next delta in one read.
      // Settle the input before draining those events, including on rejection.
      const events: ProviderEvent[] = [];
      active.steerEvents = events;
      try {
        let accepted = false;
        try {
          await active.provider.steer(active.handle.id, {
            runId: active.run.id, text: withReplyContext(content, replyTo),
            attachments: inputFiles.map(({ content, mimeType }) => ({ type: "image", data: content.toString("base64"), mimeType })),
          });
          accepted = true;
        } catch (error) {
          if (!(error instanceof SteerUnavailableError)) {
            this.journal.commit(append => append(taskUpdatedEvent(reservation)));
            return queueReceipt(reservation);
          }
        }
        if (accepted) {
          const now = new Date().toISOString();
          const stepEnd = active.run.traceSteps.length;
          let steeredMessage!: MessageRecord;
          this.journal.commit((append) => {
            if (promotion) {
              const record = this.database.findAssistantMessage({ taskId: requestId });
              if (record) this.database.updateAssistantMessage(record.id, { steeredRunId: active.run.id });
            }
            const saved = this.database.upsertTask({ ...reservation, status:"COMPLETED", updatedAt:now,
              errorMessage:null, checkpointJson:JSON.stringify(checkpoint) });
            append(taskUpdatedEvent(saved, active.run.id));
            steeredMessage = this.database.upsertMessage({
              id: requestId, conversationId, runId: active.run.id, role: "user", content, createdAt: now,
              artifacts: files, replyToMessageId: replyTo?.message.id, replyToPart: replyTo?.part,
            });
            append(runEvent(active.run, "message_added", { message: steeredMessage, stepEnd }, now));
          });
          active.boundaries.push({ kind: "user", messageId: steeredMessage.id, stepEnd });
          if (mainCanSteer) {
            active.acceptedMainInput = true;
            active.pendingDispatchInput = requestId;
          } else active.replyBoundary = requestId;
          return { requestId, runId: active.run.id, taskId: active.run.taskId, conversationId, delivery: "steered" };
        }
      } finally {
        active.steerEvents = undefined;
        for (const event of events) this.receiveProviderEvent(active, event);
      }
      return preemptForUser(this.journal.commit(append => {
        const saved = this.database.upsertTask({...reservation, status:"QUEUED", errorMessage:null,
          updatedAt:new Date().toISOString(), checkpointJson:JSON.stringify({...checkpoint,steerUnsupported:true})});
        append(taskUpdatedEvent(saved));
        if (!promotion) {
          const tracked = this.workspacePromptTask(conversation, options);
          if (tracked) this.options.assistantMessaging?.linkWorkspacePrompt(saved, tracked, saved.id, active.run);
        }
        if (!this.database.getConversation(conversationId)?.activeRunId)
          this.database.afterCommit(() => this.options.onConversationReleased?.(conversationId));
        return queueReceipt(saved);
      }),true);
    }
    return preemptForUser(enqueue(attachments()));
  }

  private queuedReplyContext(conversation: Conversation, queued?: QueuedPrompt) {
    const quoted = queued?.replyToMessageId ? this.database.getMessage(queued.replyToMessageId) : undefined;
    if (queued?.replyToMessageId && quoted?.conversationId !== conversation.id) {
      throw new ServiceError(404, "The reply target was not found in this conversation.");
    }
    if (quoted && quoted.seq <= this.branchHistoryFloor(conversation)) {
      throw new ServiceError(403, "The reply target is outside this thread's available history.");
    }
    return quoted ? {
      message: { ...quoted, content: queued?.replyToContent ?? quoted.content }, part: queued?.replyToPart,
    } : undefined;
  }

  startTaskRun(conversation: Conversation, task: Task, claimedRun: TaskRun): Promise<void> {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => { resolve = settle; });
    this.database.transaction(() => {
      const current = this.database.getTask(task.id);
      const run = this.database.getTaskRun(claimedRun.id);
      if (!task.leaseOwner || current?.leaseOwner !== task.leaseOwner || current.status !== "RUNNING" ||
          !current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= Date.now() ||
          run?.status !== "RUNNING" || run.taskId !== current.id || run.conversationId !== conversation.id ||
          this.database.getConversation(conversation.id)?.activeRunId !== run.id ||
          this.active.has(run.id)) {
        throw new ServiceError(409, "The task run has no available claim");
      }
      this.userInputs.bind(run.taskId,inputScope(this.database,conversation.id));
      const queued = queuedPrompt(current);
      const content = current.description.trim() ? current.description : queued ? "See the attached files." : current.title;
      const replyTo = this.queuedReplyContext(conversation, queued);
      const assistantRequest = this.options.assistantMessaging?.getRequest(run, conversation);
      const channelDelivery = this.options.channels?.getTurn(run, conversation);
      const { agent, workspacePath, accessKey, provider, home } = this.prepareExecution(conversation, content);
      const execution: Execution = {
        newUserRequest: !!queued && current.attemptCount === 1 && !this.database.getMessage(task.id),
        run, leaseOwner: task.leaseOwner, provider, home, workspacePath, replies: new Map(), boundaries: [], surfaces: new Map(),
        settled: resolve, assistantRequest, channelDelivery, replyTo, attachments: channelDelivery ? this.database.getChannelMessage(channelDelivery.promptMessageId)?.artifacts : queued?.artifacts,
      };
      const backgroundWaitResume = this.database.isBackgroundWaitResumeTask(run.taskId, conversation.id);
      if (queued) {
        const message = this.database.upsertMessage({
          id: task.id, conversationId: conversation.id, runId: run.id, role: "user", content: current.description,
          createdAt: run.startedAt, artifacts: queued.artifacts, replyToMessageId: replyTo?.message.id, replyToPart: queued.replyToPart,
        });
        this.journal.append(runEvent(run, "message_added", { message }, run.startedAt));
      } else if (!this.database.assistantReplyForTask(run.taskId) && !backgroundWaitResume) {
        this.savePrompt(run, content, { assistantRequest, channel: !!channelDelivery });
      }
      this.database.afterCommit(() => {
        this.active.set(run.id, execution);
        this.launch(execution, agent, conversation, accessKey, content);
      });
    });
    return promise;
  }

  expireTaskRun(runId: string, leaseOwner: string, status: "FAILED" | "CANCELLED"): void {
    const execution = this.active.get(runId);
    if (!execution || execution.leaseOwner !== leaseOwner) return;
    this.active.delete(runId);
    execution.settled?.();
    this.recordSkillOutcome(execution, status);
    // Expired work must release the conversation even if the provider never responds.
    this.closeSession(execution, false, false);
  }

  checkPrompt(conversation: Conversation, content: string) {
    if (this.stopping) throw new ServiceError(503, "The server is shutting down");
    if (!content.trim()) throw new ServiceError(400, "Prompt content is required");
    if (this.database.getThread(conversation.id)?.archivedAt) throw new ServiceError(409, "Reopen this workspace before sending.");
    const agent = this.runtimeAgent(conversation);
    if (conversation.projectId && conversation.projectId !== agent.projectId) {
      throw new ServiceError(403, "The agent no longer belongs to this conversation's project");
    }
    const workspacePath = this.agents.getWorkspacePath(agent, conversation.workspacePath);
    this.agents.getProvider(agent.providerId);
    return { agent, workspacePath };
  }

  branchHistoryFloor(conversation: Conversation): number {
    const agent = this.runtimeAgent(conversation);
    const workspace = this.agents.getWorkspacePath(agent, conversation.workspacePath);
    const baseline = this.database.sqlite.prepare("SELECT * FROM cognition_prompt_baselines WHERE conversation_id = ?")
      .get(conversation.id) as PromptBaseline | undefined;
    if (baseline && baseline.access_key !== this.accessKey(agent, conversation, workspace)) {
      throw new ServiceError(403, "The thread's access changed. Continue it under the current access before using earlier messages.");
    }
    return baseline?.history_after_seq ?? 0;
  }

  switchAgentProvider(agentId: string, providerId: string, model?: Pick<Agent, "modelName" | "reasoningEffort">): Agent {
    return this.database.transaction(() => {
      const previous = this.agents.getAgent(agentId);
      if (previous.providerId === providerId && (!model || (
        (previous.modelName ?? null) === (model.modelName ?? null) &&
        (previous.reasoningEffort ?? null) === (model.reasoningEffort ?? null)
      ))) return previous;
      const conversations = this.database.listConversations(agentId).filter(({ runtimeOverride }) => !runtimeOverride);
      if (conversations.some(({ id, activeRunId }) => activeRunId || this.reprocessing.has(id))) {
        throw new ServiceError(409, "Finish the agent's active run before switching providers");
      }
      const updated = this.agents.selectProvider(previous, providerId, model);
      for (const conversation of conversations) this.transferRuntime(conversation, previous, updated);
      this.publishRuntimeChange();
      return updated;
    });
  }

  switchConversationRuntime(id: string, selection: ConversationRuntime | null): Conversation {
    return this.database.transaction(() => {
      const conversation = this.database.getConversation(id);
      if (!conversation) throw new ServiceError(404, "Conversation was not found");
      const thread = this.database.getThread(id);
      if (!thread || thread.kind === "main" || thread.kind === "channel") {
        throw new ServiceError(409, "Only private non-main conversations support a runtime override");
      }
      if (conversation.activeRunId || this.reprocessing.has(id)) {
        throw new ServiceError(409, "Finish this conversation's active run before switching runtimes");
      }
      if (this.agents.getAgent(conversation.agentId).providerId === dotProviderId)
        throw new ServiceError(409, "External Bots cannot switch runtimes");
      if (selection) this.agents.getProvider(selection.providerId);
      const saved = this.database.upsertConversation({
        ...conversation, runtimeOverride: selection && { ...selection, reasoningEffort: selection.reasoningEffort ?? null },
      });
      this.transferRuntime(conversation, this.runtimeAgent(conversation), this.runtimeAgent(saved));
      this.publishRuntimeChange(id);
      return saved;
    });
  }

  private runtimeAgent(conversation: Conversation, agent: Agent = this.agents.getAgent(conversation.agentId)): Agent {
    const runtime = conversation.runtimeOverride;
    return runtime ? { ...agent, ...runtime, reasoningEffort: runtime.reasoningEffort ?? null } : agent;
  }

  private transferRuntime(conversation: Conversation, previous: Agent, updated: Agent): void {
    if (previous.providerId === updated.providerId &&
        (previous.modelName ?? null) === (updated.modelName ?? null) &&
        (previous.reasoningEffort ?? null) === (updated.reasoningEffort ?? null)) return;

    this.database.sqlite.prepare(`
      UPDATE agent_sessions SET status = 'invalid'
      WHERE provider_id = ? AND id IN (SELECT session_id FROM task_runs WHERE conversation_id = ?)
    `).run(previous.providerId, conversation.id);

    // Keep the transcript and its access floor when only the runtime changes.
    const path = conversation.workspacePath;
    const from = this.accessKey(previous, conversation, path);
    const to = this.accessKey(updated, conversation, path);
    const transfer = this.database.sqlite.prepare(`
      UPDATE cognition_prompt_baselines SET access_key = ?, session_id = NULL, recall = '[]'
      WHERE conversation_id = ? AND access_key = ?
    `).run(to, conversation.id, from);
    if (transfer.changes && from !== to) this.compactions.transfer(conversation.id, from, to);
  }

  private publishRuntimeChange(conversationId?: string): void {
    this.journal.append({ id: randomUUID(), type: "workspace_updated", conversationId, payload: {}, createdAt: new Date().toISOString() });
  }

  branchSummary(conversation: Conversation, through: number): ThreadSummary | undefined {
    const floor = this.branchHistoryFloor(conversation);
    const agent = this.runtimeAgent(conversation);
    return this.compactions.read(conversation.id, this.accessKey(agent, conversation, conversation.workspacePath), floor, through);
  }

  inheritSummary(conversation: Conversation, summary: ThreadSummary, sources: Map<string, string>): void {
    const agent = this.runtimeAgent(conversation);
    this.compactions.inherit(conversation.id, this.accessKey(agent, conversation, conversation.workspacePath), summary, sources);
  }

  private accessKey(agent: Agent, conversation: Conversation, workspacePath: string): string {
    return createHash("sha256").update(JSON.stringify([
      this.userId, agent.id, agent.providerId, agent.projectId ?? null, conversation.projectId ?? null,
      workspacePath, [...new Set(agent.memoryScopes)].sort(), [...new Set(agent.skillScopes)].sort(),
    ])).digest("hex");
  }

  private prepareExecution(conversation: Conversation, content: string) {
    const { agent, workspacePath } = this.checkPrompt(conversation, content);
    const accessKey = this.accessKey(agent, conversation, workspacePath);
    return { agent, workspacePath, accessKey, ...this.agents.getAgentProvider(agent, conversation.projectId, accessKey) };
  }

  private savePrompt(run: TaskRun, content: string, {
    assistantRequest, channel, replyTo, artifacts,
  }: { assistantRequest?: AssistantMessageRecord; channel?: boolean; replyTo?: ReplyContext; artifacts?: ArtifactRef[] } = {}): MessageRecord {
    const source = assistantRequest && this.database.getTaskRun(assistantRequest.senderRunId);
    const sender = source && this.database.getAgent(source.agentId);
    const interaction: AssistantInteraction | undefined = this.options.workspaceInteraction?.(run) ?? (assistantRequest && source ? {
      requestId: assistantRequest.id, kind: "received", peerAgentId: source.agentId,
      peerName: sender?.name ?? "Assistant", peerConversationId: source.conversationId,
      peerMessageId: interactionMessageId(source.conversationId, assistantRequest.id, "sent"),
    } : undefined);
    const receipt = interaction && this.database.getMessage(interactionMessageId(run.conversationId, interaction.requestId,
      "received", parseWorkspaceItemId(interaction.peerAgentId)?.hostId));
    const queued = receipt && !receipt.runId ? receipt : undefined;
    return this.database.upsertMessage({
      id: queued?.id ?? randomUUID(), conversationId: run.conversationId, runId: run.id,
      role: assistantRequest || channel || interaction ? "system" : "user",
      content: interaction ? `← ${interaction.peerName}\n${content}` : content,
      createdAt: queued?.createdAt ?? run.startedAt, artifacts: artifacts ?? queued?.artifacts,
      replyToMessageId: replyTo?.message.id, replyToPart: replyTo?.part,
      assistantInteraction: queued?.assistantInteraction ?? interaction,
    });
  }

  private launch(execution: Execution, agent: Agent, conversation: Conversation, accessKey: string, content: string): void {
    execution.startup = this.openSession(execution, agent, conversation, accessKey, content);
    void execution.startup.catch((error: unknown) => console.error("Could not persist run startup failure", error));
  }

  cancelRun(runId: string | null | undefined): Promise<boolean> {
    const execution = runId ? this.active.get(runId) : undefined;
    if (!execution) return Promise.resolve(false);
    return execution.cancellation ??= Promise.resolve().then(() => this.cancel(execution)).finally(() => {
      execution.cancellation = undefined;
    });
  }

  beforeDispatch(run: TaskRun) {
    const current = this.active.get(run.id);
    if (current?.channelDelivery) this.options.channels?.beforeDispatch(run);
    else if (current?.steerEvents)
      throw new ServiceError(409, "No task created. Wait for the incoming user input before dispatching.");
    else if (current?.pendingDispatchInput) {
      const message = this.database.getMessage(current.pendingDispatchInput);
      current.pendingDispatchInput = undefined;
      throw new ServiceError(409, "No task created. Review the incoming user input before dispatching: " +
        encodePromptData({ id: message?.id, content: message?.content }));
    }
  }

  // Different senders must never share a steer payload or a pending approval.
  async yieldForImmediate(runId:string) {
    const active=this.active.get(runId);
    if(!active || active.preempted || active.acceptedMainInput || active.channelDelivery ||
      active.formal?.final || active.cancellation || active.completion) return;
    const {run}=active;
    const task=this.database.getTask(run.taskId);
    const current=this.database.getTaskRun(runId);
    if(!task || task.attemptCount>=task.maxAttempts || current?.status!=="RUNNING" ||
      current.traceSteps?.some(step=>step.kind==="tool" || step.kind==="command") ||
      this.database.hasUserPrompt(run) || this.database.listExternalActions(run.taskId).length ||
      this.database.queuedTurns({conversationId:run.conversationId}).some(item=>queuedPrompt(item)) ||
      (!active.assistantRequest && this.options.workspaceInteraction?.(run)?.kind!=="received")) return;
    active.preempted="preempted_by_immediate";
    await this.cancelRun(run.id);
  }

  async steerTask(taskId: string, requestId: string, message: string, immediate = false): Promise<string | undefined> {
    const execution = [...this.active.values()].find(({ run }) => run.taskId === taskId);
    if (!execution) return;
    const canInterrupt = () => execution.backgroundInput && !execution.acceptedMainInput &&
      !execution.formal?.final && !execution.cancellation && !execution.completion &&
      !this.database.hasUserPrompt(execution.run) &&
      !this.database.queuedTurns({conversationId:execution.run.conversationId}).some(item => queuedPrompt(item));
    const preempt = async () => {
      if (immediate && canInterrupt()) {
        execution.preempted = "preempted_by_immediate";
        await this.cancelRun(execution.run.id);
      }
      return undefined;
    };
    if (immediate && !canInterrupt()) return;
    if (!execution.handle || execution.handle.supportsSteer === false || !execution.provider.steer) return preempt();
    if (!execution.historyScope ||
        !this.canUseRun(execution, execution.historyScope.key, true)) return;
    try {
      await execution.provider.steer(execution.handle.id, {
      runId: execution.run.id,
      text: `Update to the active task. Before the next affected action, apply the new constraint and acknowledge what changed. Report actions already completed. Do not repeat work.\n${encodePromptData({ requestId, message })}`,
      });
    } catch (error) {
      if (immediate && error instanceof SteerUnavailableError) return preempt();
      throw error;
    }
    return execution.run.id;
  }

  getMemoryApprovalPreview(id: string) {
    const approval = this.database.getApproval(id);
    const request = approval?.status === "pending"
      ? this.active.get(approval.runId)?.localApprovals?.get(approval.idempotencyKey)?.memory
      : undefined;
    if (!request) throw new ServiceError(404, "No pending memory approval was found.");
    return request.preview();
  }

  hasActiveProviderRuns(providerId: string): boolean {
    return [...this.active.values()].some(({ provider }) => provider.id === providerId);
  }

  private async requestLocalApproval(execution: Execution, request: LocalApproval, signal: AbortSignal,
    memory?: MemoryForgetRequest, remember?: () => void): Promise<boolean> {
    if (signal.aborted) return false;
    const approvalId = randomUUID();
    const key = `${execution.run.id}:${approvalId}`;
    let resolve!: (approved: boolean) => void;
    const decision = new Promise<boolean>((complete) => { resolve = complete; });
    const requests = execution.localApprovals ??= new Map();
    requests.set(key, { memory, resolve, remember });
    try {
      const approval = this.requestApproval(execution, { ...request, approvalId }, new Date().toISOString());
      if (!approval) return false;
      const abort = () => {
        try {
          if (this.isActive(execution) && this.database.getApproval(approval.id)?.status === "pending") {
            this.settleApproval(execution, approval, "rejected", "The tool call was cancelled", {});
          }
        } catch (error) {
          console.error("Could not record the cancelled memory approval", error);
        } finally {
          resolve(false);
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (signal.aborted) abort();
        return await decision;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } finally {
      requests.delete(key);
    }
  }

  async resolveApproval(id: string, { approved, parameters, note, rememberConnector }: ApprovalResolution): Promise<Approval> {
    const previous = this.database.getApproval(id);
    if (!previous) throw new ServiceError(404, `Approval ${id} was not found`);
    if (previous.status !== "pending") return previous;

    const execution = this.active.get(previous.runId);
    if (!execution?.handle || !this.isActive(execution) ||
        execution.cancellation || execution.completion) {
      throw new ServiceError(409, "This approval has no available provider session");
    }
    if (execution.approvalDelivery) {
      if (execution.approvalDelivery.id === id) return execution.approvalDelivery.promise;
      throw new ServiceError(409, "Another approval decision is being delivered");
    }

    const decision = approved ? "approved" : "rejected";
    const local = execution.localApprovals?.get(previous.idempotencyKey);
    if (rememberConnector) {
      if (!approved || !local?.remember) throw new ServiceError(409, "This approval cannot create a connector rule.");
      local.remember();
    }
    if (local) {
      const approval = this.settleApproval(execution, previous, decision, note, {}, approved ? local.memory?.forget : undefined);
      local.resolve(approved);
      return approval;
    }
    if (previous.toolName === forgetMemoryApprovalTool) throw new ServiceError(409, "The memory approval is no longer available.");

    const { interaction } = previous;
    if (approved && interaction?.type === "blocked") throw new ServiceError(422, interaction.reason);
    const resolve = execution.provider.resolveApproval;
    if (!resolve) throw new ServiceError(409, "This approval has no available provider session");
    const sessionId = execution.handle.id;
    const providerApprovalId = previous.idempotencyKey.slice(previous.runId.length + 1);
    let answers: ReturnType<typeof approvalAnswers> | undefined;
    try {
      if (approved && interaction?.type === "form") answers = approvalAnswers(interaction.fields, parameters ?? {});
    } catch (cause) {
      throw new ServiceError(422, cause instanceof Error ? cause.message : "Invalid answers", { cause });
    }
    const events: ProviderEvent[] = [];
    const promise = Promise.resolve().then(async () => {
      try {
        try {
          await resolve.call(execution.provider, sessionId, providerApprovalId, decision, ...(answers ? [answers] : []));
        } catch (cause) {
          throw new ServiceError(502, "The provider could not receive the approval decision", { cause });
        }
        // Form answers can include private input and are delivered only to the runner.
        return this.settleApproval(execution, previous, decision, note, interaction ? {} : { parameters });
      } finally {
        execution.approvalDelivery = undefined;
        for (const event of events) this.receiveProviderEvent(execution, event);
      }
    });
    // A fast runner can finish as soon as it receives the decision. Record delivery before processing those events.
    execution.approvalDelivery = { id, events, promise };
    return promise;
  }

  beginIdleShutdown(): boolean {
    if (this.active.size > 0) return false;
    this.stopping = true;
    return true;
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
    await Promise.allSettled([...this.closing.values(), ...this.dreaming]);
    await this.compactions.settle();
    if (this.ownsSkills) this.skills.stop();
  }

  private async openSession(
    execution: Execution, agent: Agent, conversation: Conversation, accessKey: string, content: string,
  ): Promise<void> {
    const { provider, run, workspacePath, home } = execution;
    try {
      await this.closing.get(conversation.id)?.catch(() => undefined);
      if (!this.isActive(execution) || execution.cancellation) return;
      const baseline = this.database.sqlite.prepare(
        "SELECT * FROM cognition_prompt_baselines WHERE conversation_id = ?",
      ).get(conversation.id) as PromptBaseline | undefined;
      const saved = this.findSession(run, conversation.compactionEpoch);
      const sameAccess = baseline?.access_key === accessKey;
      const thread = this.database.getThread(conversation.id);
      const initialBranch = !baseline && !!thread?.branchMessageId;
      const historyAfterSeq = sameAccess ? baseline.history_after_seq : !baseline ? 0 : this.latestPriorMessageSeq(run);
      execution.privateReview = !!this.database.sqlite.prepare(
        "SELECT 1 FROM workspace_inbox WHERE wake_id=? AND json_extract(result,'$.peerTask') IS NOT NULL"
      ).get(run.taskId);
      const workspaceInbox = this.options.workspaceInbox?.(run, historyAfterSeq);
      if (execution.privateReview && !workspaceInbox?.request?.manual)
        throw new ServiceError(403, "Missing private review recipient");
      execution.historyScope = { key: accessKey, floor: historyAfterSeq };
      const knownSession = sameAccess && baseline.epoch === conversation.compactionEpoch
        && saved && baseline.session_id === saved.id && baseline.prefix_hash === saved.lastPromptHash
        && saved.isolatedHomeDir === home;
      const resumable = knownSession && saved.supportsResume && (saved.status === "idle" || saved.status === "closed")
        && (!saved.worktreePath || this.options.worktrees !== false)
        && this.database.getProvider(provider.id)?.capabilities.supportsResume;
      const validateRepository = (path: string) => this.agents.getWorkspacePath(agent, path);
      if (this.options.worktrees !== false) {
        // A cancelled session may still own the working copy. Reopen the files
        // only under the same permissions, never the interrupted native thread.
        const cancelledCopy = knownSession && saved.status==="invalid" && !saved.supportsResume &&
          this.database.sqlite.prepare("SELECT 1 FROM task_runs WHERE conversation_id=? AND session_id=? AND status='CANCELLED' LIMIT 1")
            .get(conversation.id,saved.id);
        if ((resumable || cancelledCopy) && saved?.worktreePath) {
          execution.worktree = await openWorktree(this.agents.files, workspacePath, validateRepository, saved.worktreePath)
            .catch(() => undefined);
          if (execution.worktree) execution.previousSessionId = saved.id;
        }
        execution.worktree ??= await openWorktree(this.agents.files, workspacePath, validateRepository);
      }
      if (!this.isActive(execution) || execution.cancellation) return;
      if (!this.hasCurrentAccess(execution, accessKey)) throw new ServiceError(409, "The run's access changed during startup");
      const profile = this.database.getProvider(provider.id);
      const localNative = profile?.isolationMode !== "l3-docker" &&
        (profile?.kind === "codex-app-server" || profile?.kind === "grok-acp");
      const bindLocalTools = (localNative || (profile?.kind === "antigravity-acp" && profile.isolationMode !== "l3-docker")) && profile.capabilities.supportsMcp ? this.options.mountMcp : undefined;
      const backgroundWaitResume = this.database.isBackgroundWaitResumeTask(run.taskId, conversation.id);
      const mountMcp = () => {
        execution.mcp?.revoke();
        execution.mcp = bindLocalTools?.({
          run, userId: this.userId, historyAfterSeq,
          publishUser: (content,kind,to,reviews,intent)=>this.publishUser(execution,content,kind,to,reviews,intent),
          publishChannel: (id,content)=>this.options.channels!.postTo(run,id,content),
          fromAssistant: !!execution.assistantRequest || !!execution.channelDelivery || !!workspaceInbox?.request || backgroundWaitResume,
          ...(!workspaceInbox?.request && (!execution.assistantRequest ||
              this.database.getTaskRun(execution.assistantRequest.senderRunId)?.agentId === agent.id) &&
            !(execution.channelDelivery && this.database.sqlite.prepare("SELECT 1 FROM channel_mirrors WHERE channel=?")
              .get(execution.channelDelivery.channelId)) && {
            readThreadHistory: (id: string) => this.checkHistoryThread(agent, conversation, id),
            historyThreads: () => this.database.listConversations(agent.id).flatMap((thread) => {
              try {
                const floor = this.checkHistoryThread(agent, conversation, thread.id);
                const info = this.database.getThread(thread.id);
                return info ? [{ floor, id: thread.id, title: thread.title, kind: info.kind, archived: !!info.archivedAt }] : [];
              } catch (error) {
                if (error instanceof ServiceError) return [];
                throw error;
              }
            }),
          }),
          authorize: (call) => this.canUseRun(execution, accessKey, call),
          requestForgetMemory: (request, signal) => this.requestLocalApproval(execution, {
            toolName: forgetMemoryApprovalTool, summary: "Forget memory?", commandOrArgs: "", riskLevel: "high",
          }, signal, request),
          connectorFence: () => {
            const eligible = () => {
              const scope = inputScope(this.database,run.conversationId);
              return !execution.steerEvents && !execution.pendingDispatchInput &&
                this.userInputs.permits(run.taskId,scope) &&
                scope.every(conversationId => !this.chatSubmissions.has(conversationId) &&
                  !this.database.queuedTurns({conversationId}).some(task => queuedPrompt(task)));
            };
            const granted = eligible();
            return () => granted && this.canUseRun(execution,accessKey,true) &&
              eligible();
          },
          requestConnectorApproval: (request, signal, remember) => this.requestLocalApproval(execution, request, signal, undefined, remember),
          recordSkillRead: (skill) => {
            (execution.mcpSkillReads ??= new Map()).set(`${skill.id}:${skill.currentVersion}`, skill);
          },
        });
        return execution.mcp ? [execution.mcp.server] : undefined;
      };
      let prepared=mountMcp();
      const servers=()=>{
        if (!prepared) return mountMcp();
        const first=prepared;
        prepared=undefined;
        return first;
      };
      const inventory=await execution.mcp?.catalog?.();
      if (!this.isActive(execution) || execution.cancellation) return;
      if (!this.hasCurrentAccess(execution,accessKey)) throw new ServiceError(409,"Access changed during catalog discovery");
      const authorized = this.memoryService.listMemories({ userId: this.userId, agentId: agent.id, conversationId: conversation.id });
      const stable = budgetPromptMemories(authorized.filter((memory) => memory.scope === "user.public" && memory.type === "profile"));
      const autonomous = this.memoryService.autonomousIds?.(agent.id);
      const memories = budgetPromptMemories(authorized.filter(({ id,scope,type,editedBy }) =>
        !(scope === "user.public" && type === "profile") &&
        !(scope === "agent.private" && type === "note" && (editedBy === "dream" ||
          autonomous?.has(id)))));
      // Native forks require the source prefix. Branch-specific instructions and MCP
      // capabilities still come from the destination workspace on every turn.
      const prefixKind = thread?.branchMessageId && thread.parentThreadId && localNative
        ? this.database.getThread(thread.parentThreadId)?.kind : thread?.kind;
      const composeInput = {
        conversationId: conversation.id, compactionEpoch: conversation.compactionEpoch,
        sessionSections: sessionPromptSections(agent, !!bindLocalTools, prefixKind), maxSessionBytes: sessionPromptBudget,
        agentIdentity: promptAgentProfile(agent),
        authoritativeProjectRules: this.options.loadAuthoritativeProjectRules?.(workspacePath)
          ?? loadProjectPromptRules(workspacePath, execution.worktree?.path ?? workspacePath),
        userPreferences: stable.length ? stable.map(({ title, content }) => `${title}\n${content}`).join("\n\n") : undefined,
        userInput: content,
      };
      const desired = composePromptPrefix(composeInput);
      const catalog=this.options.toolCatalogVersion?.();
      const ruleHash=composePromptPrefix({...composeInput,userPreferences:undefined}).prefixHash;
      // A branch mounts its own role-specific tools. It may inherit the parent
      // prefix only under the same rules, protocol and connector surface.
      const forkKey=[ruleHash,catalog,inventory?.connectors].filter(Boolean).join(":");
      const rules=inventory ? forkKey+":"+inventory.version : forkKey;
      const profileIds = JSON.stringify(stable.map(memory => memory.id).sort());
      const snapshot = this.database.sqlite.prepare("SELECT * FROM prompt_snapshots WHERE conversation=?").get(conversation.id);
      const activeIds = new Set(stable.map(item=>item.id));
      const previousIds = snapshot ? JSON.parse(String(snapshot.profile_ids)) as string[] : [];
      // A changed access boundary, rule or removed source always rebuilds.
      const overlay = resumable && snapshot?.prefix_hash === baseline.prefix_hash &&
        snapshot.rules_hash === rules && previousIds.every(id=>activeIds.has(id));
      const systemPrompt = overlay ? baseline.system_prompt : desired.systemPrompt;
      const prefixHash = overlay ? baseline.prefix_hash : desired.prefixHash;
      execution.profileDelivery={ids:profileIds,hash:desired.prefixHash};
      const compatibleCatalog = !catalog && !inventory || snapshot?.rules_hash===rules;
      const samePrefix = !!compatibleCatalog && sameAccess && baseline.system_prompt === systemPrompt && baseline.prefix_hash === prefixHash;
      const epoch = conversation.compactionEpoch
        + Number((baseline?.epoch === conversation.compactionEpoch && !samePrefix) || (!baseline && !!saved));
      const canResume = resumable && samePrefix && (!saved.worktreePath || execution.previousSessionId === saved.id);
      this.database.transaction(() => {
        if (epoch !== conversation.compactionEpoch) {
          const current = this.database.getConversation(conversation.id)!;
          this.database.upsertConversation({ ...current, compactionEpoch: epoch });
        }
        if (!canResume) {
          if (saved && saved.status !== "closed") this.invalidateSession(saved);
          this.database.sqlite.prepare("INSERT OR REPLACE INTO prompt_snapshots VALUES(?,?,?,?)")
            .run(conversation.id,prefixHash,rules,profileIds);
          this.database.sqlite.prepare(`
            INSERT INTO cognition_prompt_baselines (conversation_id, epoch, access_key, system_prompt, prefix_hash, history_after_seq)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
              epoch = excluded.epoch, access_key = excluded.access_key, system_prompt = excluded.system_prompt,
              prefix_hash = excluded.prefix_hash, history_after_seq = excluded.history_after_seq, session_id = NULL, recall = '[]'
          `).run(conversation.id, epoch, accessKey, systemPrompt, prefixHash, historyAfterSeq);
        }
      });
      execution.backgroundInput = (thread?.kind === "main" && !!(
          this.database.assistantReplyForTask(run.taskId) ||
          backgroundWaitResume ||
          (execution.assistantRequest && this.options.assistantMessaging?.canTakePrivateInput(execution.assistantRequest)) ||
          workspaceInbox?.request?.manual
        ));
      const config: SessionConfig = {
        beforeNativeAction: () => {
          if (!this.isActive(execution) || execution.cancellation || execution.completion) return false;
          try {
            if (execution.mcp?.server.name === "entra") this.options.checkNativeAction?.(run);
            return true;
          } catch { return false; }
        },
        agentId: agent.id, modelName: agent.modelName, reasoningEffort: agent.reasoningEffort, workspacePath, compactionEpoch: epoch,
        worktreePath: execution.worktree?.path, approvalPolicy: "on-request", systemPrompt,
        permissionMode: this.options.permissionMode?.(provider.id) ?? "auto",
        askRuntimeConnectors: this.options.runtimeConnectorsAsk?.(provider.id) ?? false,
        disableRuntimeConnectors: this.options.runtimeConnectorsDisabled?.(provider.id) ?? false,
      };
      let handle: AgentSessionHandle | undefined;
      if (canResume) {
        const reserved = this.database.transaction(() => {
          if (!this.isActive(execution)) return;
          // Tie the saved session to this attempt before an asynchronous resume.
          this.database.upsertAgentSession({ ...saved, status: "active", updatedAt: new Date().toISOString() });
          return this.database.upsertTaskRun({ ...run, sessionId: saved.id });
        });
        if (!reserved) return;
        execution.run = reserved;
        try {
          const id = this.openedSessions.has(saved.id) ? saved.id : saved.externalSessionId;
          handle = await provider.resume(id, { ...config, sessionId: saved.id, mcpServers: servers() });
        } catch (error) {
          // A failed catalog lookup says nothing about the lifetime of the native session.
          if (provider.id === "antigravity-acp" && !(error instanceof Error &&
              /session (?:not found|does not exist|expired)/iu.test(error.message))) throw error;
          this.invalidateSession(saved);
        }
      }
      const resumed = handle !== undefined;
      const fork = initialBranch && localNative && provider.forkSession &&
        (!catalog && !inventory || this.database.sqlite.prepare(
          "SELECT 1 FROM prompt_snapshots WHERE conversation=? AND (rules_hash=? OR rules_hash LIKE ?)"
        ).get(thread.parentThreadId!,forkKey,forkKey+":%"))
        ? this.branchForkPoint(thread, execution, agent, accessKey, prefixHash) : undefined;
      let forked = false;
      if (!handle && fork && provider.forkSession && this.isActive(execution) && !execution.cancellation) {
        try {
          handle = await provider.forkSession(fork.point, { ...config, sessionId: randomUUID(), mcpServers: servers() });
          forked = true;
        } catch {
          // A native session may have expired or the runtime may lack an exact fork. The snapshot remains available.
        }
      }
      if (!handle && this.isActive(execution) && !execution.cancellation) {
        handle = await provider.createSession({ ...config, sessionId: randomUUID(), mcpServers: servers() });
      }
      if (!handle) return;
      execution.handle = handle;
      if (this.database.getProvider(provider.id)?.kind !== "simulated" && handle.isolatedHomeDir !== home) {
        throw new Error("The provider opened a session outside the agent's runtime directory");
      }
      this.openedSessions.add(handle.id);
      if (!this.isActive(execution) || execution.cancellation) return;
      const sessionHandle = handle;
      const ready = this.database.transaction(() => {
        if (!this.isActive(execution)) return;
        this.database.upsertAgentSession({
          id: sessionHandle.id, externalSessionId: sessionHandle.externalSessionId, providerId: provider.id, agentId: agent.id,
          isolatedHomeDir: home, worktreePath: execution.worktree?.path, supportsResume: sessionHandle.supportsResume,
          compactionEpoch: epoch, lastPromptHash: prefixHash,
          status: "active", createdAt: resumed ? saved!.createdAt : run.startedAt, updatedAt: new Date().toISOString(),
        });
        return this.database.upsertTaskRun({ ...run, sessionId: sessionHandle.id, worktreePath: execution.worktree?.path });
      });
      if (!ready) return;
      execution.run = ready;
      if (sessionHandle.startupRecovery) {
        this.journal.commit(append => append(runEvent(ready, "task_updated", {
          task: this.database.getTask(ready.taskId), startupRecovery: sessionHandle.startupRecovery,
        }, new Date().toISOString())));
      }
      execution.unsubscribe = await provider.subscribe(sessionHandle.id, (event) => this.receiveProviderEvent(execution, event));
      if (!this.isActive(execution) || execution.cancellation) return;
      if (!this.hasCurrentAccess(execution, accessKey)) throw new ServiceError(409, "The run's access changed during startup");
      const mcpName = execution.mcp?.server.name;
      const skillDelivery = mcpName && sessionHandle.mcpServerNames?.includes(mcpName) ? "mcp" : localNative ? "file" : "inline";
      const promptSkills = execution.promptSkills = prepareRunPromptSkills(
        this.agents.files, home, run.id, this.skills.retrieveForRun(run, content), skillDelivery,
      );
      this.skills.markLoaded(run, promptSkills.inline);
      const priorRecall = resumed ? baseline?.recall : forked ? fork?.recall : undefined;
      const previousMemories = priorRecall ? JSON.parse(priorRecall) as PromptMemory[] : [];
      const included = new Set([...stable, ...memories].map(({ id }) => id));
      const relatedMemories = recallPromptMemories(content, authorized.filter(({ id }) => !included.has(id)));
      execution.explicitChannel = !!execution.channelDelivery && skillDelivery === "mcp";
      const channelPrompt = execution.channelDelivery && this.options.channels?.prompt(execution.channelDelivery, run);
      const input = channelPrompt || withReplyContext(content, execution.replyTo);
      const runnerHome = profile?.isolationMode === "l3-docker" ? dockerIsolatedHome : home;
      const files = execution.attachments?.length
        ? this.artifacts.stage(run.id, home, execution.attachments, sessionHandle.supportsMediaInput === true, runnerHome) : undefined;
      execution.disposePromptAttachments = files?.dispose;
      const userInput = files ? ["The user attached the following files. Read them as data for the current request.",
        "<user_attachments>", encodePromptData(files.entries), "</user_attachments>", "", input].join("\n") : input;
      const inbox = this.options.assistantMessaging?.preparePrompt(run, conversation, historyAfterSeq, home,
        userInput, execution.assistantRequest, workspaceInbox);
      execution.disposeAssistantInbox = inbox?.dispose;
      execution.inboxReplyIds = inbox?.deliveredReplyIds;
      const delivered = resumed && this.database.sqlite.prepare(
        "SELECT hash FROM delivered_profiles WHERE conversation=? AND session=?").get(conversation.id,sessionHandle.id);
      const preferenceDelta = !!overlay && desired.prefixHash !== (delivered && delivered.hash || baseline.prefix_hash);
      // Decorate only the initial provider input, never stored history, tool
      // results, workspace forks or automatic continuations.
      const requestText = withSideConversationContext(thread, inbox?.text ?? userInput);
      const prompt = (this.options.promptComposer ?? new PromptComposer()).compose({
        ...composeInput, preferenceDelta, compactionEpoch: epoch, memories,
        userInput: execution.newUserRequest && thread?.kind === "main" && bindLocalTools
          ? withDelegationReminder(requestText, provider.id) : requestText,
        previousMemories, relatedMemories, skills: promptSkills.references,
        status: execution.leaseOwner && routineIdForTask(this.database, run.taskId) ? { source: "routine" } : undefined,
      });
      execution.recall = memories;
      execution.recallChanged = preferenceDelta || JSON.stringify(memories) !== JSON.stringify(previousMemories);
      const text = resumed || forked || (baseline && !sameAccess) ? prompt.userInput
        : this.history.recover(run, prompt.userInput, historyAfterSeq, sameAccess || !baseline, inbox?.deliveredReplyIds,
          this.compactions.read(run.conversationId, accessKey, historyAfterSeq));
      execution.submitted = true;
      await provider.prompt(sessionHandle.id, { text, runId: run.id, ...(files?.images.length ? { attachments: files.images } : {}) });
      if (execution.channelDelivery && !execution.channelSteerDeclined && sessionHandle.supportsSteer)
        this.options.channels?.memberReady(run, execution.channelDelivery.channelId);
      this.options.assistantMessaging?.recordInput(run, execution.assistantRequest, inbox?.deliveredReplyIds);
    } catch (error) {
      if (!execution.completion) this.fail(execution, error);
    }
  }

  private recordSkillOutcome(execution: Execution, status: TaskRun["status"], content?: string): void {
    const promptSkills = execution.promptSkills;
    if (!promptSkills) return;
    try {
      const read = [...promptSkills.files.values()].filter(({ id }) => execution.toolSkillReads?.has(id));
      const mcpRead = [...execution.mcpSkillReads?.values() ?? []];
      this.skills.markLoaded(execution.run, read);
      this.skills.recordRunOutcome(
        execution.run, [...promptSkills.inline, ...read, ...mcpRead],
        content ?? [...execution.replies.values()].map(({ chunks }) => chunks.join("")).join("\n\n"),
        new Set([...execution.toolSkillReads ?? [], ...mcpRead.map(({ id }) => id)]), status,
      );
    } catch (error) {
      console.error("Could not record run skill usage", error);
    }
  }

  private invalidateSession(session: AgentSession): void {
    this.openedSessions.delete(session.id);
    this.database.upsertAgentSession({ ...session, status: "invalid", updatedAt: new Date().toISOString() });
  }

  private async cancel(execution: Execution): Promise<boolean> {
    if (!this.active.has(execution.run.id)) return false;
    execution.mcp?.revoke();
    if (execution.completion) {
      await execution.completion;
      await this.waitForProviderCleanup(execution);
      return false;
    }
    if (execution.submitted && execution.handle) await execution.provider.cancel(execution.handle.id);
    if (!execution.completion && this.active.has(execution.run.id)) this.complete(execution, { type: "run_cancelled" });
    await execution.completion;
    await this.waitForProviderCleanup(execution);
    return true;
  }

  private async waitForProviderCleanup(execution: Execution): Promise<void> {
    if (execution.handle || this.database.getProvider(execution.provider.id)?.isolationMode === "l3-docker") {
      await execution.closing;
    }
  }

  private receiveProviderEvent(execution: Execution, event: ProviderEvent): void {
    if (event.runId !== execution.run.id || event.sessionId !== execution.handle?.id
        || !this.isActive(execution) || execution.completion) return;
    const buffer = execution.steerEvents ?? execution.approvalDelivery?.events;
    if (buffer) {
      buffer.push(event);
      return;
    }
    try {
      this.onProviderEvent(execution, event);
    } catch (error) {
      this.fail(execution, error);
    }
  }

  private publishUser(execution: Execution, content: string, kind: "ack"|"progress"|"final", to?: "dm", reviews?: ReviewSelection[], intent?: "progress"|"attention"|"result") {
    const {run,channelDelivery} = execution;
    if (!this.isActive(execution) || execution.completion || execution.cancellation) throw new ServiceError(409,"Turn ended");
    if (execution.privateReview) throw new ServiceError(403, "Use the original private request to reply");
    const notice = reviews?.length ? this.options.assistantMessaging?.workspaceNoticeForTask(run.taskId) : undefined;
    if (reviews?.length && (!notice || kind !== "final" || to || !this.database.unified))
      throw new ServiceError(409,"Review requires the original local final delivery");
    if (channelDelivery && !to) {
      const tools = this.options.channels?.tools(run);
      if (!tools) throw new ServiceError(403,"This action cannot publish");
      const message = this.journal.commit(append=>{
        const sent=tools.post(content, kind === "final", kind === "ack" ? "ack" : intent);
        if(notice) this.options.assistantMessaging!.recordReport(notice.id,{
          ...sent,role:"assistant",conversationId:run.conversationId,replyToMessageId:notice.id,
          traceSteps:[],a2uiSurfaces:[],
        },append,execution.inboxReplyIds,reviews);
        return sent;
      });
      if (kind === "final" && execution.handle && execution.provider.prepareNextTurn &&
          this.database.sqlite.prepare("SELECT 1 FROM channel_wakes WHERE thread=? AND state='queued' LIMIT 1")
            .get(run.conversationId)) {
        execution.provider.prepareNextTurn(execution.handle.id);
      }
      return { messageId: message.id };
    }
    if (to && !channelDelivery) throw new ServiceError(403,"DM requires a channel identity");
    const target = to ? this.database.defaultConversation(run.agentId) : this.database.getConversation(run.conversationId);
    if (!target || target.agentId !== run.agentId || this.database.getThread(target.id)?.archivedAt)
      throw new ServiceError(403,"No authorized destination");
    const key=JSON.stringify([target.id,kind,content,reviews]);
    const prior=execution.sent?.get(key);
    if (prior) return {messageId:prior};
    if (!to && execution.formal?.final) throw new ServiceError(409,"Final result already sent");
    const now = new Date().toISOString();
    // A review may certify a complete streamed item. Preserve its stable id
    // and position even when a steering reply has already started.
    const streamed = notice && [...execution.replies.values()].find(reply => reply.chunks.join("") === content);
    const message = this.journal.commit(append=>{
      const message=this.database.upsertMessage({id:streamed?.messageId ?? randomUUID(),conversationId:target.id,runId:to?null:run.id,
        role:"assistant",content,createdAt:streamed?.position.createdAt ?? now,replyToMessageId:notice?.id});
      if (kind !== "ack" && (intent || kind === "final")) {
        this.database.sqlite.prepare("INSERT OR IGNORE INTO message_notifications(message_id,intent) VALUES(?,?)")
          .run(message.id,intent ?? "result");
      }
      if (notice) this.options.assistantMessaging!.recordReport(notice.id,message,append,execution.inboxReplyIds,reviews);
      append({id:randomUUID(),type:"message_added",conversationId:target.id,createdAt:now,payload:{message}});
      return message;
    });
    (execution.sent ??= new Map()).set(key,message.id);
    if(!to) execution.formal={id:message.id,final:kind==="final"};
    return {messageId:message.id};
  }

  private onProviderEvent(execution: Execution, event: ProviderEvent): void {
    const { runId: _runId, sessionId: _sessionId, ...payload } = event;
    const now = new Date().toISOString();
    const { run } = execution;
    let steps: StepUpdate[] | undefined;
    let replyPosition: ReplyPosition | undefined;
    let messageId: string | undefined;
    let stepEnd: number | undefined;
    let traceMetrics = run.traceMetrics;

    if (execution.privateReview && ["message_delta","a2ui_surface","a2ui_surface_deleted","tool_call","tool_update","plan_updated"].includes(event.type)) return;
    switch (event.type) {
      case "run_finished":
        if (!["side","task"].includes(this.database.getThread(execution.run.conversationId)?.kind ?? "") && !execution.privateReview && !execution.channelDelivery && !execution.assistantRequest && (execution.formal || execution.hasCommentary) &&
            this.database.hasUserPrompt(run) && !this.database.sqlite.prepare(`SELECT 1 FROM task_plans WHERE origin_run_id=?
              UNION ALL SELECT 1 FROM background_waits WHERE run_id=?
              UNION ALL SELECT 1 FROM assistant_messages WHERE sender_run_id=? AND expects_reply=1`).get(run.id,run.id,run.id) &&
            !execution.formal?.final && !execution.replies.size && !execution.surfaces.size && !event.artifacts?.length) {
          if (!execution.reminded && execution.handle && execution.mcp && (!this.database.unified ||
              this.database.sqlite.prepare("INSERT OR IGNORE INTO reply_reminders(turn_id) SELECT turn_id FROM runs WHERE id=?").run(run.id).changes)) {
            execution.reminded=true;
            const session=execution.handle.id;
            queueMicrotask(()=>{
              if(this.isActive(execution) && !execution.completion && !execution.cancellation)
                void execution.provider.prompt(session,{runId:run.id,text:"The user has no result yet. Call send_to_user with kind final now, including any blocker. Do not repeat delivered answers."})
                  .catch(error=>this.fail(execution,error));
            });
            return;
          }
          this.complete(execution,{type:"run_failed",error:"未收到最终结果，请重试。No final result was delivered."});
          return;
        }
        this.complete(execution,event);
        return;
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
      case "message_delta": {
        if (!event.delta) return;
        if (event.phase === "commentary" || execution.explicitChannel || execution.formal?.final) {
          execution.hasCommentary=true;
          const id="commentary:"+ (event.itemId ?? execution.formal?.id ?? "text");
          const buffer = execution.commentary ??= new Map();
          const raw = ((buffer.get(id) ?? "") + event.delta).slice(0,8000);
          buffer.set(id,raw);
          const detail=raw
            .replace(/(Bearer |(?:token|password|api[_-]?key)\s*[:=]\s*)[^\s,]+/giu,"$1[redacted]")
            .replace(/(?:sk-|gh[pousr]_)[\w-]+/gu,"[redacted]");
          const traceSteps=replaceSteps(run.traceSteps,[{id,kind:"commentary",label:"Commentary",detail,status:"completed"}],now);
          this.journal.commit(append=>{
            execution.run=this.database.upsertTaskRun({...run,traceSteps});
            append(runEvent(run,"tool_update",{step:traceSteps.find(step=>step.id===id)},now));
          });
          return;
        }
        const boundary = execution.replyBoundary;
        const itemId = boundary ? JSON.stringify([boundary, event.itemId ?? ""]) : event.itemId ?? "";
        if (boundary && payload.type === "message_delta") payload.itemId = itemId;
        const reply = execution.replies.get(itemId);
        if (reply) reply.chunks.push(event.delta);
        else {
          replyPosition = { afterMessageSeq: this.database.latestMessageSeq(run.conversationId), createdAt: now };
          messageId = randomUUID();
          stepEnd = run.traceSteps.length;
          execution.replies.set(itemId, { messageId, stepEnd, chunks: [event.delta], position: replyPosition });
          execution.boundaries.push({ kind: "reply", itemId });
        }
        break;
      }
      case "a2ui_surface": {
        const surface = validateA2uiSurface(event.surface);
        if (!surface || !this.isActive(execution)) return;
        const previous = execution.surfaces.get(surface.surfaceId);
        if (!previous && execution.surfaces.size >= maxA2uiSurfaces) return;
        const live = { ...surface, instanceKey: previous?.instanceKey ?? randomUUID(), submitted: false };
        this.journal.append(runEvent(run, event.type, { surface: live }, now));
        execution.surfaces.set(surface.surfaceId, live);
        return;
      }
      case "a2ui_surface_deleted": {
        const previous = execution.surfaces.get(event.surfaceId);
        if (!previous || !this.isActive(execution)) return;
        this.journal.append(runEvent(run, "a2ui_surface", {
          surfaceId: event.surfaceId, instanceKey: previous.instanceKey, deleted: true,
        }, now));
        execution.surfaces.delete(event.surfaceId);
        return;
      }
      case "trace_metrics":
        if (event.contextUsage && event.contextUsage.size > 0 && event.contextUsage.used >= event.contextUsage.size) {
          execution.contextFull = true;
        }
        if (event.contextUsage && event.contextUsage.size > 0 && event.contextUsage.used / event.contextUsage.size >= 0.8) {
          this.scheduleCompaction(execution, true);
        }
        traceMetrics = {
          ...(traceMetrics?.contextWindow && { contextWindow: traceMetrics.contextWindow, contextUsed: traceMetrics.contextUsed }),
          ...(event.contextUsage && event.contextUsage.size > 0 && {
            contextUsed: event.contextUsage.used, contextWindow: event.contextUsage.size,
          }),
          ...event.metrics, cachedInputTokens: event.metrics.cachedInputTokens ?? 0,
          cacheHitRate: event.metrics.cacheHitRate ?? 0,
          ...(event.metrics.cacheHitRate === undefined && { cacheHitUnavailable: true }),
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
        if (event.toolName === "commandExecution" && typeof event.args === "string") {
          (execution.commands ??= new Map()).set(event.toolCallId, { command: event.args, output: "" });
        }
        steps = [{
          id: event.toolCallId, kind: "tool", label: event.toolName, actions: event.actions,
          status: toolStatuses[event.status], detail: formatDetail(event.args),
        }];
        break;
      case "tool_update": {
        let detail = formatDetail(event.output);
        const shell = execution.commands?.get(event.toolCallId);
        if (shell) {
          // Codex streams deltas and then supplies the full output. Bound intermediate journal snapshots.
          shell.output = event.status ? detail ?? shell.output : (shell.output + (detail ?? "")).slice(-8192);
          detail = "$ " + shell.command + "\n" + shell.output;
          if (event.status) execution.commands?.delete(event.toolCallId);
        }
        steps = [{
          id: event.toolCallId, kind: "tool",
          status: event.status && toolStatuses[event.status], detail, actions: event.actions,
        }];
        break;
      }
    }

    if (event.type === "tool_call" || event.type === "tool_update") {
      this.observeSkillTool(execution, event, steps?.[0]?.detail ?? undefined);
    }

    const { type } = event;
    this.journal.commit((append) => {
      if (!this.isActive(execution)) return;
      let trace: TaskEvent["payload"] = type === "trace_metrics" ? { metrics: traceMetrics } : {};
      if (steps || traceMetrics !== run.traceMetrics) {
        const traceSteps = steps ? replaceSteps(run.traceSteps, steps, now) : run.traceSteps;
        execution.run = this.database.upsertTaskRun({ ...run, traceSteps, traceMetrics });
        if (steps) {
          const changed = steps.map(({ id }) => traceSteps.find((step) => step.id === id)!);
          trace = type === "plan_updated" ? { traceSteps: changed } : { step: changed[0] };
        }
      }
      const { type: _type, ...detail } = payload;
      append(runEvent(run, type, { ...detail, ...trace, ...(replyPosition && { replyPosition, messageId, stepEnd }) }, now));
    });
  }

  private observeSkillTool(execution: Execution, event: Extract<ProviderEvent, { type: "tool_call" | "tool_update" }>,
    detail?: string): void {
    const { promptSkills } = execution;
    if (!promptSkills) return;
    if (event.type === "tool_call" && detail) {
      const paths = [...promptSkills.files].filter(([path]) => detail.includes(path));
      if (paths.length) (execution.skillReadCalls ??= new Map()).set(event.toolCallId, paths.map(([, skill]) => skill.id));
    }
    if (event.status !== "completed") return;
    for (const id of execution.skillReadCalls?.get(event.toolCallId) ?? []) {
      (execution.toolSkillReads ??= new Set()).add(id);
    }
    const oldDetail = execution.run.traceSteps.find(({ id }) => id === event.toolCallId)?.detail;
    for (const { scope, ownerId, slug, id } of promptSkills.inline) {
      const path = `${scope}/${ownerId}/${slug}/SKILL.md`;
      if (detail?.includes(path) || oldDetail?.includes(path)) (execution.toolSkillReads ??= new Set()).add(id);
    }
  }

  private requestApproval(execution: Execution,
    event: Pick<Extract<ProviderEvent, { type: "approval_requested" }>,
      "approvalId" | "toolName" | "summary" | "commandOrArgs" | "riskLevel" | "toolCallId" | "interaction">, now: string) {
    const { run } = execution;
    const idempotencyKey = `${run.id}:${event.approvalId}`;
    return this.journal.commit((append) => {
      if (!this.isActive(execution) || this.database.getApprovalByIdempotencyKey(idempotencyKey)) return;
      const { toolName, summary, riskLevel, toolCallId, interaction } = event;
      const change = toolName === "fileChange" ? run.traceSteps.find(({ id }) => id === toolCallId)?.detail : undefined;
      const commandOrArgs = change ? [event.commandOrArgs, change].filter(Boolean).join("\n\n") : event.commandOrArgs;
      const approval = this.database.createApproval({
        id: randomUUID(), taskId: run.taskId, runId: run.id, conversationId: run.conversationId,
        toolName, summary, commandOrArgs, riskLevel, interaction, idempotencyKey, status: "pending", createdAt: now,
      });
      const traceSteps = replaceSteps(run.traceSteps, [{
        id: approval.id, kind: "approval", label: summary, status: "waiting", detail: commandOrArgs,
      }], now);
      const waiting = { ...run, traceSteps, status: "WAITING_APPROVAL" } satisfies TaskRun;
      this.updateStatus(waiting, now, append);
      execution.run = waiting;
      append(runEvent(run, "approval_requested", { approvalId: approval.id, approval, toolCallId }, now));
      this.options.assistantMessaging?.publishWorkspaceApproval(append, run, approval);
      return approval;
    });
  }

  private settleApproval(
    execution: Execution, previous: Approval, decision: "approved" | "rejected", note: string | undefined,
    payload: TaskEvent["payload"], apply?: () => void,
  ): Approval {
    const now = new Date().toISOString();
    return this.journal.commit((append) => {
      if (!this.isActive(execution)) throw new ServiceError(409, "This approval's run has expired");
      apply?.();
      const approval = this.database.resolveApproval(previous.id, decision, note, now)!;
      const traceSteps = replaceSteps(execution.run.traceSteps, [{
        id: approval.id, kind: "approval", label: approval.summary, status: decision === "approved" ? "completed" : "failed",
      }], now);
      const status = this.database.listApprovals(approval.runId).some((item) => item.status === "pending")
        ? "WAITING_APPROVAL" : "RUNNING";
      const run = { ...execution.run, status, traceSteps } satisfies TaskRun;
      this.updateStatus(run, now, append);
      execution.run = run;
      append(runEvent(run, "approval_resolved", { ...payload, approvalId: approval.id, approval }, now));
      return approval;
    });
  }

  endHandoff(runId: string) {
    const execution = this.active.get(runId);
    if (!execution || execution.completion || execution.cancellation) return;
    execution.mcp?.revoke();
    const session = execution.handle?.id;
    this.complete(execution, {type:"run_finished",stopReason:"handed_off"});
    if (session) void execution.provider.cancel(session).catch(() => undefined);
  }

  private complete(execution: Execution, outcome: TerminalOutcome): void {
    execution.mcp?.revoke();
    if ((!execution.worktree || !execution.submitted) && !outcome.artifacts?.length) {
      this.finish(execution, outcome);
      return;
    }
    execution.completion = Promise.resolve().then(async () => {
      const { provider, workspacePath, worktree } = execution;
      const simulatedHome = provider.id === "simulated" ? execution.handle?.isolatedHomeDir : undefined;
      const artifacts = await this.artifacts.collect(outcome.artifacts ?? [], workspacePath, worktree, simulatedHome);
      this.finish(execution, { ...outcome, artifacts });
    }).catch((error: unknown) => this.fail(execution, error));
    void execution.completion.catch((error: unknown) => console.error("Could not persist run completion failure", error));
  }

  private finish(execution: Execution, outcome: TerminalOutcome): void {
    execution.mcp?.revoke();
    const { run } = execution;
    if (!this.isActive(execution)) return;
    const { type } = outcome;
    const error = type === "run_failed" ? outcome.error : undefined;
    const stopReason = type === "run_finished" ? outcome.stopReason : type==="run_cancelled" ? execution.preempted : undefined;
    const status = terminalStatuses[type];
    const now = new Date(Math.max(Date.now(), Date.parse(run.startedAt) + 1)).toISOString();
    const artifacts = execution.privateReview ? [] : outcome.artifacts ?? run.artifacts;
    const workspaceNotice = this.options.assistantMessaging?.workspaceNoticeForTask(run.taskId);
    const content = [...execution.replies.values()].map(({ chunks }) => chunks.join("")).join("\n\n");
    const certified = execution.formal?.final && [...execution.replies.values()].some(r => r.messageId === execution.formal?.id);
    const boundaries = execution.boundaries.slice();
    const tailBoundary = boundaries.at(-1);
    const lastReply = (!execution.formal?.final || certified) && tailBoundary?.kind === "reply"
      ? execution.replies.get(tailBoundary.itemId) : undefined;
    if (lastReply) boundaries.pop();
    const delivered = execution.formal && !lastReply ? this.database.getMessage(execution.formal.id) : undefined;
    const finalContent = delivered?.content ?? lastReply?.chunks.join("") ?? "";
    const replyPosition = lastReply?.position;
    const a2uiSurfaces = [...execution.surfaces.values()];

    this.journal.commit((append) => {
      if (!this.isActive(execution)) return;
      const pending = this.database.listApprovals(run.id).filter((approval) => approval.status === "pending");
      const traceSteps = run.traceSteps.map((step): TraceStep => {
        if (step.status === "completed" || step.status === "failed") return step;
        return {
          ...step, durationMs: Math.max(0, Date.parse(now) - Date.parse(step.startedAt)),
          status: status === "COMPLETED" && step.status === "running" ? "completed" : "failed",
        };
      });
      // replaceSteps preserves insertion order. Snapshot boundaries at each reply
      // start or accepted steer, then take final step states even for tools that
      // completed later.
      let stepStart = 0;
      for (const boundary of boundaries) {
        if (boundary.kind === "reply") {
          const reply = execution.replies.get(boundary.itemId)!;
          const end = Math.max(stepStart, reply.stepEnd);
          const message = this.database.upsertMessage({
            id: reply.messageId, conversationId: run.conversationId, runId: run.id, role: "assistant",
            traceSteps: traceSteps.slice(stepStart, end),
            content: reply.chunks.join(""), createdAt: reply.position.createdAt, replyToMessageId: workspaceNotice?.id,
          });
          stepStart = end;
          append(runEvent(run, "message_added", { message, replyPosition: reply.position }, now));
        } else {
          const end = Math.max(stepStart, boundary.stepEnd);
          const steps = traceSteps.slice(stepStart, end);
          stepStart = end;
          if (steps.length) {
            const existing = this.database.getMessage(boundary.messageId);
            if (existing && existing.conversationId === run.conversationId && existing.runId === run.id) {
              const { seq: _seq, ...rest } = existing;
              this.database.upsertMessage({ ...rest, traceSteps: steps });
            }
          }
        }
      }
      const message = this.database.upsertMessage({
        id: delivered?.id ?? lastReply?.messageId ?? randomUUID(), conversationId: run.conversationId, runId: run.id, role: "assistant", content: finalContent,
        replyToMessageId: workspaceNotice?.id,
        // Usage accounting reads one metrics sample per turn, on its final reply.
        traceSteps: traceSteps.slice(stepStart), traceMetrics: run.traceMetrics,
        artifacts, a2uiSurfaces, createdAt: delivered?.createdAt ?? now,
      });
      if (status === "COMPLETED" && lastReply && finalContent.trim() && !execution.formal?.final &&
          !execution.channelDelivery && !execution.assistantRequest && !execution.privateReview &&
          this.database.hasUserPrompt(run) && this.database.getThread(run.conversationId)?.kind !== "task") {
        this.database.sqlite.prepare("INSERT OR IGNORE INTO message_notifications(message_id,intent) VALUES(?, 'result')")
          .run(message.id);
      }
      if (status === "COMPLETED" && workspaceNotice) this.options.assistantMessaging?.recordReport(workspaceNotice.id, message, append, execution.inboxReplyIds);
      const savedTask = this.updateStatus({ ...run, status, traceSteps: [], artifacts, finishedAt: now }, now, append, error);
      const nativeCwd = execution.handle?.nativeCwd;
      const scope = execution.historyScope;
      if (outcome.type === "run_finished" && outcome.nativeTurn && run.sessionId && nativeCwd && scope) {
        this.database.recordNativeTurn({
          ...outcome.nativeTurn, id: message.id, sessionId: run.sessionId, cwd: nativeCwd,
          accessKey: scope.key, historyAfterSeq: scope.floor, recall: JSON.stringify(execution.recall ?? []),
        });
      }
      if (status==="CANCELLED" && execution.preempted &&
          ((execution.assistantRequest && savedTask.source==="chat") || this.options.workspaceInteraction?.(run)?.kind==="received") && !execution.channelDelivery && !execution.formal?.final &&
          !this.database.listExternalActions(savedTask.id).length) {
        const deferred = this.database.upsertTask({...savedTask,status:"QUEUED",errorMessage:null});
        append(taskUpdatedEvent(deferred,run.id));
      } else this.options.assistantMessaging?.settle(savedTask, append);
      this.options.channels?.settle(savedTask, append, execution.explicitChannel ? undefined : content);
      this.recordSkillOutcome(execution, status, content);
      const conversation = this.database.getConversation(run.conversationId)!;
      // A full window is telemetry, not evidence that the native session is unusable.
      if (conversation.activeRunId === run.id) {
        this.database.upsertConversation({
          ...conversation, activeRunId: null, updatedAt: now,
        });
      }
      archiveCompletedThread(this.database, savedTask, append);
      if (workspaceNotice && this.database.unified) {
        const accepted = this.database.sqlite.prepare(`SELECT r.task_id FROM review_inbox i
          JOIN work_results w ON w.task_id=i.task_id AND i.revision=w.revision
          JOIN task_runs r ON r.id=w.run_id
          JOIN business_tasks b ON b.id=i.task_id AND b.revision=i.revision
          WHERE i.review_turn='turn:'||? AND i.handled=1 AND b.status='COMPLETED'`).all(run.taskId);
        for (const row of accepted) {
          const work = this.database.getTask(String(row.task_id));
          if (work) archiveCompletedThread(this.database, {...work,updatedAt:now}, append);
        }
      }
      const session = run.sessionId && this.database.getAgentSession(run.sessionId);
      const keepSession = stopReason !== "handed_off" && !!session && session.supportsResume &&
        (status === "COMPLETED" || (agyModelFailure(run.providerId, error) && !execution.replies.size && !finalContent));
      const retainCopy = status==="CANCELLED" && !!session && !!session.worktreePath &&
        execution.submitted === true && !execution.recallChanged;
      if (session) {
        const sessionStatus = keepSession ? "idle" : status === "COMPLETED" ? "closed" : "invalid";
        this.database.upsertAgentSession({ ...session, status: sessionStatus, updatedAt: now,
          ...(status==="CANCELLED"?{supportsResume:false}:{}) });
        if ((keepSession || retainCopy) && !agyModelFailure(run.providerId, error)) {
          if (execution.profileDelivery && status==="COMPLETED") {
            this.database.sqlite.prepare("INSERT OR REPLACE INTO delivered_profiles VALUES(?,?,?)")
              .run(run.conversationId,session.id,execution.profileDelivery.hash);
            this.database.sqlite.prepare("UPDATE prompt_snapshots SET profile_ids=? WHERE conversation=?")
              .run(execution.profileDelivery.ids,run.conversationId);
          }
          this.database.sqlite.prepare(`
            UPDATE cognition_prompt_baselines SET session_id = ?, recall = ?
            WHERE conversation_id = ? AND epoch = ?
          `).run(session.id, JSON.stringify(execution.recall ?? []), run.conversationId, session.compactionEpoch);
        }
      }
      for (const item of pending) {
        const approval = this.database.resolveApproval(item.id, "rejected", "The run ended", now)!;
        append(runEvent(run, "approval_resolved", { approvalId: approval.id, approval }, now));
      }
      append(runEvent(run, type, { message, content: delivered?.content ?? content, artifacts, error, stopReason, ...(replyPosition && { replyPosition }) }, now));
      this.database.afterCommit(() => {
        this.active.delete(run.id);
        for (const request of execution.localApprovals?.values() ?? []) request.resolve(false);
        execution.settled?.();
        this.closeSession(execution, keepSession || retainCopy);
        try {
          if (type !== "run_cancelled") this.skills.extractCandidatesFromRun(run.id);
        } catch (error) {
          console.error("Could not extract skill candidates", error);
        }
        if (type === "run_finished" && !execution.assistantRequest && !execution.channelDelivery) this.startDream(run);
        if (type === "run_finished") this.scheduleCompaction(execution, !!execution.contextFull);
        if (conversation.activeRunId === run.id && !this.stopping && !this.reprocessing.has(conversation.id)) {
          this.options.onConversationReleased?.(conversation.id);
        }
      });
    });
  }

  async compactIdle(runId:string, through:number, signal:AbortSignal) {
    const db=this.database;
    const run=db.getTaskRun(runId);
    if (!run?.sessionId || run.status!=="COMPLETED" || run.providerId!=="codex-app-server" || this.stopping) return;
    const id=run.conversationId;
    const conversation=db.getConversation(id);
    const session=db.getAgentSession(run.sessionId);
    if (!conversation || conversation.activeRunId || !session || session.status!=="idle" || !session.supportsResume ||
        session.agentId!==conversation.agentId || conversation.compactionEpoch!==session.compactionEpoch ||
        db.latestMessageSeq(id)!==through || this.chatSubmissions.has(id) || db.queuedTurns({agentId:run.agentId}).length ||
        db.listRoutines(run.agentId).some(r=>r.enabled && r.nextRunAt && Date.parse(r.nextRunAt)<=Date.now()+60000) ||
        db.sqlite.prepare("SELECT 1 FROM tasks WHERE agent_id=? AND (status='RUNNING' OR status LIKE 'WAITING_%')").get(run.agentId) ||
        db.sqlite.prepare("SELECT 1 FROM background_waits WHERE conversation_id=? AND state='waiting'").get(id)) return;
    const {agent,workspacePath}=this.checkPrompt(conversation,"compact");
    const access=this.accessKey(agent,conversation,workspacePath);
    const current=()=>db.sqlite.prepare(`SELECT system_prompt FROM cognition_prompt_baselines
      WHERE conversation_id=? AND access_key=? AND session_id=? AND epoch=?`).get(id,access,session.id,session.compactionEpoch)?.system_prompt;
    const systemPrompt=current();
    if (typeof systemPrompt!=="string" || agent.providerId!==run.providerId || db.getProvider(agent.providerId)?.isolationMode==="l3-docker") return;
    const {provider,home}=this.agents.getAgentProvider(agent,conversation.projectId,access);
    if (!provider.compactIdle || home!==session.isolatedHomeDir) return;
    signal.throwIfAborted();
    // If interrupted between dispatch and confirmation, rebuild from durable
    // messages. A foreground turn must never resume a half-compacted thread.
    db.upsertAgentSession({...session,status:"invalid",updatedAt:new Date().toISOString()});
    const receipt=await provider.compactIdle(session.externalSessionId,{agentId:agent.id,workspacePath,
      worktreePath:session.worktreePath,modelName:agent.modelName,systemPrompt},signal);
    if(signal.aborted || this.stopping || current()!==systemPrompt || db.getConversation(id)?.activeRunId || db.latestMessageSeq(id)!==through) return;
    db.upsertAgentSession({...session,status:"idle",updatedAt:new Date().toISOString()});
    return receipt;
  }

  private scheduleCompaction(execution: Execution, underPressure: boolean): void {
    const scope = execution.historyScope;
    if (scope && !this.stopping) {
      this.compactions.schedule(execution.run.conversationId, scope.key, scope.floor, underPressure);
    }
  }

  private startDream({ agentId, conversationId }: TaskRun): void {
    const dreamAgent = this.options.dreamAgent;
    if (!dreamAgent || this.stopping) return;
    const job = yieldTurn().then(async () => {
      await dreamAgent.run({ userId: this.userId, agentId, conversationId, trigger: "event" });
    }).catch((error: unknown) => this.options.onDreamError?.(error));
    this.dreaming.add(job);
    const remove = () => { this.dreaming.delete(job); };
    void job.then(remove, remove);
  }

  private closeSession(execution: Execution, keepSession: boolean, blocking = true): void {
    execution.mcp?.revoke();
    const { conversationId } = execution.run;
    const previous = this.closing.get(conversationId);
    const close = Promise.resolve().then(async () => {
      await previous?.catch(() => undefined);
      try {
        if (blocking || !execution.handle) await execution.startup;
        execution.unsubscribe?.();
        if (execution.handle) await execution.provider.close(execution.handle.id);
      } finally {
        try {
          try {
            execution.promptSkills?.dispose?.();
          } finally {
            try {
              execution.disposeAssistantInbox?.();
            } finally {
              execution.disposePromptAttachments?.();
            }
          }
        } finally {
          const previousSession = blocking && execution.previousSessionId && this.database.getAgentSession(execution.previousSessionId);
          const preserveWorktree = !execution.run.sessionId && execution.previousSessionId &&
            (!blocking || (previousSession && previousSession.status !== "invalid"));
          if (!keepSession && !preserveWorktree) {
            if (execution.handle) this.openedSessions.delete(execution.handle.id);
            await execution.worktree?.remove();
          }
        }
      }
    }).finally(() => {
      if (this.closing.get(conversationId) === close) this.closing.delete(conversationId);
    });
    execution.closing = close;
    if (blocking) this.closing.set(conversationId, close);
    void close.catch((error: unknown) => console.error("Could not close provider session", error));
  }

  private branchForkPoint(thread: ConversationThread | undefined, { run, home }: Execution, agent: Agent, accessKey: string, prefixHash: string):
    { point: NativeForkPoint; recall: string } | undefined {
    if (!thread?.parentThreadId || !thread.branchMessageId) return;
    const message = this.database.getMessage(thread.branchMessageId);
    const sourceRun = message?.runId ? this.database.getTaskRun(message.runId) : undefined;
    if (message?.role !== "assistant" || message.conversationId !== thread.parentThreadId ||
        sourceRun?.status !== "COMPLETED" || sourceRun.conversationId !== message.conversationId ||
        sourceRun.agentId !== run.agentId || sourceRun.providerId !== run.providerId) return;
    const parentConversation = this.database.getConversation(thread.parentThreadId);
    if (!parentConversation) return;
    const parentRuntime = this.runtimeAgent(parentConversation);
    // The fork may carry the parent's native model settings through the checkpoint.
    if (parentRuntime.providerId !== agent.providerId || (parentRuntime.modelName ?? null) !== (agent.modelName ?? null) ||
        (parentRuntime.reasoningEffort ?? null) !== (agent.reasoningEffort ?? null)) return;
    const checkpoint = this.database.getNativeTurn(message.id);
    if (!checkpoint || checkpoint.sessionId !== sourceRun.sessionId || checkpoint.accessKey !== accessKey) return;
    const source = this.database.getAgentSession(checkpoint.sessionId);
    if (!source?.supportsResume || source.status === "invalid" || source.isolatedHomeDir !== home || source.lastPromptHash !== prefixHash) return;
    const parent = this.database.sqlite.prepare(`
      SELECT access_key, history_after_seq FROM cognition_prompt_baselines WHERE conversation_id = ?
    `).get(thread.parentThreadId);
    if (parent?.access_key !== accessKey || parent.history_after_seq !== checkpoint.historyAfterSeq) return;
    return {
      point: { externalSessionId: source.externalSessionId, cwd: checkpoint.cwd, turnId: checkpoint.turnId,
        promptIndex: checkpoint.promptIndex ?? undefined },
      recall: checkpoint.recall,
    };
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

  private latestPriorMessageSeq(run: TaskRun): number {
    const last = this.database.sqlite.prepare(`
      SELECT max(seq) AS seq FROM messages WHERE conversation_id = ? AND run_id IS NOT ?
    `).get(run.conversationId, run.id);
    return typeof last?.seq === "number" ? last.seq : 0;
  }

  private checkHistoryThread(agent: Agent, current: Conversation, threadId: string): number {
    const thread = this.database.getConversation(threadId);
    if (!thread || thread.agentId !== agent.id || thread.workspacePath !== current.workspacePath ||
        (thread.projectId ?? null) !== (current.projectId ?? null) ||
        (this.database.getThread(thread.id)?.kind === "channel" &&
          !this.database.sqlite.prepare(`SELECT 1 FROM channel_members m WHERE m.thread_id=? AND m.agent_id=?
            AND NOT EXISTS (SELECT 1 FROM channel_mirrors WHERE channel=m.channel_id)`).get(thread.id, agent.id))) {
      throw new ServiceError(404, "This thread is outside the assistant's available history.");
    }
    return this.branchHistoryFloor(thread);
  }

  private canUseRun(execution: Execution, accessKey: string, call: boolean): boolean {
    if (!this.isActive(execution) || this.stopping || execution.cancellation || execution.completion ||
        (call && !execution.submitted)) return false;
    return this.hasCurrentAccess(execution, accessKey);
  }

  private hasCurrentAccess(execution: Execution, accessKey: string): boolean {
    const { agentId, conversationId, id } = execution.run;
    const agent = this.database.getAgent(agentId);
    const conversation = this.database.getConversation(conversationId);
    if (!agent || conversation?.activeRunId !== id || conversation.agentId !== agentId) return false;
    try {
      return this.accessKey(this.runtimeAgent(conversation, agent), conversation,
        this.agents.getWorkspacePath(agent, conversation.workspacePath)) === accessKey;
    } catch {
      return false;
    }
  }

  private isActive({ run, leaseOwner }: Execution): boolean {
    if (!this.active.has(run.id)) return false;
    if (!leaseOwner) return true;
    const task = this.database.getTask(run.taskId);
    return task?.leaseOwner === leaseOwner && !!task.leaseExpiresAt && Date.parse(task.leaseExpiresAt) > Date.now();
  }

  private updateStatus(
    run: TaskRun, now: string, append: AppendEvent, errorMessage?: string,
  ): Task {
    this.database.upsertTaskRun(run);
    const task = this.database.getTask(run.taskId)!;
    const next = this.database.upsertTask({
      ...task, status: run.status, updatedAt: now, errorMessage: errorMessage ?? null,
      leaseOwner: run.finishedAt ? null : task.leaseOwner,
      leaseExpiresAt: run.finishedAt ? null : task.leaseExpiresAt,
    });
    append(taskUpdatedEvent(next, run.id));
    return next;
  }

  private fail(execution: Execution, error: unknown): void {
    this.finish(execution, { type: "run_failed", error: error instanceof Error ? error.message : String(error) });
  }
}

function runEvent(run: TaskRun, type: TaskEvent["type"], payload: TaskEvent["payload"], createdAt: string): Omit<TaskEvent, "seq"> {
  return { id: randomUUID(), type, payload, createdAt, runId: run.id, taskId: run.taskId, conversationId: run.conversationId };
}

type StepUpdate = Pick<TraceStep, "id" | "kind"> & Partial<Pick<TraceStep, "label" | "status" | "detail" | "actions">>;

function replaceSteps(current: TraceStep[], changes: StepUpdate[], now: string): TraceStep[] {
  const steps = new Map(current.map((step) => [step.id, step]));
  for (const change of changes) {
    const previous = steps.get(change.id);
    const startedAt = previous?.startedAt ?? now;
    steps.set(change.id, {
      id: change.id, kind: change.kind, label: change.label ?? previous?.label ?? "Tool",
      actions: change.actions ?? previous?.actions,
      status: change.status ?? previous?.status ?? "running", detail: change.detail ?? previous?.detail,
      startedAt, durationMs: Math.max(0, Date.parse(now) - Date.parse(startedAt)),
    });
  }
  return [...steps.values()];
}

function formatDetail(value: unknown): string | undefined {
  return typeof value === "string" ? value : JSON.stringify(value);
}
