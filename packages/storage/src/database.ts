import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ArtifactRefSchema } from "@entra/contracts";
import type {
  Agent, AgentSession, Approval, Conversation, DailyTokenUsage, Device, MemoryItem, Outcome,
  ProviderProfile, Routine, Skill, Task, TaskEvent, TaskRun,
} from "@entra/contracts";
import { and, asc, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { runMigrations } from "./migrations.js";
import * as schema from "./schema.js";
import { TableStore } from "./table-store.js";

export type DeviceRecord = typeof schema.devices.$inferSelect;
export type PairingSession = typeof schema.pairingSessions.$inferSelect;
export type ExternalAction = typeof schema.externalActions.$inferSelect;
export type SkillVersion = typeof schema.skillVersions.$inferSelect;
export type SkillUsageEvent = typeof schema.skillUsageEvents.$inferSelect;
export type MessageRecord = typeof schema.messages.$inferSelect;
export type NewMessage = Omit<typeof schema.messages.$inferInsert, "seq">;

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
  private readonly messages;
  private readonly tasks;
  private readonly taskRuns;
  private readonly agentSessions;
  private readonly taskEvents;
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

  constructor(filename = ":memory:") {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
    this.sqlite = new DatabaseSync(filename);
    try {
      this.sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
      runMigrations(this.sqlite);
    } catch (error) {
      this.sqlite.close();
      throw error;
    }

    this.providers = new TableStore(this.sqlite, schema.providers);
    this.agents = new TableStore(this.sqlite, schema.agents);
    this.conversations = new TableStore(this.sqlite, schema.conversations);
    this.messages = new TableStore(this.sqlite, schema.messages);
    this.tasks = new TableStore(this.sqlite, schema.tasks);
    this.taskRuns = new TableStore(this.sqlite, schema.taskRuns);
    this.agentSessions = new TableStore(this.sqlite, schema.agentSessions);
    this.taskEvents = new TableStore(this.sqlite, schema.taskEvents);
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
      this.sqlite.prepare(`
        UPDATE approvals SET status = 'rejected', resolution_note = ?, resolved_at = ?
        WHERE status = 'pending' AND run_id IN (SELECT id FROM task_runs WHERE status IN (${statuses}))
      `).run(reason, now, ...interruptedStatuses);
      this.sqlite.prepare(`
        UPDATE task_runs SET status = 'FAILED', finished_at = ? WHERE status IN (${statuses})
      `).run(now, ...interruptedStatuses);
      if (reconcileTasks) {
        this.sqlite.prepare(`
          UPDATE tasks SET status = 'FAILED', error_message = ?, updated_at = ? WHERE status IN (${statuses})
        `).run(reason, now, ...interruptedStatuses);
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

  upsertAgent = (value: Agent): Agent => this.agents.upsert(value);
  getAgent = (id: string): Agent | undefined => this.agents.get(id);
  listAgents = (providerId?: string): Agent[] => this.agents.list(
    providerId === undefined ? undefined : eq(schema.agents.providerId, providerId),
    [asc(schema.agents.id)],
  );
  deleteAgent = (id: string): boolean => this.agents.deleteById(id);

  hasSelectedAgentProvider(agentId: string): boolean {
    return !!this.sqlite.prepare("SELECT 1 FROM agent_provider_selections WHERE agent_id = ?").get(agentId);
  }

  markAgentProviderSelected(agentId: string): void {
    this.sqlite.prepare("INSERT OR IGNORE INTO agent_provider_selections (agent_id) VALUES (?)").run(agentId);
  }


  upsertConversation = (value: Conversation): Conversation => this.conversations.upsert(value);
  getConversation = (id: string): Conversation | undefined => this.conversations.get(id);
  listConversations = (agentId?: string): Conversation[] => this.conversations.list(
    agentId === undefined ? undefined : eq(schema.conversations.agentId, agentId),
    [desc(schema.conversations.updatedAt), asc(schema.conversations.id)],
  );
  deleteConversation = (id: string): boolean => this.conversations.deleteById(id);

  latestAssistantReplies(): Record<string, number> {
    const rows = this.sqlite.prepare(`
      SELECT id, (
        SELECT seq FROM messages WHERE conversation_id = conversations.id AND role = 'assistant'
        ORDER BY seq DESC LIMIT 1
      ) AS reply FROM conversations
    `).all();
    return Object.fromEntries(rows.flatMap(({ id, reply }) =>
      typeof id === "string" && typeof reply === "number" ? [[id, reply]] : []));
  }

  latestConversationPreviews(): Record<string, { content: string; attachmentCount: number }> {
    const rows = this.sqlite.prepare(`
      SELECT c.id, substr(ltrim(m.content, char(9, 10, 13, 32)), 1, 240) AS content,
        json_array_length(m.artifacts) AS attachmentCount
      FROM conversations AS c JOIN messages AS m ON m.id = (
        SELECT id FROM messages WHERE conversation_id = c.id AND role IN ('user', 'assistant')
          AND (trim(content, char(9, 10, 13, 32)) <> '' OR json_array_length(artifacts) > 0)
        ORDER BY seq DESC LIMIT 1
      )
    `).all() as { id: string; content: string; attachmentCount: number }[];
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
    eq(schema.messages.conversationId, conversationId), [asc(schema.messages.seq)],
  );
  deleteMessage = (id: string): boolean => this.messages.deleteById(id);

  listDailyTokenUsage(from: string, until: string): DailyTokenUsage[] {
    // A finished run can also carry a copy of its message metrics. Count the recorded reply once.
    return this.sqlite.prepare(`
      SELECT date(m.created_at) AS day, m.conversation_id AS conversationId,
        c.agent_id AS agentId, r.provider_id AS providerId, count(*) AS replies,
        sum(coalesce(json_extract(m.trace_metrics, '$.inputTokens'), 0)) AS inputTokens,
        sum(coalesce(json_extract(m.trace_metrics, '$.outputTokens'), 0)) AS outputTokens,
        sum(coalesce(json_extract(m.trace_metrics, '$.cachedInputTokens'), 0)) AS cachedInputTokens
      FROM messages AS m JOIN conversations AS c ON c.id = m.conversation_id
      LEFT JOIN task_runs AS r ON r.id = m.run_id
      WHERE m.created_at >= ? AND m.created_at < ? AND m.role = 'assistant'
        AND m.trace_metrics IS NOT NULL AND json_type(m.trace_metrics) = 'object'
      GROUP BY day, m.conversation_id, c.agent_id, r.provider_id
      ORDER BY day, m.conversation_id, r.provider_id
    `).all(from, until) as DailyTokenUsage[];
  }

  upsertTask = (value: typeof schema.tasks.$inferInsert): Task => this.tasks.upsert(value);
  getTask = (id: string): Task | undefined => this.tasks.get(id);
  listTasks({ agentId, conversationId, status }: TaskFilter = {}): Task[] {
    const { tasks } = schema;
    return this.tasks.list(and(
      agentId === undefined ? undefined : eq(tasks.agentId, agentId),
      conversationId === undefined ? undefined : eq(tasks.conversationId, conversationId),
      status === undefined ? undefined : eq(tasks.status, status),
    ), [desc(tasks.updatedAt), asc(tasks.id)]);
  }
  deleteTask = (id: string): boolean => this.tasks.deleteById(id);

  upsertTaskRun = (value: typeof schema.taskRuns.$inferInsert): TaskRun => this.taskRuns.upsert(value);
  getTaskRun = (id: string): TaskRun | undefined => this.taskRuns.get(id);
  listTaskRuns = (taskId: string): TaskRun[] => this.taskRuns.list(
    eq(schema.taskRuns.taskId, taskId), [asc(schema.taskRuns.attempt)],
  );
  deleteTaskRun = (id: string): boolean => this.taskRuns.deleteById(id);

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

  upsertDevice = (value: Device & { tokenHash?: string | null }): DeviceRecord => this.devices.upsert(value);
  getDevice = (id: string): DeviceRecord | undefined => this.devices.get(id);
  getDeviceByTokenHash = (hash: string): DeviceRecord | undefined =>
    this.devices.find(eq(schema.devices.tokenHash, hash));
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
    return this.transact(() => this.withMemorySources(this.memories.query(sql`
      SELECT memories.* FROM memories_fts
      JOIN memories ON memories.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ${match} ${where ? sql`AND ${where}` : sql.empty()}
      ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC
      ${filter.limit === undefined ? sql.empty() : sql`LIMIT ${filter.limit}`}
    `)), "BEGIN");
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
