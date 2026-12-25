import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillEngine } from "@entra/cognition";
import type { Task, TaskEvent, TaskRun } from "@entra/contracts";
import { ProviderRegistry, SimulatedProviderDriver, SteerUnavailableError, type AgentProvider } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentService, AssistantMessaging, ChannelService, ConversationService, EventJournal, ExecutionCoordinator, RunArtifacts, TaskEngine, type TaskRunner, type TaskRunResult,
} from "../src/index.js";

const cleanups: (() => void | Promise<void>)[] = [];
const request = { agentId: "agent", title: "Summarize reports", description: "Review the monthly reports" };
const now = "2026-01-01T00:00:00.000Z";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function seed(db: EntraDatabase) {
  db.upsertProvider({
    id: "simulated", name: "Simulated", kind: "simulated", command: "", args: [], isolatedHomeDir: "",
    isolationMode: "l1-home", status: "ready", updatedAt: now,
    capabilities: {
      nativeSystemPrompt: true, projectInstructions: false, supportsResume: false, supportsSteer: false,
      supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
    },
  });
  for (const id of ["agent", "other-agent"]) {
    db.upsertAgent({
      id, name: id, providerId: "simulated", description: "", role: "", workspacePath: "/workspace",
      memoryScopes: [], skillScopes: [], toolPermissions: [], status: "idle", createdAt: now, updatedAt: now,
    });
  }
}

function setup(runner: TaskRunner = () => undefined) {
  const db = new EntraDatabase();
  cleanups.push(() => db.close());
  seed(db);
  const journal = new EventJournal(db);
  const engine = new TaskEngine(db, journal, runner);
  cleanups.push(() => engine.stop());
  return { db, journal, engine };
}

