import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restrictedUsageId } from "@entra/contracts";
import {
  EntraDatabase, FILE_STORE_AREAS, LocalFileStore, MemoryVersionConflictError, PeerChatCache, migrations,
  type NewMemory,
} from "../src/index.js";
import * as schema from "../src/schema.js";

const dropChannelCopies = "DROP TABLE IF EXISTS channel_review_wakes; DROP TABLE IF EXISTS channel_rounds; DROP TABLE channel_copy_ack; DROP TABLE channel_copy_log; DROP TABLE channel_send_routes; DROP TABLE channel_copies;";
const now = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T10:05:00.000Z";

const initialMemory: NewMemory = {
  id: "memory-1",
  scope: "project.shared",
  ownerId: "project-1",
  type: "note",
  title: "SQLite engineering notes",
  content: "Enable WAL to keep readers moving.",
  editedBy: "agent",
  confidence: 0.9,
  createdAt: now,
  updatedAt: now,
};

function seedConversation(db: EntraDatabase) {
  const provider = db.upsertProvider({
    id: "provider-1",
    name: "Simulated",
    kind: "simulated",
    command: "simulate",
    args: ["--json", "has spaces"],
    isolatedHomeDir: "/data/homes/simulated",
    isolationMode: "l1-home",
    capabilities: {
      nativeSystemPrompt: true,
      projectInstructions: true,
      supportsResume: true,
      supportsSteer: false,
      supportsMcp: false,
      supportsMediaInput: false,
      reportsCacheMetrics: true,
    },
    status: "ready",
    updatedAt: now,
  });
  const agent = db.upsertAgent({
    id: "agent-1",
    name: "Builder",
    description: "Builds features",
    role: "engineer",
    providerId: provider.id,
    memoryScopes: ["user.public", "project.shared"],
    skillScopes: ["user.global"],
    toolPermissions: ["read"],
    workspacePath: "/project",
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  const conversation = db.upsertConversation({
    id: "conversation-1",
    agentId: agent.id,
    title: "Build",
    workspacePath: agent.workspacePath,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });
  return { provider, agent, conversation };
}

function seedRun(db: EntraDatabase) {
  const { provider, agent, conversation } = seedConversation(db);
  const task = db.upsertTask({
    id: "task-1",
    conversationId: conversation.id,
    agentId: agent.id,
    title: "Build a feature",
    description: "Persist runs",
    status: "RUNNING",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
  });
  const session = db.upsertAgentSession({
    id: "session-1",
    agentId: agent.id,
    providerId: provider.id,
    externalSessionId: "thread-1",
    isolatedHomeDir: provider.isolatedHomeDir,
    supportsResume: true,
    compactionEpoch: 0,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  const run = db.upsertTaskRun({
    id: "run-1",
    taskId: task.id,
    conversationId: conversation.id,
    agentId: agent.id,
    providerId: provider.id,
    attempt: 1,
    status: "RUNNING",
    sessionId: session.id,
    startedAt: now,
  });
  return { provider, agent, conversation, task, session, run };
}

describe("EntraDatabase", () => {
  let directory: string;
  let filename: string;
  let db: EntraDatabase;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "entra-storage-"));
    filename = join(directory, "database", "entra.db");
    db = new EntraDatabase(filename);
  });

  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("freezes implicit workspace runtimes on upgrade and initializes missing models only once", () => {
    const { agent, conversation } = seedConversation(db);
    const runtime = { providerId: agent.providerId, modelName: "orch", reasoningEffort: "high" as const };
    const old = db.upsertConversation({ ...conversation, id: "old" });
    db.upsertConversation({ ...conversation, id: "custom", runtimeOverride: { ...runtime, modelName: "custom" } });
    db.upsertAgent({ ...agent, id: "empty" });
    db.sqlite.exec("ALTER TABLE agents DROP COLUMN workspace_runtime");
    db.sqlite.exec("UPDATE agents SET model_name='orch', reasoning_effort='high' WHERE id='agent-1'; PRAGMA user_version=38");
    db.close();
    db = new EntraDatabase(filename);
    expect(db.getAgent(agent.id)?.workspaceRuntime).toEqual(runtime);
    expect(db.getConversation(old.id)?.runtimeOverride).toEqual(runtime);
    expect(db.getConversation("custom")?.runtimeOverride?.modelName).toBe("custom");
    expect(db.getConversation(conversation.id)?.runtimeOverride ?? null).toBeNull();
    expect(db.getAgent("empty")?.workspaceRuntime ?? null).toBeNull();
    db.upsertAgent({ ...agent, modelName: "new" });
    db.upsertAgent({ ...agent, id: "empty", modelName: "first" });
    db.upsertAgent({ ...agent, id: "explicit", modelName: "new", workspaceRuntime: runtime });
    db.sqlite.exec("PRAGMA user_version=38");
    db.close();
    db = new EntraDatabase(filename);
    expect(db.getAgent(agent.id)?.workspaceRuntime).toEqual(runtime);
    expect(db.getAgent("empty")?.workspaceRuntime?.modelName).toBe("first");
    expect(db.getAgent("explicit")?.workspaceRuntime).toEqual(runtime);
    expect(db.upsertConversation({ ...conversation, id: "task" }, { kind: "task" }).runtimeOverride).toEqual(runtime);
    expect(db.upsertConversation({ ...conversation, id: "implicit-side" }, { kind: "side" }).runtimeOverride).toEqual(runtime);
    expect(db.upsertConversation({ ...conversation, id: "explicit-null", runtimeOverride: null }, { kind: "side", explicitRuntime: true }).runtimeOverride ?? null).toBeNull();
  });

  it("adds peer write logs to v34 without changing local channels or replaying messages", () => {
    const { agent, conversation } = seedRun(db);
    db.saveChannel({ id: "history", title: "History", instructions: "", spaceId: db.createConversationSpace(),
      leadAgentId: agent.id, archivedAt: null, createdAt: now, updatedAt: now });
    db.addChannelMember("history",agent.id,conversation.id);
    db.appendChannelMessage({ id: "old", content: "Existing", channelId: "history",
      authorAgentId: null, createdAt: now, artifacts: [], replyToMessageId: null });
    db.sqlite.exec(dropChannelCopies + " PRAGMA user_version=34");
    db.close();
    db = new EntraDatabase(filename);
    expect(db.getChannelMessage("old")?.content).toBe("Existing");
    expect(db.sqlite.prepare("SELECT * FROM channel_copy_log").all()).toEqual([]);
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps ordered messages, references and pending member work on channel upgrade",()=>{
    const {agent,conversation,task,run}=seedRun(db);
    db.saveChannel({id:"room",spaceId:db.createConversationSpace(),title:"Group",instructions:"Existing instructions",leadAgentId:agent.id,archivedAt:null,createdAt:now,updatedAt:now});
    db.addChannelMember("room",agent.id,conversation.id);
    const base={channelId:"room",content:"Review",createdAt:now,artifacts:[]};
    db.appendChannelMessage({...base,id:"prompt",authorAgentId:null,replyToMessageId:null});
    db.appendChannelMessage({...base,id:"answer",authorAgentId:agent.id,replyToMessageId:"prompt",runId:run.id});
    db.addChannelDelivery({id:task.id,channelId:"room",promptMessageId:"prompt",rootMessageId:"prompt",depth:0});
    db.sqlite.exec(dropChannelCopies);
    db.sqlite.exec("DROP TABLE channel_wakes; DROP TABLE channel_progress; DROP INDEX channel_message_root; ALTER TABLE channel_messages DROP COLUMN audience; ALTER TABLE channels DROP COLUMN filter_open; PRAGMA user_version=31");
    db.close();
    db=new EntraDatabase(filename);
    expect(db.getChannel("room")).toMatchObject({memberIds:[agent.id],instructions:"Existing instructions",filterOpen:false});
    expect(db.getChannelMessage("answer")).toMatchObject({seq:2,replyToMessageId:"prompt",runId:run.id});
    expect(db.countOpenChannelTurns("room")).toBe(1);
    expect(db.sqlite.prepare("SELECT * FROM channel_wakes").all()).toEqual([]);
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("adds channel discussion settings and review wake tables while preserving existing channels", () => {
    const { agent } = seedRun(db);
    db.saveChannel({
      id: "legacy-room",
      spaceId: db.createConversationSpace(),
      title: "Legacy",
      instructions: "Keep instructions",
      leadAgentId: agent.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    db.sqlite.exec(`
      ALTER TABLE channels DROP COLUMN discussion_limit;
      ALTER TABLE channels DROP COLUMN discussion_mode;
      ALTER TABLE channel_deliveries DROP COLUMN review_revision;
      ALTER TABLE channel_deliveries DROP COLUMN review_task_id;
      ALTER TABLE channel_deliveries DROP COLUMN review_notice_id;
      DROP TABLE channel_rounds;
      DROP TABLE channel_review_wakes;
    `);
    db.close();
    db = new EntraDatabase(filename);
    const restored = db.getChannel("legacy-room")!;
    expect(restored).toMatchObject({
      title: "Legacy",
      instructions: "Keep instructions",
      discussionMode: null,
      discussionLimit: null,
    });
    const configured = db.saveChannel({
      ...restored,
      discussionMode: "continuous",
      discussionLimit: 25,
    });
    expect(configured).toMatchObject({ discussionMode: "continuous", discussionLimit: 25 });
    const renamed = db.saveChannel({
      id: configured.id,
      spaceId: configured.spaceId,
      title: "Renamed",
      instructions: configured.instructions,
      leadAgentId: configured.leadAgentId,
      archivedAt: null,
      createdAt: configured.createdAt,
      updatedAt: later,
    });
    expect(renamed).toMatchObject({ title: "Renamed", discussionMode: "continuous", discussionLimit: 25 });
    const tables = db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(["channel_review_wakes", "channel_rounds"]));
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const unifiedDir = mkdtempSync(join(tmpdir(), "entra-storage-unified-"));
    const unifiedPath = join(unifiedDir, "entra.sqlite");
    const unified = new EntraDatabase(unifiedPath, { files: new LocalFileStore(unifiedDir) });
    try {
      const channelCols = unified.sqlite.prepare("SELECT name FROM pragma_table_info('channels')").all().map((r) => r.name);
      const deliveryCols = unified.sqlite.prepare("SELECT name FROM pragma_table_info('channel_deliveries')").all().map((r) => r.name);
      expect(channelCols).toEqual(expect.arrayContaining(["discussion_mode", "discussion_limit"]));
      expect(deliveryCols).toEqual(expect.arrayContaining(["review_notice_id", "review_task_id", "review_revision"]));
      const unifiedTables = unified.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name);
      expect(unifiedTables).toEqual(expect.arrayContaining(["channel_review_wakes", "channel_rounds"]));
      expect(unified.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      unified.close();
      rmSync(unifiedDir, { recursive: true, force: true });
    }
  });

  it("moves legacy tool steps onto each reply without changing message references", () => {
    const { run } = seedRun(db);
    const steps = [now, later].map((startedAt, i) => ({
      id: String(i), kind: "tool" as const, label: "Check", status: "completed" as const, startedAt, durationMs: 10,
    }));
    const base = { conversationId: run.conversationId, runId: run.id, role: "assistant" as const };
    db.upsertMessage({ ...base, id: "first", content: "Checking", createdAt: now });
    db.upsertMessage({ ...base, id: "last", content: "Done", createdAt: later, traceSteps: steps, replyToMessageId: "first" });
    db.upsertTaskRun({ ...run, status: "COMPLETED", finishedAt: later, traceSteps: steps });
    db.sqlite.exec(dropChannelCopies);
    db.sqlite.exec("DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts; ALTER TABLE assistant_messages DROP COLUMN prompt_message_id; PRAGMA user_version = 26");
    db.close();
    db = new EntraDatabase(filename);
    const completed = db.getTaskRun(run.id)!;
    expect(completed.traceSteps).toEqual([]);
    expect(db.runSteps(completed)).toEqual(steps);
    expect(db.listRunReplies(run.id)).toMatchObject([
      { id: "first", traceSteps: [steps[0]] }, { id: "last", traceSteps: [steps[1]], replyToMessageId: "first" },
    ]);
  });

  it("indexes existing reply streams on reopen and only splits matching multi-item text", () => {
    const { task, run, conversation } = seedRun(db);
    db.sqlite.exec("DROP INDEX task_events_reply_items; DROP INDEX task_events_reply_positions");
    const link = { taskId: task.id, runId: run.id, conversationId: conversation.id, createdAt: now };
    const save = (id: string, content: string) => db.upsertMessage({
      id, runId: run.id, conversationId: conversation.id, role: "assistant", content, createdAt: now,
    });
    save("joined", "ABCD");
    save("separate", "B");
    for (const [itemId, delta] of [[undefined, "A"], ["z", "B"], ["a", "C"], [undefined, "D"]]) {
      db.appendEvent({ ...link, id: randomUUID(), type: "message_delta", payload: { itemId, delta } });
    }
    const position = { afterMessageSeq: 1, createdAt: now };
    db.appendEvent({ ...link, id: randomUUID(), type: "run_finished", payload: { message: { id: "joined" }, replyPosition: position } });
    db.close();
    db = new EntraDatabase(filename);
    expect(db.listReplyPositions(conversation.id)).toEqual({ joined: position });
    expect(db.listReplyParts(conversation.id)).toEqual({ joined: ["AD", "B", "C"] });
    expect(db.listReplyParts(conversation.id, "separate")).toEqual({});
    save("joined", "Edited");
    expect(db.listReplyParts(conversation.id)).toEqual({});
    // Identical text from a single item is already one bubble.
    db.sqlite.exec("UPDATE task_events SET payload = json_remove(payload, '$.itemId') WHERE type = 'message_delta'");
    save("joined", "ABCD");
    expect(db.listReplyParts(conversation.id, "joined")).toEqual({});
    expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("aggregates runSteps across assistant replies and steered user messages in timeline order", () => {
    const { run } = seedRun(db);
    const t1 = "2026-12-24T12:00:01.000Z";
    const t2 = "2026-12-24T12:00:02.000Z";
    const t3 = "2026-12-24T12:00:03.000Z";
    const makeStep = (id: string, startedAt: string) => ({
      id, kind: "tool" as const, label: id, status: "completed" as const, startedAt, durationMs: 10,
    });
    const [s1, s2, s3] = [makeStep("s1", t1), makeStep("s2", t2), makeStep("s3", t3)];
    // Initial user prompt (seq 1).
    db.upsertMessage({ id: "u1", conversationId: run.conversationId, runId: run.id, role: "user", content: "Start", createdAt: now });
    // Steered user message persisted mid-run (seq 2), owns s2 before the steer.
    db.upsertMessage({ id: "u2", conversationId: run.conversationId, runId: run.id, role: "user", content: "Follow up", createdAt: t2, traceSteps: [s2] });
    // Earlier progress reply persisted at finish() with higher seq (seq 3), anchored after seq 1.
    db.upsertMessage({ id: "p1", conversationId: run.conversationId, runId: run.id, role: "assistant", content: "Progress 1", createdAt: t1, traceSteps: [s1] });
    // Final assistant reply (seq 4), owns s3.
    db.upsertMessage({ id: "p2", conversationId: run.conversationId, runId: run.id, role: "assistant", content: "Done", createdAt: t3, traceSteps: [s3] });
    db.appendEvent({
      id: randomUUID(), taskId: run.taskId, runId: run.id, conversationId: run.conversationId,
      type: "message_added", createdAt: t3,
      payload: { message: { id: "p1" }, replyPosition: { afterMessageSeq: 1, createdAt: t1 } },
    });
    const completed = db.upsertTaskRun({ ...run, status: "COMPLETED", finishedAt: t3, traceSteps: [] });
    expect(db.runSteps(completed).map(step => step.id)).toEqual(["s1", "s2", "s3"]);
    expect(db.listReplyPositions(run.conversationId, run.id)).toEqual({ p1: { afterMessageSeq: 1, createdAt: t1 } });
  });

  it("migrates all tables and enables WAL, foreign keys, and the busy timeout", () => {
    const tables = db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    expect(tables.map(({ name }) => name)).toEqual(expect.arrayContaining([
      "bot_watches","bot_reply_attempts","bot_receipts",
      "devices", "providers", "agents", "conversations", "messages", "tasks", "task_runs", "agent_sessions",
      "task_events", "memories", "memory_sources", "memories_fts", "outcomes", "routines", "skills",
      "skill_versions", "skill_usage_events", "approvals", "pairing_sessions", "external_actions", "agent_provider_selections", "workspace_agent_creations",
    ]));
    expect(db.sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: migrations.at(-1)?.version });
    expect(db.sqlite.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.sqlite.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const tableColumns = db.sqlite.prepare("SELECT name FROM pragma_table_info(?)");
    for (const table of Object.values(schema)) {
      expect(tableColumns.all(getTableName(table)).map(({ name }) => name)).toEqual(
        Object.values(getTableColumns(table)).map(({ name }) => name),
      );
    }

    const { provider, agent } = seedConversation(db);
    expect(() => db.deleteProvider(provider.id)).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => db.upsertAgent({ ...agent, id: "bad", providerId: "missing" })).toThrow(/FOREIGN KEY constraint failed/);

    const reopened = new EntraDatabase(filename);
    try {
      expect(reopened.listProviders()).toEqual([provider]);
      expect(reopened.sqlite.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    } finally {
      reopened.close();
    }
  });

  it("rechecks cache coverage and the latest snapshot on every usage read", () => {
    const { conversation, run } = seedRun(db);
    const id = conversation.id;
    const update = db.sqlite.prepare("UPDATE task_runs SET trace_metrics=? WHERE id=?");
    for (const [inputTokens, cachedInputTokens, unavailable] of [
      [0, null, false], [10, null, true], [10, -1, true], [10, 11, true], [10, 10, false], [10, 0, false],
    ] as const) {
      update.run(JSON.stringify({ inputTokens, cachedInputTokens, contextUsed: 12 }), run.id);
      const expected = { inputTokens, cachedInputTokens, cacheHitUnavailable: unavailable, contextUsed: 12, contextWindow: null };
      expect(db.conversationUsage(id)).toMatchObject(expected);
      expect(db.conversationUsages([id, id])[id]).toMatchObject(expected);
    }
    update.run(null, run.id);
    expect(db.conversationUsage(id)).not.toHaveProperty("contextUsed");
  });

  it("keeps normalized ACP snapshots through checkpoints without rewriting ambiguous history", () => {
    const { conversation, run } = seedRun(db);
    const metrics = { inputTokens: 90482578, cachedInputTokens: 75314780, outputTokens: 613999,
      ttftMs: 12, durationMs: 50, outputTokensPerSec: 3, cacheHitRate: 75314780 / 90482578 };
    db.upsertTaskRun({ ...run, status: "FAILED", traceMetrics: null });
    const first = { ...run, id: "one", attempt: 2, traceMetrics: metrics };
    db.upsertTaskRun(first);
    db.upsertTaskRun(first);
    expect(db.conversationUsage(conversation.id).contextWindow).toBeNull();
    const second = { ...run, id: "two", attempt: 3, traceMetrics: { ...metrics,
      inputTokens: 805537, cachedInputTokens: 654175, outputTokens: 12883, cacheHitRate: 654175 / 805537,
      contextUsed: 157705, contextWindow: 1048576 } };
    db.upsertTaskRun(second);
    db.sqlite.exec("PRAGMA wal_checkpoint(FULL)");
    db.close();
    db = new EntraDatabase(filename);
    expect(db.conversationUsage(conversation.id)).toMatchObject({ inputTokens: 91288115,
      cachedInputTokens: 75968955, outputTokens: 626882, cacheHitUnavailable: false,
      contextUsed: 157705, contextWindow: 1048576 });
    expect(db.conversationUsage("another").inputTokens).toBeNull();
    db.upsertTaskRun({ ...run, id: "old", attempt: 4, traceMetrics: { ...metrics,
      inputTokens: 15167798, cacheHitUnavailable: true, cacheHitRate: 0 } });
    expect(db.conversationUsage(conversation.id)).toMatchObject({ cacheHitUnavailable: true, contextWindow: null });
    expect(db.getTaskRun("old")?.traceMetrics?.inputTokens).toBe(15167798);

    const secondConversation = db.upsertConversation({ ...conversation, id: "conv-2" });
    const emptyConversation = db.upsertConversation({ ...conversation, id: "conv-empty" });
    const task2 = db.upsertTask({ ...db.getTask(run.taskId)!, id: "task-2", conversationId: secondConversation.id });
    db.upsertTaskRun({ ...run, id: "run-2", taskId: task2.id, conversationId: secondConversation.id, attempt: 1,
      traceMetrics: { ...metrics, inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, contextUsed: 400, contextWindow: 8000 } });
    expect(db.conversationUsages([])).toEqual({});
    const batch = db.conversationUsages([conversation.id, secondConversation.id, emptyConversation.id, conversation.id]);
    expect(Object.keys(batch)).toEqual([conversation.id, secondConversation.id, emptyConversation.id]);
    expect(batch[conversation.id]).toEqual(db.conversationUsage(conversation.id));
    expect(batch[secondConversation.id]).toEqual(db.conversationUsage(secondConversation.id));
    expect(batch[emptyConversation.id]).toEqual({ inputTokens: null, outputTokens: null, cachedInputTokens: null, cacheHitUnavailable: false });

    const cache = new PeerChatCache(db.sqlite);
    cache.write("ws-1", "host-a", "usage", "admin:conv-1", { usage: batch[conversation.id], fetchedAt: 1 });
    cache.write("ws-1", "host-a", "usage", "device:dev-1:conv-1", { usage: batch[secondConversation.id], fetchedAt: 2 });
    cache.write("ws-1", "host-a", "usage", "device:dev-10:conv-1", { usage: batch[emptyConversation.id], fetchedAt: 3 });
    cache.write("ws-1", "host-b", "usage", "admin:conv-1", { usage: batch[secondConversation.id], fetchedAt: 4 });
    cache.clearScope("usage", "device:dev-1");
    expect(cache.read("ws-1", "host-a", "usage", "device:dev-1:conv-1")).toBeUndefined();
    expect(cache.read("ws-1", "host-a", "usage", "device:dev-10:conv-1")).toBeDefined();
    expect(cache.read("ws-1", "host-a", "usage", "admin:conv-1")).toBeDefined();
    cache.delete("ws-1", "host-a", "usage", "admin:conv-1");
    expect(cache.read("ws-1", "host-a", "usage", "admin:conv-1")).toBeUndefined();
    expect(cache.read("ws-1", "host-b", "usage", "admin:conv-1")).toBeDefined();
    cache.clear("host-b");
    expect(cache.read("ws-1", "host-b", "usage", "admin:conv-1")).toBeUndefined();
    cache.clear();
    expect(cache.read("ws-1", "host-a", "usage", "device:dev-10:conv-1")).toBeUndefined();
  });

  it("aggregates dated metered replies once and preserves the original runner or unknown attribution", () => {
    const { provider, agent, conversation, run } = seedRun(db);
    db.upsertAgent({ ...agent, providerId: db.upsertProvider({ ...provider, id: "later-runner" }).id });
    const traceMetrics = { inputTokens: 100, cachedInputTokens: 25, outputTokens: 30,
      ttftMs: 12, durationMs: 50, outputTokensPerSec: 3, cacheHitRate: 0.25 };
    db.upsertTaskRun({ ...run, traceMetrics });
    const message = { conversationId: conversation.id, runId: run.id, role: "assistant" as const,
      content: "Private message text", createdAt: now, traceMetrics };
    db.upsertMessage({ ...message, id: "first" });
    db.upsertMessage({ ...message, id: "second" });
    db.upsertMessage({ ...message, id: "legacy", runId: null });
    db.upsertMessage({ ...message, id: "no-metrics", traceMetrics: null });
    db.upsertMessage({ ...message, id: "user", role: "user" });
    db.upsertMessage({ ...message, id: "outside", createdAt: "2026-12-02T00:00:00.000Z" });
    const ids = {
      day: "2026-12-01",
      conversationId: conversation.id,
      agentId: agent.id,
      conversationTitle: conversation.title,
      conversationKind: "main" as const,
      agentName: agent.name,
    };
    expect(db.listDailyTokenUsage("2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z")).toEqual([
      { ...ids, providerId: null, replies: 1, inputTokens: 100, cachedInputTokens: 25, outputTokens: 30 },
      { ...ids, providerId: provider.id, replies: 2, inputTokens: 200, cachedInputTokens: 50, outputTokens: 60 },
    ]);
    db.upsertMessage({ ...message, id: "idle", traceMetrics: { ...traceMetrics,
      inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cacheHitUnavailable: true } });
    expect(db.listDailyTokenUsage("2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z")[1].cacheHitUnavailable).toBeFalsy();
    db.upsertMessage({ ...message, id: "exclusive", traceMetrics: { ...traceMetrics, inputTokens: 10, cachedInputTokens: 11 } });
    db.upsertMessage({ ...message, id: "legacy", runId: null, traceMetrics: { ...traceMetrics, cacheHitUnavailable: true } });
    expect(db.listDailyTokenUsage("2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z")).toMatchObject([
      { cacheHitUnavailable: true }, { inputTokens: 210, cachedInputTokens: 61, cacheHitUnavailable: true },
    ]);
  });

  it("redacts hidden threads and runs while preserving visible archived workspace attribution and totals", () => {
    const { provider, agent, conversation: main, task: mainTask, run: mainRun } = seedRun(db);
    const otherProvider = db.upsertProvider({ ...provider, id: "other-runner", name: "Other runner" });
    const traceMetrics = {
      inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50,
      ttftMs: 10, durationMs: 40, outputTokensPerSec: 5, cacheHitRate: 0.8,
    };
    const makeSide = (id: string, title: string, runId: string, runProviderId: string, metrics: typeof traceMetrics) => {
      const side = db.upsertConversation(
        { id, agentId: agent.id, title, workspacePath: agent.workspacePath, compactionEpoch: 0, createdAt: now, updatedAt: now },
        { kind: "side", parentThreadId: main.id, workspaceOrigin: "bot" },
      );
      const task = db.upsertTask({
        id: `task-${id}`, conversationId: side.id, agentId: agent.id, title, description: title,
        status: "COMPLETED", attemptCount: 1, createdAt: now, updatedAt: later,
      });
      db.upsertTaskRun({
        id: runId, taskId: task.id, conversationId: side.id, agentId: agent.id,
        providerId: runProviderId, attempt: 1, status: "COMPLETED", traceMetrics: metrics,
        traceSteps: [], artifacts: [], startedAt: now, finishedAt: later,
      });
      db.upsertMessage({
        id: `msg-${runId}`, conversationId: side.id, runId, role: "assistant",
        content: title, createdAt: now, traceMetrics: metrics,
      });
      return side;
    };
    const visibleSide = makeSide("visible-side", "Visible Release Check", "run-visible-side", provider.id, {
      ...traceMetrics, inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 100,
    });
    const secretSideA = makeSide("secret-side-a", "Secret Peer Task A", "run-secret-a", provider.id, {
      ...traceMetrics, inputTokens: 5000, cachedInputTokens: 4500, outputTokens: 200,
    });
    const secretSideB = makeSide("secret-side-b", "Secret Peer Task B", "run-secret-b", provider.id, {
      ...traceMetrics, inputTokens: 100, cachedInputTokens: 120, outputTokens: 20,
    });
    const secretSideOther = makeSide("secret-side-other", "Secret Peer Other Runner", "run-secret-other", otherProvider.id, {
      ...traceMetrics, inputTokens: 300, cachedInputTokens: 200, outputTokens: 30,
    });
    // Mix a visible reply and a private run inside the public main thread.
    db.upsertMessage({
      id: "main-public-msg", conversationId: main.id, runId: mainRun.id, role: "assistant",
      content: "Public main reply", createdAt: now, traceMetrics: {
        ...traceMetrics, inputTokens: 400, cachedInputTokens: 100, outputTokens: 40,
      },
    });
    const privateMainRun = db.upsertTaskRun({
      id: "run-main-private", taskId: mainTask.id, conversationId: main.id, agentId: agent.id,
      providerId: provider.id, attempt: 2, status: "COMPLETED", traceMetrics,
      traceSteps: [], artifacts: [], startedAt: now, finishedAt: later,
    });
    db.upsertMessage({
      id: "main-private-msg", conversationId: main.id, runId: privateMainRun.id, role: "assistant",
      content: "Private intake in main", createdAt: now, traceMetrics: {
        ...traceMetrics, inputTokens: 600, cachedInputTokens: 500, outputTokens: 10,
      },
    });

    const sum = (rows: ReturnType<EntraDatabase["listDailyTokenUsage"]>) => rows.reduce((acc, row) => ({
      inputTokens: acc.inputTokens + row.inputTokens,
      cachedInputTokens: acc.cachedInputTokens + row.cachedInputTokens,
      outputTokens: acc.outputTokens + row.outputTokens,
      replies: acc.replies + row.replies,
    }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, replies: 0 });
    const hidden = [secretSideA.id, "run-secret-b", privateMainRun.id, secretSideOther.id];
    const from = "2026-12-01T00:00:00.000Z";
    const until = "2026-12-02T00:00:00.000Z";
    const raw = db.listDailyTokenUsage(from, until);
    const beforeArchive = db.listDailyTokenUsage(from, until, hidden);
    db.archiveThread(visibleSide.id, later);
    db.archiveThread(secretSideA.id, later);
    const afterArchive = db.listDailyTokenUsage(from, until, hidden);

    expect(afterArchive).toEqual(beforeArchive);
    expect(sum(beforeArchive)).toEqual(sum(raw));
    expect(beforeArchive).toEqual([
      {
        day: "2026-12-01", conversationId: main.id, agentId: agent.id, providerId: provider.id,
        conversationTitle: main.title, conversationKind: "main", agentName: agent.name,
        replies: 1, inputTokens: 400, cachedInputTokens: 100, outputTokens: 40,
      },
      {
        day: "2026-12-01", conversationId: visibleSide.id, agentId: agent.id, providerId: provider.id,
        conversationTitle: "Visible Release Check", conversationKind: "side", agentName: agent.name,
        replies: 1, inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 100,
      },
      {
        day: "2026-12-01", conversationId: restrictedUsageId, agentId: restrictedUsageId, providerId: otherProvider.id,
        restricted: true, replies: 1, inputTokens: 300, cachedInputTokens: 200, outputTokens: 30,
      },
      {
        day: "2026-12-01", conversationId: restrictedUsageId, agentId: restrictedUsageId, providerId: provider.id,
        restricted: true, cacheHitUnavailable: true, replies: 3, inputTokens: 5700, cachedInputTokens: 5120, outputTokens: 230,
      },
    ]);
  });

  it("indexes pre-existing workspace input notices on upgrade without changing messages", () => {
    const { agent, conversation, task } = seedRun(db);
    db.sqlite.exec(dropChannelCopies);
    db.sqlite.exec("DROP TABLE task_plans; DROP INDEX messages_workspace_input_idx; DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts; ALTER TABLE assistant_messages DROP COLUMN prompt_message_id; PRAGMA user_version = 24;");
    db.upsertMessage({
      id: "input", conversationId: conversation.id, role: "system", content: "Which package?", createdAt: now,
      assistantInteraction: { requestId: "request", kind: "reply", peerAgentId: agent.id, peerName: agent.name,
        taskId: task.id, taskNeedsUserInput: true },
    });
    db.close();
    db = new EntraDatabase(filename);
    expect(db.workspaceInputTasks().map(item => item.id)).toEqual([task.id]);
    expect(db.getMessage("input")?.content).toBe("Which package?");
    expect(db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE name = 'messages_workspace_input_idx'").get()).toBeDefined();
  });

  it("upgrades a version 1 database and indexes memories already on disk", () => {
    const legacyPath = join(directory, "legacy.db");
    const legacy = new DatabaseSync(legacyPath);
    try {
      const [initialMigration] = migrations;
      legacy.exec(initialMigration.sql);
      legacy.exec(`PRAGMA user_version = ${initialMigration.version}`);
      legacy.prepare(`
        INSERT INTO memories (id, scope, owner_id, type, title, content, edited_by, confidence, created_at, updated_at)
        VALUES ('legacy', 'user.public', 'user', 'note', 'Legacy record', 'backfill me', 'user', 1, ?, ?)
      `).run(now, now);
      legacy.prepare(`
        INSERT INTO devices (id, name, platform, last_seen_at, created_at)
        VALUES ('legacy-phone', 'Phone', 'android', ?, ?)
      `).run(now, now);
    } finally {
      legacy.close();
    }

    const upgraded = new EntraDatabase(legacyPath);
    try {
      expect(upgraded.searchMemories("backfill")).toMatchObject([{ id: "legacy", version: 1 }]);
      expect(upgraded.getDevice("legacy-phone")).toMatchObject({ revoked: false, pairingKeyHash: null, createdAt: now });
      expect(upgraded.sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: migrations.at(-1)?.version });
    } finally {
      upgraded.close();
    }
  });

  it("keeps older self-started work in the Bot's workspaces after upgrading", () => {
    const legacyPath = join(directory, "version-eighteen.db");
    const legacy = new EntraDatabase(legacyPath);
    const { agent, conversation, run } = seedRun(legacy);
    const other = legacy.upsertAgent({ ...agent, id: "other-agent", name: "Reviewer" });
    for (const [id, owner, archivedAt] of [
      ["own-open", agent, null], ["own-archive", agent, later], ["delegated", other, later],
    ] as const) {
      const workspace = legacy.upsertConversation({ ...conversation, id, agentId: owner.id, title: id }, {
        kind: "task", spaceId: legacy.getThread(conversation.id)!.spaceId, parentThreadId: conversation.id,
      });
      legacy.archiveThread(id, archivedAt);
      const task = legacy.upsertTask({
        id, conversationId: workspace.id, agentId: owner.id, title: id, description: "Check the artifacts",
        status: archivedAt ? "COMPLETED" : "QUEUED", attemptCount: 0, createdAt: now, updatedAt: later,
      });
      legacy.createAssistantMessage({ id, dedupeKey: id, senderRunId: run.id, recipientAgentId: owner.id,
        recipientWorkspacePath: owner.workspacePath, body: task.description, taskId: task.id, route: "task", createdAt: now });
      legacy.upsertMessage({ id, conversationId: workspace.id, role: "assistant", content: id, createdAt: later });
    }
    legacy.sqlite.prepare(`INSERT INTO memory_forget_markers (scope, owner_id, kind, value)
      VALUES ('agent.private', ?, 'content', 'fixture-fingerprint')`).run(agent.id);
    legacy.sqlite.exec(`
      DROP TABLE workspace_agent_creations;
      ALTER TABLE approvals DROP COLUMN interaction;
      DROP TABLE task_plans;
      ALTER TABLE conversation_threads DROP COLUMN workspace_origin;
      ALTER TABLE conversation_threads DROP COLUMN auto_archive;
      ALTER TABLE outcomes DROP COLUMN agent_id;
      ALTER TABLE tasks DROP COLUMN source;
      ALTER TABLE routines DROP COLUMN schedule;
      ALTER TABLE conversations DROP COLUMN runtime_override;
      ${dropChannelCopies}
      DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts; ALTER TABLE assistant_messages DROP COLUMN prompt_message_id;
      PRAGMA user_version = 18;
    `);
    legacy.close();

    const upgraded = new EntraDatabase(legacyPath);
    try {
      expect(upgraded.getThread("own-open")).toMatchObject({ kind: "side", archivedAt: null });
      expect(upgraded.getThread("own-archive")).toMatchObject({ kind: "side", archivedAt: later, parentThreadId: conversation.id });
      expect(upgraded.getThread("delegated")).toMatchObject({ kind: "task", archivedAt: later });
      expect(upgraded.getMessage("own-archive")).toMatchObject({ conversationId: "own-archive", content: "own-archive" });
      expect(upgraded.findAssistantMessage({ taskId: "own-open" })).toMatchObject({ senderRunId: run.id, route: "task", promptMessageId: null });
      expect(upgraded.sqlite.prepare("SELECT value FROM memory_forget_markers WHERE owner_id = ?").all(agent.id))
        .toEqual([{ value: "fixture-fingerprint" }]);
    } finally {
      upgraded.close();
    }
  });

  it("preserves task assignments and classifies old chat runs and workspaces on upgrade", () => {
    const path = join(directory, "version-twenty-one.db");
    const legacy = new EntraDatabase(path);
    const { conversation, agent, run, task } = seedRun(legacy);
    legacy.appendEvent({ id: "chat-start", taskId: task.id, runId: run.id, conversationId: conversation.id,
      type: "run_started", payload: {}, createdAt: now });
    legacy.upsertTask({ ...task, id: "queued-chat", status: "QUEUED", attemptCount: 0,
      checkpointJson: '{"type":"chat-prompt","artifacts":[]}' });
    for (const [id, workspaceActivity, archivedAt] of [
      ["bot-work", "started", later], ["user-review", "updated", null],
    ] as const) {
      legacy.upsertConversation({ ...conversation, id }, {
        kind: "side", spaceId: legacy.getThread(conversation.id)!.spaceId, parentThreadId: conversation.id,
      });
      legacy.archiveThread(id, archivedAt);
      legacy.upsertTask({
        id, conversationId: id, agentId: agent.id, title: id, description: "Review",
        status: "COMPLETED", attemptCount: 1, createdAt: now, updatedAt: later,
      });
      legacy.createAssistantMessage({ id, dedupeKey: id, senderRunId: run.id, recipientAgentId: agent.id,
        recipientWorkspacePath: agent.workspacePath, body: "Review", taskId: id, route: "task", createdAt: now });
      legacy.upsertMessage({
        id, conversationId: conversation.id, role: "system", content: "Review", createdAt: now,
        assistantInteraction: { requestId: id, kind: "sent", peerAgentId: agent.id, peerName: agent.name,
          peerConversationId: id, workspaceActivity },
      });
    }
    legacy.sqlite.exec(`
      DROP TABLE task_plans;
      ALTER TABLE conversation_threads DROP COLUMN workspace_origin;
      ALTER TABLE conversation_threads DROP COLUMN auto_archive;
      ALTER TABLE outcomes DROP COLUMN agent_id;
      ALTER TABLE tasks DROP COLUMN source;
      ALTER TABLE routines DROP COLUMN schedule;
      ALTER TABLE conversations DROP COLUMN runtime_override;
      ${dropChannelCopies}
      DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts; ALTER TABLE assistant_messages DROP COLUMN prompt_message_id;
      PRAGMA user_version = 21;
    `);
    legacy.close();

    const upgraded = new EntraDatabase(path);
    try {
      expect(upgraded.getThread("bot-work")).toMatchObject({ workspaceOrigin: "bot", autoArchive: true, archivedAt: later });
      expect(upgraded.getThread("user-review")).toMatchObject({ workspaceOrigin: null, autoArchive: false, archivedAt: null });
      expect(upgraded.getTask("bot-work")?.source).toBe("task");
      expect(upgraded.getTask("user-review")?.source).toBe("chat");
      expect(upgraded.getTask(task.id)?.source).toBe("chat");
      expect(upgraded.getTask("queued-chat")).toMatchObject({ status: "QUEUED", source: "chat" });
    } finally {
      upgraded.close();
    }
  });

  it("preserves existing conversations and distinguishes old assistant deliveries from private chats", () => {
    const legacyPath = join(directory, "version-six.db");
    const legacy = new DatabaseSync(legacyPath);
    try {
      for (const migration of migrations.filter(({ version }) => version <= 6)) legacy.exec(migration.sql);
      legacy.exec("PRAGMA user_version = 6");
      legacy.prepare(`INSERT INTO providers
        (id, name, kind, command, args, isolated_home_dir, isolation_mode, capabilities, status, updated_at)
        VALUES ('runner', 'Simulated', 'simulated', 'simulate', '[]', '/home', 'l1-home', '{}', 'ready', ?)
      `).run(now);
      legacy.prepare(`INSERT INTO agents
        (id, name, description, role, provider_id, memory_scopes, skill_scopes, tool_permissions, workspace_path, status, created_at, updated_at)
        VALUES ('agent', 'Engineer', '', '', 'runner', '[]', '[]', '[]', '/work', 'active', ?, ?)
      `).run(now, now);
      const conversation = legacy.prepare(`INSERT INTO conversations
        (id, title, agent_id, workspace_path, compaction_epoch, created_at, updated_at) VALUES (?, ?, 'agent', ?, 0, ?, ?)`);
      for (const id of ["complete", "queued", "mixed", "main"]) {
        conversation.run(id, id, "/work", id === "mixed" ? later : now, later);
      }
      conversation.run("foreign-workspace", "other", "/previous-work", now, now);
      const task = legacy.prepare(`INSERT INTO tasks
        (id, conversation_id, agent_id, title, description, status, attempt_count, created_at, updated_at)
        VALUES (?, ?, 'agent', ?, '', ?, 0, ?, ?)`);
      task.run("user-task", "main", "main", "COMPLETED", now, later);
      task.run("another-user-task", "mixed", "mixed", "COMPLETED", now, later);
      legacy.prepare(`INSERT INTO task_runs
        (id, task_id, conversation_id, agent_id, provider_id, attempt, status, started_at)
        VALUES ('run', 'user-task', 'main', 'agent', 'runner', 1, 'COMPLETED', ?)` ).run(now);
      const delivery = legacy.prepare(`INSERT INTO assistant_messages
        (id, dedupe_key, sender_run_id, recipient_agent_id, recipient_workspace_path, body, task_id, created_at)
        VALUES (?, ?, 'run', 'agent', '/work', 'Please review', ?, ?)`);
      for (const [id, status] of [["complete", "COMPLETED"], ["queued", "QUEUED"], ["mixed", "COMPLETED"]]) {
        task.run(id, id, id, status, now, later);
        delivery.run(id, id, id, now);
      }
      legacy.prepare(`INSERT INTO messages (id, conversation_id, seq, role, content, created_at)
        VALUES ('old-reply', 'complete', 1, 'assistant', 'Previously delivered', ?)` ).run(now);
      for (const migration of migrations.filter(({ version }) => version > 6 && version <= 10)) legacy.exec(migration.sql);
      legacy.exec("PRAGMA user_version = 10");
      conversation.run("nested", "nested", "/work", later, later);
      legacy.prepare(`INSERT INTO messages (id, conversation_id, seq, role, content, created_at)
        VALUES ('old-branch-point', 'mixed', 2, 'user', 'Existing draft', ?)` ).run(later);
      legacy.prepare(`INSERT INTO conversation_threads (id, kind, space_id, parent_thread_id, branch_message_id, archived_at)
        SELECT 'nested', 'side', space_id, id, 'old-branch-point', ? FROM conversation_threads WHERE id = 'mixed'
      `).run(later);
    } finally {
      legacy.close();
    }

    const upgraded = new EntraDatabase(legacyPath);
    try {
      expect(upgraded.getThread("complete")).toMatchObject({ kind: "task", archivedAt: later });
      expect(upgraded.getThread("queued")).toMatchObject({ kind: "task", archivedAt: null });
      const main = upgraded.getThread("main")!;
      expect(main).toMatchObject({ kind: "main", archivedAt: null });
      expect(upgraded.getThread("mixed")).toMatchObject({
        kind: "side", spaceId: main.spaceId, parentThreadId: main.id, archivedAt: null,
      });
      expect(upgraded.getThread("nested")).toMatchObject({
        kind: "side", spaceId: main.spaceId, parentThreadId: "mixed", branchMessageId: "old-branch-point", archivedAt: later,
      });
      expect(upgraded.defaultConversation("agent")?.id).toBe("main");
      upgraded.upsertAgent({ ...upgraded.getAgent("agent")!, workspacePath: "/previous-work" });
      expect(upgraded.defaultConversation("agent")?.id).toBe("foreign-workspace");
      expect(upgraded.getMessage("old-reply")).toMatchObject({ conversationId: "complete", content: "Previously delivered" });
      expect(upgraded.findAssistantMessage({ taskId: "queued" })).toMatchObject({ senderRunId: "run", route: "legacy" });
      expect(upgraded.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  });

  it("rolls back a failed migration and rejects a newer schema", () => {
    const brokenPath = join(directory, "broken.db");
    const broken = new DatabaseSync(brokenPath);
    try {
      broken.exec("CREATE TABLE providers (id TEXT)");
      expect(() => new EntraDatabase(brokenPath)).toThrow(/providers already exists/);
      expect(broken.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(broken.prepare("SELECT name FROM sqlite_schema WHERE name = 'devices'").get()).toBeUndefined();

      broken.exec("PRAGMA user_version = 999");
      expect(() => new EntraDatabase(brokenPath)).toThrow(/Unsupported ENTRA schema version 999/);
    } finally {
      broken.close();
    }
  });

  it("round-trips providers, agents, conversations, sessions, task runs, and structured messages", () => {
    const { provider, agent, conversation, task, session, run } = seedRun(db);
    expect(db.getProvider(provider.id)).toEqual(provider);
    expect(db.upsertProvider({ ...provider, version: "1.2.3" }).version).toBe("1.2.3");
    expect(db.listAgents(provider.id)).toEqual([agent]);
    expect(db.getAgent(agent.id)?.memoryScopes).toEqual(["user.public", "project.shared"]);
    expect(db.listConversations(agent.id)).toEqual([conversation]);
    expect(db.upsertConversation({ ...conversation, activeRunId: run.id }).activeRunId).toBe(run.id);
    expect(db.getConversation(conversation.id)?.activeRunId).toBe(run.id);
    expect(db.getAgentSession(session.id)?.supportsResume).toBe(true);
    expect(db.listAgentSessions(agent.id)).toEqual([session]);
    expect(db.getTask(task.id)).toMatchObject({ priority: "medium", maxAttempts: 3 });
    expect(db.listTasks({ agentId: agent.id, conversationId: conversation.id, status: "RUNNING" })).toEqual([task]);
    expect(db.listTasks({ status: "COMPLETED" })).toEqual([]);
    expect(db.getTaskRun(run.id)).toEqual(run);
    expect(run).toMatchObject({ traceSteps: [], artifacts: [] });
    expect(db.listTaskRuns(task.id)).toEqual([run]);
    expect(() => db.upsertTaskRun({ ...run, id: "duplicate-attempt" })).toThrow(/UNIQUE constraint failed/);

    const first = db.upsertMessage({
      id: "z-first",
      conversationId: conversation.id,
      role: "user",
      content: "Run the build",
      createdAt: now,
    });
    const second = db.upsertMessage({
      id: "a-second",
      conversationId: conversation.id,
      runId: run.id,
      role: "assistant",
      content: "Built it",
      a2uiSurfaces: [{
        surfaceId: "surface-1",
        version: "0.9.1",
        rootId: "summary",
        components: [{ id: "summary", type: "Text", props: { text: "Success" } }],
        submitted: false,
      }],
      traceSteps: [{ id: "step-1", kind: "tool", label: "Build", status: "completed", startedAt: now, durationMs: 42 }],
      createdAt: now,
    });
    expect(first).toMatchObject({ traceSteps: [], artifacts: [], a2uiSurfaces: [] });
    expect(db.getMessage(second.id)).toEqual(second);
    const edited = db.upsertMessage({ ...first, content: "Build the feature" });
    expect(edited.seq).toBe(first.seq);
    expect(second.seq).toBeGreaterThan(edited.seq);
    expect(db.listMessages(conversation.id)).toEqual([edited, second]);
    expect(db.deleteMessage(first.id)).toBe(true);
    expect(db.deleteMessage(first.id)).toBe(false);
    expect(db.deleteAgentSession(session.id)).toBe(true);
    expect(db.getTaskRun(run.id)?.sessionId).toBeNull();
    expect(db.deleteTaskRun(run.id)).toBe(true);
    expect(db.getConversation(conversation.id)?.activeRunId).toBeNull();
    expect(db.getMessage(second.id)?.runId).toBeNull();
  });

  it("allocates globally increasing event sequences and replays strictly after the cursor", () => {
    const { task, conversation, run } = seedRun(db);
    const started = db.appendEvent({
      id: "start", taskId: task.id, runId: run.id, conversationId: conversation.id,
      type: "run_started", payload: { attempt: 1 }, createdAt: later,
    });
    const another = new EntraDatabase(filename);
    try {
      const unrelated = another.appendEvent({
        id: "unrelated", type: "task_updated", payload: {}, createdAt: now,
      });
      const removed = db.appendEvent({
        id: "removed", type: "human_interrupt", payload: {}, createdAt: now,
      });
      db.sqlite.prepare("DELETE FROM task_events WHERE seq = ?").run(removed.seq);
      const finished = another.appendEvent({
        id: "finish", taskId: task.id, runId: run.id, conversationId: conversation.id,
        type: "run_finished", payload: { nested: ["ok", { success: true }] }, createdAt: now,
      });

      expect(started.seq).toBeGreaterThan(0);
      expect(unrelated.seq).toBeGreaterThan(started.seq);
      expect(removed.seq).toBeGreaterThan(unrelated.seq);
      expect(finished.seq).toBeGreaterThan(removed.seq);
      expect(db.listEventsSince(0)).toEqual([started, unrelated, finished]);
      expect(db.listEventsSince(started.seq)).toEqual([unrelated, finished]);
      expect(db.listEventsSince(started.seq, { limit: 1 })).toEqual([unrelated]);
      expect(db.listEventsSince(started.seq, { conversationId: conversation.id })).toEqual([finished]);
      expect(db.listEventsSince(started.seq, { taskId: task.id, runId: run.id })).toEqual([finished]);
      expect(db.listEventsSince(finished.seq)).toEqual([]);
      expect(db.getEvent("finish")).toEqual(finished);
    } finally {
      another.close();
    }
  });

  it("deduplicates approval requests and preserves the first resolution across connections", () => {
    const { task, conversation, run } = seedRun(db);
    const pending = db.createApproval({
      id: "approval-1",
      taskId: task.id,
      runId: run.id,
      conversationId: conversation.id,
      toolName: "write",
      summary: "Apply code changes",
      commandOrArgs: "apply build changes",
      riskLevel: "medium",
      idempotencyKey: "write-request-1",
      createdAt: now,
    });
    expect(pending.status).toBe("pending");
    const another = new EntraDatabase(filename);
    try {
      expect(another.createApproval({ ...pending, id: "retry", summary: "duplicate" })).toEqual(pending);
      const resolved = db.resolveApproval(pending.id, "approved", "looks good", now);
      expect(resolved).toMatchObject({ status: "approved", resolutionNote: "looks good", resolvedAt: now });
      expect(another.resolveApproval(pending.id, "rejected", "different retry", later)).toEqual(resolved);
      expect(another.listApprovals(run.id)).toEqual([resolved]);
      expect(another.getApprovalByIdempotencyKey(pending.idempotencyKey)).toEqual(resolved);
      expect(another.resolveApproval("missing", "rejected")).toBeUndefined();
    } finally {
      another.close();
    }
  });

  it("looks up and revokes devices, and consumes pairing sessions only once before expiry", () => {
    const device = db.upsertDevice({
      id: "device-1", name: "Laptop", platform: "macos", tokenHash: "token-digest",
      revoked: false, lastSeenAt: now, createdAt: now,
    });
    expect(db.getDeviceByTokenHash("token-digest")).toEqual(device);
    expect(db.listDevices()).toEqual([device]);
    expect(db.revokeDevice(device.id)).toMatchObject({ revoked: true });
    expect(db.getDevice(device.id)?.revoked).toBe(true);

    const valid = db.createPairingSession({
      id: "pair-1", pairCodeHash: "code-digest", createdAt: now, expiresAt: later,
    });
    db.createPairingSession({ id: "pair-2", pairCodeHash: "expired-digest", createdAt: now, expiresAt: now });
    expect(db.getPairingSessionByCodeHash(valid.pairCodeHash)).toEqual(valid);
    expect(db.consumePairingSession("expired-digest", device.id, now)).toBeUndefined();
    expect(db.consumePairingSession(valid.pairCodeHash, device.id, now)).toMatchObject({ deviceId: device.id, consumedAt: now });
    expect(db.consumePairingSession(valid.pairCodeHash, device.id, now)).toBeUndefined();
    expect(db.deleteDevice(device.id)).toBe(true);
    expect(db.getPairingSession(valid.id)).toMatchObject({ deviceId: null, consumedAt: now });
  });

  it("keeps the memory full-text index and sources synchronized through create, edit, and delete", () => {
    const { conversation } = seedConversation(db);
    const message = db.upsertMessage({
      id: "message-1", conversationId: conversation.id, role: "user", content: "Enable WAL", createdAt: now,
    });
    const source = {
      id: "source-1", memoryId: initialMemory.id, messageId: message.id,
      transcriptId: "transcript-1", quote: "Enable WAL", recordedAt: now,
    };
    const memory = db.createMemory({ ...initialMemory, sources: [source] });
    db.createMemory({ ...initialMemory, id: "other", scope: "agent.private", ownerId: "agent-2" });

    expect(memory.version).toBe(1);
    expect(db.getMemory(memory.id)).toEqual(memory);
    expect(db.searchMemories("sqlite wal", { scope: "project.shared", ownerId: "project-1" })).toEqual([memory]);
    expect(db.searchMemories("SQLITE")).toHaveLength(2);
    expect(db.searchMemories("readers", { ownerId: "missing" })).toEqual([]);
    expect(db.searchMemories("sqlite: wal")).toHaveLength(2);
    expect(db.searchMemories('"::*')).toEqual([]);
    expect(db.listMemories({ scope: "project.shared", type: "note" })).toEqual([memory]);

    const edited = db.updateMemory(memory.id, memory.version, {
      editedBy: "user", title: "SQLite search", content: "FTS5 supports full text.", updatedAt: later,
    });
    expect(edited).toMatchObject({ version: 2, editedBy: "user", sources: [source] });
    expect(db.searchMemories("engineering", { ownerId: memory.ownerId })).toEqual([]);
    expect(db.searchMemories("fts5")).toEqual([edited]);

    db.deleteMemory(memory.id, edited.version);
    expect(db.getMemory(memory.id)).toBeUndefined();
    expect(db.listMemorySources(memory.id)).toEqual([]);
    expect(db.searchMemories("fts5")).toEqual([]);
  });

  it("rejects a stale memory version across connections and rolls back a failed evidence update", () => {
    const memory = db.createMemory(initialMemory);
    const another = new EntraDatabase(filename);
    try {
      const readByDream = another.getMemory(memory.id)!;
      const edited = db.updateMemory(memory.id, memory.version, { editedBy: "user", content: "Manual correction" });
      expect(() => another.updateMemory(readByDream.id, readByDream.version, {
        editedBy: "dream", content: "Agent overwrite", sources: [],
      })).toThrow(MemoryVersionConflictError);
      expect(() => another.deleteMemory(readByDream.id, readByDream.version))
        .toThrow(/version 2 \(expected 1\)/);
      expect(() => db.updateMemory(memory.id, edited.version, {
        editedBy: "agent",
        content: "Failed evidence update",
        sources: [{ id: "invalid", memoryId: "other", transcriptId: "transcript", quote: "invalid", recordedAt: now }],
      })).toThrow(/belongs to a different memory/);
      expect(another.getMemory(memory.id)).toEqual(edited);
      expect(another.searchMemories("overwrite")).toEqual([]);
      expect(another.searchMemories("evidence")).toEqual([]);
      expect(another.searchMemories("correction")).toEqual([edited]);
    } finally {
      another.close();
    }
  });

  it("stores outcomes, scheduled routines, skill history, usage metrics, and external actions", () => {
    const { agent, task, run } = seedRun(db);
    const outcome = db.upsertOutcome({
      id: "outcome-1", ownerId: "user", title: "Deliver", aim: "Ship", status: "active",
      needs: ["Tests"], results: [], routineIds: ["routine-1"], taskIds: [task.id], updatedAt: now,
    });
    const routine = db.upsertRoutine({
      id: "routine-1", agentId: agent.id, outcomeId: outcome.id, title: "Check progress",
      prompt: "Summarize work", intervalMinutes: 5, enabled: true, nextRunAt: later, createdAt: now,
    });
    db.upsertRoutine({ ...routine, id: "disabled", enabled: false, nextRunAt: now });
    expect(db.listOutcomes("user")).toEqual([outcome]);
    expect(db.getOutcome(outcome.id)?.taskIds).toEqual([task.id]);
    expect(db.getRoutine(routine.id)).toEqual(routine);
    expect(db.listDueRoutines(now)).toEqual([]);
    expect(db.listDueRoutines(later)).toEqual([routine]);

    const skill = db.upsertSkill({
      id: "skill-1", slug: "build", name: "Build", description: "Build features", scope: "agent.private",
      ownerId: agent.id, currentVersion: 1, validationStatus: "candidate", markdownContent: "# Build",
      sourceTaskId: task.id, updatedAt: now,
      metrics: { retrievedCount: 0, loadedCount: 0, usedCount: 0, succeededCount: 0, failedCount: 0, userModifiedCount: 0 },
    });
    const version = db.createSkillVersion({
      id: "version-1", skillId: skill.id, version: 1, markdownContent: skill.markdownContent,
      validationStatus: "candidate", createdAt: now,
    });
    const usage = db.recordSkillUsage({
      id: "usage-1", skillId: skill.id, type: "retrieved", agentId: agent.id, taskId: task.id, runId: run.id, createdAt: now,
    });
    expect(() => db.recordSkillUsage(usage)).toThrow(/UNIQUE constraint failed/);
    expect(db.listSkills({ scope: skill.scope, ownerId: agent.id })).toEqual([
      { ...skill, metrics: { ...skill.metrics, retrievedCount: 1 } },
    ]);
    expect(db.listSkillVersions(skill.id)).toEqual([version]);
    expect(db.listSkillUsageEvents(skill.id)).toEqual([usage]);
    expect(db.deleteSkill(skill.id)).toBe(true);
    expect(db.listSkillVersions(skill.id)).toEqual([]);
    expect(db.listSkillUsageEvents(skill.id)).toEqual([]);

    const action = db.createExternalAction({
      id: "action-1", idempotencyKey: "external-1", kind: "notification", taskId: task.id,
      payload: { title: "done" }, createdAt: now, updatedAt: now,
    });
    expect(db.createExternalAction({ ...action, id: "retry" })).toEqual(action);
    expect(db.getExternalActionByIdempotencyKey(action.idempotencyKey)).toEqual(action);
    const completed = db.updateExternalAction(action.id, { status: "completed", result: { delivered: true }, updatedAt: later });
    expect(db.listExternalActions(task.id)).toEqual([completed]);
    expect(completed).toMatchObject({ status: "completed", result: { delivered: true } });
  });

  it("rolls back nested storage writes when a caller transaction fails", () => {
    expect(() => db.transaction(() => {
      db.createMemory(initialMemory);
      expect(db.getMemory(initialMemory.id)).toBeDefined();
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(db.getMemory(initialMemory.id)).toBeUndefined();
    expect(db.searchMemories("wal")).toEqual([]);
  });

  it("runs afterCommit callbacks in order after the outer commit and discards rolled-back savepoints", () => {
    const called: string[] = [];
    const observer = new EntraDatabase(filename);
    try {
      db.afterCommit(() => called.push("immediate"));
      db.transaction(() => {
        db.createMemory(initialMemory);
        db.afterCommit(() => {
          expect(observer.getMemory(initialMemory.id)).toBeDefined();
          called.push("outer");
        });
        expect(() => db.transaction(() => {
          db.afterCommit(() => called.push("rolled back"));
          db.transaction(() => db.afterCommit(() => called.push("released inside rollback")));
          throw new Error("rollback savepoint");
        })).toThrow("rollback savepoint");
        db.transaction(() => db.afterCommit(() => called.push("released savepoint")));
        db.afterCommit(() => called.push("outer last"));
        expect(called).toEqual(["immediate"]);
      });
      expect(called).toEqual(["immediate", "outer", "released savepoint", "outer last"]);
    } finally {
      observer.close();
    }
  });

  it("discards afterCommit callbacks when the outer transaction rolls back or SQLite rejects the commit", () => {
    const called: string[] = [];
    expect(() => db.transaction(() => {
      db.transaction(() => db.afterCommit(() => called.push("rolled back")));
      throw new Error("rollback outer transaction");
    })).toThrow("rollback outer transaction");
    expect(() => db.transaction(() => {
      db.sqlite.exec("PRAGMA defer_foreign_keys = ON");
      db.upsertMessage({ id: "invalid", conversationId: "missing", role: "user", content: "Hello", createdAt: now });
      db.afterCommit(() => called.push("failed commit"));
    })).toThrow(/FOREIGN KEY constraint failed/);
    expect(db.getMessage("invalid")).toBeUndefined();
    db.transaction(() => db.afterCommit(() => called.push("committed")));
    expect(called).toEqual(["committed"]);
  });

  it("atomically reconciles interrupted work and preserves terminal work and resolved approvals", () => {
    const { conversation, task, run, session } = seedRun(db);
    db.upsertConversation({ ...conversation, activeRunId: run.id });
    db.upsertAgentSession({ ...session, id: "idle-session", status: "idle" });
    const statuses = ["RUNNING", "WAITING_USER", "WAITING_APPROVAL", "WAITING_EXTERNAL", "RETRYING"] as const;
    const approval = {
      conversationId: conversation.id, toolName: "write", summary: "Apply changes", commandOrArgs: "apply changes",
      riskLevel: "medium", createdAt: now,
    } as const;
    for (const status of [...statuses, "QUEUED", "COMPLETED"] as const) {
      const taskId = `task-${status}`;
      const runId = `run-${status}`;
      db.upsertTask({ ...task, id: taskId, status });
      db.upsertTaskRun({ ...run, id: runId, taskId, status, finishedAt: status === "COMPLETED" ? now : null });
      db.createApproval({ ...approval, taskId, runId, id: status, idempotencyKey: status });
    }
    const resolved = db.resolveApproval(db.createApproval({
      ...approval, taskId: task.id, runId: run.id, id: "approved", idempotencyKey: "approved",
    }).id, "approved", "Previously approved", now);

    db.sqlite.exec(`CREATE TRIGGER reject_reconciliation BEFORE UPDATE ON conversations
      BEGIN SELECT RAISE(ABORT, 'forced reconciliation failure'); END`);
    const reason = "Daemon stopped unexpectedly";
    expect(() => db.reconcileInterruptedRuns(reason, later)).toThrow("forced reconciliation failure");
    expect(db.getTask("task-WAITING_APPROVAL")?.status).toBe("WAITING_APPROVAL");
    expect(db.getTaskRun("run-WAITING_APPROVAL")?.status).toBe("WAITING_APPROVAL");
    expect(db.getApproval("WAITING_APPROVAL")?.status).toBe("pending");
    expect(db.getAgentSession(session.id)?.status).toBe("active");
    db.sqlite.exec("DROP TRIGGER reject_reconciliation");

    db.reconcileInterruptedRuns(reason, later);
    for (const status of statuses) {
      expect(db.getTask(`task-${status}`)).toMatchObject({ status: "FAILED", errorMessage: reason, updatedAt: later });
      expect(db.getTaskRun(`run-${status}`)).toMatchObject({ status: "FAILED", finishedAt: later });
      expect(db.getApproval(status)).toMatchObject({ status: "rejected", resolutionNote: reason, resolvedAt: later });
    }
    expect(db.getAgentSession(session.id)).toMatchObject({ status: "invalid", updatedAt: later });
    expect(db.getAgentSession("idle-session")).toMatchObject({ status: "idle", updatedAt: now });
    expect(db.getConversation(conversation.id)).toMatchObject({ activeRunId: null, updatedAt: later });
    expect(db.getApproval("approved")).toEqual(resolved);
    for (const status of ["QUEUED", "COMPLETED"]) {
      expect(db.getTask(`task-${status}`)).toMatchObject({ status, updatedAt: now });
      expect(db.getTaskRun(`run-${status}`)).toMatchObject({ status, finishedAt: status === "COMPLETED" ? now : null });
      expect(db.getApproval(status)?.status).toBe("pending");
    }
    db.reconcileInterruptedRuns("Second startup", now);
    expect(db.getTask("task-RUNNING")).toMatchObject({ errorMessage: reason, updatedAt: later });
  });
});

describe("LocalFileStore", () => {
  let directory: string;
  let store: LocalFileStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "entra-file-store-"));
    store = new LocalFileStore(join(directory, "data"));
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("creates the managed areas, supports nested files and appends transcripts", () => {
    for (const area of FILE_STORE_AREAS) expect(statSync(store.resolvePath(area)).isDirectory()).toBe(true);
    expect(store.ensureDirectory("homes", "codex/default")).toBe(join(store.dataDir, "homes", "codex", "default"));
    store.write("memories", "project/notes.md", "# Notes");
    expect(store.readText("memories", "project/notes.md")).toBe("# Notes");
    store.write("memories", "project/notes.md", "Updated");
    expect(store.readText("memories", "project/notes.md")).toBe("Updated");
    store.write("artifacts", "binary.bin", Uint8Array.of(0, 128, 255));
    expect(store.read("artifacts", "binary.bin")).toEqual(Buffer.from([0, 128, 255]));
    store.append("transcripts", "runs/run-1.jsonl", '{"event":1}\n');
    store.append("transcripts", "runs/run-1.jsonl", '{"event":2}\n');
    expect(store.readText("transcripts", "runs/run-1.jsonl")).toBe('{"event":1}\n{"event":2}\n');
    store.remove("artifacts", "binary.bin");
    expect(existsSync(store.resolvePath("artifacts", "binary.bin"))).toBe(false);
  });

  it("imports regular files and rejects symlink ancestors on both sides of the copy", () => {
    const root = realpathSync(directory);
    const outside = join(root, "outside");
    const source = join(outside, "source.bin");
    const contents = Buffer.alloc(70_000, 128);
    mkdirSync(outside);
    writeFileSync(source, contents);
    store.writeArtifactFromPath("reports/imported.bin", source);
    expect(store.read("artifacts", "reports/imported.bin")).toEqual(contents);

    const linkedDirectory = join(root, "linked-directory");
    const linkedFile = join(root, "linked-file");
    symlinkSync(outside, linkedDirectory, "dir");
    symlinkSync(source, linkedFile, "file");
    symlinkSync(outside, join(store.dataDir, "artifacts", "outside"), "dir");
    expect(() => store.writeArtifactFromPath("reports/imported.bin", join(linkedDirectory, "source.bin")))
      .toThrow(/Unsafe file store path/);
    expect(() => store.writeArtifactFromPath("reports/imported.bin", `${linkedDirectory}/../outside/source.bin`))
      .toThrow(/Unsafe file store path/);
    expect(() => store.writeArtifactFromPath("reports/imported.bin", linkedFile)).toThrow(/Unsafe file store path/);
    expect(() => store.writeArtifactFromPath("outside/new.bin", source)).toThrow(/Unsafe file store path/);
    expect(() => store.writeArtifactFromPath("../escaped.bin", source)).toThrow(/Unsafe relative file store path/);
    expect(store.read("artifacts", "reports/imported.bin")).toEqual(contents);
    expect(existsSync(join(outside, "new.bin"))).toBe(false);
  });

  it("rejects a symlink that replaces an ancestor of the canonical data root", () => {
    const parent = join(realpathSync(directory), "parent");
    const nested = new LocalFileStore(join(parent, "data"));
    const moved = join(directory, "moved");
    renameSync(parent, moved);
    symlinkSync(realpathSync(moved), parent, "dir");
    expect(() => nested.write("artifacts", "escaped.bin", "unsafe")).toThrow(/Unsafe file store path/);
    expect(existsSync(join(moved, "data", "artifacts", "escaped.bin"))).toBe(false);
  });

  it("gives only one store ownership of the data directory lock at a time", () => {
    const another = new LocalFileStore(store.dataDir);
    store.acquireDaemonLock();
    try {
      expect(() => another.acquireDaemonLock()).toThrow(`held by PID ${process.pid}`);
      another.releaseDaemonLock();
      expect(() => another.acquireDaemonLock()).toThrow(`held by PID ${process.pid}`);
    } finally {
      store.releaseDaemonLock();
    }
    another.acquireDaemonLock();
    another.releaseDaemonLock();
  });

  it("reclaims a daemon lock when its owning process has exited", () => {
    const moduleUrl = new URL("../src/file-store.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { LocalFileStore } from ${JSON.stringify(moduleUrl)};
      new LocalFileStore(process.argv[1]).acquireDaemonLock();
    `, store.dataDir], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(0);
    store.acquireDaemonLock();
    store.releaseDaemonLock();
  });

  it.each([
    "../escape", "dir/../escape", "dir/./file", "./file", "/tmp/escape", "C:\\escape", "C:escape",
    "dir\\..\\escape", "\\\\server\\share", "dir//file", "file/", "file\0", "",
  ])("rejects invalid relative paths such as %j for every file operation", (path) => {
    expect(() => store.resolvePath("artifacts", path)).toThrow(/Unsafe relative file store path/);
    expect(() => store.ensureDirectory("artifacts", path)).toThrow(/Unsafe relative file store path/);
    expect(() => store.write("artifacts", path, "unsafe")).toThrow(/Unsafe relative file store path/);
    expect(() => store.read("artifacts", path)).toThrow(/Unsafe relative file store path/);
    expect(() => store.append("artifacts", path, "unsafe")).toThrow(/Unsafe relative file store path/);
    expect(() => store.remove("artifacts", path)).toThrow(/Unsafe relative file store path/);
  });

  it("rejects unrecognized areas, symlink components, and hard-linked files without touching their targets", () => {
    const outside = join(directory, "outside");
    const protectedFile = join(outside, "protected.md");
    mkdirSync(outside);
    writeFileSync(protectedFile, "protected");

    expect(() => store.resolvePath("../outside" as "artifacts", "protected.md")).toThrow(/Unknown file store area/);
    symlinkSync(outside, join(store.dataDir, "memories", "symlink-dir"), "dir");
    symlinkSync(protectedFile, join(store.dataDir, "artifacts", "symlink.md"), "file");
    linkSync(protectedFile, join(store.dataDir, "artifacts", "hardlink.md"));

    expect(() => store.resolvePath("memories", "symlink-dir/protected.md")).toThrow(/Unsafe file store path/);
    expect(() => store.ensureDirectory("memories", "symlink-dir/new")).toThrow(/Unsafe file store path/);
    expect(() => store.write("memories", "symlink-dir/new.md", "unsafe")).toThrow(/Unsafe file store path/);
    expect(() => store.read("artifacts", "symlink.md")).toThrow(/Unsafe file store path/);
    expect(() => store.write("artifacts", "symlink.md", "unsafe")).toThrow(/Unsafe file store path/);
    expect(() => store.resolvePath("artifacts", "hardlink.md")).toThrow(/Unsafe file store path/);
    expect(() => store.append("artifacts", "hardlink.md", "unsafe")).toThrow(/Unsafe file store path/);
    expect(() => store.read("artifacts", "hardlink.md")).toThrow(/Unsafe file store path/);
    expect(() => store.remove("artifacts", "symlink.md")).toThrow(/Unsafe file store path/);

    rmSync(store.resolvePath("skills"), { recursive: true });
    symlinkSync(outside, join(store.dataDir, "skills"), "dir");
    expect(() => store.write("skills", "protected.md", "unsafe")).toThrow(/Unsafe file store path/);
    expect(readFileSync(protectedFile, "utf8")).toBe("protected");
    expect(existsSync(join(outside, "new.md"))).toBe(false);
  });
});

it("validates agent messages before consuming a dedupe key",()=>{
 const db=new EntraDatabase(":memory:")
 try{
 const {run,agent}=seedRun(db)
 const record={id:'note',dedupeKey:'once',senderRunId:run.id,recipientAgentId:agent.id,recipientWorkspacePath:agent.workspacePath,createdAt:now,route:'message' as const,body:'🙂'.repeat(4000)}
 expect(()=>db.createAssistantMessage({...record,body:record.body+' '})).toThrow(expect.objectContaining({code:'INPUT_TOO_LONG',actual:8001,limit:8000}))
 expect(db.getAssistantMessage(record.id)).toBeUndefined()
 expect(db.createAssistantMessage(record).body).toBe(record.body)
 }finally{db.close()}
})

it.each([false, true])("isolates background-wait resume prompts by relational metadata (unified=%s)", (unified) => {
  const dir = unified ? mkdtempSync(join(tmpdir(), "entra-storage-bg-")) : undefined;
  const db = unified ? new EntraDatabase(":memory:", { files: new LocalFileStore(dir!) }) : new EntraDatabase(":memory:");
  try {
    const { agent, conversation } = seedConversation(db);
    const side = db.upsertConversation({
      id: "side-1", agentId: agent.id, title: "Side", workspacePath: agent.workspacePath,
      compactionEpoch: 0, createdAt: now, updatedAt: later,
    }, { kind: "side", spaceId: db.getThread(conversation.id)!.spaceId, parentThreadId: conversation.id });
    const makeRun = (taskId: string, runId: string, conversationId: string, origin: "chat" | "resume" = "chat",
      source: "chat" | "task" = "chat", status: "COMPLETED" | "FAILED" = "COMPLETED", errorMessage?: string) => {
      db.upsertTask({
        id: taskId, conversationId, agentId: agent.id, title: "Turn", description: "desc",
        status, attemptCount: 1, source, errorMessage: errorMessage ?? null, createdAt: now, updatedAt: later,
      }, origin);
      return db.upsertTaskRun({
        id: runId, taskId, conversationId, agentId: agent.id, providerId: agent.providerId,
        attempt: 1, status, startedAt: now, finishedAt: later,
      });
    };

    const userRun = makeRun("user-task", "user-run", conversation.id, "chat", "chat");
    const samePrefix = "Background wait ended. QA-human";
    const userMsg = db.upsertMessage({
      id: "user-msg", conversationId: conversation.id, runId: userRun.id, role: "user", content: samePrefix, createdAt: now,
    });

    const waitInsert = db.sqlite.prepare(
      "INSERT INTO background_waits(id,conversation_id,run_id,spec,deadline,next_check,state) VALUES(?,?,?,?,?,?,?)",
    );
    const timerRun = makeRun("wait-timer", "wait-timer-run", conversation.id, "resume", "chat", "FAILED", "boom");
    waitInsert.run("wait-timer", conversation.id, userRun.id,
      JSON.stringify({ condition: "timer", onComplete: "resume", timeout: 1 }), 0, 0, "finished");
    const timerPrompt = db.upsertMessage({
      id: "timer-prompt", conversationId: conversation.id, runId: timerRun.id, role: "user",
      content: 'Background wait ended. internal\n{"instruction":"QA-timer","result":"TIMER"}', createdAt: now,
    });
    const timerReply = db.upsertMessage({
      id: "timer-reply", conversationId: conversation.id, runId: timerRun.id, role: "assistant",
      content: "Timer reply", createdAt: later,
    });

    const allRun = makeRun("wait-all", "wait-all-run", conversation.id, "resume", "chat");
    waitInsert.run("wait-all", conversation.id, userRun.id,
      JSON.stringify({ condition: "all", taskIds: ["x"], onComplete: "resume", timeout: 10 }), 0, 0, "finished");
    const allPrompt = db.upsertMessage({
      id: "all-prompt", conversationId: conversation.id, runId: allRun.id, role: "user",
      content: 'Background wait ended. internal\n{"instruction":"QA-all","result":"x · COMPLETED"}', createdAt: now,
    });
    const steeredId = "steered-user-msg";
    const steeredText = "Background wait ended. Steered human follow-up";
    db.upsertTask({
      id: steeredId, conversationId: conversation.id, agentId: agent.id, title: "Steer", description: steeredText,
      status: "COMPLETED", attemptCount: 0, source: "chat",
      checkpointJson: JSON.stringify({ type: "chat-prompt", artifacts: [] }), createdAt: now, updatedAt: later,
    }, "chat");
    const steeredMsg = db.upsertMessage({
      id: steeredId, conversationId: conversation.id, runId: allRun.id, role: "user", content: steeredText, createdAt: later,
    });
    if (unified) {
      expect(db.sqlite.prepare("SELECT 1 FROM confirmed_steers WHERE message_id=? AND run_id=?").get(steeredId, allRun.id)).toBeTruthy();
    }

    const notifyMsg = db.upsertMessage({
      id: "notify-msg", conversationId: conversation.id, runId: null, role: "system",
      content: "← Builder\n设定的 1 秒提醒已到。", createdAt: later,
      assistantInteraction: { requestId: "wait-notify", kind: "reply", peerAgentId: agent.id, peerName: agent.name, backgroundNotice: true },
    });

    const orphanedRun = makeRun("wait-orphaned", "wait-orphaned-run", conversation.id, "resume", "chat");
    const orphanedPrompt = db.upsertMessage({
      id: "orphaned-prompt", conversationId: conversation.id, runId: orphanedRun.id, role: "user",
      content: 'Background wait ended. orphaned\n{"instruction":"QA-orphaned"}', createdAt: later,
    });

    const sideOriginRun = makeRun("side-origin", "side-origin-run", side.id, "chat", "task");
    const sideWakeRun = makeRun("side-wake", "side-wake-run", side.id, "resume", "chat");
    db.createAssistantMessage({
      id: "side-wake-mail", dedupeKey: "background:side-wake", senderRunId: sideOriginRun.id,
      recipientAgentId: agent.id, recipientWorkspacePath: agent.workspacePath, body: "internal wake",
      taskId: "side-wake", route: "task", expectsReply: true, createdAt: now,
    });
    const sideWakePrompt = db.upsertMessage({
      id: "side-wake-prompt", conversationId: side.id, runId: sideWakeRun.id, role: "system",
      content: "← Builder\ninternal wake JSON", createdAt: now,
    });
    const sideWakeReply = db.upsertMessage({
      id: "side-wake-reply", conversationId: side.id, runId: sideWakeRun.id, role: "assistant",
      content: "Side reply", createdAt: later,
    });
    const branched = db.upsertConversation({
      id: "side-branch", agentId: agent.id, title: "Branch", workspacePath: agent.workspacePath,
      compactionEpoch: 0, createdAt: later, updatedAt: later,
    }, { kind: "side", spaceId: db.getThread(conversation.id)!.spaceId, parentThreadId: side.id });
    const branchCopy = db.upsertMessage({
      id: "branch-copy", conversationId: branched.id, runId: null, role: "user",
      content: timerPrompt.content, createdAt: later,
    });
    db.recordBranchSource(branchCopy.id, timerPrompt.id);

    const visibleMain = db.listMessages(conversation.id).map((m) => m.id);
    expect(visibleMain).toContain(userMsg.id);
    expect(visibleMain).toContain(timerReply.id);
    expect(visibleMain).toContain(steeredMsg.id);
    expect(visibleMain).toContain(notifyMsg.id);
    expect(visibleMain).not.toContain(timerPrompt.id);
    expect(visibleMain).not.toContain(allPrompt.id);
    if (unified) expect(visibleMain).not.toContain(orphanedPrompt.id);

    expect(db.listMessages(side.id).map((m) => m.id)).toEqual([sideWakeReply.id]);
    expect(db.listMessages(branched.id)).toEqual([]);

    expect(db.isBackgroundWaitResumeTask("wait-timer", conversation.id)).toBe(true);
    expect(db.isBackgroundWaitResumeTask("side-wake", side.id)).toBe(true);
    expect(db.isBackgroundWaitResumeTask("wait-orphaned", conversation.id)).toBe(unified);
    expect(db.isInternalTask("wait-timer")).toBe(true);
    expect(db.isInternalTask("side-wake")).toBe(true);
    expect(db.isInternalTask("user-task")).toBe(false);

    expect(db.isHiddenBackgroundWaitPrompt(userMsg.id)).toBe(false);
    expect(db.isHiddenBackgroundWaitPrompt(timerPrompt.id)).toBe(true);
    expect(db.isHiddenBackgroundWaitPrompt(allPrompt.id)).toBe(true);
    expect(db.isHiddenBackgroundWaitPrompt(steeredMsg.id)).toBe(false);
    expect(db.isHiddenBackgroundWaitPrompt(notifyMsg.id)).toBe(false);
    expect(db.isHiddenBackgroundWaitPrompt(sideWakePrompt.id)).toBe(true);
    expect(db.isHiddenBackgroundWaitPrompt(branchCopy.id)).toBe(true);
    expect(db.isHiddenBackgroundWaitPrompt(orphanedPrompt.id)).toBe(unified);

    expect(db.hasUserPrompt(userRun)).toBe(true);
    expect(db.hasUserPrompt(timerRun)).toBe(false);
    expect(db.hasUserPrompt(allRun)).toBe(true);
    expect(db.hasUserPrompt(sideWakeRun)).toBe(false);
    expect(db.promptReceipt(conversation.id, timerRun.id)).toBeUndefined();
    expect(db.promptReceipt(conversation.id, timerRun.id, timerPrompt.id)).toBeUndefined();
    expect(db.promptReceipt(conversation.id, userRun.id)?.id).toBe(userMsg.id);
    expect(db.promptFailures(conversation.id)[timerPrompt.id]).toBeUndefined();
    expect(db.promptFailures(conversation.id)[timerReply.id]).toBe("failed");

    expect(db.latestConversationPreviews()[conversation.id]?.content).toBe(unified ? steeredText : orphanedPrompt.content);
    expect(db.latestAssistantReplies()[side.id]).toBe(sideWakeReply.seq);

    const historyIds = db.sqlite.prepare(
      `SELECT id FROM messages WHERE conversation_id = ? AND ${db.threadHistoryFilter("messages")} ORDER BY seq`,
    ).all(conversation.id).map((r) => String(r.id));
    expect(historyIds).toContain(userMsg.id);
    expect(historyIds).toContain(timerReply.id);
    expect(historyIds).toContain(steeredMsg.id);
    expect(historyIds).not.toContain(timerPrompt.id);
    expect(historyIds).not.toContain(allPrompt.id);
    if (unified) expect(historyIds).not.toContain(orphanedPrompt.id);

    const child = db.upsertConversation({
      id: "child-ws", agentId: agent.id, title: "Child", workspacePath: agent.workspacePath,
      compactionEpoch: 0, createdAt: now, updatedAt: now,
    }, { kind: "side", spaceId: db.getThread(conversation.id)!.spaceId, parentThreadId: conversation.id });
    db.upsertTask({
      id: "child-task", conversationId: child.id, agentId: agent.id, title: "Child", description: "work",
      status: "RUNNING", attemptCount: 0, source: "task", createdAt: now, updatedAt: now,
    }, "task");
    db.createAssistantMessage({
      id: "child-mail", dedupeKey: "child-mail", senderRunId: timerRun.id, recipientAgentId: agent.id,
      recipientWorkspacePath: agent.workspacePath, body: "work", taskId: "child-task", route: "task",
      expectsReply: true, createdAt: now,
    });
    expect(db.singleActiveWorkspaceTask(conversation.id, child.id)).toBeUndefined();
  } finally {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
