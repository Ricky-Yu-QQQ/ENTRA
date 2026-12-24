import type {
  Agent, AgentSession, Approval, Channel, ConversationRuntime, ConversationThread, Device, MemoryItem, Message, Outcome,
  ProviderProfile, Routine, Skill, Task, TaskEvent, TaskRun,
} from "@entra/contracts";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn, check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const devices = sqliteTable("devices", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
  platform: text("platform").$type<Device["platform"]>().notNull(),
  tailnetNodeName: text("tailnet_node_name"),
  tokenHash: text("token_hash").unique(),
  revoked: integer("revoked", { mode: "boolean" }).notNull().default(false),
  lastSeenAt: text("last_seen_at").notNull(),
  createdAt: text("created_at").notNull(),
  pairingKeyHash: text("pairing_key_hash"),
}, (table) => [uniqueIndex("devices_platform_pairing_key").on(table.platform, table.pairingKeyHash)]);

export const providers = sqliteTable("providers", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
  kind: text("kind").$type<ProviderProfile["kind"]>().notNull(),
  command: text("command").notNull(),
  args: text("args", { mode: "json" }).$type<string[]>().notNull(),
  isolatedHomeDir: text("isolated_home_dir").notNull(),
  isolationMode: text("isolation_mode").$type<ProviderProfile["isolationMode"]>().notNull(),
  capabilities: text("capabilities", { mode: "json" }).$type<ProviderProfile["capabilities"]>().notNull(),
  status: text("status").$type<ProviderProfile["status"]>().notNull(),
  version: text("version"),
  updatedAt: text("updated_at").notNull(),
  diagnostic: text("diagnostic").$type<NonNullable<ProviderProfile["diagnostic"]>>(),
  executableSource: text("executable_source").$type<NonNullable<ProviderProfile["executableSource"]>>(),
});

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  role: text("role").notNull(),
  providerId: text("provider_id").notNull().references(() => providers.id),
  modelName: text("model_name"),
  projectId: text("project_id"),
  memoryScopes: text("memory_scopes", { mode: "json" }).$type<Agent["memoryScopes"]>().notNull(),
  skillScopes: text("skill_scopes", { mode: "json" }).$type<Agent["skillScopes"]>().notNull(),
  toolPermissions: text("tool_permissions", { mode: "json" }).$type<string[]>().notNull(),
  workspacePath: text("workspace_path").notNull(),
  status: text("status").$type<Agent["status"]>().notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  avatarId: text("avatar_id").$type<NonNullable<Agent["avatarId"]>>(),
  avatarDesign: text("avatar_design", { mode: "json" }).$type<NonNullable<Agent["avatarDesign"]>>(),
  reasoningEffort: text("reasoning_effort"),
  workspaceRuntime: text("workspace_runtime", { mode: "json" }).$type<ConversationRuntime>(),
  memoryRuntime: text("memory_runtime", { mode: "json" }).$type<ConversationRuntime>(),
}, (t) => [index("agents_provider_idx").on(t.providerId)]);

export const agentProviderSelections = sqliteTable("agent_provider_selections", {
  agentId: text("agent_id").primaryKey().notNull().references(() => agents.id, { onDelete: "cascade" }),
});

