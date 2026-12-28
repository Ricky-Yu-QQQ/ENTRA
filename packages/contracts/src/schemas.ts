import { z } from "zod";
import { ApprovalInteractionSchema } from "./approval.js";
import { AgentCloudIdentitySchema } from "./cloud-identity.js";
import { ConnectorKindSchema } from "./connectors.js";

export const ProviderKindSchema = z.enum([
  "grok-acp",
  "opencode-acp",
  "antigravity-acp",
  "codex-app-server",
  "acp-generic",
  "simulated",
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const IsolationModeSchema = z.enum(["host", "l1-home", "l2-sandbox", "l3-docker"]);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const MemoryScopeSchema = z.enum(["user.public", "project.shared", "agent.private"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const SkillScopeSchema = z.enum(["user.global", "project.shared", "agent.private"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const ProviderCapabilitiesSchema = z.object({
  nativeSystemPrompt: z.boolean(),
  projectInstructions: z.boolean(),
  supportsResume: z.boolean(),
  supportsSteer: z.boolean(),
  supportsMcp: z.boolean(),
  supportsMediaInput: z.boolean(),
  reportsCacheMetrics: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const RunnerDiagnosticSchema = z.enum([
  "executable_missing", "executable_unusable", "sandbox_missing", "sandbox_userns_denied",
  "sandbox_setup_failed", "launcher_dependency_missing", "startup_timeout", "startup_failed",
]);
export type RunnerDiagnostic = z.infer<typeof RunnerDiagnosticSchema>;

export const RunnerExecutableSourceSchema = z.enum(["path", "configured", "codex_npm", "codex_desktop"]);
export type RunnerExecutableSource = z.infer<typeof RunnerExecutableSourceSchema>;

export const ProviderProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: ProviderKindSchema,
  command: z.string(),
  args: z.array(z.string()),
  isolatedHomeDir: z.string(),
  isolationMode: IsolationModeSchema,
  capabilities: ProviderCapabilitiesSchema,
  status: z.enum(["ready", "unavailable", "auth_required", "disabled"]),
  version: z.string().nullable().optional(),
  diagnostic: RunnerDiagnosticSchema.nullish(),
  startupPending: z.boolean().optional(),
  executableSource: RunnerExecutableSourceSchema.nullish(),
  updatedAt: z.string(),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const RunnerPermissionModeSchema = z.enum(["auto", "ask", "workspace", "read-only", "sandbox", "allow", "full"]);
export type RunnerPermissionMode = z.infer<typeof RunnerPermissionModeSchema>;
export const ManagedRunnerIdSchema = z.enum(["codex-app-server", "grok-acp", "opencode-acp", "antigravity-acp"]);
export type ManagedRunnerId = z.infer<typeof ManagedRunnerIdSchema>;

export const RunnerUpdateSchema = z.object({
  id: ManagedRunnerIdSchema,
  supported: z.boolean(),
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  phase: z.enum(["idle", "checking", "downloading", "applying", "failed"]),
  downloadedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().positive().optional(),
  error: z.string().optional(),
});
export type RunnerUpdate = z.infer<typeof RunnerUpdateSchema>;

export const ModelNameSchema = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/u);
export const ReasoningEffortSchema = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/u);
export const RuntimeModelSchema = z.object({
  id: ModelNameSchema,
  name: z.string().trim().min(1).max(200),
  reasoningEfforts: z.array(ReasoningEffortSchema).optional(),
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  free: z.boolean().optional(),
});
export type RuntimeModel = z.infer<typeof RuntimeModelSchema>;

export const RunnerLoginSchema = z.union([
  z.object({
    status: z.literal("authorization"),
    attemptId: z.string().uuid(),
    verificationUrl: z.string().url().startsWith("https://accounts.google.com/"),
  }),
  z.object({
    status: z.literal("pending"),
    verificationUrl: z.string().url().startsWith("https://"),
    userCode: z.string().regex(/^[A-Z0-9-]{4,40}$/u),
  }),
  z.object({ status: z.enum(["idle", "starting", "ready", "failed"]) }),
]);
export type RunnerLogin = z.infer<typeof RunnerLoginSchema>;

export const AgentAvatarSchema = z.enum(["iris", "lilac", "ocean", "jade", "ochre", "lagoon", "white", "coral", "tangerine"]);
export type AgentAvatar = z.infer<typeof AgentAvatarSchema>;
// Keep pure black, white and the light theme's monochrome ink available.
export function isGrayAvatarTint(tint?: string | null): boolean {
  if (!tint || ["#000000", "#ffffff", "#111112"].includes(tint.toLowerCase())) return false;
  const rgb = [1, 3, 5].map((start) => parseInt(tint.slice(start, start + 2), 16));
  return Math.max(...rgb) - Math.min(...rgb) < 18;
}
export const avatarTricks = [
  "wink", "nod", "peek", "scan", "stretch", "wobble", "groove", "hop",
  "dodge", "orbit", "twirl", "flip", "roll", "puff", "star", "ears",
] as const;
export type AvatarTrick = typeof avatarTricks[number];
export const AgentAvatarDesignSchema = z.object({
  shape: z.enum(["orb", "squircle", "cloud", "ears", "cat", "heart", "triangle", "drop", "star", "round", "square", "capsule"]),
  accessory: z.enum(["none", "glasses", "shades", "headphones", "frost", "beret", "sprout", "bowtie", "antenna"]),
  brows: z.enum(["none", "raised", "focused"]),
  eyes: z.enum(["classic", "large", "glance", "lashes", "sparkle", "toonDot", "cyber", "arc", "bright", "calm", "focused", "wink"]),
  glasses: z.enum(["none", "round", "shades", "tea"]).nullish(),
  material: z.enum(["plush", "short", "smooth", "flat", "toon"]).nullish(),
  tint: z.string().regex(/^#[0-9a-fA-F]{6}$/u).nullish(),
  tricks: z.array(z.enum(avatarTricks)).max(avatarTricks.length)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate avatar trick").nullish(),
  trickInterval: z.enum(["normal", "often", "rare", "off"]).nullish(),
});
export type AgentAvatarDesign = z.infer<typeof AgentAvatarDesignSchema>;

export const ConversationRuntimeSchema = z.object({
  providerId: z.string().min(1),
  modelName: ModelNameSchema,
  reasoningEffort: ReasoningEffortSchema.nullish(),
}).strict();
export type ConversationRuntime = z.infer<typeof ConversationRuntimeSchema>;

export const AgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  role: z.string(),
  providerId: z.string(),
  modelName: z.string().nullable().optional(),
  workspaceRuntime: ConversationRuntimeSchema.nullish(),
  memoryRuntime: ConversationRuntimeSchema.nullish(),
  avatarId: AgentAvatarSchema.nullable().optional(),
  avatarDesign: AgentAvatarDesignSchema.nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
  memoryScopes: z.array(MemoryScopeSchema),
  skillScopes: z.array(SkillScopeSchema),
  toolPermissions: z.array(z.string()),
  cloudIdentity: AgentCloudIdentitySchema.nullish(),
  connectorCapabilities: z.array(ConnectorKindSchema).optional(),
  workspacePath: z.string(),
  status: z.enum(["active", "idle", "paused"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Agent = z.infer<typeof AgentSchema>;

export const maxChatAttachmentBytes = 4 * 1024 * 1024;
export const maxChatAttachmentTotalBytes = 6 * 1024 * 1024;
export const maxChatAttachments = 8;
export const maxChatRequestBytes = 10 * 1024 * 1024;

export const ArtifactRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  kind: z.enum(["diff", "file", "log", "report"]),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  preview: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const TraceMetricsSchema = z.object({
  usagePartial: z.boolean().nullish(),
  contextUsed: z.number().int().nonnegative().nullish(),
  contextWindow: z.number().int().positive().nullish(),
  ttftMs: z.number().nonnegative(),
  outputTokensPerSec: z.number().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheHitUnavailable: z.boolean().nullish(),
  cacheHitRate: z.number().min(0).max(1),
  durationMs: z.number().nonnegative(),
});
export type TraceMetrics = z.infer<typeof TraceMetricsSchema>;

export const restrictedUsageId = "restricted";

export const DailyTokenUsageSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  conversationId: z.string(),
  agentId: z.string(),
  providerId: z.string().nullable(),
  replies: z.number().int().nonnegative(),
  inputTokens: TraceMetricsSchema.shape.inputTokens,
  outputTokens: TraceMetricsSchema.shape.outputTokens,
  cachedInputTokens: TraceMetricsSchema.shape.cachedInputTokens,
  cacheHitUnavailable: TraceMetricsSchema.shape.cacheHitUnavailable,
  restricted: z.boolean().optional(),
  conversationTitle: z.string().optional(),
  conversationKind: z.enum(["main", "side", "task", "channel"]).optional(),
  agentName: z.string().optional(),
});
export type DailyTokenUsage = z.infer<typeof DailyTokenUsageSchema>;

// Bounded display hints only. Raw commands and connector arguments stay in the step detail.
export const TraceActionSchema = z.object({
  kind: z.enum(["readFiles", "listFiles", "searchFiles", "commandExecution", "runTests", "checkBuild",
    "inspectGit", "githubIssues", "githubPullRequests", "gmailSearch", "gmailRead", "gmailSend"]),
  target: z.string().max(64).nullish(),
});
export type TraceAction = z.infer<typeof TraceActionSchema>;

export const TraceStepSchema = z.object({
  actions: TraceActionSchema.array().max(8).nullish(),
  id: z.string(),
  kind: z.enum(["thinking", "tool", "command", "approval", "memory", "skill", "output", "commentary"]),
  label: z.string(),
  status: z.enum(["running", "completed", "failed", "waiting"]),
  startedAt: z.string(),
  durationMs: z.number().nonnegative(),
  detail: z.string().nullable().optional(),
});
export type TraceStep = z.infer<typeof TraceStepSchema>;

export const ConversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  agentId: z.string(),
  projectId: z.string().nullable().optional(),
  workspacePath: z.string(),
  compactionEpoch: z.number().int().nonnegative(),
  runtimeOverride: ConversationRuntimeSchema.nullish(),
  activeRunId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ConversationThreadSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  kind: z.enum(["main", "side", "task", "channel"]),
  parentThreadId: z.string().nullable(),
  branchMessageId: z.string().nullable(),
  archivedAt: z.string().nullable(),
  workspaceOrigin: z.enum(["user", "bot"]).nullish(),
  autoArchive: z.boolean().optional(),
});
export type ConversationThread = z.infer<typeof ConversationThreadSchema>;

export const defaultChannelDiscussionLimit = 10;
export const maxChannelDiscussionLimit = 200;
export const ChannelDiscussionModeSchema = z.enum(["limited", "continuous"]);
export type ChannelDiscussionMode = z.infer<typeof ChannelDiscussionModeSchema>;
export const ChannelDiscussionPauseReasonSchema = z.enum(["limit_reached", "loop_detected", "stopped"]);
export type ChannelDiscussionPauseReason = z.infer<typeof ChannelDiscussionPauseReasonSchema>;
export const ChannelDiscussionStateSchema = z.object({
  mode: ChannelDiscussionModeSchema,
  limit: z.number().int().min(1).max(maxChannelDiscussionLimit),
  effectiveLimit: z.number().int().min(1).nullable(),
  rootMessageId: z.string().nullable(),
  used: z.number().int().nonnegative(),
  pausedReason: ChannelDiscussionPauseReasonSchema.nullable(),
  canContinue: z.boolean(),
  canStop: z.boolean(),
});
export type ChannelDiscussionState = z.infer<typeof ChannelDiscussionStateSchema>;

export const ChannelSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  instructions: z.string(),
  filterOpen: z.boolean().optional(),
  leadAgentId: z.string(),
  memberIds: z.array(z.string()),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  discussionMode: ChannelDiscussionModeSchema.nullish(),
  discussionLimit: z.number().int().min(1).max(maxChannelDiscussionLimit).nullish(),
});
export type Channel = z.infer<typeof ChannelSchema>;

export const ChannelMessageSchema = z.object({
  audience: z.object({
    kind: z.enum(["broadcast", "direct", "open"]),
    targets: z.array(z.object({ id: z.string(), name: z.string() })),
    root: z.string(), depth: z.number().int(),
  }).nullish(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  id: z.string(),
  channelId: z.string(),
  seq: z.number().int().positive(),
  authorAgentId: z.string().nullable(),
  runId: z.string().nullable().optional(),
  content: z.string(),
  replyToMessageId: z.string().nullable(),
  createdAt: z.string(),
});
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

export const A2uiComponentTypeSchema = z.enum([
  "Text",
  "Markdown",
  "Card",
  "Button",
  "Input",
  "Select",
  "Form",
  "Table",
  "Chart",
  "Approval",
  "Progress",
  "FileList",
]);
export type A2uiComponentType = z.infer<typeof A2uiComponentTypeSchema>;

export const A2uiComponentSchema = z.object({
  id: z.string(),
  type: z.string(),
  props: z.record(z.unknown()),
  children: z.array(z.string()).optional(),
});
export type A2uiComponent = z.infer<typeof A2uiComponentSchema>;

export const A2uiSurfaceSchema = z.object({
  surfaceId: z.string(),
  instanceKey: z.string().optional(),
  version: z.literal("0.9.1").default("0.9.1"),
  rootId: z.string(),
  title: z.string().nullable().optional(),
  components: z.array(A2uiComponentSchema),
  submitted: z.boolean().default(false),
});
export type A2uiSurface = z.infer<typeof A2uiSurfaceSchema>;

export const A2uiActionSchema = z.object({
  surfaceId: z.string().min(1).max(128),
  componentId: z.string().min(1).max(128),
  actionName: z.string().min(1).max(128),
  instanceKey: z.string().min(1).max(128).optional(),
  targetMessageId: z.string().min(1).max(128).optional(),
  targetRunId: z.string().min(1).max(128).optional(),
  payload: z.record(z.unknown()),
});
export type A2uiAction = z.infer<typeof A2uiActionSchema>;

export const AssistantInteractionSchema = z.object({
  requestId: z.string(),
  kind: z.enum(["sent", "received", "reply"]),
  workspaceDelegationId: z.string().uuid().optional(),
  peerAgentId: z.string(),
  peerName: z.string(),
  peerConversationId: z.string().optional(),
  peerMessageId: z.string().optional(),
  workspaceTitle: z.string().optional(),
  workspaceDelivery: z.enum(["recorded", "queued", "context", "reported"]).optional(),
  contextRunId: z.string().optional(),
  reportMessageId: z.string().optional(),
  backgroundNotice: z.boolean().optional(),
  workspaceStage: z.boolean().optional(),
  workspaceActivity: z.enum(["started", "updated", "progress", "completed", "failed", "cancelled"]).optional(),
  taskId: z.string().optional(),
  channelSummary: z.string().trim().min(1).max(160).optional(),
  taskTitle: z.string().optional(),
  taskUpdateByUser: z.boolean().optional(),
  taskNeedsUserInput: z.boolean().optional(),
  outcomeId: z.string().optional(),
  routineId: z.string().optional(),
  approvalId: z.string().optional(),
  traceRunId: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type AssistantInteraction = z.infer<typeof AssistantInteractionSchema>;

export const AssistantChatParticipantSchema = z.object({ id: z.string(), name: z.string() });
export const AssistantChatMessageSchema = z.object({
  deliveryStatus: z.enum(["pending", "delivered", "original_chat", "unknown", "rejected", "offline", "cancelled"]).nullish(),
  id: z.string(),
  requestId: z.string(),
  authorAgentId: z.string(),
  kind: z.enum(["sent", "reply"]),
  content: z.string(),
  createdAt: z.string(),
  artifacts: z.array(ArtifactRefSchema).default([]),
});
export type AssistantChatMessage = z.infer<typeof AssistantChatMessageSchema>;

export const AssistantChatSchema = z.object({
  participants: z.array(AssistantChatParticipantSchema).length(2),
  messages: z.array(AssistantChatMessageSchema),
  focusMessageId: z.string(),
});
export type AssistantChat = z.infer<typeof AssistantChatSchema>;

export const ReplyPositionSchema = z.object({
  afterMessageSeq: z.number().int().nonnegative().safe(),
  createdAt: z.string(),
});
export type ReplyPosition = z.infer<typeof ReplyPositionSchema>;

export const ReplyPartQuoteSchema = z.object({
  index: z.number().int().nonnegative(),
  content: z.string(),
});
export type ReplyPartQuote = z.infer<typeof ReplyPartQuoteSchema>;

export const ReplyTargetSchema = z.object({
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.string(),
  attachmentCount: z.number().int().nonnegative().optional(),
  firstAttachmentName: z.string().optional(),
  assistantInteraction: AssistantInteractionSchema.nullable().optional(),
  authorAgentId: z.string().nullable().optional(),
});
export type ReplyTarget = z.infer<typeof ReplyTargetSchema>;

export const MessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  runId: z.string().nullable().optional(),
  seq: z.number().int().nonnegative().optional(),
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.string(),
  replyToMessageId: z.string().nullable().optional(),
  replyToPart: ReplyPartQuoteSchema.nullable().optional(),
  assistantInteraction: AssistantInteractionSchema.nullable().optional(),
  traceMetrics: TraceMetricsSchema.nullable().optional(),
  traceSteps: z.array(TraceStepSchema).default([]),
  artifacts: z.array(ArtifactRefSchema).default([]),
  a2uiSurfaces: z.array(A2uiSurfaceSchema).default([]),
  createdAt: z.string(),
});
export type Message = z.infer<typeof MessageSchema>;

export type QueuedChatPrompt = Pick<Message, "id" | "content" | "artifacts"> & {
  replyToMessageId?: string;
  replyToPartIndex?: number;
  deliveryUnknown?: boolean;
  steerUnsupported?: boolean;
  steerRunId?: string;
  status: "queued" | "failed" | "cancelled";
};

export const TaskStatusSchema = z.enum([
  "CREATED",
  "QUEUED",
  "RUNNING",
  "WAITING_USER",
  "WAITING_APPROVAL",
  "WAITING_EXTERNAL",
  "RETRYING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskSchema = z.object({
  id: z.string(),
  conversationId: z.string().nullable().optional(),
  agentId: z.string(),
  title: z.string(),
  description: z.string(),
  status: TaskStatusSchema,
  reviewPending: z.boolean().optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive().default(3),
  leaseOwner: z.string().nullable().optional(),
  leaseExpiresAt: z.string().nullable().optional(),
  checkpointJson: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  outcomeId: z.string().nullable().optional(),
  source: z.enum(["task", "chat", "automation"]).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const TaskResultSchema = z.object({
  runId: z.string(),
  conversationId: z.string(),
  messageId: z.string().optional(),
  summary: z.string(),
  artifacts: z.array(ArtifactRefSchema),
  finishedAt: z.string(),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const TaskRunSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  conversationId: z.string(),
  agentId: z.string(),
  providerId: z.string(),
  attempt: z.number().int().positive(),
  status: TaskStatusSchema,
  sessionId: z.string().nullable().optional(),
  worktreePath: z.string().nullable().optional(),
  traceMetrics: TraceMetricsSchema.nullable().optional(),
  traceSteps: z.array(TraceStepSchema).default([]),
  artifacts: z.array(ArtifactRefSchema).default([]),
  startedAt: z.string(),
  finishedAt: z.string().nullable().optional(),
});
export type TaskRun = z.infer<typeof TaskRunSchema>;

export const AgentSessionSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  providerId: z.string(),
  externalSessionId: z.string(),
  isolatedHomeDir: z.string(),
  worktreePath: z.string().nullable().optional(),
  supportsResume: z.boolean(),
  compactionEpoch: z.number().int().nonnegative(),
  lastPromptHash: z.string().nullable().optional(),
  status: z.enum(["active", "idle", "closed", "invalid"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const TaskEventTypeSchema = z.enum([
  "run_started",
  "run_finished",
  "run_failed",
  "run_cancelled",
  "message_delta",
  "message_added",
  "thread_updated",
  "channel_updated",
  "tool_call",
  "tool_update",
  "plan_updated",
  "mode_changed",
  "trace_metrics",
  "approval_requested",
  "approval_resolved",
  "a2ui_surface",
  "human_interrupt",
  "task_updated",
  "skill_updated",
  "outcome_updated",
  "routine_updated",
  "device_updated",
  "workspace_updated",
  "android_update_published",
]);
export type TaskEventType = z.infer<typeof TaskEventTypeSchema>;

const androidVersionCode = z.number().int().positive().max(2_100_000_000);
const androidPackageSize = z.number().int().positive().max(150 * 1024 * 1024);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
export const AndroidUpdatePatchSchema = z.object({
  baseVersionCode: androidVersionCode,
  baseSha256: sha256Hex,
  size: androidPackageSize,
  sha256: sha256Hex,
}).strict();
export const AndroidUpdateSchema = z.object({
  applicationId: z.enum(["dev.entra.entra_client", "dev.entra.entra_client.nativepreview"]),
  versionCode: androidVersionCode,
  versionName: z.string().trim().min(1).max(64).regex(/^[^\x00-\x1f\x7f]+$/u),
  minSdk: z.number().int().positive(),
  size: androidPackageSize,
  sha256: sha256Hex,
  certificateSha256: sha256Hex,
  patches: z.array(AndroidUpdatePatchSchema).max(3).default([]),
}).strict();
export type AndroidUpdate = z.infer<typeof AndroidUpdateSchema>;

export const TaskEventSchema = z.object({
  seq: z.number().int().positive(),
  id: z.string(),
  taskId: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  type: TaskEventTypeSchema,
  payload: z.record(z.unknown()),
  createdAt: z.string(),
});
export type TaskEvent = z.infer<typeof TaskEventSchema>;

export const forgetMemoryApprovalTool = "entra.forget_memory";

export const ApprovalSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string(),
  conversationId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  commandOrArgs: z.string(),
  interaction: ApprovalInteractionSchema.nullish(),
  riskLevel: z.enum(["low", "medium", "high"]),
  status: z.enum(["pending", "approved", "rejected"]),
  idempotencyKey: z.string(),
  resolutionNote: z.string().nullable().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable().optional(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ConversationApprovalSchema = ApprovalSchema.pick({
  id: true, conversationId: true, runId: true, toolName: true, summary: true, commandOrArgs: true, interaction: true, status: true,
});
export type ConversationApproval = z.infer<typeof ConversationApprovalSchema>;

export const PairingPayloadSchema = z.object({
  version: z.literal(1),
  tailnetEndpoint: z.string(),
  pairCode: z.string(),
  serverPubKey: z.string(),
  expiresAt: z.string(),
  tailscaleAuthKey: z.string().nullable().optional(),
});
export type PairingPayload = z.infer<typeof PairingPayloadSchema>;

export const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.enum(["macos", "linux", "android", "web"]),
  tailnetNodeName: z.string().nullable().optional(),
  revoked: z.boolean(),
  lastSeenAt: z.string(),
  createdAt: z.string(),
});
export type Device = z.infer<typeof DeviceSchema>;

export const MemoryTypeSchema = z.enum(["profile", "log", "note", "outcome_ref"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const EditedBySchema = z.enum(["user", "dream", "agent"]);
export type EditedBy = z.infer<typeof EditedBySchema>;

export const MemorySourceSchema = z.object({
  id: z.string(),
  memoryId: z.string(),
  transcriptId: z.string(),
  messageId: z.string().nullable().optional(),
  quote: z.string(),
  recordedAt: z.string(),
});
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MemoryItemSchema = z.object({
  id: z.string(),
  scope: MemoryScopeSchema,
  ownerId: z.string(),
  type: MemoryTypeSchema,
  title: z.string(),
  content: z.string(),
  version: z.number().int().positive(),
  editedBy: EditedBySchema,
  confidence: z.number().min(0).max(1),
  sources: z.array(MemorySourceSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const DreamProposalSchema = z.object({
  id: z.string(),
  action: z.enum(["create", "update", "delete"]),
  targetMemoryId: z.string().nullable().optional(),
  scope: MemoryScopeSchema,
  ownerId: z.string(),
  type: MemoryTypeSchema,
  title: z.string(),
  content: z.string(),
  evidenceTranscriptId: z.string(),
  evidenceQuote: z.string(),
  verified: z.boolean(),
  rejectionReason: z.string().nullable().optional(),
  applied: z.boolean(),
});
export type DreamProposal = z.infer<typeof DreamProposalSchema>;

export const IsolatedRunSignalSchema = z.enum([
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGILL",
  "SIGTRAP",
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGKILL",
  "SIGUSR1",
  "SIGSEGV",
  "SIGUSR2",
  "SIGPIPE",
  "SIGALRM",
  "SIGTERM",
  "SIGCHLD",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGVTALRM",
  "SIGPROF",
  "SIGWINCH",
  "SIGIO",
  "SIGSYS",
]);
export type IsolatedRunSignal = z.infer<typeof IsolatedRunSignalSchema>;

export const IsolatedRunErrorCategorySchema = z.enum([
  "non_zero_exit",
  "signal_terminated",
  "timeout",
  "cancelled",
  "output_limit_exceeded",
  "invalid_output",
  "unknown",
]);
export type IsolatedRunErrorCategory = z.infer<typeof IsolatedRunErrorCategorySchema>;

export const IsolatedRunTerminationCauseSchema = z.enum([
  "timeout",
  "cancelled",
  "output_limit_exceeded",
]);
export type IsolatedRunTerminationCause = z.infer<typeof IsolatedRunTerminationCauseSchema>;

export const DreamRunDiagnosticSchema = z.object({
  category: IsolatedRunErrorCategorySchema,
  exitCode: z.number().int().nullable(),
  exitCodeMissing: z.boolean(),
  signal: IsolatedRunSignalSchema.nullable(),
  signalMissing: z.boolean(),
  signalUnknown: z.boolean(),
  firstTerminationCause: IsolatedRunTerminationCauseSchema.nullable(),
}).strict();
export type DreamRunDiagnostic = z.infer<typeof DreamRunDiagnosticSchema>;

export const DreamFailureReasonSchema = z.enum([
  "run_failed",
  "daemon_restarted",
  "isolated_non_zero_exit",
  "isolated_signal_terminated",
  "isolated_timeout",
  "isolated_cancelled",
  "isolated_output_limit_exceeded",
  "isolated_invalid_output",
  "isolated_unknown",
  "run_cancelled",
]);
export type DreamFailureReason = z.infer<typeof DreamFailureReasonSchema>;

export function dreamFailureReasonForCategory(category: IsolatedRunErrorCategory): DreamFailureReason {
  switch (category) {
    case "non_zero_exit": return "isolated_non_zero_exit";
    case "signal_terminated": return "isolated_signal_terminated";
    case "timeout": return "isolated_timeout";
    case "cancelled": return "isolated_cancelled";
    case "output_limit_exceeded": return "isolated_output_limit_exceeded";
    case "invalid_output": return "isolated_invalid_output";
    case "unknown": return "isolated_unknown";
  }
}

export const DreamRunSchema = z.object({
  id: z.string(),
  agentId: z.string().optional(),
  scope: MemoryScopeSchema.optional(),
  trigger: z.enum(["event", "schedule", "manual"]),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  transcriptCount: z.number().int().nonnegative(),
  proposals: z.array(DreamProposalSchema).default([]),
  appliedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  startedAt: z.string(),
  finishedAt: z.string().nullable().optional(),
  failureReason: DreamFailureReasonSchema.optional(),
  diagnostic: DreamRunDiagnosticSchema.nullable().optional(),
});
export type DreamRun = z.infer<typeof DreamRunSchema>;

export const OutcomeStatusSchema = z.enum(["active", "blocked", "completed", "paused"]);
export type OutcomeStatus = z.infer<typeof OutcomeStatusSchema>;

export const OutcomeSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  agentId: z.string().nullish(),
  title: z.string(),
  aim: z.string(),
  status: OutcomeStatusSchema,
  needs: z.array(z.string()),
  results: z.array(z.string()),
  routineIds: z.array(z.string()),
  taskIds: z.array(z.string()),
  updatedAt: z.string(),
});
export type Outcome = z.infer<typeof OutcomeSchema>;

export const RoutineScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("weekly"), weekday: z.number().int().min(0).max(6),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u) }).strict(),
  z.object({ kind: z.literal("event") }).strict(),
]);
export type RoutineSchedule = z.infer<typeof RoutineScheduleSchema>;

export const RoutineSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  outcomeId: z.string().nullable().optional(),
  title: z.string(),
  prompt: z.string(),
  intervalMinutes: z.number().int().positive(),
  schedule: RoutineScheduleSchema.nullish(),
  enabled: z.boolean(),
  lastRunAt: z.string().nullable().optional(),
  nextRunAt: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const RoutineRunSchema = z.object({ task: TaskSchema, result: TaskResultSchema.nullable() });
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

export const SkillValidationStatusSchema = z.enum(["candidate", "verified", "rejected"]);
export type SkillValidationStatus = z.infer<typeof SkillValidationStatusSchema>;

export const SkillUsageMetricsSchema = z.object({
  retrievedCount: z.number().int().nonnegative(),
  loadedCount: z.number().int().nonnegative(),
  usedCount: z.number().int().nonnegative(),
  succeededCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  userModifiedCount: z.number().int().nonnegative(),
});
export type SkillUsageMetrics = z.infer<typeof SkillUsageMetricsSchema>;

export const SkillSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  scope: SkillScopeSchema,
  ownerId: z.string(),
  currentVersion: z.number().int().positive(),
  validationStatus: SkillValidationStatusSchema,
  markdownContent: z.string(),
  sourceTaskId: z.string().nullable().optional(),
  installedAgentIds: z.array(z.string()).default([]),
  metrics: SkillUsageMetricsSchema,
  updatedAt: z.string(),
});
export type Skill = z.infer<typeof SkillSchema>;

export function canAccessSkill(skill: Pick<Skill, "scope" | "ownerId">, agent: Agent): boolean {
  if (!agent.skillScopes.includes(skill.scope)) return false;
  switch (skill.scope) {
    case "user.global": return skill.ownerId === "user";
    case "project.shared": return skill.ownerId === agent.projectId;
    case "agent.private": return skill.ownerId === agent.id;
  }
}

export const ExternalActionSummarySchema = z.object({
  actionId: z.string(), kind: z.string(), version:z.number().int().positive(),
  phase:z.enum(["unknown","confirmed","rejected"]), canRetry:z.literal(false), canCheck:z.boolean().optional(), lastCheckedAt:z.string().nullable(),
}).strict();
export type ExternalActionSummary = z.infer<typeof ExternalActionSummarySchema>;