async function setupConversation(withChannels = false) {
  const directory = mkdtempSync(join(tmpdir(), "entra-task-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const files = new LocalFileStore(join(directory, "data"));
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const db = new EntraDatabase();
  cleanups.push(() => db.close());
  const driver = new SimulatedProviderDriver({ isolatedHomeDir: files.resolvePath("homes", "simulated"), tokenDelayMs: 1 });
  const agents = new AgentService(db, files, {
    simulatedProviders: true, registry: new ProviderRegistry([driver]), trustedWorkspaces: [directory],
  });
  const journal = new EventJournal(db);
  const channels = new ChannelService(db, journal, () => engine, new RunArtifacts(files));
  const execution = new ExecutionCoordinator(db, agents, journal, {
    channels: withChannels ? channels : undefined, worktrees: false, onConversationReleased: (id) => engine.drainQueued(id),
  });
  cleanups.push(() => execution.shutdown());
  await agents.initialize();
  const agent = agents.createAgent({ name: "Reporter", providerId: "simulated", workspacePath: workspace });
  const conversations = new ConversationService(db, agents, execution);
  const engine = new TaskEngine(db, journal, conversations);
  cleanups.push(() => engine.stop());
  return { db, files, agents, driver, conversations, agent, engine, journal, channels, execution };
}

function waitForStatus(engine: TaskEngine, id: string, status: Task["status"]) {
  return vi.waitFor(() => {
    const task = engine.getTask(id);
    expect(task.status).toBe(status);
    return task;
  }, { interval: 5, timeout: 3000 });
}

function approval(db: EntraDatabase, run: TaskRun) {
  return db.createApproval({
    id: `approval-${run.id}`, idempotencyKey: `key-${run.id}`, taskId: run.taskId, runId: run.id,
    conversationId: run.conversationId, toolName: "review", summary: "Review access", commandOrArgs: "{}",
    riskLevel: "low", status: "pending", createdAt: now,
  });
}

function updates(events: TaskEvent[]) {
  return events.filter(({ type }) => type === "task_updated").map(({ payload }) => (payload.task as Task).status);
}

describe("TaskEngine", () => {
  it("does not queue a retry in an archived workspace", async () => {
    const runner = vi.fn<TaskRunner>().mockReturnValueOnce({ status: "FAILED" });
    const { db, engine } = setup(runner);
    const conversation = db.upsertConversation({
      id: "workspace", agentId: request.agentId, title: "Workspace", workspacePath: "/workspace",
      compactionEpoch: 0, createdAt: now, updatedAt: now,
    }, { kind: "side" });
    const task = engine.createTask({ ...request, conversationId: conversation.id, autoStart: true });
    await waitForStatus(engine, task.id, "FAILED");
    db.archiveThread(conversation.id, now);

    expect(() => engine.retryTask(task.id)).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => engine.createTask({ ...request, conversationId: conversation.id, autoStart: true }))
      .toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(engine.listTasks({ conversationId: conversation.id })).toMatchObject([{ id: task.id, status: "FAILED" }]);

    db.archiveThread(conversation.id, null);
    engine.retryTask(task.id);
    await waitForStatus(engine, task.id, "COMPLETED");
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("creates and filters durable tasks and returns typed lookup and validation errors", () => {
    const { db, engine } = setup();
    const task = engine.createTask(request);
    const other = engine.createTask({ ...request, agentId: "other-agent", priority: "urgent", maxAttempts: 1 });
    expect(task).toMatchObject({ status: "CREATED", attemptCount: 0, maxAttempts: 3, priority: "medium" });
    expect(engine.getTask(task.id)).toEqual(db.getTask(task.id));
    expect(engine.listTasks({ status: "CREATED", agentId: request.agentId })).toEqual([task]);
    expect(engine.listTasks({ status: "RUNNING" })).toEqual([]);
    expect(engine.listTasks()).toEqual(expect.arrayContaining([task, other]));
    expect(() => engine.createTask({ ...request, agentId: "unknown" })).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(() => engine.createTask({ ...request, maxAttempts: 0 })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => engine.createTask({ ...request, outcomeId: "missing" })).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(() => engine.getTask("missing")).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(() => engine.getTaskEvents("missing")).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(updates(engine.getTaskEvents(task.id))).toEqual(["CREATED"]);
  });

  it("publishes after commit and rolls back both auto-start and events with its caller", async () => {
    const runner = vi.fn<TaskRunner>();
    const { db, engine, journal } = setup(runner);
    const seen: TaskEvent[] = [];
    const transactionStates: boolean[] = [];
    journal.subscribe((event) => {
      seen.push(event);
      transactionStates.push(db.sqlite.isTransaction);
    });
    let task!: Task;
    expect(() => db.transaction(() => {
      task = engine.createTask({ ...request, autoStart: true });
      expect(db.getTask(task.id)?.status).toBe("QUEUED");
      expect(seen).toEqual([]);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(db.getTask(task.id)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(runner).not.toHaveBeenCalled();

    task = db.transaction(() => {
      const queued = engine.createTask({ ...request, autoStart: true });
      expect(seen).toEqual([]);
      return queued;
    });
    expect(task.status).toBe("QUEUED");
    await waitForStatus(engine, task.id, "COMPLETED");
    expect(updates(seen)).toEqual(["QUEUED", "RUNNING", "COMPLETED"]);
    expect(transactionStates).toEqual(seen.map(() => false));
    expect(runner).toHaveBeenCalledOnce();
  });

  it("claims a single attempt and conversation, links its run, and replays events by sequence", async () => {
    const deferred = Promise.withResolvers<TaskRunResult>();
    const runner = vi.fn<TaskRunner>(() => deferred.promise);
    const { db, engine, journal } = setup(runner);
    const contender = new TaskEngine(db, journal, runner);
    const task = engine.createTask(request);
    const running = engine.startTask(task.id);
    expect(running).toMatchObject({ status: "RUNNING", attemptCount: 1, leaseOwner: expect.any(String) });
    expect(Date.parse(running.leaseExpiresAt!)).toBeGreaterThan(Date.parse(running.updatedAt));
    const [run] = db.listTaskRuns(task.id);
    expect(run).toMatchObject({ taskId: task.id, conversationId: running.conversationId, attempt: 1, status: "RUNNING" });
    expect(db.getConversation(run.conversationId)).toMatchObject({ activeRunId: run.id, agentId: task.agentId });
    expect(engine.listTasks({ conversationId: run.conversationId })).toEqual([running]);
    expect(() => contender.startTask(task.id)).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => engine.createTask({ ...request, agentId: "other-agent", conversationId: run.conversationId }))
      .toThrow(expect.objectContaining({ statusCode: 403 }));
    const sameConversation = engine.createTask({ ...request, conversationId: run.conversationId, autoStart: true });
    expect(engine.getTask(sameConversation.id).status).toBe("QUEUED");
    expect(() => engine.startTask(sameConversation.id)).toThrow(/active run/u);

    journal.append({ id: "conversation-delta", runId: run.id, conversationId: run.conversationId,
      type: "message_delta", payload: { delta: "reports" }, createdAt: now });
    deferred.resolve({ status: "COMPLETED", checkpointJson: '{"page":3}' });
    const completed = await waitForStatus(engine, task.id, "COMPLETED");
    expect(completed).toMatchObject({ leaseOwner: null, leaseExpiresAt: null, checkpointJson: '{"page":3}' });
    expect(db.getTaskRun(run.id)).toMatchObject({ status: "COMPLETED", finishedAt: expect.any(String) });
    await waitForStatus(engine, sameConversation.id, "COMPLETED");
    expect(db.getConversation(run.conversationId)?.activeRunId).toBeNull();
    const events = engine.getTaskEvents(task.id);
    expect(events.map(({ type }) => type)).toEqual([
      "task_updated", "task_updated", "run_started", "message_delta", "run_finished", "task_updated",
    ]);
    expect(events.map(({ seq }) => seq)).toEqual(events.map(({ seq }) => seq).sort((a, b) => a - b));
    await expect(engine.cancelTask(task.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(() => engine.retryTask(task.id)).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("uses only the final assistant reply for the task result", async () => {
    const { db, engine } = setup(() => ({ status: "COMPLETED" }));
    const task = engine.createTask({ ...request, autoStart: true });
    await waitForStatus(engine, task.id, "COMPLETED");
    const [run] = db.listTaskRuns(task.id);
    for (const content of ["Checking files", "Signed both installers"]) {
      db.upsertMessage({ id: content, role: "assistant", content, conversationId: run.conversationId,
        runId: run.id, createdAt: now });
    }
    expect(engine.taskResult(task.id)).toMatchObject({
      summary: "Signed both installers", messageId: "Signed both installers",
    });
  });

  it("records rejected callbacks and retries up to the persisted attempt limit", async () => {
    const runner = vi.fn<TaskRunner>().mockRejectedValueOnce(new Error("Service unavailable"))
      .mockImplementationOnce(() => { throw new Error("Connection failed again"); });
    const { db, engine } = setup(runner);
    const task = engine.createTask({ ...request, maxAttempts: 2 });
    engine.startTask(task.id);
    await expect(waitForStatus(engine, task.id, "FAILED")).resolves.toMatchObject({ errorMessage: "Service unavailable" });
    expect(engine.retryTask(task.id).status).toBe("QUEUED");
    await expect(waitForStatus(engine, task.id, "FAILED")).resolves.toMatchObject({
      attemptCount: 2, errorMessage: "Connection failed again",
    });
    expect(db.listTaskRuns(task.id)).toMatchObject([{ attempt: 1, status: "FAILED" }, { attempt: 2, status: "FAILED" }]);
    expect(updates(engine.getTaskEvents(task.id))).toEqual(["CREATED", "RUNNING", "FAILED", "RETRYING", "QUEUED", "RUNNING", "FAILED"]);
    expect(() => engine.retryTask(task.id)).toThrow(/attempt limit \(2\)/u);
  });

  it("blocks pending approvals and resumes the existing attempt with its checkpoint", async () => {
    const runner = vi.fn<TaskRunner>();
    const { db, engine } = setup(runner);
    runner.mockImplementationOnce(({ run }) => {
      approval(db, run);
      return { status: "COMPLETED", checkpointJson: '{"step":2}' };
    });
    const task = engine.createTask({ ...request, maxAttempts: 1, autoStart: true });
    await waitForStatus(engine, task.id, "WAITING_APPROVAL");
    const [run] = db.listTaskRuns(task.id);
    expect(run).toMatchObject({ status: "WAITING_APPROVAL", finishedAt: null });
    expect(() => engine.resumeTask(task.id)).toThrow(/pending approvals/u);
    db.resolveApproval(`approval-${run.id}`, "approved");

    const resumed = engine.resumeTask(task.id);
    expect(resumed).toMatchObject({ attemptCount: 1, status: "RUNNING", checkpointJson: '{"step":2}' });
    await waitForStatus(engine, task.id, "COMPLETED");
    expect(runner.mock.lastCall?.[0]).toMatchObject({ run: { id: run.id }, resuming: true });
    expect(db.listTaskRuns(task.id)).toHaveLength(1);
  });

  it.each(["WAITING_USER", "WAITING_EXTERNAL"] as const)("resumes %s inside its original attempt", async (status) => {
    const runner = vi.fn<TaskRunner>().mockReturnValueOnce({ status });
    const { db, engine } = setup(runner);
    const { id } = engine.createTask({ ...request, maxAttempts: 1, autoStart: true });
    await waitForStatus(engine, id, status);
    expect(engine.reconcileStartup()).toEqual([]);
    if (status === "WAITING_EXTERNAL") expect(() => engine.retryTask(id)).toThrow(/attempt limit/u);
    expect(engine.resumeTask(id).status).toBe("RUNNING");
    await expect(waitForStatus(engine, id, "COMPLETED")).resolves.toMatchObject({ attemptCount: 1 });
    expect(db.listTaskRuns(id)).toHaveLength(1);
  });

  it("abandons an external wait when retrying and clears the conversation for a new attempt", async () => {
    const runner = vi.fn<TaskRunner>().mockReturnValueOnce({ status: "WAITING_EXTERNAL" });
    const { db, engine } = setup(runner);
    const { id } = engine.createTask({ ...request, autoStart: true });
    await waitForStatus(engine, id, "WAITING_EXTERNAL");
    engine.retryTask(id);
    await waitForStatus(engine, id, "COMPLETED");
    expect(db.listTaskRuns(id)).toMatchObject([{ status: "FAILED", attempt: 1 }, { status: "COMPLETED", attempt: 2 }]);
  });

  it.each(["accepted", "rejected", "lost", "unsupported"])("routes only directed user deltas to a busy member (%s)", async outcome => {
    const { db, channels, agent, conversations, driver, engine, files, journal, execution } = await setupConversation(true);
    const channel = channels.create({ title: "Review", instructions: "", memberIds: [agent.id] }, conversations);
    const release = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const steer = vi.fn<NonNullable<AgentProvider["steer"]>>().mockImplementationOnce(() => ack.promise).mockResolvedValue(undefined);
    Object.assign(driver, { steer });
    const create = driver.createSession.bind(driver);
    vi.spyOn(driver, "createSession").mockImplementation(async config => ({
      ...await create(config), supportsSteer: outcome !== "unsupported",
    }));
    const original = driver.prompt.bind(driver);
    const prompt = vi.spyOn(driver, "prompt").mockImplementationOnce(async (id, input) => {
      await release.promise;
      return original(id, input);
    });
    const { taskIds: [taskId] } = channels.send(channel.id, { content: "Original brief", broadcast: true });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    const run = db.listTaskRuns(taskId)[0];
    const send = (content: string) => channels.send(channel.id, { content, targetAgentIds: [agent.id] });
    try {
      const first = send("Do not stop");
      const tools = new AssistantMessaging(db, journal, files).tools(run, 0, conversations, engine,
        () => execution.beforeDispatch(run));
      const before = vi.spyOn(conversations, "createSideThread");
      const dispatch = () => tools!.startTask!({ title: "Old plan", description: "old brief", newWorkspace: "stale" });
      expect(dispatch).toThrow("No task created");
      expect(before).not.toHaveBeenCalled();
      if (outcome === "unsupported") {
        expect(steer).not.toHaveBeenCalled();
      } else {
        expect(steer).toHaveBeenCalledOnce();
        expect(steer.mock.calls[0][1].text).toContain("Do not stop");
        expect(steer.mock.calls[0][1].text).not.toContain("Original brief");
        if (outcome === "accepted") {
          send("Stop");
          expect(steer).toHaveBeenCalledOnce();
          ack.resolve();
          await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
          expect(dispatch).toThrow("Do not stop");
          expect(before).not.toHaveBeenCalled();
          expect(() => channels.beforeDispatch(run)).not.toThrow();
          channels.send(channel.id, { content: "everyone", broadcast: true });
          expect(steer).toHaveBeenCalledTimes(2);
        } else {
          ack.reject(outcome === "lost" ? new Error("disconnect") : new SteerUnavailableError());
          await vi.waitFor(() => expect(db.sqlite.prepare("SELECT state FROM channel_wakes WHERE prompt=?")
            .get(first.message.id)?.state).toBe(outcome === "lost" ? "failed" : "queued"));
        }
      }
    } finally {
      release.resolve();
    }
    await waitForStatus(engine, taskId, "COMPLETED");
    await vi.waitFor(() => expect(channels.read(channel.id).pending).toBe(0));
    expect(prompt).toHaveBeenCalledTimes(outcome === "lost" ? 1 : 2);
    if (outcome === "accepted") expect(prompt.mock.calls[1][1].text).not.toContain("Do not stop");
  });

  it("delivers a directed follow-up arriving during startup only to the addressed member", async () => {
    const { db, channels, agent, agents, conversations, driver, engine } = await setupConversation(true);
    const other = agents.createAgent({ name: "Other", providerId: "simulated", workspacePath: agent.workspacePath });
    const room = channels.create({ title: "Review", instructions: "", memberIds: [agent.id, other.id] }, conversations);
    const release = Promise.withResolvers<void>();
    const create = driver.createSession.bind(driver);
    const opening = vi.spyOn(driver, "createSession").mockImplementation(async config => {
      await release.promise;
      return { ...await create(config), supportsSteer: true };
    });
    const steer = vi.fn<NonNullable<AgentProvider["steer"]>>().mockResolvedValue(undefined);
    Object.assign(driver, { steer });
    const { taskIds } = channels.send(room.id, { content: "Read", broadcast: true });
    await vi.waitFor(() => expect(opening).toHaveBeenCalledTimes(2));
    const note = { requestId: "direct-startup", content: "Extra input", targetAgentIds: [agent.id] };
    channels.send(room.id, note);
    channels.send(room.id, note);
    expect(steer).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all(taskIds.map(id => waitForStatus(engine, id, "COMPLETED")));
    const target = taskIds.map(id => db.listTaskRuns(id)[0]).find(run => run.agentId === agent.id)!;
    expect(steer).toHaveBeenCalledOnce();
    expect(steer.mock.calls[0][1]).toMatchObject({ runId: target.id, text: expect.stringContaining(note.content) });
    await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 4000 });
  });

  it("stops a channel when a member finishes during provider cancellation", async () => {
    const { db, journal, engine, files, agent, conversations, driver } = await setupConversation();
    const channels = new ChannelService(db, journal, () => engine, new RunArtifacts(files));
    const channel = channels.create({ title: "Review", instructions: "", memberIds: [agent.id] }, conversations);
    const release = Promise.withResolvers<void>();
    const prompt = vi.spyOn(driver, "prompt").mockImplementationOnce(async (session, input) => {
      await release.promise;
      return SimulatedProviderDriver.prototype.prompt.call(driver, session, input);
    });
    const { taskIds: [id] } = channels.send(channel.id, { content: "Review this", broadcast: true });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    const cancellation = vi.spyOn(conversations, "cancelTaskRun").mockImplementationOnce(async () => {
      release.resolve();
      await waitForStatus(engine, id, "COMPLETED");
      return false;
    });
    await channels.cancel(channel.id);
    expect(cancellation).toHaveBeenCalledOnce();
    expect(engine.getTask(id).status).toBe("COMPLETED");
    expect(channels.read(channel.id).pending).toBe(0);
    await expect(engine.cancelTask(id)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("aborts cancellation and fences off results from cancelled or superseded workers", async () => {
    const deferred = Promise.withResolvers<TaskRunResult>();
    const runner = vi.fn<TaskRunner>().mockReturnValueOnce(deferred.promise);
    const { db, engine } = setup(runner);
    const task = engine.createTask({ ...request, autoStart: true });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    const [{ run, signal }] = runner.mock.calls[0];
    approval(db, run);
    await expect(engine.cancelTask(task.id)).resolves.toMatchObject({ status: "CANCELLED", leaseOwner: null });
    await expect(engine.cancelTask(task.id)).resolves.toMatchObject({ status: "CANCELLED" });
    expect(signal.aborted).toBe(true);
    expect(db.listApprovals(run.id)).toMatchObject([{ status: "rejected" }]);
    expect(db.getConversation(run.conversationId)?.activeRunId).toBeNull();
    engine.retryTask(task.id);
    await waitForStatus(engine, task.id, "COMPLETED");
    deferred.resolve({ status: "FAILED", errorMessage: "late result" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(engine.getTask(task.id)).toMatchObject({ status: "COMPLETED", errorMessage: null, attemptCount: 2 });
    expect(db.listTaskRuns(task.id)).toMatchObject([{ status: "CANCELLED" }, { status: "COMPLETED" }]);
  });

  it("skips runner invocation when another engine cancels the task before dispatch", async () => {
    const runner = vi.fn<TaskRunner>();
    const { db, journal, engine } = setup(runner);
    const contender = new TaskEngine(db, journal, runner);
    const { id } = engine.createTask({ ...request, autoStart: true });
    await contender.cancelTask(id);
    expect(runner).not.toHaveBeenCalled();
    expect(db.listTaskRuns(id)).toMatchObject([{ status: "CANCELLED" }]);
  });

  it("renews live leases, recovers expired owners, and stops at the attempt cap", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now));
      const stale = Promise.withResolvers<TaskRunResult>();
      const retry = Promise.withResolvers<TaskRunResult>();
      const runner = vi.fn<TaskRunner>().mockReturnValueOnce(stale.promise).mockReturnValueOnce(retry.promise);
      const { db, engine } = setup(runner);
      engine.startLeaseRecovery();
      const task = engine.createTask({ ...request, maxAttempts: 2, autoStart: true });
      const first = engine.getTask(task.id);
      await vi.advanceTimersByTimeAsync(100_000);
      const renewed = engine.getTask(task.id);
      expect(renewed.leaseOwner).toBe(first.leaseOwner);
      expect(Date.parse(renewed.leaseExpiresAt!)).toBeGreaterThan(Date.parse(first.leaseExpiresAt!));
      db.upsertTask({ ...renewed, leaseExpiresAt: now });
      await vi.advanceTimersByTimeAsync(20_000);
      const second = engine.getTask(task.id);
      expect(second).toMatchObject({ status: "RUNNING", attemptCount: 2 });
      expect(second.leaseOwner).not.toBe(first.leaseOwner);
      expect(runner.mock.calls[0][0].signal.aborted).toBe(true);
      stale.resolve({ status: "COMPLETED", checkpointJson: "stale" });
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.getTask(task.id)).toEqual(second);

      db.upsertTask({ ...second, leaseExpiresAt: now });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(engine.getTask(task.id)).toMatchObject({ status: "FAILED", attemptCount: 2, leaseOwner: null, leaseExpiresAt: null });
      retry.resolve({ status: "COMPLETED" });
      await vi.advanceTimersByTimeAsync(0);
      expect(db.listTaskRuns(task.id)).toMatchObject([{ status: "FAILED" }, { status: "FAILED" }]);
      expect(db.getConversation(second.conversationId!)?.activeRunId).toBeNull();
      engine.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers persisted interrupted leases and closes their runs and approvals on reopening", async () => {
    const directory = mkdtempSync(join(import.meta.dirname, ".entra-restart-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const filename = join(directory, "test.sqlite");
    const original = new EntraDatabase(filename);
    let requeue!: Task;
    let exhausted!: Task;
    let retrying!: Task;
    let stale!: Task;
    let cancelled!: Task;
    try {
      seed(original);
      const originalEngine = new TaskEngine(original, new EventJournal(original), () => new Promise(() => {}));
      requeue = originalEngine.createTask({ ...request, autoStart: true });
      exhausted = originalEngine.createTask({ ...request, maxAttempts: 1, autoStart: true });
      retrying = originalEngine.createTask(request);
      original.upsertTask({ ...retrying, status: "RETRYING", leaseExpiresAt: now });
      stale = originalEngine.createTask(request);
      original.upsertTask({ ...stale, status: "QUEUED", leaseOwner: "previous-worker", leaseExpiresAt: now });
      cancelled = originalEngine.createTask(request);
      await originalEngine.cancelTask(cancelled.id);
      approval(original, original.listTaskRuns(requeue.id)[0]);
      originalEngine.stop();
    } finally {
      original.close();
    }

    const db = new EntraDatabase(filename);
    cleanups.push(() => db.close());
    const engine = new TaskEngine(db, new EventJournal(db), () => undefined);
    expect(engine.reconcileStartup()).toHaveLength(4);
    expect(engine.reconcileStartup()).toEqual([]);
    expect(engine.getTask(requeue.id)).toMatchObject({ status: "QUEUED", attemptCount: 1, leaseOwner: null });
    expect(engine.getTask(exhausted.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringMatching(/restarted/u) });
    expect(engine.getTask(retrying.id)).toMatchObject({ status: "QUEUED", leaseExpiresAt: null });
    expect(engine.getTask(stale.id)).toMatchObject({ status: "QUEUED", leaseOwner: null, leaseExpiresAt: null });
    expect(engine.getTask(cancelled.id).status).toBe("CANCELLED");
    const [orphaned] = db.listTaskRuns(requeue.id);
    expect(JSON.parse(engine.getTask(requeue.id).checkpointJson!)).toMatchObject({ attempt: 1, runId: orphaned.id });
    expect(orphaned).toMatchObject({ status: "FAILED", finishedAt: expect.any(String) });
    expect(db.listApprovals(orphaned.id)).toMatchObject([{ status: "rejected" }]);
    expect(db.getConversation(orphaned.conversationId)?.activeRunId).toBeNull();
    engine.startTask(requeue.id);
    await expect(waitForStatus(engine, requeue.id, "COMPLETED")).resolves.toMatchObject({ attemptCount: 2 });
  });

  it("uses the real conversation coordinator for approvals, completion, and provider cancellation", async () => {
    const { db, driver, conversations, agent, engine } = await setupConversation();
    const cancel = vi.spyOn(driver, "cancel");
    const task = engine.createTask({ ...request, agentId: agent.id, description: "Wait for approval", autoStart: true });
    const waiting = await waitForStatus(engine, task.id, "WAITING_APPROVAL");
    const [run] = db.listTaskRuns(task.id);
    const [pending] = db.listApprovals(run.id);
    expect(() => engine.resumeTask(task.id)).toThrow(/pending approvals/u);
    await conversations.resolveApproval(pending.id, { approved: true });
    await waitForStatus(engine, task.id, "COMPLETED");
    expect(db.listTaskRuns(task.id)).toMatchObject([{ id: run.id, attempt: 1, status: "COMPLETED" }]);
    expect(updates(engine.getTaskEvents(task.id))).toEqual(["QUEUED", "RUNNING", "WAITING_APPROVAL", "RUNNING", "COMPLETED"]);

    const second = engine.createTask({ ...request, agentId: agent.id, description: "Wait for approval",
      conversationId: waiting.conversationId, autoStart: true });
    await waitForStatus(engine, second.id, "WAITING_APPROVAL");
    await expect(engine.cancelTask(second.id)).resolves.toMatchObject({ status: "CANCELLED", leaseOwner: null });
    const [cancelled] = db.listTaskRuns(second.id);
    expect(cancel).toHaveBeenCalledWith(cancelled.sessionId);
    expect(db.listApprovals(cancelled.id)).toMatchObject([{ status: "rejected" }]);
    const firstEvents = engine.getTaskEvents(task.id);
    const secondEvents = engine.getTaskEvents(second.id);
    expect(firstEvents).toContainEqual(expect.objectContaining({ type: "run_finished", runId: run.id }));
    expect(secondEvents).toContainEqual(expect.objectContaining({ type: "run_cancelled", runId: cancelled.id }));
    expect(firstEvents.every((event) => event.taskId === task.id && (!event.runId || event.runId === run.id))).toBe(true);
    expect(secondEvents.every((event) => event.taskId === second.id && (!event.runId || event.runId === cancelled.id))).toBe(true);
  });

  it("reclaims a conversation lease without waiting for the expired provider to settle", async () => {
    const { db, driver, agent, engine } = await setupConversation();
    const stalled = Promise.withResolvers<void>();
    const prompt = vi.spyOn(driver, "prompt").mockReturnValueOnce(stalled.promise);
    const task = engine.createTask({ ...request, agentId: agent.id, maxAttempts: 2, autoStart: true });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    const first = engine.getTask(task.id);
    const [firstRun] = db.listTaskRuns(task.id);
    db.upsertTask({ ...first, leaseExpiresAt: now });

    try {
      expect(engine.recoverExpiredLeases()).toMatchObject([{ id: task.id, status: "QUEUED", leaseOwner: null }]);
      await expect(waitForStatus(engine, task.id, "COMPLETED")).resolves.toMatchObject({ attemptCount: 2 });
      expect(db.listTaskRuns(task.id)).toMatchObject([{ id: firstRun.id, status: "FAILED" }, { status: "COMPLETED" }]);
    } finally {
      stalled.resolve();
    }
  });

  it("drains a task queued behind a chat run and journals both timelines separately", async () => {
    const { db, conversations, agent, engine } = await setupConversation();
    const conversation = conversations.createConversation(agent.id, "Review");
    const chat = conversations.startPromptRun(conversation.id, "Wait for approval");
    await waitForStatus(engine, chat.taskId, "WAITING_APPROVAL");
    const queued = engine.createTask({ ...request, agentId: agent.id, conversationId: conversation.id, autoStart: true });
    expect(engine.getTask(queued.id).status).toBe("QUEUED");
    await conversations.resolveApproval(db.listApprovals(chat.runId)[0].id, { approved: true });
    await waitForStatus(engine, queued.id, "COMPLETED");
    expect(updates(engine.getTaskEvents(chat.taskId))).toEqual(["RUNNING", "WAITING_APPROVAL", "RUNNING", "COMPLETED"]);
    expect(engine.getTaskEvents(queued.id).every(({ taskId, runId }) => taskId === queued.id && runId !== chat.runId)).toBe(true);
  });

  it("records observed use for the loaded version and learns unverified workflow candidates", async () => {
    const { db, files, driver, conversations, agent, engine } = await setupConversation();
    const skills = new SkillEngine(db, files);
    cleanups.push(() => skills.stop());
    const fields = {
      slug: "report-review", name: "Report review", description: "Review reports", scope: "user.global",
      ownerId: "user", markdownContent: "# Report review\n\n1. Confirm the quarter totals.",
    } as const;
    const skill = skills.createOrUpdateSkill(fields);
    skills.validateSkill(skill.id);
    skills.installSkill(skill.id, agent.id);
    const conversation = conversations.createConversation(agent.id, "Reporting");
    const guidance = "Repeatable report workflow\n1. Check quarter totals.\n2. Review the supporting ledger.";
    const output = vi.spyOn(driver, "subscribe").mockImplementationOnce(async (sessionId, emit) => {
      const original = SimulatedProviderDriver.prototype.subscribe.bind(driver);
      return original(sessionId, (event) => {
        if (event.type === "run_finished") {
          skills.createOrUpdateSkill({ ...fields, markdownContent: "# Revised\n\n1. Check the annual reports." });
          emit({ type: "message_delta", runId: event.runId, sessionId, delta: "I used the Report review skill." });
        }
        emit(event);
      });
    });
    const run = conversations.startPromptRun(conversation.id, guidance);
    await waitForStatus(engine, run.taskId, "COMPLETED");
    expect(output).toHaveBeenCalledOnce();
    expect(skills.getSkill(skill.id)).toMatchObject({ currentVersion: 2, metrics: {
      retrievedCount: 1, loadedCount: 1, usedCount: 1, succeededCount: 1, failedCount: 0,
    } });
    expect(db.sqlite.prepare(`
      SELECT usage.type, version.version FROM skill_usage_events AS usage
      JOIN cognition_skill_usage_versions AS version ON version.event_id = usage.id
      WHERE usage.skill_id = ? AND usage.run_id = ? ORDER BY usage.rowid
    `).all(skill.id, run.runId)).toEqual([
      { type: "retrieved", version: 1 }, { type: "loaded", version: 1 },
      { type: "used", version: 1 }, { type: "succeeded", version: 1 },
    ]);
    const [candidate] = skills.listSkills({ scope: "agent.private", ownerId: agent.id });
    expect(candidate).toMatchObject({
      sourceTaskId: run.taskId, validationStatus: "candidate", installedAgentIds: [], mirrorStatus: "synced",
      markdownContent: expect.stringContaining("Check quarter totals."),
    });
    expect(candidate.markdownContent).toContain(run.runId);
    expect(skills.extractCandidatesFromRun(run.runId)).toEqual([]);
    skills.validateSkill(skill.id);
    output.mockImplementationOnce(async (sessionId, emit) => {
      const original = SimulatedProviderDriver.prototype.subscribe.bind(driver);
      return original(sessionId, (event) => {
        if (event.type !== "run_finished") {
          emit(event);
          return;
        }
        emit({ type: "message_delta", runId: event.runId, sessionId, delta: "I used the Report review skill." });
        emit({ type: "run_failed", runId: event.runId, sessionId, error: "The ledger was unavailable" });
      });
    });
    const correction = conversations.startPromptRun(conversation.id, "Correction: use the revised annual report ledger instead.");
    await waitForStatus(engine, correction.taskId, "FAILED");
    expect(skills.getSkill(skill.id).metrics).toMatchObject({ usedCount: 2, failedCount: 1, succeededCount: 1 });
    expect(skills.listSkills({ scope: "agent.private", ownerId: agent.id })).toContainEqual(expect.objectContaining({
      sourceTaskId: correction.taskId, validationStatus: "candidate",
      markdownContent: expect.stringContaining("use the revised annual report ledger instead."),
    }));
  });

  it("reports provider startup failure on the claimed attempt and integrates installed verified skills", async () => {
    const { db, files, agents, driver, agent, engine } = await setupConversation();
    const skills = new SkillEngine(db, files);
    cleanups.push(() => skills.stop());
    const skill = skills.createOrUpdateSkill({
      slug: "report-review", name: "Report review", description: "Review reports", scope: "user.global",
      ownerId: "user", markdownContent: "# Report review\n\n1. Confirm the quarter totals.",
    });
    skills.validateSkill(skill.id);
    skills.installSkill(skill.id, agent.id);
    expect(agents.getAgent(agent.id).skillIds).toEqual([skill.id]);
    const create = vi.spyOn(driver, "createSession").mockRejectedValueOnce(new Error("Provider offline"));
    const prompt = vi.spyOn(driver, "prompt");
    const task = engine.createTask({ ...request, agentId: agent.id, autoStart: true });
    await expect(waitForStatus(engine, task.id, "FAILED")).resolves.toMatchObject({ errorMessage: "Provider offline" });
    expect(create.mock.calls[0][0].systemPrompt).not.toContain("Confirm the quarter totals.");
    expect(prompt).not.toHaveBeenCalled();
    engine.retryTask(task.id);
    await waitForStatus(engine, task.id, "COMPLETED");
    expect(prompt.mock.lastCall?.[1].text).toContain("Confirm the quarter totals.");
    expect(db.listTaskRuns(task.id)).toMatchObject([{ status: "FAILED", attempt: 1 }, { status: "COMPLETED", attempt: 2 }]);
  });
});

it.each(["completed","not_executed"] as const)("reconciles uncertain external writes before retrying (%s)", async outcome=>{
  const runner=vi.fn<TaskRunner>(()=>new Promise(()=>{}));
  const {db,engine}=setup(runner);
  const task=engine.createTask({...request,autoStart:true});
  await vi.waitFor(()=>expect(runner).toHaveBeenCalledOnce());
  const run=db.listTaskRuns(task.id)[0];
  db.upsertTaskRun({...run,traceSteps:[{id:"op",kind:"tool",label:"write",status:"running",startedAt:now,durationMs:0}]});
  db.sqlite.exec(`
    INSERT INTO mail_stream(key,workspace,peer,direction,scope,target) VALUES('s','w','p','in','chat:c','agent');
    INSERT INTO mail_entry(stream,position,id,body) VALUES('s',1,'req','{}');
  `);
  db.sqlite.prepare("INSERT INTO mail_execution(task,stream,request) VALUES(?,'s','req')").run(task.id);
  engine.reconcileStartup();
  engine.drainQueued();
  expect(()=>engine.retryTask(task.id)).toThrow("Verify");
  expect(runner).toHaveBeenCalledOnce();
  engine.verifyDelivery(task.id,outcome,"checked external receipt");
  await vi.waitFor(()=>expect(runner).toHaveBeenCalledTimes(outcome==="completed"?1:2));
  expect(()=>engine.verifyDelivery(task.id,outcome,"duplicate")).toThrow();
});

it.each(["draft", "dispatch", "message"])(
  "authorizes a hidden current run before its first reply (%s)",
  async (mode) => {
    const { db, agent, conversations, engine, journal, files } = await setupConversation();
    const main = conversations.createConversation(agent.id, "Main");
    const side = conversations.createSideThread(main.id, "Existing").conversation;
    const task = engine.createTask({
      agentId: agent.id,
      conversationId: main.id,
      title: "Wake",
      description: "Resume",
      source: "chat",
      autoStart: false,
    });
    const run = db.upsertTaskRun({
      id: "wake",
      taskId: task.id,
      agentId: agent.id,
      conversationId: main.id,
      attempt: 1,
      status: "RUNNING",
      providerId: agent.providerId,
      startedAt: now,
    });
    db.upsertConversation({ ...main, activeRunId: run.id });
    db.upsertMessage({ id: "prior", conversationId: main.id, role: "user", content: "old", createdAt: now });
    const service = new AssistantMessaging(db, journal, files);
    const tools = service.tools(run, 1, conversations, engine)!;
    const plan = vi.spyOn(db, "planTask");
    const send = () =>
      mode === "message"
        ? tools.messageWorkspace!(side.id, "Check")
        : tools.startTask!({
            title: "Plan",
            description: "Check",
            ...(mode === "dispatch" ? { newWorkspace: "New" } : {}),
          });
    const before = db.listTasks().length;
    let id: string;
    try {
      id = send().taskId;
    } catch (err) {
      expect(plan).toHaveBeenCalledOnce();
      expect(db.listTasks()).toHaveLength(before);
      throw err;
    }
    expect(send().taskId).toBe(id);
    const query = (floor: number, origin = run) =>
      db.listRequestedTasks(origin, { taskId: id, historyAfterSeq: floor, limit: 1 });
    expect(query(0)).toHaveLength(1);
    expect(query(1, { ...run, conversationId: side.id })).toHaveLength(0);
    expect(query(1, { ...run, agentId: "foreign" })).toHaveLength(0);
    expect(query(1, { ...run, id: "unrelated" })).toHaveLength(0);
    if (mode === "draft") {
      const follow = tools.startTask!({
        title: "Follow",
        description: "Next",
        sourceTaskId: id,
        threadId: side.id,
      });
      expect(tools.taskStatus(follow.taskId).task.id).toBe(follow.taskId);
      expect(db.taskSource(follow.taskId)).toBe(id);
    }
    const during = query(1);
    const status = () => tools.taskStatus(id);
    const immediate = (() => {
      try {
        return status().task.id;
      } catch {
        return null;
      }
    })();
    db.upsertConversation({ ...main, activeRunId: null });
    expect(query(1)).toHaveLength(0);
    const answer = db.upsertMessage({
      id: "answer",
      conversationId: main.id,
      runId: run.id,
      role: "assistant",
      content: "ok",
      createdAt: now,
    });
    expect(query(1)).toHaveLength(1);
    db.upsertConversation({ ...main, activeRunId: run.id });
    expect(query(answer.seq)).toHaveLength(0);
    expect(during).toHaveLength(1);
    expect(immediate).toBe(id);
    if (mode === "message") {
      const { UserInputs } = await import("../src/user-inputs.js");
      const { DispatchChain } = await import("../src/dispatch-chain.js");
      const inputs = new UserInputs(db.sqlite);
      const chain = new DispatchChain(db.sqlite);
      inputs.record(main.id, "followup");
      const beforeAck = tools.messageWorkspace!(side.id, "Before acknowledgement").taskId;
      db.upsertMessage({id:"followup",runId:run.id,conversationId:main.id,role:"user",content:"new",createdAt:now});
      const afterAck = tools.messageWorkspace!(side.id, "After acknowledgement").taskId;
      expect(chain.lineage(id)).toBe(task.id);
      expect(chain.lineage(beforeAck)).toBe(task.id);
      expect(chain.lineage(afterAck)).toBe("followup");
    }
  },
);

it("schedules three immediate turns then the oldest normal, and gates manual resume of paused wakes", async () => {
  const { DispatchChain } = await import("../src/dispatch-chain.js");
  const seen: string[] = [];
  const { db, engine } = setup(({task}) => { seen.push(task.id); });
  const chain = new DispatchChain(db.sqlite);
  const thread = db.upsertConversation({
    id: "workspace", agentId: request.agentId, title: "Workspace", workspacePath: "/workspace",
    compactionEpoch: 0, createdAt: now, updatedAt: now,
  }, {kind:"side"});
  chain.setLimit(5);
  for(const id of ["old","normal","i1","i2","i3","i4"]){
    engine.createTask({...request, conversationId:thread.id,autoStart:true},{id,deferStart:true,createdAt:now});
    chain.link(id,"root",id.startsWith("i")?"immediate":"normal");
  }
  engine.drainQueued();
  await waitForStatus(engine,"i4","COMPLETED");
  expect(seen).toEqual(["i1","i2","i3","old","i4"]);
  expect(chain.pending()).toMatchObject([{pending:1}]);
  expect(db.queuedTurns({},true)).toEqual([]);
  const load=vi.spyOn(db,"getTask");
  engine.drainQueued();
  expect(load).not.toHaveBeenCalledWith("normal");
  load.mockRestore();
  expect(()=>engine.resumeTask("normal")).toThrow();
  engine.controlWake("root",1,"continue","retry");
  await waitForStatus(engine,"normal","COMPLETED");
  expect(seen.at(-1)).toBe("normal");
});

it("retains the message result reference on its registered wait without a second wake", async () => {
  const { DispatchChain } = await import("../src/dispatch-chain.js");
  const { db, engine } = setup();
  const thread = db.upsertConversation({id:"chat", agentId:"agent", title:"Chat", workspacePath:"/workspace", compactionEpoch:0, createdAt:now, updatedAt:now}, {kind:"main"});
  const task = engine.createTask({...request, conversationId:thread.id});
  engine.startTask(task.id);
  await waitForStatus(engine, task.id, "COMPLETED");
  const [run] = db.listTaskRuns(task.id);
  const chain = new DispatchChain(db.sqlite);
  chain.link("wait", task.id, "normal");
  chain.trackSources("wait", ["sent"]);
  db.sqlite.prepare("INSERT INTO background_waits VALUES(?,?,?,?,0,0,'waiting',NULL)")
    .run("wait", run.conversationId, run.id, JSON.stringify({requestId:"sent",onComplete:"resume"}));
  const reply = db.upsertMessage({ id:"result", conversationId:run.conversationId, role:"assistant",
    content:"done", createdAt:now, assistantInteraction:{kind:"reply",requestId:"sent",peerName:"peer",peerAgentId:"other-agent"} });
  engine.respondToAssistantReply(reply);
  expect(db.getTask(reply.id)).toBeUndefined();
  expect(db.sqlite.prepare("SELECT result FROM wake_sources WHERE wait_id='wait'").get()?.result).toBe(reply.id);
});

it("merges claims before draining a remote cycle that missed a pause while offline", async () => {
  const { DispatchChain } = await import("../src/dispatch-chain.js");
  const { db, engine } = setup();
  const chain = new DispatchChain(db.sqlite);
  chain.setLimit(1);
  const task=engine.createTask({...request,autoStart:true},{deferStart:true});
  chain.link(task.id,"origin","normal");
  const update={cycle:2,state:"active" as const,claims:[{host:"A",wake:"a".repeat(64)}]};
  engine.syncWakeOrigin("origin","B","A",update);
  engine.syncWakeOrigin("origin","B","A",update);
  expect(chain.pending()).toMatchObject([{cycle:2,used:1,pending:1}]);
  expect(db.listTaskRuns(task.id)).toHaveLength(0);
  engine.syncWakeOrigin("origin","B","A",{...update,state:"stopped"});
  expect(db.getTask(task.id)?.status).toBe("CANCELLED");
  engine.syncWakeOrigin("origin","B","A",update);
  expect(db.getTask(task.id)?.status).toBe("CANCELLED");
});

it("cancels the waiting task before a missed pair of continues can drain on reconnect", async()=>{
  const {DispatchChain}=await import("../src/dispatch-chain.js");
  const {db,engine}=setup();
  const remote=setup();
  const a=new DispatchChain(db.sqlite), b=new DispatchChain(remote.db.sqlite,1);
  const task=engine.createTask({...request,autoStart:true},{deferStart:true});
  a.link(task.id,"root","normal");
  for(let cycle=1;cycle<=3;cycle++){
    b.acceptRemote("claimed"+cycle,{causalChainId:"root",cycle,urgency:"normal",parentEventId:"p"});
    expect(b.claim("claimed"+cycle)).toBe(true);
    b.acceptRemote("blocked"+cycle,{causalChainId:"root",cycle,urgency:"normal",parentEventId:"p"});
    expect(b.claim("blocked"+cycle)).toBe(false);
    b.control("root",cycle,cycle===3?"stop":"continue","remote"+cycle);
  }
  const stopped=b.snapshot("root","B");
  for(let n=0;n<5;n++)engine.syncWakeOrigin("root","A","B",stopped,"receiver");
  expect(db.getTask(task.id)?.status).toBe("CANCELLED");
  expect(db.listTaskRuns(task.id)).toHaveLength(0);
  expect(a.claim(task.id)).toBe(false);
});
