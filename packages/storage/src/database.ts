import { verifyExecutionSchema, ensureExecutionRules, installExecutionStorage, writeRun, writeTurn } from "./execution-cutover.js";
import { backupExecutionSource, withDatabaseCopy } from "./execution-backup.js";
import type { LocalFileStore } from "./file-store.js";
import { upgradeCopy } from "./execution-upgrade.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { checkField, restrictedUsageId, ArtifactRefSchema, ReplyPositionSchema } from "@entra/contracts";
import type {
  Turn, Agent, AgentSession, Approval, Channel, ChannelMessage, Conversation, ConversationThread, DailyTokenUsage, Device, MemoryItem, Outcome,
  ProviderProfile, ReplyPosition, Routine, Skill, Task, TaskEvent, TaskRun,
} from "@entra/contracts";
import { and, asc, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { runMigrations } from "./migrations.js";
import * as schema from "./schema.js";
import { TableStore } from "./table-store.js";

// Exclude private rows before ordering so the previous visible reply remains
// the unread cursor and the previous visible text remains the preview.
const visibleMessageSource = `
  (coalesce(run_id,'') NOT IN (SELECT value FROM excluded)
    OR (role='system' AND json_extract(assistant_interaction,'$.kind')='received'
      AND json_extract(assistant_interaction,'$.approvalId') IS NULL))
  AND coalesce(json_extract(assistant_interaction,'$.traceRunId'),'') NOT IN (SELECT value FROM excluded)
  AND coalesce(json_extract(assistant_interaction,'$.peerConversationId'),'') NOT IN (SELECT value FROM excluded)`;

// Keep these predicates identical in the partial indexes and their readers.
const replyDelta = "type = 'message_delta' AND run_id IS NOT NULL AND json_valid(payload)";
const replyItem = "coalesce(json_extract(payload, '$.itemId'), '')";
const positionedReply = `type IN ('message_added', 'run_finished', 'run_failed', 'run_cancelled')
  AND json_valid(payload) AND json_type(payload, '$.replyPosition') = 'object'`;

export type DeviceRecord = typeof schema.devices.$inferSelect;
export type PairingSession = typeof schema.pairingSessions.$inferSelect;
export type ExternalAction = typeof schema.externalActions.$inferSelect;
export type SkillVersion = typeof schema.skillVersions.$inferSelect;
export type SkillUsageEvent = typeof schema.skillUsageEvents.$inferSelect;
export type MessageRecord = typeof schema.messages.$inferSelect;
export type NewMessage = Omit<typeof schema.messages.$inferInsert, "seq">;
export type AssistantMessageRecord = typeof schema.assistantMessages.$inferSelect;
type AssistantChatScope = Pick<Conversation, "agentId" | "projectId" | "workspacePath">;
export type ChannelDelivery = typeof schema.channelDeliveries.$inferSelect;

function isBackgroundWaitTaskSql(runAlias: string, conversationExpr: string | undefined, unified: boolean): string {
  const scope = conversationExpr ? ` AND bg_w.conversation_id = ${conversationExpr}` : "";
  const unifiedMatch = unified
    ? ` OR EXISTS (SELECT 1 FROM turn_metadata bg_tm WHERE bg_tm.id = ${runAlias}.task_id AND bg_tm.origin_kind = 'resume' AND bg_tm.source = 'chat')`
    : "";
  return `(EXISTS (SELECT 1 FROM background_waits bg_w WHERE bg_w.id = ${runAlias}.task_id${scope} AND coalesce(json_extract(bg_w.spec, '$.onComplete'), 'resume') = 'resume') OR EXISTS (SELECT 1 FROM assistant_messages bg_mail WHERE bg_mail.task_id = ${runAlias}.task_id AND bg_mail.dedupe_key = 'background:' || ${runAlias}.task_id)${unifiedMatch})`;
}

function directHiddenBackgroundWaitPromptSql(alias: string, unified: boolean): string {
  const realPromptTask = `EXISTS (SELECT 1 FROM tasks bg_q WHERE bg_q.id = ${alias}.id AND bg_q.conversation_id = ${alias}.conversation_id AND bg_q.source = 'chat' AND CASE WHEN json_valid(bg_q.checkpoint_json) THEN json_extract(bg_q.checkpoint_json, '$.type') = 'chat-prompt' ELSE 0 END)`;
  const confirmedSteer = unified
    ? ` OR EXISTS (SELECT 1 FROM confirmed_steers bg_cs WHERE bg_cs.message_id = ${alias}.id AND bg_cs.run_id = ${alias}.run_id)`
    : "";
  const waitTaskUser = isBackgroundWaitTaskSql("bg_r", `${alias}.conversation_id`, unified);
  const waitTaskSystem = isBackgroundWaitTaskSql("bg_r", `${alias}.conversation_id`, false);
  return `((${alias}.role = 'user' AND ${alias}.run_id IS NOT NULL AND NOT (${realPromptTask}${confirmedSteer}) AND EXISTS (SELECT 1 FROM task_runs bg_r WHERE bg_r.id = ${alias}.run_id AND bg_r.conversation_id = ${alias}.conversation_id AND ${waitTaskUser})) OR (${alias}.role = 'system' AND ${alias}.run_id IS NOT NULL AND coalesce(json_extract(${alias}.assistant_interaction, '$.backgroundNotice'), 0) = 0 AND json_extract(${alias}.assistant_interaction, '$.approvalId') IS NULL AND coalesce(json_extract(${alias}.assistant_interaction, '$.kind'), '') NOT IN ('sent', 'reply') AND EXISTS (SELECT 1 FROM task_runs bg_r WHERE bg_r.id = ${alias}.run_id AND bg_r.conversation_id = ${alias}.conversation_id AND ${waitTaskSystem})))`;
}

export function hiddenBackgroundWaitPromptSql(alias = "messages", unified = false): string {
  return `(${directHiddenBackgroundWaitPromptSql(alias, unified)} OR (${alias}.run_id IS NULL AND EXISTS (SELECT 1 FROM thread_branch_messages bg_bm JOIN messages bg_src ON bg_src.id = bg_bm.source_message_id WHERE bg_bm.message_id = ${alias}.id AND ${directHiddenBackgroundWaitPromptSql("bg_src", unified)})))`;
}

function threadHistoryRolesSql(alias = "messages"): string {
  return `(${alias}.role IN ('user', 'assistant') OR (${alias}.role = 'system' AND (
  ${alias}.id IN (SELECT reply_message_id FROM assistant_messages WHERE reply_message_id IS NOT NULL)
  OR ${alias}.id IN (SELECT message_id FROM thread_branch_messages)
  OR EXISTS (
    SELECT 1 FROM task_runs r WHERE r.id = ${alias}.run_id AND (
      EXISTS (SELECT 1 FROM assistant_messages mail WHERE mail.task_id = r.task_id)
      OR EXISTS (SELECT 1 FROM channel_deliveries room WHERE room.task_id = r.task_id)
    )
  )
)))`;
}

export const threadHistoryRoles = `(${threadHistoryRolesSql("messages")} AND NOT ${hiddenBackgroundWaitPromptSql("messages", false)})`;

type MemoryRow = typeof schema.memories.$inferSelect;
type MemorySourceRow = typeof schema.memorySources.$inferSelect;

export type NewMemory = Omit<MemoryItem, "sources" | "version"> & Partial<Pick<MemoryItem, "sources" | "version">>;
export type MemoryPatch = Partial<Omit<MemoryItem, "id" | "version" | "createdAt" | "editedBy">>
  & Pick<MemoryItem, "editedBy">;

export interface MemoryFilter {
  scope?: MemoryItem["scope"];
  ownerId?: string;
  type?: MemoryItem["type"];
  limit?: number;
}

export interface TaskFilter {
  agentId?: string;
  conversationId?: string;
  status?: Task["status"];
  source?: Task["source"];
}

export interface EventReplayOptions {
  taskId?: string;
  runId?: string;
  conversationId?: string;
  limit?: number;
}

export class MemoryVersionConflictError extends Error {
  constructor(
    readonly memoryId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number | undefined,
  ) {
    super(actualVersion === undefined
      ? `Memory ${memoryId} no longer exists (expected version ${expectedVersion})`
      : `Memory ${memoryId} is at version ${actualVersion} (expected ${expectedVersion})`);
    this.name = "MemoryVersionConflictError";
  }
}

const usageCounters = {
  retrieved: "retrievedCount",
  loaded: "loadedCount",
  used: "usedCount",
  succeeded: "succeededCount",
  failed: "failedCount",
  user_modified: "userModifiedCount",
} satisfies Record<SkillUsageEvent["type"], keyof Skill["metrics"]>;

const interruptedStatuses = [
  "RUNNING", "WAITING_USER", "WAITING_APPROVAL", "WAITING_EXTERNAL", "RETRYING",
] as const satisfies readonly Task["status"][];

export class EntraDatabase {
  readonly sqlite: DatabaseSync;
  private readonly providers;
  private readonly agents;
  private readonly conversations;
  private readonly conversationThreads;
  private readonly channels;
  private readonly channelMessages;
  private readonly channelDeliveries;
  private readonly messages;
  private readonly nativeTurnCheckpoints;
  private readonly assistantMessages;
  private readonly tasks;
  private readonly taskRuns;
  private readonly agentSessions;
  private readonly taskEvents;
  private readonly replayEvents;
  private readonly approvals;
  private readonly devices;
  private readonly pairingSessions;
  private readonly memories;
  private readonly memorySources;
  private readonly outcomes;
  private readonly routines;
  private readonly skills;
  private readonly skillVersions;
  private readonly skillUsageEvents;
  private readonly externalActions;
  private nextSavepoint = 0;
  private commitCallbacks: (() => void)[] | undefined;

  readonly unified: boolean;
  constructor(filename = ":memory:", options?: { execution?: true; files?: LocalFileStore; onPhase?: (phase: string) => void }) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
    this.sqlite = new DatabaseSync(filename);
    try {
      this.sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
      const version = this.sqlite.prepare("PRAGMA user_version").get()?.user_version;
      this.unified = version === 41 || !!options?.files;
      if (version === 41) {
        verifyExecutionSchema(this.sqlite);
        if (options?.execution) throw Error("Cannot reopen unified storage as an isolated copy");
      } else {
        if (!options?.files && version !== 40) runMigrations(this.sqlite);
        if (options?.files) {
          if (version === 40) throw Error("Unexpected isolated execution database");
          // Reject outstanding work before copying files. Recheck under the migration transaction.
          if (version !== 0) {
            options.onPhase?.("preflight");
            withDatabaseCopy(this.sqlite, copy => upgradeCopy(copy, true, installExecutionStorage));
            options.onPhase?.("backup");
            backupExecutionSource(this.sqlite, options.files);
          }
          options.onPhase?.("migration");
          upgradeCopy(this.sqlite, true, installExecutionStorage);
        } else if (options?.execution) upgradeCopy(this.sqlite, true);
        else if (version === 40) throw Error("Unsupported ENTRA schema version 40");
      }
      if (this.unified) ensureExecutionRules(this.sqlite);
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name='memory_runtime'").get())
        this.sqlite.exec("ALTER TABLE agents ADD COLUMN memory_runtime TEXT");
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('channels') WHERE name='discussion_mode'").get())
        this.sqlite.exec("ALTER TABLE channels ADD COLUMN discussion_mode TEXT");
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('channels') WHERE name='discussion_limit'").get())
        this.sqlite.exec("ALTER TABLE channels ADD COLUMN discussion_limit INTEGER");
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('channel_deliveries') WHERE name='review_notice_id'").get())
        this.sqlite.exec("ALTER TABLE channel_deliveries ADD COLUMN review_notice_id TEXT");
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('channel_deliveries') WHERE name='review_task_id'").get())
        this.sqlite.exec("ALTER TABLE channel_deliveries ADD COLUMN review_task_id TEXT");
      if (!this.sqlite.prepare("SELECT 1 FROM pragma_table_info('channel_deliveries') WHERE name='review_revision'").get())
        this.sqlite.exec("ALTER TABLE channel_deliveries ADD COLUMN review_revision INTEGER");
      this.sqlite.exec(`
        CREATE INDEX IF NOT EXISTS task_events_reply_items ON task_events(run_id, ${replyItem}) WHERE ${replyDelta};
        CREATE INDEX IF NOT EXISTS task_events_reply_positions ON task_events(conversation_id, seq) WHERE ${positionedReply};
        CREATE TABLE IF NOT EXISTS channel_review_wakes (
          ticket INTEGER PRIMARY KEY,
          thread TEXT NOT NULL REFERENCES channel_progress(thread) ON DELETE CASCADE,
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          root TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
          prompt TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
          notice_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
          work_task_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          result_message_id TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          active TEXT UNIQUE,
          state TEXT NOT NULL DEFAULT 'queued'
        );
        CREATE UNIQUE INDEX IF NOT EXISTS channel_review_wakes_task_rev
          ON channel_review_wakes(work_task_id, revision) WHERE revision > 0;
        CREATE INDEX IF NOT EXISTS channel_review_wakes_thread_state
          ON channel_review_wakes(thread, state);
        CREATE TABLE IF NOT EXISTS channel_rounds (
          root TEXT PRIMARY KEY REFERENCES channel_messages(id) ON DELETE CASCADE,
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          bonus_limit INTEGER NOT NULL DEFAULT 0,
          paused_reason TEXT,
          paused_count INTEGER,
          paused_limit INTEGER,
          paused_at TEXT,
          stopped_at TEXT,
          loop_reset_seq INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS channel_rounds_channel_idx
          ON channel_rounds(channel_id, updated_at);
      `);
      if (version === 41 && this.sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='peer_in'").get()) {
        this.transaction(() => {
          const legacy = ["peer_tasks","peer_in","peer_out","work_origins","internal_receipts","execution_events","result_attachments"];
          // Retain the complete group if a nonstandard installation ever populated it.
          if (legacy.every(table => this.sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
            && !this.sqlite.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()))
            for (const table of legacy) this.sqlite.exec(`DROP TABLE ${table}`);
        });
      }
    } catch (error) {
      this.sqlite.close();
      throw error;
    }

    this.providers = new TableStore(this.sqlite, schema.providers);
    this.agents = new TableStore(this.sqlite, schema.agents);
    this.conversations = new TableStore(this.sqlite, schema.conversations);
    this.conversationThreads = new TableStore(this.sqlite, schema.conversationThreads);
    this.channels = new TableStore(this.sqlite, schema.channels);
    this.channelMessages = new TableStore(this.sqlite, schema.channelMessages);
    this.channelDeliveries = new TableStore(this.sqlite, schema.channelDeliveries);
    this.messages = new TableStore(this.sqlite, schema.messages);
    this.nativeTurnCheckpoints = new TableStore(this.sqlite, schema.nativeTurnCheckpoints);
    this.assistantMessages = new TableStore(this.sqlite, schema.assistantMessages);
    this.tasks = new TableStore(this.sqlite, schema.tasks);
    this.taskRuns = new TableStore(this.sqlite, schema.taskRuns);
    this.agentSessions = new TableStore(this.sqlite, schema.agentSessions);
    this.taskEvents = new TableStore(this.sqlite, schema.taskEvents);
    this.replayEvents = this.taskEvents.prepareQuery("SELECT * FROM task_events WHERE seq > ? ORDER BY seq LIMIT ?");
    this.approvals = new TableStore(this.sqlite, schema.approvals);
    this.devices = new TableStore(this.sqlite, schema.devices);
    this.pairingSessions = new TableStore(this.sqlite, schema.pairingSessions);
    this.memories = new TableStore(this.sqlite, schema.memories);
    this.memorySources = new TableStore(this.sqlite, schema.memorySources);
    this.outcomes = new TableStore(this.sqlite, schema.outcomes);
    this.routines = new TableStore(this.sqlite, schema.routines);
    this.skills = new TableStore(this.sqlite, schema.skills);
    this.skillVersions = new TableStore(this.sqlite, schema.skillVersions);
    this.skillUsageEvents = new TableStore(this.sqlite, schema.skillUsageEvents);
    this.externalActions = new TableStore(this.sqlite, schema.externalActions);
  }

  close(): void {
    this.sqlite.close();
  }

  /** Run synchronous storage operations in a single write transaction. */
  transaction<T>(callback: () => T): T {
    return this.transact(callback, "BEGIN IMMEDIATE");
  }

  /** Stage work for the current EntraDatabase transaction, or run it immediately outside a transaction. */
  afterCommit(callback: () => void): void {
    if (!this.sqlite.isTransaction) {
      callback();
      return;
    }
    if (!this.commitCallbacks) throw new Error("afterCommit requires an EntraDatabase-managed transaction");
    this.commitCallbacks.push(callback);
  }

  /** Fail interrupted work and clear its startup state in a single transaction. */
  reconcileInterruptedRuns(
    reason: string,
    now = new Date().toISOString(),
    options: { reconcileTasks?: boolean } = {},
  ): void {
    const reconcileTasks = options.reconcileTasks ?? true;
    const statuses = interruptedStatuses.map(() => "?").join(", ");
    this.transaction(() => {
      // A handoff and the parent wake are already durable, even if the
      // provider was interrupted before its local session finished closing.
      if (this.unified) {
        this.sqlite.prepare(`UPDATE runs SET state='COMPLETED',finished_at=?,end_reason='handed_off'
          WHERE state='RUNNING' AND id IN (SELECT run_id FROM parent_requests)`).run(now);
        this.sqlite.prepare(`UPDATE turns SET state='COMPLETED',finished_at=?,lease_owner=NULL,lease_expires_at=NULL
          WHERE state='RUNNING' AND EXISTS (SELECT 1 FROM runs r WHERE r.turn_id=turns.id
            AND r.attempt=turns.attempt_count AND r.end_reason='handed_off')`).run(now);
      }
      this.sqlite.prepare(`
        UPDATE approvals SET status = 'rejected', resolution_note = ?, resolved_at = ?
        WHERE status = 'pending' AND run_id IN (SELECT id FROM task_runs WHERE status IN (${statuses}))
      `).run(reason, now, ...interruptedStatuses);
      if (this.unified) {
        this.sqlite.prepare(`UPDATE runs SET state='FAILED', finished_at=?
          WHERE state IN ('RUNNING','WAITING','WAITING_APPROVAL')`).run(now);
        if (reconcileTasks) {
          this.sqlite.prepare(`UPDATE turn_metadata SET error_message=?, updated_at=?
            WHERE 'turn:'||id IN (SELECT id FROM turns WHERE state IN ('RUNNING','WAITING','RETRYING'))`).run(reason,now);
          this.sqlite.exec(`UPDATE business_tasks SET status='FAILED' WHERE status='IN_PROGRESS'
            AND id IN (SELECT l.task_id FROM task_turns l JOIN turns t ON t.id=l.turn_id
            WHERE t.state IN ('RUNNING','WAITING','RETRYING') AND l.revision=business_tasks.revision AND l.role IN ('execute','supplement'))`);
          this.sqlite.prepare(`UPDATE turns SET state='FAILED',finished_at=?,lease_owner=NULL,lease_expires_at=NULL
            WHERE state IN ('RUNNING','WAITING','RETRYING')`).run(now);
        }
      } else {
        this.sqlite.prepare(`
          UPDATE task_runs SET status = 'FAILED', finished_at = ? WHERE status IN (${statuses})
        `).run(now, ...interruptedStatuses);
        if (reconcileTasks) {
          this.sqlite.prepare(`
            UPDATE tasks SET status = 'FAILED', error_message = ?, updated_at = ? WHERE status IN (${statuses})
          `).run(reason, now, ...interruptedStatuses);
        }
      }
      this.sqlite.prepare(`
        UPDATE agent_sessions SET status = 'invalid', updated_at = ? WHERE status = 'active'
      `).run(now);
      this.sqlite.prepare(`
        UPDATE conversations SET active_run_id = NULL, updated_at = ? WHERE active_run_id IS NOT NULL
      `).run(now);
    });
  }

  upsertProvider = (value: ProviderProfile): ProviderProfile => this.providers.upsert(value);
  getProvider = (id: string): ProviderProfile | undefined => this.providers.get(id);
  listProviders = (): ProviderProfile[] => this.providers.list(undefined, [asc(schema.providers.id)]);
  deleteProvider = (id: string): boolean => this.providers.deleteById(id);

  upsertAgent = (value: Agent): Agent => {
    const { cloudIdentity: _cloudIdentity, connectorCapabilities: _connectorCapabilities, ...row } = value;
    const workspaceRuntime = row.workspaceRuntime ?? this.getAgent(row.id)?.workspaceRuntime ??
      (row.modelName?.trim() ? { providerId: row.providerId, modelName: row.modelName,
        reasoningEffort: row.reasoningEffort ?? null } : null);
    const memoryRuntime = row.memoryRuntime === undefined ? this.getAgent(row.id)?.memoryRuntime ?? null : row.memoryRuntime;
    return this.agents.upsert({ ...row, workspaceRuntime, memoryRuntime });
  };
  getAgent = (id: string): Agent | undefined => this.agents.get(id);
  listAgents = (providerId?: string): Agent[] => this.agents.list(
    providerId === undefined ? undefined : eq(schema.agents.providerId, providerId),
    [asc(schema.agents.id)],
  );
  deleteAgent = (id: string): boolean => this.agents.deleteById(id);

  relocateAgentWorkspace(agent: Agent, destination: string): void {
    this.transaction(() => {
      // Conversations and pending deliveries keep their original scope when the managed folder moves.
      this.sqlite.prepare("UPDATE conversations SET workspace_path = ? WHERE agent_id = ? AND workspace_path = ?")
        .run(destination, agent.id, agent.workspacePath);
      this.sqlite.prepare("UPDATE assistant_messages SET recipient_workspace_path = ? WHERE recipient_agent_id = ? AND recipient_workspace_path = ?")
        .run(destination, agent.id, agent.workspacePath);
      this.upsertAgent({ ...agent, workspacePath: destination });
    });
  }

  getWorkspaceAgentCreation(requestId: string) {
    return this.sqlite.prepare("SELECT fingerprint, conversation_id FROM workspace_agent_creations WHERE request_id = ?")
      .get(requestId) as { fingerprint: string; conversation_id: string | null } | undefined;
  }

  recordWorkspaceAgentCreation(requestId: string, fingerprint: string, conversationId: string): void {
    this.sqlite.prepare("INSERT INTO workspace_agent_creations (request_id, fingerprint, conversation_id) VALUES (?, ?, ?)")
      .run(requestId, fingerprint, conversationId);
  }

  hasSelectedAgentProvider(agentId: string): boolean {
    return !!this.sqlite.prepare("SELECT 1 FROM agent_provider_selections WHERE agent_id = ?").get(agentId);
  }

  markAgentProviderSelected(agentId: string): void {
    this.sqlite.prepare("INSERT OR IGNORE INTO agent_provider_selections (agent_id) VALUES (?)").run(agentId);
  }


  createConversationSpace(): string {
    const id = randomUUID();
    this.sqlite.prepare("INSERT INTO conversation_spaces (id) VALUES (?)").run(id);
    return id;
  }

  upsertConversation(value: Conversation, thread?: { spaceId?: string; kind: ConversationThread["kind"];
    parentThreadId?: string; branchMessageId?: string; workspaceOrigin?: NonNullable<ConversationThread["workspaceOrigin"]>;
    explicitRuntime?: boolean }): Conversation {
    if (this.conversationThreads.get(value.id)) return this.conversations.upsert(value);
    return this.transaction(() => {
      const main = !thread || thread.kind === "main" ? this.mainThreadForAgent(value.agentId) : undefined;
      const scope = main ? { kind: "side" as const, spaceId: main.spaceId, parentThreadId: main.id } : thread;
      const workspace = scope?.kind === "side" || scope?.kind === "task";
      const conversation = this.conversations.upsert(workspace && !thread?.explicitRuntime && !value.runtimeOverride
        ? { ...value, runtimeOverride: this.getAgent(value.agentId)?.workspaceRuntime } : value);
      if (!this.conversationThreads.get(value.id)) {
        const workspaceOrigin = scope?.kind === "side" ? thread?.workspaceOrigin ?? "user" : null;
        this.conversationThreads.insert({
          id: value.id, kind: scope?.kind ?? "main", spaceId: scope?.spaceId ?? this.createConversationSpace(),
          parentThreadId: scope?.parentThreadId, branchMessageId: scope?.branchMessageId,
          workspaceOrigin, autoArchive: workspaceOrigin === "bot",
        });
      }
      return conversation;
    });
  }

  private mainThreadForAgent(agentId: string): ConversationThread | undefined {
    const row = this.sqlite.prepare(`
      SELECT t.id FROM conversation_threads t JOIN conversations c ON c.id = t.id
      WHERE c.agent_id = ? AND t.kind = 'main'
    `).get(agentId);
    return typeof row?.id === "string" ? this.getThread(row.id) : undefined;
  }

  getThread = (id: string): ConversationThread | undefined => this.conversationThreads.get(id);
  listThreads = (spaceId?: string): ConversationThread[] =>
    this.conversationThreads.list(spaceId ? eq(schema.conversationThreads.spaceId, spaceId) : undefined);
  archiveThread = (id: string, archivedAt: string | null, autoArchive?: boolean): ConversationThread | undefined =>
    this.conversationThreads.update(eq(schema.conversationThreads.id, id), { archivedAt, autoArchive });

  recordBranchSource(messageId: string, sourceMessageId: string): void {
    this.sqlite.prepare("INSERT INTO thread_branch_messages (message_id, source_message_id) VALUES (?, ?)").run(messageId, sourceMessageId);
  }

  hasBranchMessage(messageId: string): boolean {
    return !!this.sqlite.prepare("SELECT 1 FROM thread_branch_messages WHERE message_id = ?").get(messageId);
  }

  recordNativeTurn = (value: typeof schema.nativeTurnCheckpoints.$inferInsert) => this.nativeTurnCheckpoints.insert(value);
  getNativeTurn = (messageId: string) => this.nativeTurnCheckpoints.get(messageId);

  defaultConversation(agentId: string): Conversation | undefined {
    // If the Bot moved workspaces, keep deliveries in its current scope without creating another main thread.
    const row = this.sqlite.prepare(`
      SELECT c.id FROM conversations c JOIN conversation_threads t ON t.id = c.id JOIN agents a ON a.id = c.agent_id
      WHERE c.agent_id = ? AND t.archived_at IS NULL
        AND c.project_id IS a.project_id AND c.workspace_path = a.workspace_path
        AND (t.kind = 'main' OR (t.kind = 'side' AND t.branch_message_id IS NULL AND EXISTS (
          SELECT 1 FROM conversation_threads root JOIN conversations origin ON origin.id = root.id
          WHERE root.id = t.parent_thread_id AND root.kind = 'main' AND (
            root.archived_at IS NOT NULL OR origin.project_id IS NOT a.project_id OR origin.workspace_path <> a.workspace_path
          )
        )))
      ORDER BY c.created_at, c.id LIMIT 1
    `).get(agentId);
    return typeof row?.id === "string" ? this.getConversation(row.id) : undefined;
  }

  getConversation = (id: string): Conversation | undefined => this.conversations.get(id);
  listConversations = (agentId?: string): Conversation[] => this.conversations.list(
    agentId === undefined ? undefined : eq(schema.conversations.agentId, agentId),
    [desc(schema.conversations.updatedAt), asc(schema.conversations.id)],
  );
  deleteConversation = (id: string): boolean => this.conversations.deleteById(id);

  workspaceInputTasks(): Task[] {
    return this.tasks.query(sql`
      SELECT t.* FROM (
        SELECT DISTINCT json_extract(assistant_interaction, '$.taskId') AS task_id
        FROM messages WHERE json_extract(assistant_interaction, '$.taskNeedsUserInput') = 1
      ) input JOIN tasks t ON t.id = input.task_id
      LEFT JOIN conversation_threads thread ON thread.id = t.conversation_id
      WHERE typeof(input.task_id) = 'text' AND t.conversation_id IS NOT NULL AND thread.archived_at IS NULL
    `);
  }

  visibleMessagesFilter(alias = "messages"): string {
    return `NOT ${hiddenBackgroundWaitPromptSql(alias, this.unified)}`;
  }

  threadHistoryFilter(alias = "messages"): string {
    return `(${threadHistoryRolesSql(alias)} AND ${this.visibleMessagesFilter(alias)})`;
  }

  isBackgroundWaitResumeTask(taskId: string, conversationId?: string): boolean {
    const scope = conversationId === undefined ? "" : " AND conversation_id = ?";
    const args = conversationId === undefined ? [taskId] : [taskId, conversationId];
    if (this.sqlite.prepare(
      `SELECT 1 FROM background_waits WHERE id = ?${scope} AND coalesce(json_extract(spec, '$.onComplete'), 'resume') = 'resume' LIMIT 1`,
    ).get(...args)) return true;
    if (this.sqlite.prepare(
      "SELECT 1 FROM assistant_messages WHERE task_id = ? AND dedupe_key = 'background:' || ? LIMIT 1",
    ).get(taskId, taskId)) return true;
    if (this.unified && this.sqlite.prepare(
      `SELECT 1 FROM turn_metadata WHERE id = ?${scope} AND origin_kind = 'resume' AND source = 'chat' LIMIT 1`,
    ).get(...args)) return true;
    return false;
  }

  isHiddenBackgroundWaitPrompt(messageId: string): boolean {
    return !!this.sqlite.prepare(
      `SELECT 1 FROM messages WHERE id = ? AND ${hiddenBackgroundWaitPromptSql("messages", this.unified)} LIMIT 1`,
    ).get(messageId);
  }

  latestAssistantReplies(hiddenSources: readonly string[] = []): Record<string, number> {
    const rows = this.sqlite.prepare(`
      WITH excluded AS (SELECT value FROM json_each(?))
      SELECT id, (
        SELECT seq FROM messages WHERE conversation_id = conversations.id AND ${visibleMessageSource} AND ${this.visibleMessagesFilter("messages")} AND (
          role = 'assistant' OR json_extract(assistant_interaction, '$.kind') IN ('received', 'reply')
          OR id IN (SELECT reply_message_id FROM assistant_messages WHERE reply_message_id IS NOT NULL)
        )
        ORDER BY seq DESC LIMIT 1
      ) AS reply FROM conversations
    `).all(JSON.stringify(hiddenSources));
    return Object.fromEntries(rows.flatMap(({ id, reply }) =>
      typeof id === "string" && typeof reply === "number" ? [[id, reply]] : []));
  }

  latestConversationPreviews(hiddenSources: readonly string[] = []): Record<string, { seq: number; content: string; attachmentCount: number }> {
    const rows = this.sqlite.prepare(`
      WITH excluded AS (SELECT value FROM json_each(?))
      SELECT c.id, m.seq, substr(ltrim(m.content, char(9, 10, 13, 32)), 1, 240) AS content,
        json_array_length(m.artifacts) AS attachmentCount
      FROM conversations AS c JOIN messages AS m ON m.id = (
        SELECT id FROM messages WHERE conversation_id = c.id AND ${visibleMessageSource} AND ${this.visibleMessagesFilter("messages")} AND assistant_interaction IS NULL AND (
          role IN ('user', 'assistant')
          OR id IN (SELECT reply_message_id FROM assistant_messages WHERE reply_message_id IS NOT NULL)
        )
          AND (trim(content, char(9, 10, 13, 32)) <> '' OR json_array_length(artifacts) > 0)
        ORDER BY seq DESC LIMIT 1
      )
    `).all(JSON.stringify(hiddenSources)) as { id: string; seq: number; content: string; attachmentCount: number }[];
    return Object.fromEntries(rows.map(({ id, ...preview }) => [id, preview]));
  }

  listAgentArtifacts(agentId: string) {
    const rows = this.sqlite.prepare(`
      SELECT item.value AS artifact, c.title AS conversationTitle
      FROM conversations AS c JOIN messages AS m ON m.conversation_id = c.id
      JOIN json_each(m.artifacts) AS item
      WHERE c.agent_id = ? AND item.type = 'object'
      ORDER BY json_extract(item.value, '$.createdAt') DESC, m.created_at DESC, m.id, item.key
    `).all(agentId) as { artifact: string; conversationTitle: string }[];
    const seen = new Set<string>();
    return rows.flatMap(({ artifact, conversationTitle }) => {
      const parsed = ArtifactRefSchema.safeParse(JSON.parse(artifact));
      if (!parsed.success || seen.has(parsed.data.id)) return [];
      const { id, name, mimeType, sizeBytes } = parsed.data;
      seen.add(id);
      return [{ id, name, mimeType, sizeBytes, conversationTitle }];
    });
  }

  upsertMessage(value: NewMessage): MessageRecord {
    const { messages } = schema;
    // Allocate a sequence in the write statement and keep it when editing an existing message.
    const seq = sql`coalesce(
      (SELECT seq FROM ${messages} WHERE id = ${value.id} AND conversation_id = ${value.conversationId}),
      (SELECT coalesce(max(seq), 0) + 1 FROM ${messages} WHERE conversation_id = ${value.conversationId})
    )`;
    return this.messages.upsert({ ...value, seq });
  }

  getMessage = (id: string): MessageRecord | undefined => this.messages.get(id);
  listMessages = (conversationId: string): MessageRecord[] => this.messages.list(
    and(eq(schema.messages.conversationId, conversationId), sql.raw(this.visibleMessagesFilter("messages"))),
    [asc(schema.messages.seq)],
  );

  promptReceipt(conversationId: string, runId: string, requestId?: string): MessageRecord | undefined {
    const id = requestId ?? this.sqlite.prepare(
      `SELECT id FROM messages WHERE conversation_id = ? AND run_id = ? AND role = 'user' AND ${this.visibleMessagesFilter("messages")} ORDER BY seq LIMIT 1`
    ).get(conversationId, runId)?.id;
    const message = typeof id === "string" ? this.getMessage(id) : undefined;
    if (message?.conversationId === conversationId && message.runId === runId && message.role === "user"
      && !this.isHiddenBackgroundWaitPrompt(message.id)) return message;
  }

  // Anchor a safe failure category to the last reply or unanswered prompt. Never expose raw provider errors.
  promptFailures(conversationId: string) {
    const rows = this.sqlite.prepare(`
      SELECT m.id, CASE
        WHEN instr(lower(t.error_message), 'workspace routing discovery failed') > 0 THEN 'routing'
        WHEN t.error_message = 'Grok spending-limit (402)' OR t.error_message LIKE 'Grok API 402 Payment Required · spending-limit:%' THEN 'grok_quota'
        WHEN r.provider_id = 'antigravity-acp' AND t.error_message LIKE 'Antigravity model not listed:%' THEN 'agy_missing'
        WHEN r.provider_id = 'antigravity-acp' AND (t.error_message LIKE 'Antigravity model configuration unavailable:%'
          OR t.error_message LIKE '%failed to get model config%' OR t.error_message LIKE '%loadCodeAssist%EOF%'
          OR t.error_message LIKE '%unknown model key MODEL_PLACEHOLDER_%' OR lower(t.error_message) = 'eof') THEN 'agy_config'
        WHEN lower(t.error_message) = 'internal error' THEN 'internal'
        ELSE 'failed' END AS reason
      FROM task_runs r JOIN tasks t ON t.id = r.task_id
      JOIN messages m ON m.id = (
        SELECT a.id FROM messages a
        WHERE a.conversation_id = r.conversation_id AND a.run_id = r.id
          AND ${this.visibleMessagesFilter("a")}
          AND (a.role = 'user' OR (a.role = 'assistant' AND length(trim(a.content)) > 0))
        ORDER BY a.seq DESC LIMIT 1
      )
      WHERE r.conversation_id = ? AND r.status = 'FAILED'
    `).all(conversationId);
    return Object.fromEntries(rows.map(row => [row.id, row.reason]));
  }

  latestMessageSeq(conversationId: string): number {
    const row = this.sqlite.prepare("SELECT max(seq) AS seq FROM messages WHERE conversation_id = ?")
      .get(conversationId) as { seq: number | null };
    return row.seq ?? 0;
  }

  listReplyPositions(conversationId: string, runId?: string): Record<string, ReplyPosition> {
    // The completed reply keeps the anchor from its first delta in the durable journal.
    const rows = this.sqlite.prepare(`
      SELECT json_extract(payload, '$.message.id') AS id,
        json_extract(payload, '$.replyPosition') AS position
      FROM task_events
      WHERE conversation_id = ? AND (? IS NULL OR run_id = ?) AND ${positionedReply}
      ORDER BY seq
    `).all(conversationId, runId ?? null, runId ?? null);
    return Object.fromEntries(rows.flatMap(({ id, position }) => {
      if (typeof id !== "string" || typeof position !== "string") return [];
      const parsed = ReplyPositionSchema.safeParse(JSON.parse(position));
      return parsed.success ? [[id, parsed.data]] : [];
    }));
  }

  listReplyParts(conversationId: string, messageId?: string): Record<string, string[]> {
    // Probe both ends of the item index. Only older, joined multi-item replies need
    // reconstruction, and only while the stored text still matches the original stream.
    const item = (order: "ASC" | "DESC") => `(
      SELECT ${replyItem} FROM task_events INDEXED BY task_events_reply_items
      WHERE ${replyDelta} AND run_id = m.run_id AND conversation_id = $conversation
      ORDER BY ${replyItem} ${order} LIMIT 1
    )`;
    const rows = this.sqlite.prepare(`
      WITH candidates AS MATERIALIZED (
        SELECT DISTINCT m.run_id FROM messages m
        WHERE m.conversation_id = $conversation AND m.role = 'assistant' AND m.run_id IS NOT NULL
          AND ($message IS NULL OR m.id = $message) AND ${item("ASC")} IS NOT ${item("DESC")}
      ), streams AS MATERIALIZED (
        SELECT c.run_id, (
          SELECT group_concat(json_extract(payload, '$.delta'), '' ORDER BY seq)
          FROM task_events INDEXED BY task_events_run_seq_idx
          WHERE run_id = c.run_id AND conversation_id = $conversation AND type = 'message_delta'
        ) AS content FROM candidates c
      )
      SELECT m.id AS messageId, group_concat(json_extract(e.payload, '$.delta'), '' ORDER BY e.seq) AS content
      FROM streams
      JOIN messages m ON m.run_id = streams.run_id AND m.conversation_id = $conversation
        AND m.role = 'assistant' AND m.content = streams.content AND ($message IS NULL OR m.id = $message)
      JOIN task_events e INDEXED BY task_events_run_seq_idx ON e.run_id = streams.run_id AND e.conversation_id = $conversation AND e.type = 'message_delta'
      GROUP BY m.id, coalesce(json_extract(e.payload, '$.itemId'), '')
      ORDER BY min(e.seq)
    `).all({ $conversation: conversationId, $message: messageId ?? null }) as { messageId: string; content: string }[];
    const parts = new Map<string, string[]>();
    for (const { messageId, content } of rows) {
      const reply = parts.get(messageId);
      if (reply) reply.push(content);
      else parts.set(messageId, [content]);
    }
    return Object.fromEntries(parts);
  }

  deleteMessage = (id: string): boolean => this.messages.deleteById(id);

  createAssistantMessage = (value: typeof schema.assistantMessages.$inferInsert): AssistantMessageRecord => {
    if (value.route === "message") checkField("agentMessage", value.body);
    return this.assistantMessages.insert(value);
  };

  getAssistantMessage = (id: string): AssistantMessageRecord | undefined => this.assistantMessages.get(id);

  listAssistantChat(first: AssistantChatScope, second: AssistantChatScope): MessageRecord[] {
    const { assistantMessages: mail, taskRuns: runs, conversations: chats, messages } = schema;
    const direction = (sender: AssistantChatScope, recipient: AssistantChatScope) => sql`(
      ${runs.agentId} = ${sender.agentId} AND ${chats.workspacePath} = ${sender.workspacePath}
      AND ${chats.projectId} IS ${sender.projectId ?? null}
      AND ${mail.recipientAgentId} = ${recipient.agentId}
      AND ${mail.recipientWorkspacePath} = ${recipient.workspacePath}
      AND ${mail.recipientProjectId} IS ${recipient.projectId ?? null}
    )`;
    return this.messages.query(sql`
      SELECT ${messages}.* FROM ${mail}
      JOIN ${runs} ON ${runs.id} = ${mail.senderRunId}
      JOIN ${chats} ON ${chats.id} = ${runs.conversationId} AND ${chats.agentId} = ${runs.agentId}
      JOIN ${messages} ON ${messages.conversationId} = ${chats.id}
        AND json_extract(${messages.assistantInteraction}, '$.requestId') = ${mail.id}
        AND json_extract(${messages.assistantInteraction}, '$.peerAgentId') = ${mail.recipientAgentId}
      WHERE json_extract(${messages.assistantInteraction}, '$.kind') IN ('sent', 'reply')
        AND (${direction(first, second)} OR ${direction(second, first)})
      ORDER BY ${messages.createdAt}, ${messages.conversationId}, ${messages.seq}
    `);
  }

  findAssistantMessage = (key: { dedupeKey: string } | { taskId: string }): AssistantMessageRecord | undefined =>
    this.assistantMessages.find("dedupeKey" in key
      ? eq(schema.assistantMessages.dedupeKey, key.dedupeKey) : eq(schema.assistantMessages.taskId, key.taskId));

  planTask(id: string, runId: string, dependencies: string[], sourceTaskId?: string) {
    this.sqlite.prepare("INSERT INTO task_plans(task_id, origin_run_id, depends_on, source_task_id) VALUES (?, ?, ?, ?)")
      .run(id, runId, JSON.stringify(dependencies), sourceTaskId ?? null);
  }

  taskDependencies(id: string): string[] {
    if (this.unified) return this.sqlite.prepare("SELECT requires FROM task_dependencies WHERE task_id=? ORDER BY rowid")
      .all(id).map(row => String(row.requires));
    const row = this.sqlite.prepare("SELECT depends_on FROM task_plans WHERE task_id = ?").get(id);
    return row ? JSON.parse(String(row.depends_on)) : [];
  }

  taskSource(id: string) {
    const source = this.sqlite.prepare("SELECT source_task_id FROM task_plans WHERE task_id = ?").get(id);
    return typeof source?.source_task_id === "string" ? source.source_task_id : undefined;
  }

  listRequestedTasks(
    origin: Pick<TaskRun, "agentId" | "conversationId" | "id">,
    { historyAfterSeq, taskId, limit, offset = 0 }: {
      historyAfterSeq: number; taskId?: string; limit: number; offset?: number;
    },
  ): Task[] {
    const { assistantMessages: mail, taskRuns: runs, tasks, messages } = schema;
    return this.tasks.query(sql`
      SELECT ${tasks}.* FROM ${tasks}
      LEFT JOIN task_plans plan ON plan.task_id = ${tasks.id}
      LEFT JOIN ${mail} ON ${mail.taskId} = ${tasks.id} AND ${mail.recipientAgentId} = ${tasks.agentId} AND ${mail.route} = 'task'
      JOIN ${runs} ON ${runs.id} = coalesce(plan.origin_run_id, ${mail.senderRunId})
      WHERE ${runs.agentId} = ${origin.agentId} AND ${runs.conversationId} = ${origin.conversationId}
        ${historyAfterSeq > 0 ? sql`AND (
          EXISTS (
            SELECT 1 FROM ${messages} WHERE ${messages.runId} = ${runs.id}
              AND ${messages.conversationId} = ${runs.conversationId} AND ${messages.seq} > ${historyAfterSeq}
          ) OR (
            -- A hidden wake may create work before emitting any message.
            -- Never reopen a run whose messages are behind the history floor.
            ${runs.id} = ${origin.id} AND ${runs.status} = 'RUNNING'
            AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = ${runs.conversationId}
              AND c.agent_id = ${runs.agentId} AND c.active_run_id = ${runs.id})
            AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.run_id = ${runs.id} AND m.conversation_id = ${runs.conversationId})
          )
        )` : sql.empty()}
        ${taskId === undefined ? sql`AND ${tasks.source} = 'task' AND ${mail.targetTaskId} IS NULL` : sql`AND ${tasks.id} = ${taskId}`}
      ORDER BY ${tasks.createdAt} DESC, ${tasks.id}
      LIMIT ${limit} OFFSET ${offset}
    `);
  }

  updateAssistantMessage = (id: string, value: Pick<Partial<AssistantMessageRecord>,
    "deliveredRunId" | "replyMessageId" | "replyAttempt" | "replyDeliveredRunId" | "steeredRunId">): AssistantMessageRecord | undefined =>
    this.assistantMessages.update(eq(schema.assistantMessages.id, id), value);

  listAssistantFollowUps(targetTaskId: string): AssistantMessageRecord[] {
    const mail = schema.assistantMessages;
    return this.assistantMessages.list(and(eq(mail.targetTaskId, targetTaskId), eq(mail.route, "follow_up")));
  }

  hasUserPrompt(run: Pick<TaskRun, "id" | "conversationId">): boolean {
    return !!this.sqlite.prepare(
      `SELECT 1 FROM messages WHERE conversation_id = ? AND run_id = ? AND role = 'user' AND ${this.visibleMessagesFilter("messages")} LIMIT 1`,
    ).get(run.conversationId, run.id);
  }

  shouldSummarizeWorkspace(run: Pick<TaskRun, "id" | "conversationId" | "taskId">): boolean {
    return this.hasUserPrompt(run) || !!this.sqlite.prepare(
      "SELECT 1 FROM assistant_messages m JOIN manual_messages a ON a.id=m.id WHERE m.task_id=? AND m.expects_reply=1"
    ).get(run.taskId) || !!this.sqlite.prepare(
      "SELECT 1 FROM workspace_inbox WHERE wake_id=? LIMIT 1"
    ).get(run.taskId) || !!this.sqlite.prepare(
      "SELECT 1 FROM workspace_incoming WHERE task_id = ? AND json_extract(request,'$.manual')=1 AND coalesce(json_extract(request, '$.expectsReply'), 1) = 1"
    ).get(run.taskId);
  }

  singleActiveWorkspaceTask(originId: string, workspaceId: string): string | undefined {
    const groups = this.sqlite.prepare(`
      SELECT DISTINCT root.id
      FROM assistant_messages mail
      JOIN tasks task ON task.id = mail.task_id AND task.agent_id = mail.recipient_agent_id
      JOIN tasks root ON root.id = coalesce(mail.target_task_id, task.id) AND root.source = 'task'
      JOIN task_runs sender ON sender.id = mail.sender_run_id AND sender.agent_id = task.agent_id
      WHERE mail.route = 'task' AND sender.conversation_id = ? AND task.conversation_id = ?
        AND task.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
        AND EXISTS (SELECT 1 FROM messages WHERE conversation_id = sender.conversation_id AND run_id = sender.id AND role = 'user' AND ${this.visibleMessagesFilter("messages")})
      LIMIT 2
    `).all(originId, workspaceId);
    return groups.length === 1 && typeof groups[0].id === "string" ? groups[0].id : undefined;
  }

  listWorkspaceTaskRequests(originId: string, workspaceId: string, groupId: string): AssistantMessageRecord[] {
    const { assistantMessages: mail, taskRuns: runs, tasks } = schema;
    return this.assistantMessages.query(sql`
      SELECT ${mail}.* FROM ${mail}
      JOIN ${tasks} ON ${tasks.id} = ${mail.taskId} AND ${tasks.agentId} = ${mail.recipientAgentId}
      JOIN ${runs} ON ${runs.id} = ${mail.senderRunId} AND ${runs.agentId} = ${tasks.agentId}
      WHERE ${mail.route} = 'task' AND ${mail.promptMessageId} IS NULL AND ${runs.conversationId} = ${originId} AND ${tasks.conversationId} = ${workspaceId}
        AND (${mail.taskId} = ${groupId} OR ${mail.targetTaskId} = ${groupId})
      ORDER BY ${mail.createdAt}, ${mail.id}
    `);
  }

  listBackgroundTasks(run: TaskRun): Task[] {
    const { assistantMessages: mail, tasks, conversationThreads: threads } = schema;
    return this.tasks.query(sql`
      SELECT ${tasks}.* FROM ${mail}
      JOIN ${tasks} ON ${tasks.id} = ${mail.taskId} AND ${tasks.agentId} = ${mail.recipientAgentId}
      JOIN ${threads} ON ${threads.id} = ${tasks.conversationId}
      WHERE ${mail.senderRunId} = ${run.id} AND ${mail.recipientAgentId} = ${run.agentId}
        AND ${mail.route} = 'task' AND ${mail.promptMessageId} IS NULL AND ${threads.kind} = 'side'
      ORDER BY ${mail.createdAt}, ${mail.id}
    `);
  }

  taskPreviews(tasks: readonly Task[]): Map<string, string> {
    const ids = tasks.filter(task => task.conversationId).map(task => task.id);
    if (!ids.length) return new Map();
    // The newest nonempty reply or progress message wins. Unary + removes the column's
    // TEXT affinity so SQLite can search the JSON expression index messages_progress_idx.
    const rows = this.sqlite.prepare(`
      SELECT t.id, (
        SELECT preview FROM (
          SELECT seq, substr(content, 1, 500) AS preview FROM messages
          WHERE role = 'assistant' AND run_id = (
            SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt DESC LIMIT 1
          )
          UNION ALL
          SELECT seq, substr(content, instr(content, char(10)) + 1, 500) FROM messages
          WHERE conversation_id = t.conversation_id AND json_extract(assistant_interaction, '$.workspaceActivity') = 'progress'
            AND json_extract(assistant_interaction, '$.requestId') = +mail.id
        ) WHERE preview <> '' ORDER BY seq DESC LIMIT 1
      ) AS preview
      FROM json_each(?) ids JOIN tasks t ON t.id = ids.value
      LEFT JOIN assistant_messages mail ON mail.task_id = t.id AND mail.route = 'task'
    `).all(JSON.stringify(ids));
    return new Map(rows.flatMap(({ id, preview }) => typeof preview === "string" ? [[String(id), preview]] : []));
  }

  listWorkspaceTaskReports(task: Task): MessageRecord[] {
    if (!task.conversationId) return [];
    const { messages, assistantMessages: mail, taskRuns: runs } = schema;
    return this.messages.query(sql`
      SELECT ${messages}.* FROM ${messages}
      JOIN ${mail} ON ${mail.id} = json_extract(${messages.assistantInteraction}, '$.requestId')
      JOIN ${runs} ON ${runs.id} = ${mail.senderRunId}
      WHERE ${messages.conversationId} = ${task.conversationId}
        AND json_extract(${messages.assistantInteraction}, '$.workspaceActivity') = 'progress'
        AND ${mail.route} = 'task' AND ${runs.agentId} = ${task.agentId}
        AND (${mail.taskId} = ${task.id} OR ${mail.targetTaskId} = ${task.id})
      ORDER BY ${messages.seq}
    `);
  }

  runSteps(run: TaskRun): TaskRun["traceSteps"] {
    if (!run.finishedAt || run.traceSteps.length) return run.traceSteps;
    // Completed turns store each step once, with the message boundary it precedes.
    const rows = this.sqlite.prepare(`
      SELECT id, seq, trace_steps FROM messages
      WHERE conversation_id = ? AND run_id = ? AND trace_steps <> '[]'
      ORDER BY seq
    `).all(run.conversationId, run.id) as { id: string; seq: number; trace_steps: string }[];
    if (rows.length > 1) {
      const positions = this.listReplyPositions(run.conversationId, run.id);
      rows.sort((left, right) => {
        const leftOrder = positions[left.id] ? positions[left.id].afterMessageSeq + 0.5 : left.seq;
        const rightOrder = positions[right.id] ? positions[right.id].afterMessageSeq + 0.5 : right.seq;
        return leftOrder - rightOrder || left.seq - right.seq;
      });
    }
    return rows.flatMap(row => JSON.parse(String(row.trace_steps)) as TaskRun["traceSteps"]);
  }

  listRunReplies(runId: string): MessageRecord[] {
    const { messages } = schema;
    return this.messages.list(and(eq(messages.runId, runId), eq(messages.role, "assistant")), [asc(messages.seq)]);
  }

  // An automatic response uses the triggering message ID as its durable task ID.
  assistantReplyForTask(id: string): MessageRecord | undefined {
    const message = this.getMessage(id);
    return message?.assistantInteraction?.kind === "reply" ? message : undefined;
  }

  // An absent row is internal. A non-null target identifies a follow-up rather than a root.
  taskOrigins(ids: readonly string[]): Map<string, string | null> {
    if (!ids.length) return new Map();
    const rows = this.sqlite.prepare(`
      SELECT input.task_id AS id, mail.target_task_id AS parent
      FROM (SELECT value AS task_id FROM json_each(?)) input
      LEFT JOIN assistant_messages mail ON mail.task_id = input.task_id
      WHERE coalesce(mail.route, '') NOT IN ('message', 'follow_up')
        AND NOT EXISTS (SELECT 1 FROM channel_deliveries WHERE task_id = input.task_id)
        AND NOT EXISTS (SELECT 1 FROM messages WHERE id = input.task_id AND json_extract(assistant_interaction, '$.kind') = 'reply')
        AND NOT ${isBackgroundWaitTaskSql("input", undefined, this.unified)}
    `).all(JSON.stringify(ids)) as { id: string; parent: string | null }[];
    return new Map(rows.map(row => [row.id, row.parent]));
  }

  isInternalTask(id: string): boolean {
    return !this.taskOrigins([id]).has(id);
  }

  pendingAssistantMessages(conversation: Conversation, historyAfterSeq: number, limit: number, includeNotes: boolean, channelPrompt?: string) {
    const mail = schema.assistantMessages;
    const retry = (run: typeof mail.deliveredRunId | typeof mail.replyDeliveredRunId) => sql`(${run} IS NULL OR EXISTS (
      SELECT 1 FROM task_runs WHERE id = ${run} AND status IN ('FAILED', 'CANCELLED')
    ))`;
    return {
      notes: includeNotes ? this.assistantMessages.list(and(eq(mail.recipientAgentId, conversation.agentId), isNull(mail.taskId),
        this.defaultConversation(conversation.agentId)?.id === conversation.id ? undefined : eq(mail.route, "legacy"),
        eq(mail.recipientWorkspacePath, conversation.workspacePath),
        conversation.projectId ? eq(mail.recipientProjectId, conversation.projectId) : isNull(mail.recipientProjectId),
        retry(mail.deliveredRunId),
      ), [asc(mail.createdAt), asc(mail.id)], limit) : [],
      replies: this.assistantMessages.query(sql`
        SELECT ${mail}.* FROM ${mail} JOIN messages ON messages.id = ${mail.replyMessageId}
        WHERE messages.conversation_id = ${conversation.id} AND messages.seq > ${historyAfterSeq}
          AND ${retry(mail.replyDeliveredRunId)}
          ${channelPrompt ? sql`AND (
            ${mail.recipientAgentId} != ${conversation.agentId}
            OR json_extract(messages.assistant_interaction, '$.workspaceActivity') IS NULL
            OR (json_extract(messages.assistant_interaction, '$.workspaceActivity') != 'progress' AND EXISTS (
              SELECT 1 FROM task_runs r JOIN channel_deliveries d ON d.task_id = r.task_id
              WHERE r.id = ${mail.senderRunId} AND d.prompt_message_id = ${channelPrompt}
            ))
          )` : sql``}
        ORDER BY messages.seq LIMIT ${limit}
      `),
    };
  }

  conversationArtifactIds(conversationId: string, historyAfterSeq: number, ids: readonly string[]): Set<string> {
    const rows = this.sqlite.prepare(`
      SELECT DISTINCT json_extract(item.value, '$.id') AS id
      FROM messages JOIN json_each(messages.artifacts) AS item
      WHERE conversation_id = ? AND seq > ? AND item.type = 'object'
        AND json_extract(item.value, '$.id') IN (SELECT value FROM json_each(?))
    `).all(conversationId, historyAfterSeq, JSON.stringify(ids));
    return new Set(rows.map(({ id }) => String(id)));
  }

  saveChannel(value: Omit<Channel, "memberIds"> & { memberIds?: readonly string[] }): Channel {
    const { memberIds: _ignored, ...row } = value;
    const existing = this.channels.get(value.id);
    const discussionMode = value.discussionMode === undefined ? (existing?.discussionMode ?? null) : value.discussionMode;
    const discussionLimit = value.discussionLimit === undefined ? (existing?.discussionLimit ?? null) : value.discussionLimit;
    const channel = this.channels.upsert({ ...row, discussionMode, discussionLimit });
    return { ...channel, memberIds: this.channelMemberThreads(channel.id).map(({ agentId }) => agentId) };
  }

  getChannel(id: string): Channel | undefined {
    const channel = this.channels.get(id);
    return channel && { ...channel, memberIds: this.channelMemberThreads(id).map(({ agentId }) => agentId) };
  }

  listChannels(): Channel[] {
    return this.channels.list(undefined, [desc(schema.channels.updatedAt), asc(schema.channels.id)]).map((channel) => ({
      ...channel, memberIds: this.channelMemberThreads(channel.id).map(({ agentId }) => agentId),
    }));
  }

  latestChannelPreviews(): Record<string, string> {
    const rows = this.sqlite.prepare(`
      SELECT c.id, (
        SELECT substr(m.content, 1, 240) FROM channel_messages AS m
        WHERE m.channel_id = c.id ORDER BY m.seq DESC LIMIT 1
      ) AS content FROM channels AS c
    `).all() as { id: string; content: string | null }[];
    return Object.fromEntries(rows.flatMap(({ id, content }) => content === null ? [] : [[id, content]]));
  }

  channelMemberThreads(channelId: string): { agentId: string; threadId: string }[] {
    return this.sqlite.prepare(`
      SELECT agent_id AS agentId, thread_id AS threadId FROM channel_members WHERE channel_id = ? ORDER BY rowid
    `).all(channelId) as { agentId: string; threadId: string }[];
  }

  countOpenChannelTurns(channelId: string, agentIds?: readonly string[]): number {
    return Number(this.sqlite.prepare(`
      SELECT count(*) AS pending FROM channel_deliveries d JOIN tasks t ON t.id = d.task_id
      WHERE d.channel_id = ? AND t.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
        AND (? IS NULL OR t.agent_id IN (SELECT value FROM json_each(?)))
    `).get(channelId, agentIds ? 1 : null, JSON.stringify(agentIds ?? []))?.pending ?? 0);
  }

  addChannelMember(channelId: string, agentId: string, threadId: string): void {
    this.sqlite.prepare("INSERT INTO channel_members (channel_id, agent_id, thread_id) VALUES (?, ?, ?)")
      .run(channelId, agentId, threadId);
    this.sqlite.prepare("INSERT INTO channel_progress(thread) VALUES (?)").run(threadId);
  }

  removeChannelMember(channelId: string, agentId: string): void {
    this.sqlite.prepare("DELETE FROM channel_members WHERE channel_id = ? AND agent_id = ?").run(channelId, agentId);
  }

  getChannelMessage = (id: string): ChannelMessage | undefined => this.channelMessages.get(id);
  listChannelMessages = (channelId: string, limit = 500, before?: number): ChannelMessage[] =>
    this.channelMessages.list(and(eq(schema.channelMessages.channelId, channelId),
      before === undefined ? undefined : sql`${schema.channelMessages.seq} < ${before}`),
    [desc(schema.channelMessages.seq)], limit).reverse();

  appendChannelMessage(value: Omit<ChannelMessage, "seq">): ChannelMessage {
    return this.channelMessages.insert({
      ...value,
      seq: sql`(SELECT coalesce(max(seq), 0) + 1 FROM channel_messages WHERE channel_id = ${value.channelId})`,
    });
  }

  addChannelDelivery(value: typeof schema.channelDeliveries.$inferInsert): ChannelDelivery {
    return this.channelDeliveries.insert(value);
  }

  getChannelDelivery = (taskId: string): ChannelDelivery | undefined => this.channelDeliveries.get(taskId);

  listChannelDeliveries = (channelId: string, rootMessageId?: string): ChannelDelivery[] =>
    this.channelDeliveries.list(and(eq(schema.channelDeliveries.channelId, channelId),
      rootMessageId ? eq(schema.channelDeliveries.rootMessageId, rootMessageId) : undefined));

  markChannelPosted(taskId: string, messageId: string): void {
    this.channelDeliveries.update(eq(schema.channelDeliveries.id, taskId), { publicMessageId: messageId });
  }

  private usageQuery?: StatementSync;

  conversationUsage(id: string) {
    return this.conversationUsages([id])[id];
  }

  conversationUsages(ids: readonly string[]) {
    const keys = [...new Set(ids)];
    if (!keys.length) return {};
    // Totals count each run once. Only the most recent snapshot supplies the context window.
    const query = this.usageQuery ??= this.sqlite.prepare(`
      WITH usage AS (
        SELECT r.conversation_id AS id, json_extract(r.trace_metrics, '$.inputTokens') AS i,
          json_extract(r.trace_metrics, '$.outputTokens') AS o, json_extract(r.trace_metrics, '$.cachedInputTokens') AS c,
          json_extract(r.trace_metrics, '$.cacheHitUnavailable') AS unknown
        FROM json_each(?) ids CROSS JOIN task_runs r ON r.conversation_id = ids.value
        WHERE r.trace_metrics IS NOT NULL
      ), totals AS (
        SELECT id, sum(i) AS inputTokens, sum(o) AS outputTokens, sum(c) AS cachedInputTokens,
          max(CASE WHEN i > 0 AND (unknown OR c IS NULL OR c < 0 OR c > i) THEN 1 ELSE 0 END) AS unavailable
        FROM usage GROUP BY id
      )
      SELECT totals.*, json_extract(last.trace_metrics, '$.contextUsed') AS contextUsed,
        json_extract(last.trace_metrics, '$.contextWindow') AS contextWindow
      FROM totals JOIN task_runs last ON last.id = (
        SELECT id FROM task_runs WHERE conversation_id = totals.id AND trace_metrics IS NOT NULL
        ORDER BY started_at DESC, rowid DESC LIMIT 1
      )
    `);
    const totals = query.all(JSON.stringify(keys)) as {
      id: string; inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null;
      unavailable: number; contextUsed: number | null; contextWindow: number | null;
    }[];
    const rows = new Map(totals.map(row => [row.id, row]));
    return Object.fromEntries(keys.map(id => {
      const row = rows.get(id);
      return [id, {
        inputTokens: row?.inputTokens ?? null, outputTokens: row?.outputTokens ?? null,
        cachedInputTokens: row?.cachedInputTokens ?? null, cacheHitUnavailable: !!row?.unavailable,
        ...(row && { contextUsed: row.contextUsed, contextWindow: row.contextWindow }),
      }];
    }));
  }

  listDailyTokenUsage(from: string, until: string, hiddenSources: readonly string[] = []): DailyTokenUsage[] {
    // Check individual replies before grouping: a large valid input could mask an incompatible counter.
    // Redact restricted rows before grouping so hidden IDs, titles, and Bots never leak.
    type UsageQueryRow = Omit<DailyTokenUsage, "restricted" | "cacheHitUnavailable" | "conversationTitle" | "conversationKind" | "agentName"> & {
      restricted: number;
      unavailable: number;
      conversationTitle: string | null;
      conversationKind: DailyTokenUsage["conversationKind"] | null;
      agentName: string | null;
    };
    const rows = this.sqlite.prepare(`
      WITH excluded AS (SELECT value FROM json_each(?)),
      scoped AS (
        SELECT date(m.created_at) AS day,
          c.id AS rawConversationId, c.agent_id AS rawAgentId,
          c.title AS rawConversationTitle, t.kind AS rawConversationKind,
          a.name AS rawAgentName, r.provider_id AS providerId,
          coalesce(json_extract(m.trace_metrics, '$.inputTokens'), 0) AS inputTokens,
          coalesce(json_extract(m.trace_metrics, '$.outputTokens'), 0) AS outputTokens,
          coalesce(json_extract(m.trace_metrics, '$.cachedInputTokens'), 0) AS cachedInputTokens,
          CASE
            WHEN coalesce(json_extract(m.trace_metrics, '$.inputTokens'), 0) = 0
              AND coalesce(json_extract(m.trace_metrics, '$.outputTokens'), 0) = 0
              AND coalesce(json_extract(m.trace_metrics, '$.cachedInputTokens'), 0) = 0 THEN 0
            WHEN json_extract(m.trace_metrics, '$.cacheHitUnavailable')
              OR json_extract(m.trace_metrics, '$.cachedInputTokens') < 0
              OR json_extract(m.trace_metrics, '$.inputTokens') < 0
              OR json_extract(m.trace_metrics, '$.cachedInputTokens') IS NULL
              OR json_extract(m.trace_metrics, '$.inputTokens') IS NULL
              OR json_extract(m.trace_metrics, '$.cachedInputTokens') > json_extract(m.trace_metrics, '$.inputTokens')
            THEN 1 ELSE 0 END AS unavailable,
          CASE
            WHEN m.conversation_id IN (SELECT value FROM excluded)
              OR coalesce(m.run_id, '') IN (SELECT value FROM excluded)
            THEN 1 ELSE 0 END AS restricted
        FROM messages AS m
        JOIN conversations AS c ON c.id = m.conversation_id
        LEFT JOIN conversation_threads AS t ON t.id = c.id
        LEFT JOIN agents AS a ON a.id = c.agent_id
        LEFT JOIN task_runs AS r ON r.id = m.run_id
        WHERE m.created_at >= ? AND m.created_at < ? AND m.role = 'assistant'
          AND m.trace_metrics IS NOT NULL AND json_type(m.trace_metrics) = 'object'
      ),
      attributed AS (
        SELECT day, restricted,
          CASE WHEN restricted THEN ? ELSE rawConversationId END AS conversationId,
          CASE WHEN restricted THEN ? ELSE rawAgentId END AS agentId,
          CASE WHEN restricted THEN NULL ELSE rawConversationTitle END AS conversationTitle,
          CASE WHEN restricted THEN NULL ELSE rawConversationKind END AS conversationKind,
          CASE WHEN restricted THEN NULL ELSE rawAgentName END AS agentName,
          providerId, inputTokens, outputTokens, cachedInputTokens, unavailable
        FROM scoped
      )
      SELECT day, conversationId, agentId, providerId, restricted,
        max(conversationTitle) AS conversationTitle,
        max(conversationKind) AS conversationKind,
        max(agentName) AS agentName,
        count(*) AS replies,
        sum(inputTokens) AS inputTokens,
        sum(outputTokens) AS outputTokens,
        sum(cachedInputTokens) AS cachedInputTokens,
        max(unavailable) AS unavailable
      FROM attributed
      GROUP BY day, restricted, conversationId, agentId, providerId
      ORDER BY day, restricted, conversationId, providerId
    `).all(JSON.stringify(hiddenSources), from, until, restrictedUsageId, restrictedUsageId) as UsageQueryRow[];
    return rows.map(({ unavailable, restricted, conversationTitle, conversationKind, agentName, ...row }) => ({
      ...row,
      ...(unavailable ? { cacheHitUnavailable: true } : {}),
      ...(restricted
        ? { restricted: true }
        : {
          ...(conversationTitle != null ? { conversationTitle } : {}),
          ...(conversationKind != null ? { conversationKind } : {}),
          ...(agentName != null ? { agentName } : {}),
        }),
    }));
  }

  turnSource(id: string): Turn["source"] | undefined {
    if (!this.unified) return;
    return this.sqlite.prepare("SELECT origin_kind FROM turn_metadata WHERE id=?").get(id)?.origin_kind as Turn["source"] | undefined;
  }

  upsertTask = (value: typeof schema.tasks.$inferInsert, origin?: Turn["source"]): Task => {
    if (!this.unified) return this.tasks.upsert(value);
    return this.transaction(() => {
      const prior = this.tasks.get(value.id);
      if (prior && (prior.agentId !== value.agentId || (prior.conversationId && value.conversationId !== undefined &&
        prior.conversationId !== value.conversationId))) throw Error("Turn owner mismatch");
      writeTurn(this.sqlite, { priority: "medium", maxAttempts: 3, ...prior, ...value },
        this.turnSource(value.id) ?? origin ?? value.source ?? "task");
      return this.tasks.get(value.id)!;
    });
  };
  getTask = (id: string): Task | undefined => this.tasks.get(id);
  listWorkspaceTaskFollowUps(task: Task): Task[] {
    return this.workspaceTaskFollowUps([task]).get(task.id) ?? [];
  }

  workspaceTaskFollowUps(roots: readonly Task[]): Map<string, Task[]> {
    const groups = new Map<string, Task[]>();
    const owners = new Map(roots.filter(task => task.conversationId).map(task => [task.id, task]));
    if (!owners.size) return groups;
    // A chat turn can supplement a task even though the main list only requests task turns.
    const links = this.sqlite.prepare(`
      SELECT mail.task_id AS id, mail.target_task_id AS parent FROM json_each(?) ids
      CROSS JOIN assistant_messages mail INDEXED BY assistant_messages_target_task_idx
        ON mail.target_task_id = ids.value AND mail.route = 'task' AND mail.task_id IS NOT NULL
    `).all(JSON.stringify([...owners.keys()])) as { id: string; parent: string }[];
    if (!links.length) return groups;
    const parents = new Map(links.map(link => [link.id, link.parent]));
    const { tasks } = schema;
    const children = this.tasks.list(sql`${tasks.id} IN (SELECT value FROM json_each(${JSON.stringify([...parents.keys()])}))`,
      [asc(tasks.createdAt), asc(tasks.id)]);
    for (const child of children) {
      const parent = owners.get(parents.get(child.id)!)!;
      if (child.agentId !== parent.agentId || child.conversationId !== parent.conversationId) continue;
      const group = groups.get(parent.id) ?? [];
      group.push(child);
      groups.set(parent.id, group);
    }
    return groups;
  }

  businessTaskStatuses(ids: readonly string[]): Map<string, string> {
    if (!this.unified || !ids.length) return new Map();
    const rows = this.sqlite.prepare("SELECT id, status FROM business_tasks WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids));
    return new Map(rows.map(row => [String(row.id), String(row.status)]));
  }

  latestTaskRunIds(ids: readonly string[]): Map<string, string> {
    if (!ids.length) return new Map();
    const rows = this.sqlite.prepare(`
      SELECT ids.value AS id, (SELECT id FROM task_runs WHERE task_id = ids.value ORDER BY attempt DESC LIMIT 1) AS run
      FROM json_each(?) ids
    `).all(JSON.stringify(ids));
    return new Map(rows.flatMap(({ id, run }) => typeof run === "string" ? [[String(id), run]] : []));
  }

  existingMessageIds(ids: readonly string[]): Set<string> {
    if (!ids.length) return new Set();
    const rows = this.sqlite.prepare("SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids));
    return new Set(rows.map(row => String(row.id)));
  }

  queuedTurns({agentId, conversationId}: Pick<TaskFilter, "agentId" | "conversationId">, readyOnly = false): Task[] {
    if (!this.unified && !readyOnly) return this.listTasks({agentId,conversationId,status:"QUEUED"});
    // Unassigned work acquires a thread when claimed. Once bound only turns can admit it.
    const eligible = readyOnly ? " AND NOT EXISTS(SELECT 1 FROM automatic_dispatches d WHERE d.dispatch_id=m.id AND d.paused=1)" : "";
    const rows = this.sqlite.prepare(this.unified ? `SELECT m.id FROM turns t JOIN turn_metadata m ON t.id='turn:'||m.id
        WHERE t.state='QUEUED' ${eligible} AND (:filterAgent IS NULL OR t.agent_id=:filterAgent) AND (:filterConversation IS NULL OR t.conversation_id=:filterConversation)
      UNION ALL SELECT m.id FROM turn_metadata m WHERE pending_state='QUEUED' ${eligible}
        AND (:filterAgent IS NULL OR m.agent_id=:filterAgent) AND (:filterConversation IS NULL OR m.conversation_id=:filterConversation)
        AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id='turn:'||m.id)` :
      `SELECT m.id FROM tasks m WHERE m.status='QUEUED' ${eligible}
        AND (:filterAgent IS NULL OR m.agent_id=:filterAgent) AND (:filterConversation IS NULL OR m.conversation_id=:filterConversation)
        ORDER BY m.updated_at DESC, m.id`)
      .all({":filterAgent":agentId ?? null,":filterConversation":conversationId ?? null});
    return rows.map(({id})=>this.getTask(String(id))!);
  }

  listTasks({ agentId, conversationId, status, source }: TaskFilter = {}): Task[] {
    const { tasks } = schema;
    return this.tasks.list(and(
      agentId === undefined ? undefined : eq(tasks.agentId, agentId),
      conversationId === undefined ? undefined : eq(tasks.conversationId, conversationId),
      status === undefined ? undefined : eq(tasks.status, status),
      source === undefined ? undefined : eq(tasks.source, source),
    ), [desc(tasks.updatedAt), asc(tasks.id)]);
  }
  deleteTask = (id: string): boolean => {
    if (!this.unified) return this.tasks.deleteById(id);
    return this.transaction(() => {
      // Never cascade away a conversation or delivery history.
      const task = this.getTask(id);
      if (!task || task.attemptCount || !["CREATED","CANCELLED"].includes(task.status)) return false;
      const turn = "turn:" + id;
      this.sqlite.prepare("DELETE FROM task_turns WHERE task_id=?").run(id);
      this.sqlite.prepare("DELETE FROM requirements WHERE task_id=?").run(id);
      this.sqlite.prepare("DELETE FROM business_tasks WHERE id=?").run(id);
      this.sqlite.prepare("DELETE FROM turn_payloads WHERE turn_id=?").run(turn);
      this.sqlite.prepare("DELETE FROM turn_inputs WHERE turn_id=?").run(turn);
      this.sqlite.prepare("DELETE FROM turns WHERE id=?").run(turn);
      return !!this.sqlite.prepare("DELETE FROM turn_metadata WHERE id=?").run(id).changes;
    });
  };

  upsertTaskRun = (value: typeof schema.taskRuns.$inferInsert): TaskRun => {
    if (!this.unified) return this.taskRuns.upsert(value);
    return this.transaction(() => {
      const prior = this.taskRuns.get(value.id);
      if (prior && (prior.taskId !== value.taskId || prior.attempt !== value.attempt ||
        prior.startedAt !== value.startedAt)) throw Error("Run identity mismatch");
      writeRun(this.sqlite, { traceSteps: [], artifacts: [], ...prior, ...value });
      return this.taskRuns.get(value.id)!;
    });
  };
  getTaskRun = (id: string): TaskRun | undefined => this.taskRuns.get(id);
  listTaskRuns = (taskId: string): TaskRun[] => this.taskRuns.list(
    eq(schema.taskRuns.taskId, taskId), [asc(schema.taskRuns.attempt)],
  );
  deleteTaskRun = (id: string): boolean => this.unified ? false : this.taskRuns.deleteById(id);

  upsertAgentSession = (value: AgentSession): AgentSession => this.agentSessions.upsert(value);
  getAgentSession = (id: string): AgentSession | undefined => this.agentSessions.get(id);
  listAgentSessions = (agentId: string): AgentSession[] => this.agentSessions.list(
    eq(schema.agentSessions.agentId, agentId), [desc(schema.agentSessions.updatedAt), asc(schema.agentSessions.id)],
  );
  deleteAgentSession = (id: string): boolean => this.agentSessions.deleteById(id);

  appendEvent(value: Omit<TaskEvent, "seq">): TaskEvent {
    // Pick the known fields so a deserialized event's seq cannot override SQLite's sequence.
    const { id, taskId, runId, conversationId, type, payload, createdAt } = value;
    return this.taskEvents.insert({ id, taskId, runId, conversationId, type, payload, createdAt });
  }

  getEvent = (id: string): TaskEvent | undefined => this.taskEvents.get(id);

  listEventsSince(seq: number, options: EventReplayOptions = {}): TaskEvent[] {
    const { taskEvents: events } = schema;
    const { taskId, runId, conversationId, limit } = options;
    // EventJournal polls this unfiltered cursor on every commit, including an empty final page.
    if (taskId === undefined && runId === undefined && conversationId === undefined) {
      return this.replayEvents(seq, limit ?? -1);
    }
    return this.taskEvents.list(and(
      gt(events.seq, seq),
      taskId === undefined ? undefined : eq(events.taskId, taskId),
      runId === undefined ? undefined : eq(events.runId, runId),
      conversationId === undefined ? undefined : eq(events.conversationId, conversationId),
    ), [asc(events.seq)], limit);
  }

  createApproval(value: typeof schema.approvals.$inferInsert): Approval {
    return this.transaction(() =>
      this.approvals.insertIfAbsent(value, schema.approvals.idempotencyKey)
      ?? this.getApprovalByIdempotencyKey(value.idempotencyKey)!,
    );
  }

  getApproval = (id: string): Approval | undefined => this.approvals.get(id);
  getApprovalByIdempotencyKey = (key: string): Approval | undefined =>
    this.approvals.find(eq(schema.approvals.idempotencyKey, key));
  listApprovals = (runId?: string): Approval[] => this.approvals.list(
    runId === undefined ? undefined : eq(schema.approvals.runId, runId),
    [asc(schema.approvals.createdAt), asc(schema.approvals.id)],
  );

  resolveApproval(
    id: string,
    status: Exclude<Approval["status"], "pending">,
    resolutionNote: string | null = null,
    resolvedAt = new Date().toISOString(),
  ): Approval | undefined {
    const { approvals } = schema;
    return this.transaction(() =>
      this.approvals.update(and(eq(approvals.id, id), eq(approvals.status, "pending"))!, {
        status, resolutionNote, resolvedAt,
      }) ?? this.getApproval(id),
    );
  }

  upsertDevice = (value: Device & { tokenHash?: string | null; pairingKeyHash?: string | null }): DeviceRecord =>
    this.devices.upsert(value);
  getDevice = (id: string): DeviceRecord | undefined => this.devices.get(id);
  getDeviceByTokenHash = (hash: string): DeviceRecord | undefined =>
    this.devices.find(eq(schema.devices.tokenHash, hash));
  getDeviceByPairingKey = (platform: Device["platform"], hash: string): DeviceRecord | undefined =>
    this.devices.find(and(eq(schema.devices.platform, platform), eq(schema.devices.pairingKeyHash, hash))!);
  listDevices = (): DeviceRecord[] => this.devices.list(undefined, [asc(schema.devices.id)]);
  revokeDevice = (id: string): DeviceRecord | undefined =>
    this.devices.update(eq(schema.devices.id, id), { revoked: true });
  deleteDevice = (id: string): boolean => this.devices.deleteById(id);

  createPairingSession = (value: typeof schema.pairingSessions.$inferInsert): PairingSession =>
    this.pairingSessions.insert(value);
  getPairingSession = (id: string): PairingSession | undefined => this.pairingSessions.get(id);
  getPairingSessionByCodeHash = (hash: string): PairingSession | undefined =>
    this.pairingSessions.find(eq(schema.pairingSessions.pairCodeHash, hash));
  listPairingSessions = (): PairingSession[] => this.pairingSessions.list(
    undefined, [desc(schema.pairingSessions.createdAt), asc(schema.pairingSessions.id)],
  );
  deletePairingSession = (id: string): boolean => this.pairingSessions.deleteById(id);

  consumePairingSession(codeHash: string, deviceId: string, consumedAt = new Date().toISOString()): PairingSession | undefined {
    const { pairingSessions: pairing } = schema;
    return this.pairingSessions.update(and(
      eq(pairing.pairCodeHash, codeHash), isNull(pairing.consumedAt), gt(pairing.expiresAt, consumedAt),
    )!, { deviceId, consumedAt });
  }

  createMemory({ sources = [], ...value }: NewMemory): MemoryItem {
    return this.transaction(() => {
      const row = this.memories.insert(value);
      this.replaceMemorySources(row.id, sources);
      return { ...row, sources: this.listMemorySources(row.id) };
    });
  }

  getMemory(id: string): MemoryItem | undefined {
    return this.transact(() => {
      const row = this.memories.get(id);
      return row && { ...row, sources: this.listMemorySources(id) };
    }, "BEGIN");
  }

  listMemories(filter: MemoryFilter = {}): MemoryItem[] {
    return this.transact(() => this.withMemorySources(this.memories.list(
      this.memoryWhere(filter), [desc(schema.memories.updatedAt), asc(schema.memories.id)], filter.limit,
    )), "BEGIN");
  }

  searchMemories(query: string, filter: MemoryFilter = {}): MemoryItem[] {
    const terms = query.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
    if (!terms) return [];
    const match = terms.map((term) => `"${term}"`).join(" AND ");
    const where = this.memoryWhere(filter);
    const constrained = where ? sql`AND ${where}` : sql.empty();
    const limit = filter.limit === undefined ? sql.empty() : sql`LIMIT ${filter.limit}`;
    return this.transact(() => {
      const ranked = this.memories.query(sql`
        SELECT memories.* FROM memories_fts
        JOIN memories ON memories.rowid = memories_fts.rowid
        WHERE memories_fts MATCH ${match} ${constrained}
        ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC ${limit}
      `);
      if (ranked.length || filter.limit === 0 || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(query)) {
        return this.withMemorySources(ranked);
      }
      // unicode61 may index an entire CJK phrase as one token. Preserve whole-word search for the other scripts.
      const literal = query.trim();
      return this.withMemorySources(this.memories.query(sql`
        SELECT memories.* FROM memories
        WHERE (instr(lower(title), lower(${literal})) > 0 OR instr(lower(content), lower(${literal})) > 0) ${constrained}
        ORDER BY updated_at DESC, id ASC ${limit}
      `));
    }, "BEGIN");
  }

  listMemorySources(id: string): MemorySourceRow[] {
    const { memorySources: sources } = schema;
    return this.memorySources.list(eq(sources.memoryId, id), [asc(sources.recordedAt), asc(sources.id)]);
  }

  updateMemory(id: string, expectedVersion: number, { sources, ...patch }: MemoryPatch): MemoryItem {
    const { memories } = schema;
    return this.transaction(() => {
      const row = this.memories.update(and(eq(memories.id, id), eq(memories.version, expectedVersion))!, {
        ...patch,
        version: sql`${memories.version} + 1`,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });
      if (!row) throw new MemoryVersionConflictError(id, expectedVersion, this.memories.get(id)?.version);
      if (sources !== undefined) this.replaceMemorySources(id, sources);
      return { ...row, sources: this.listMemorySources(id) };
    });
  }

  deleteMemory(id: string, expectedVersion: number): void {
    const { memories } = schema;
    this.transaction(() => {
      if (!this.memories.delete(and(eq(memories.id, id), eq(memories.version, expectedVersion))!)) {
        throw new MemoryVersionConflictError(id, expectedVersion, this.memories.get(id)?.version);
      }
    });
  }

  upsertOutcome = (value: Outcome): Outcome => this.outcomes.upsert(value);
  getOutcome = (id: string): Outcome | undefined => this.outcomes.get(id);
  listOutcomes = (ownerId?: string): Outcome[] => this.outcomes.list(
    ownerId === undefined ? undefined : eq(schema.outcomes.ownerId, ownerId),
    [desc(schema.outcomes.updatedAt), asc(schema.outcomes.id)],
  );
  deleteOutcome = (id: string): boolean => this.outcomes.deleteById(id);

  upsertRoutine = (value: Routine): Routine => this.routines.upsert(value);
  getRoutine = (id: string): Routine | undefined => this.routines.get(id);
  listRoutines = (agentId?: string): Routine[] => this.routines.list(
    agentId === undefined ? undefined : eq(schema.routines.agentId, agentId),
    [asc(schema.routines.createdAt), asc(schema.routines.id)],
  );
  listRoutineTasks(routineId: string, limit: number): Task[] {
    const { tasks } = schema;
    return this.tasks.query(sql`
      SELECT ${tasks}.* FROM ${tasks} JOIN cognition_routine_tasks claim ON claim.task_id = ${tasks.id}
      WHERE claim.routine_id = ${routineId}
      ORDER BY ${tasks.createdAt} DESC, ${tasks.id} LIMIT ${limit}
    `);
  }
  listDueRoutines(asOf = new Date().toISOString()): Routine[] {
    const { routines } = schema;
    return this.routines.list(and(eq(routines.enabled, true), lte(routines.nextRunAt, asOf)), [
      asc(routines.nextRunAt), asc(routines.id),
    ]);
  }
  deleteRoutine = (id: string): boolean => this.routines.deleteById(id);

  upsertSkill = (value: typeof schema.skills.$inferInsert): Skill => this.skills.upsert(value);
  getSkill = (id: string): Skill | undefined => this.skills.get(id);
  listSkills(filter: { scope?: Skill["scope"]; ownerId?: string } = {}): Skill[] {
    const { skills } = schema;
    return this.skills.list(and(
      filter.scope === undefined ? undefined : eq(skills.scope, filter.scope),
      filter.ownerId === undefined ? undefined : eq(skills.ownerId, filter.ownerId),
    ), [asc(skills.slug), asc(skills.id)]);
  }
  deleteSkill = (id: string): boolean => this.skills.deleteById(id);

  createSkillVersion = (value: typeof schema.skillVersions.$inferInsert): SkillVersion =>
    this.skillVersions.insert(value);

  listSkillVersions = (skillId: string): SkillVersion[] => this.skillVersions.list(
    eq(schema.skillVersions.skillId, skillId), [asc(schema.skillVersions.version)],
  );

  recordSkillUsage(value: typeof schema.skillUsageEvents.$inferInsert): SkillUsageEvent {
    const { skills } = schema;
    const counter = `$.${usageCounters[value.type]}`;
    return this.transaction(() => {
      const event = this.skillUsageEvents.insert(value);
      this.skills.update(eq(skills.id, event.skillId), {
        metrics: sql`json_set(${skills.metrics}, ${counter}, json_extract(${skills.metrics}, ${counter}) + 1)`,
      });
      return event;
    });
  }

  listSkillUsageEvents = (skillId: string): SkillUsageEvent[] => this.skillUsageEvents.list(
    eq(schema.skillUsageEvents.skillId, skillId),
    [asc(schema.skillUsageEvents.createdAt), asc(schema.skillUsageEvents.id)],
  );

  getAgentSkillMetrics(skillId: string, agentId: string): Skill["metrics"] {
    const metrics = { retrievedCount: 0, loadedCount: 0, usedCount: 0, succeededCount: 0, failedCount: 0, userModifiedCount: 0 };
    const rows = this.sqlite.prepare(`SELECT type, COUNT(*) AS total FROM skill_usage_events
      WHERE skill_id = ? AND agent_id = ? GROUP BY type`).all(skillId, agentId);
    for (const row of rows) metrics[usageCounters[row.type as SkillUsageEvent["type"]]] = Number(row.total);
    return metrics;
  }

  createExternalAction(value: typeof schema.externalActions.$inferInsert): ExternalAction {
    return this.transaction(() =>
      this.externalActions.insertIfAbsent(value, schema.externalActions.idempotencyKey)
      ?? this.getExternalActionByIdempotencyKey(value.idempotencyKey)!,
    );
  }

  getExternalAction = (id: string): ExternalAction | undefined => this.externalActions.get(id);
  getExternalActionByIdempotencyKey = (key: string): ExternalAction | undefined =>
    this.externalActions.find(eq(schema.externalActions.idempotencyKey, key));
  listExternalActions = (taskId?: string): ExternalAction[] => this.externalActions.list(
    taskId === undefined ? undefined : eq(schema.externalActions.taskId, taskId),
    [asc(schema.externalActions.createdAt), asc(schema.externalActions.id)],
  );
  updateExternalAction(
    id: string, patch: Partial<Pick<ExternalAction, "status" | "result" | "updatedAt">>,
  ): ExternalAction | undefined {
    return this.externalActions.update(eq(schema.externalActions.id, id), patch);
  }

  private memoryWhere({ ownerId, scope, type }: MemoryFilter) {
    const { memories } = schema;
    return and(
      ownerId === undefined ? undefined : eq(memories.ownerId, ownerId),
      scope === undefined ? undefined : eq(memories.scope, scope),
      type === undefined ? undefined : eq(memories.type, type),
    );
  }

  private replaceMemorySources(id: string, sources: MemoryItem["sources"]): void {
    this.memorySources.delete(eq(schema.memorySources.memoryId, id));
    for (const source of sources) {
      if (source.memoryId !== id) throw new Error(`Memory source ${source.id} belongs to a different memory`);
      this.memorySources.insert(source);
    }
  }

  private withMemorySources(rows: MemoryRow[]): MemoryItem[] {
    if (rows.length === 0) return [];
    const { memorySources: sources } = schema;
    const ids = JSON.stringify(rows.map(({ id }) => id));
    const sourceRows = this.memorySources.list(
      sql`${sources.memoryId} IN (SELECT value FROM json_each(${ids}))`,
      [asc(sources.recordedAt), asc(sources.id)],
    );
    const byMemory = new Map<string, MemorySourceRow[]>();
    for (const source of sourceRows) {
      const entries = byMemory.get(source.memoryId);
      if (entries) entries.push(source);
      else byMemory.set(source.memoryId, [source]);
    }
    return rows.map((row) => ({ ...row, sources: byMemory.get(row.id) ?? [] }));
  }

  private transact<T>(callback: () => T, begin: "BEGIN" | "BEGIN IMMEDIATE"): T {
    const sqlite = this.sqlite;
    const savepoint = sqlite.isTransaction ? `entra_${++this.nextSavepoint}` : undefined;
    sqlite.exec(savepoint ? `SAVEPOINT ${savepoint}` : begin);
    if (!savepoint) this.commitCallbacks = [];
    const callbacks = this.commitCallbacks;
    const callbackCount = callbacks?.length ?? 0;
    let result: T;
    try {
      result = callback();
      if (result instanceof Promise) throw new TypeError("EntraDatabase transactions require a synchronous callback");
      sqlite.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
    } catch (error) {
      if (callbacks) callbacks.length = callbackCount;
      if (sqlite.isTransaction) {
        sqlite.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      }
      throw error;
    } finally {
      if (!savepoint) this.commitCallbacks = undefined;
    }

    if (!savepoint && callbacks) {
      const errors: unknown[] = [];
      for (const onCommit of callbacks) {
        try {
          onCommit();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Multiple afterCommit callbacks failed");
    }
    return result;
  }
}