export const conversations = sqliteTable("conversations", {
  id: text("id").primaryKey().notNull(),
  title: text("title").notNull(),
  agentId: text("agent_id").notNull().references(() => agents.id),
  projectId: text("project_id"),
  workspacePath: text("workspace_path").notNull(),
  compactionEpoch: integer("compaction_epoch").notNull(),
  activeRunId: text("active_run_id").references((): AnySQLiteColumn => taskRuns.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  runtimeOverride: text("runtime_override", { mode: "json" }).$type<ConversationRuntime>(),
}, (t) => [index("conversations_agent_idx").on(t.agentId, t.updatedAt)]);

export const conversationSpaces = sqliteTable("conversation_spaces", {
  id: text("id").primaryKey().notNull(),
});

export const conversationThreads = sqliteTable("conversation_threads", {
  id: text("id").primaryKey().notNull().references(() => conversations.id, { onDelete: "cascade" }),
  spaceId: text("space_id").notNull().references(() => conversationSpaces.id),
  kind: text("kind").$type<ConversationThread["kind"]>().notNull(),
  parentThreadId: text("parent_thread_id").references(() => conversations.id, { onDelete: "set null" }),
  branchMessageId: text("branch_message_id").references((): AnySQLiteColumn => messages.id, { onDelete: "set null" }),
  archivedAt: text("archived_at"),
  workspaceOrigin: text("workspace_origin", { enum: ["user", "bot"] }),
  autoArchive: integer("auto_archive", { mode: "boolean" }).notNull().default(false),
}, (t) => [
  index("conversation_threads_space_idx").on(t.spaceId, t.kind),
  uniqueIndex("conversation_threads_main_idx").on(t.spaceId).where(sql`${t.kind} = 'main'`),
]);

export const outcomes = sqliteTable("outcomes", {
  id: text("id").primaryKey().notNull(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  aim: text("aim").notNull(),
  status: text("status").$type<Outcome["status"]>().notNull(),
  needs: text("needs", { mode: "json" }).$type<string[]>().notNull(),
  results: text("results", { mode: "json" }).$type<string[]>().notNull(),
  routineIds: text("routine_ids", { mode: "json" }).$type<string[]>().notNull(),
  taskIds: text("task_ids", { mode: "json" }).$type<string[]>().notNull(),
  updatedAt: text("updated_at").notNull(),
  agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
}, (t) => [index("outcomes_owner_idx").on(t.ownerId, t.updatedAt)]);

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey().notNull(),
  conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  agentId: text("agent_id").notNull().references(() => agents.id),
  title: text("title").notNull(),
  description: text("description").notNull(),
  status: text("status").$type<Task["status"]>().notNull(),
  priority: text("priority").$type<Task["priority"]>().notNull().default("medium"),
  attemptCount: integer("attempt_count").notNull(),
  maxAttempts: integer("max_attempts").notNull().default(3),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: text("lease_expires_at"),
  checkpointJson: text("checkpoint_json"),
  errorMessage: text("error_message"),
  outcomeId: text("outcome_id").references(() => outcomes.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  source: text("source", { enum: ["task", "chat", "automation"] }).notNull().default("task"),
}, (t) => [
  index("tasks_conversation_idx").on(t.conversationId, t.updatedAt),
  index("tasks_agent_idx").on(t.agentId),
  index("tasks_status_idx").on(t.status, t.leaseExpiresAt),
]);

export const agentSessions = sqliteTable("agent_sessions", {
  id: text("id").primaryKey().notNull(),
  agentId: text("agent_id").notNull().references(() => agents.id),
  providerId: text("provider_id").notNull().references(() => providers.id),
  externalSessionId: text("external_session_id").notNull(),
  isolatedHomeDir: text("isolated_home_dir").notNull(),
  worktreePath: text("worktree_path"),
  supportsResume: integer("supports_resume", { mode: "boolean" }).notNull(),
  compactionEpoch: integer("compaction_epoch").notNull(),
  lastPromptHash: text("last_prompt_hash"),
  status: text("status").$type<AgentSession["status"]>().notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("agent_sessions_agent_idx").on(t.agentId, t.updatedAt)]);

export const taskRuns = sqliteTable("task_runs", {
  id: text("id").primaryKey().notNull(),
  taskId: text("task_id").notNull().references(() => tasks.id),
  conversationId: text("conversation_id").notNull().references(() => conversations.id),
  agentId: text("agent_id").notNull().references(() => agents.id),
  providerId: text("provider_id").notNull().references(() => providers.id),
  attempt: integer("attempt").notNull(),
  status: text("status").$type<TaskRun["status"]>().notNull(),
  sessionId: text("session_id").references(() => agentSessions.id, { onDelete: "set null" }),
  worktreePath: text("worktree_path"),
  traceMetrics: text("trace_metrics", { mode: "json" }).$type<NonNullable<TaskRun["traceMetrics"]>>(),
  traceSteps: text("trace_steps", { mode: "json" }).$type<TaskRun["traceSteps"]>().notNull().default(sql`'[]'`),
  artifacts: text("artifacts", { mode: "json" }).$type<TaskRun["artifacts"]>().notNull().default(sql`'[]'`),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
}, (t) => [
  uniqueIndex("task_runs_attempt_idx").on(t.taskId, t.attempt),
  index("task_runs_conversation_idx").on(t.conversationId, t.startedAt),
]);

export const messages = sqliteTable("messages", {
  id: text("id").primaryKey().notNull(),
  conversationId: text("conversation_id").notNull().references(() => conversations.id),
  runId: text("run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  seq: integer("seq").notNull(),
  role: text("role").$type<Message["role"]>().notNull(),
  content: text("content").notNull(),
  traceMetrics: text("trace_metrics", { mode: "json" }).$type<NonNullable<Message["traceMetrics"]>>(),
  traceSteps: text("trace_steps", { mode: "json" }).$type<Message["traceSteps"]>().notNull().default(sql`'[]'`),
  artifacts: text("artifacts", { mode: "json" }).$type<Message["artifacts"]>().notNull().default(sql`'[]'`),
  a2uiSurfaces: text("a2ui_surfaces", { mode: "json" }).$type<Message["a2uiSurfaces"]>().notNull().default(sql`'[]'`),
  createdAt: text("created_at").notNull(),
  replyToMessageId: text("reply_to_message_id").references((): AnySQLiteColumn => messages.id, { onDelete: "set null" }),
  assistantInteraction: text("assistant_interaction", { mode: "json" }).$type<NonNullable<Message["assistantInteraction"]>>(),
  replyToPart: text("reply_to_part", { mode: "json" }).$type<NonNullable<Message["replyToPart"]>>(),
}, (t) => [
  uniqueIndex("messages_conversation_seq_idx").on(t.conversationId, t.seq),
  index("messages_workspace_input_idx").on(sql`json_extract(${t.assistantInteraction}, '$.taskId')`)
    .where(sql`json_extract(${t.assistantInteraction}, '$.taskNeedsUserInput') = 1`),
]);

export const nativeTurnCheckpoints = sqliteTable("native_turn_checkpoints", {
  id: text("message_id").primaryKey().notNull().references(() => messages.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull().references(() => agentSessions.id, { onDelete: "cascade" }),
  turnId: text("turn_id").notNull(),
  promptIndex: integer("prompt_index"),
  cwd: text("cwd").notNull(),
  accessKey: text("access_key").notNull(),
  historyAfterSeq: integer("history_after_seq").notNull(),
  recall: text("recall").notNull(),
});

export const assistantMessages = sqliteTable("assistant_messages", {
  id: text("id").primaryKey().notNull(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  senderRunId: text("sender_run_id").notNull().references(() => taskRuns.id, { onDelete: "cascade" }),
  recipientAgentId: text("recipient_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  recipientProjectId: text("recipient_project_id"),
  recipientWorkspacePath: text("recipient_workspace_path").notNull(),
  body: text("body").notNull(),
  artifactIds: text("artifact_ids", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  taskId: text("task_id").unique().references(() => tasks.id, { onDelete: "cascade" }),
  deliveredRunId: text("delivered_run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  replyMessageId: text("reply_message_id").unique().references(() => messages.id, { onDelete: "set null" }),
  replyAttempt: integer("reply_attempt"),
  replyDeliveredRunId: text("reply_delivered_run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
  route: text("route").$type<"legacy" | "message" | "task" | "follow_up">().notNull().default("legacy"),
  targetTaskId: text("target_task_id").references(() => tasks.id, { onDelete: "set null" }),
  expectsReply: integer("expects_reply", { mode: "boolean" }).notNull().default(true),
  steeredRunId: text("steered_run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  promptMessageId: text("prompt_message_id"),
}, (t) => [
  index("assistant_messages_inbox_idx").on(t.recipientAgentId, t.createdAt),
  index("assistant_messages_sender_idx").on(t.senderRunId, t.createdAt),
  index("assistant_messages_target_task_idx").on(t.targetTaskId).where(sql`${t.targetTaskId} IS NOT NULL`),
]);

export const threadBranchMessages = sqliteTable("thread_branch_messages", {
  id: text("message_id").primaryKey().notNull().references(() => messages.id, { onDelete: "cascade" }),
  sourceMessageId: text("source_message_id").references(() => messages.id, { onDelete: "set null" }),
});

export const channels = sqliteTable("channels", {
  id: text("id").primaryKey().notNull(),
  spaceId: text("space_id").notNull().unique().references(() => conversationSpaces.id),
  title: text("title").notNull(),
  instructions: text("instructions").notNull(),
  leadAgentId: text("lead_agent_id").notNull(),
  filterOpen: integer("filter_open", { mode: "boolean" }).notNull().default(false),
  archivedAt: text("archived_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  discussionMode: text("discussion_mode").$type<Channel["discussionMode"]>(),
  discussionLimit: integer("discussion_limit"),
});

export const channelMembers = sqliteTable("channel_members", {
  channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  agentId: text("agent_id").notNull(),
  threadId: text("thread_id").notNull().unique(),
}, (t) => [primaryKey({ columns: [t.channelId, t.agentId] })]);

export const channelMessages = sqliteTable("channel_messages", {
  id: text("id").primaryKey().notNull(),
  channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
  authorAgentId: text("author_agent_id"),
  content: text("content").notNull(),
  replyToMessageId: text("reply_to_message_id").references((): AnySQLiteColumn => channelMessages.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
  runId: text("run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  artifacts: text("artifacts", { mode: "json" }).$type<Message["artifacts"]>().notNull().default(sql`'[]'`),
  audience: text("audience", { mode: "json" }).$type<NonNullable<import("@entra/contracts").ChannelMessage["audience"]>>(),
}, (t) => [uniqueIndex("channel_messages_seq_idx").on(t.channelId, t.seq)]);

export const channelDeliveries = sqliteTable("channel_deliveries", {
  id: text("task_id").primaryKey().notNull().references(() => tasks.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  rootMessageId: text("root_message_id").notNull().references(() => channelMessages.id, { onDelete: "cascade" }),
  promptMessageId: text("prompt_message_id").notNull().references(() => channelMessages.id, { onDelete: "cascade" }),
  publicMessageId: text("public_message_id").references(() => channelMessages.id, { onDelete: "set null" }),
  depth: integer("depth").notNull().default(0),
  reviewNoticeId: text("review_notice_id"),
  reviewTaskId: text("review_task_id"),
  reviewRevision: integer("review_revision"),
}, (t) => [index("channel_deliveries_channel_idx").on(t.channelId, t.rootMessageId)]);

export const taskEvents = sqliteTable("task_events", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  id: text("id").notNull().unique(),
  taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
  runId: text("run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  type: text("type").$type<TaskEvent["type"]>().notNull(),
  payload: text("payload", { mode: "json" }).$type<TaskEvent["payload"]>().notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  index("task_events_task_seq_idx").on(t.taskId, t.seq),
  index("task_events_run_seq_idx").on(t.runId, t.seq),
  index("task_events_conversation_seq_idx").on(t.conversationId, t.seq),
]);

export const memories = sqliteTable("memories", {
  id: text("id").primaryKey().notNull(),
  scope: text("scope").$type<MemoryItem["scope"]>().notNull(),
  ownerId: text("owner_id").notNull(),
  type: text("type").$type<MemoryItem["type"]>().notNull(),
  title: text("title").notNull(),
  content: text("content").notNull(),
  version: integer("version").notNull().default(1),
  editedBy: text("edited_by").$type<MemoryItem["editedBy"]>().notNull(),
  confidence: real("confidence").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [
  index("memories_scope_owner_idx").on(t.scope, t.ownerId),
  check("memories_version_positive", sql`${t.version} > 0`),
  check("memories_confidence_range", sql`${t.confidence} between 0 and 1`),
]);

export const memorySources = sqliteTable("memory_sources", {
  id: text("id").primaryKey().notNull(),
  memoryId: text("memory_id").notNull().references(() => memories.id, { onDelete: "cascade" }),
  transcriptId: text("transcript_id").notNull(),
  messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
  quote: text("quote").notNull(),
  recordedAt: text("recorded_at").notNull(),
}, (t) => [index("memory_sources_memory_idx").on(t.memoryId)]);

export const routines = sqliteTable("routines", {
  id: text("id").primaryKey().notNull(),
  agentId: text("agent_id").notNull().references(() => agents.id),
  outcomeId: text("outcome_id").references(() => outcomes.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  intervalMinutes: integer("interval_minutes").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  lastRunAt: text("last_run_at"),
  nextRunAt: text("next_run_at"),
  createdAt: text("created_at").notNull(),
  schedule: text("schedule", { mode: "json" }).$type<NonNullable<Routine["schedule"]>>(),
}, (t) => [
  index("routines_agent_idx").on(t.agentId),
  index("routines_schedule_idx").on(t.enabled, t.nextRunAt),
]);

export const skills = sqliteTable("skills", {
  id: text("id").primaryKey().notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  scope: text("scope").$type<Skill["scope"]>().notNull(),
  ownerId: text("owner_id").notNull(),
  currentVersion: integer("current_version").notNull(),
  validationStatus: text("validation_status").$type<Skill["validationStatus"]>().notNull(),
  markdownContent: text("markdown_content").notNull(),
  sourceTaskId: text("source_task_id").references(() => tasks.id, { onDelete: "set null" }),
  installedAgentIds: text("installed_agent_ids", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  metrics: text("metrics", { mode: "json" }).$type<Skill["metrics"]>().notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [uniqueIndex("skills_scope_owner_slug_idx").on(t.scope, t.ownerId, t.slug)]);

export const skillVersions = sqliteTable("skill_versions", {
  id: text("id").primaryKey().notNull(),
  skillId: text("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  markdownContent: text("markdown_content").notNull(),
  validationStatus: text("validation_status").$type<Skill["validationStatus"]>().notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [uniqueIndex("skill_versions_version_idx").on(t.skillId, t.version)]);

export type SkillUsageEventType = "retrieved" | "loaded" | "used" | "succeeded" | "failed" | "user_modified";

export const skillUsageEvents = sqliteTable("skill_usage_events", {
  id: text("id").primaryKey().notNull(),
  skillId: text("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
  agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
  taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
  runId: text("run_id").references(() => taskRuns.id, { onDelete: "set null" }),
  type: text("type").$type<SkillUsageEventType>().notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [index("skill_usage_events_skill_idx").on(t.skillId, t.createdAt)]);

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey().notNull(),
  taskId: text("task_id").notNull().references(() => tasks.id),
  runId: text("run_id").notNull().references(() => taskRuns.id),
  conversationId: text("conversation_id").notNull().references(() => conversations.id),
  toolName: text("tool_name").notNull(),
  summary: text("summary").notNull(),
  commandOrArgs: text("command_or_args").notNull(),
  riskLevel: text("risk_level").$type<Approval["riskLevel"]>().notNull(),
  status: text("status").$type<Approval["status"]>().notNull().default("pending"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  resolutionNote: text("resolution_note"),
  createdAt: text("created_at").notNull(),
  resolvedAt: text("resolved_at"),
  interaction: text("interaction", { mode: "json" }).$type<Approval["interaction"]>(),
}, (t) => [index("approvals_run_idx").on(t.runId, t.createdAt)]);

export const pairingSessions = sqliteTable("pairing_sessions", {
  id: text("id").primaryKey().notNull(),
  pairCodeHash: text("pair_code_hash").notNull().unique(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  consumedAt: text("consumed_at"),
  deviceId: text("device_id").references(() => devices.id, { onDelete: "set null" }),
});

export const externalActions = sqliteTable("external_actions", {
  id: text("id").primaryKey().notNull(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  kind: text("kind").notNull(),
  status: text("status").$type<"pending" | "completed" | "failed">().notNull().default("pending"),
  approvalId: text("approval_id").references(() => approvals.id),
  taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("external_actions_task_idx").on(t.taskId)]);
