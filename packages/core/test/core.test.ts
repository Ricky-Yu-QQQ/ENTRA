import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MessageSchema, TaskEventSchema, type TaskEvent } from "@entra/contracts";
import { ProviderRegistry, SimulatedProviderDriver, type SessionConfig } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentService, ConversationService, EventJournal, ExecutionCoordinator, RunArtifacts } from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const directory = await mkdtemp(join(import.meta.dirname, ".entra-core-"));
  const files = new LocalFileStore(directory);
  const db = new EntraDatabase(join(directory, "test.sqlite"));
  const driver = new SimulatedProviderDriver({
    isolatedHomeDir: files.resolvePath("homes", "simulated"), tokenDelayMs: 1,
  });
  const agents = new AgentService(db, files, {
    simulatedProviders: true, registry: new ProviderRegistry([driver]),
  });
  const journal = new EventJournal(db);
  const execution = new ExecutionCoordinator(db, agents, journal);
  const conversations = new ConversationService(db, agents, execution);
  cleanups.push(async () => {
    try {
      await execution.shutdown();
    } finally {
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await agents.initialize();
  return { files, db, driver, agents, journal, conversations };
}

function waitForEvent(journal: EventJournal, runId: string, type: TaskEvent["type"]): Promise<TaskEvent> {
  return vi.waitFor(() => {
    const event = journal.listEventsSince(0, { runId }).find((item) => item.type === type);
    expect(event).toBeDefined();
    return TaskEventSchema.parse(event);
  }, { interval: 5, timeout: 3000 });
}

describe("EventJournal", () => {
  it("publishes committed events in SQLite order, even when a listener appends an event", () => {
    const db = new EntraDatabase();
    try {
      const journal = new EventJournal(db);
      const event = (id: string): Omit<TaskEvent, "seq"> => ({
        id, type: "task_updated", payload: {}, createdAt: new Date().toISOString(),
      });
      const received: TaskEvent[] = [];
      journal.subscribe((value) => {
        expect(db.getEvent(value.id)).toEqual(value);
        if (value.id === "first") journal.append(event("third"));
        throw new Error("Subscriber failed");
      });
      const unsubscribe = journal.subscribe((value) => received.push(value));
      expect(() => journal.commit((append) => {
        append(event("rolled-back"));
        throw new Error("Rollback");
      })).toThrow("Rollback");
      expect(received).toEqual([]);
      expect(journal.listEventsSince(0)).toEqual([]);
      expect(() => db.transaction(() => {
        journal.append(event("outer-rollback"));
        expect(received).toEqual([]);
        throw new Error("Outer rollback");
      })).toThrow("Outer rollback");
      expect(db.getEvent("outer-rollback")).toBeUndefined();
      journal.commit((append) => {
        append(event("first"));
        journal.append(event("second"));
        expect(received).toEqual([]);
      });
      unsubscribe();
      journal.append(event("fourth"));
      expect(received.map(({ id }) => id)).toEqual(["first", "second", "third"]);
      expect(journal.listEventsSince(received[0].seq, { limit: 2 })).toEqual(received.slice(1));
    } finally {
      db.close();
    }
  });
});

describe("AgentService", () => {
  it("provisions isolated homes and persists a reusable simulated workspace", async () => {
    const { agents, db, files } = await setup();
    const profiles = agents.listProviders();
    expect(profiles.map(({ id, status }) => [id, status])).toEqual([
      ["codex-app-server", "unavailable"], ["grok-acp", "unavailable"], ["simulated", "ready"],
    ]);
    expect(new Set(profiles.map(({ isolatedHomeDir }) => isolatedHomeDir)).size).toBe(3);
    for (const profile of profiles) {
      expect(profile.isolatedHomeDir).toBe(files.resolvePath("homes", profile.id));
      expect(statSync(join(profile.isolatedHomeDir, ".codex")).isDirectory()).toBe(true);
      expect(statSync(join(profile.isolatedHomeDir, ".grok")).isDirectory()).toBe(true);
    }
    expect(agents.listAgents()).toMatchObject([
      { name: "Codex Engineer", providerId: "simulated" },
      { name: "Grok Builder", providerId: "simulated" },
    ]);
    const custom = agents.createAgent({
      name: "  Custom agent  ", role: "Reviewer", description: "Review code", providerId: "simulated",
    });
    expect(custom).toMatchObject({ name: "Custom agent", role: "Reviewer", description: "Review code" });
    expect(statSync(custom.workspacePath).isDirectory()).toBe(true);
    const reopened = new AgentService(db, files, { simulatedProviders: true });
    await reopened.initialize();
    expect(reopened.listAgents()).toEqual(agents.listAgents());
    expect(reopened.getAgent(custom.id)).toEqual(custom);
  });

  it("falls back to the simulated provider after native initialization fails", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-core-"));
    const db = new EntraDatabase();
    cleanups.push(async () => {
      db.close();
      await rm(directory, { recursive: true, force: true });
    });
    const nativeDrivers = ["codex-app-server", "grok-acp"].map((id) => new SimulatedProviderDriver({ id }));
    for (const driver of nativeDrivers) vi.spyOn(driver, "initialize").mockRejectedValue(new Error("Binary unavailable"));
    const agents = new AgentService(db, new LocalFileStore(directory), {
      simulatedProviders: false, registry: new ProviderRegistry(nativeDrivers),
    });
    await agents.initialize();
    expect(nativeDrivers.every((driver) => vi.mocked(driver.initialize).mock.calls.length === 1)).toBe(true);
    expect(agents.listAgents().map((agent) => agent.providerId)).toEqual(["simulated", "simulated"]);
  });

  it("keeps starter conversations usable when simulated mode is enabled on an existing database", async () => {
    const { db, files } = await setup();
    const native = new AgentService(db, files, {
      simulatedProviders: false, registry: new ProviderRegistry([
        new SimulatedProviderDriver({ id: "codex-app-server" }),
        new SimulatedProviderDriver({ id: "grok-acp" }),
      ]),
    });
    await native.initialize();
    const [engineer] = native.listAgents();
    expect(engineer.providerId).toBe("codex-app-server");
    const custom = native.createAgent({ name: "Native reviewer", providerId: engineer.providerId });
    const demo = new AgentService(db, files, { simulatedProviders: true });
    await demo.initialize();
    expect(demo.getAgent(engineer.id)).toMatchObject({
      providerId: "simulated", workspacePath: engineer.workspacePath, createdAt: engineer.createdAt,
    });
    expect(demo.getAgent(custom.id)).toEqual(custom);
  });

  it("validates canonical workspaces and preserves provider authentication status", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-workspace-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const trusted = join(directory, "trusted");
    const untrusted = join(directory, "untrusted");
    await Promise.all([mkdir(trusted), mkdir(untrusted)]);
    const { db, files } = await setup();
    await symlink(files.dataDir, join(trusted, "storage-link"));
    await symlink(untrusted, join(trusted, "untrusted-link"));
    const grok = new SimulatedProviderDriver({ id: "grok-acp" });
    const probe = { ...await grok.initialize(), authStatus: "auth_required" as const };
    vi.spyOn(grok, "initialize").mockResolvedValue(probe);
    const agents = new AgentService(db, files, {
      registry: new ProviderRegistry([grok]), simulatedProviders: false, trustedWorkspaces: [trusted],
    });
    db.upsertProvider({ ...db.getProvider("codex-app-server")!, status: "disabled" });
    db.upsertProvider({ ...db.getProvider("grok-acp")!, args: ["acp"] });
    await agents.initialize();
    expect(db.getProvider("grok-acp")).toMatchObject({ status: "auth_required", args: ["agent", "stdio"] });
    const input = { name: "Workspace", providerId: "simulated" };
    expect(agents.createAgent({ ...input, workspacePath: trusted }).workspacePath).toBe(trusted);
    for (const workspacePath of [files.dataDir, join(trusted, "storage-link"), "/", "/etc", "/usr", homedir()]) {
      expect(() => agents.createAgent({ ...input, workspacePath })).toThrow("protected directory");
    }
    for (const workspacePath of [untrusted, join(trusted, "untrusted-link")]) {
      expect(() => agents.createAgent({ ...input, workspacePath })).toThrow("outside the trusted workspaces");
    }
  });
});

describe("ConversationService", () => {
  it("persists the run, session, streaming trace, and final assistant message", async () => {
    const { db, agents, journal, conversations } = await setup();
    const agent = agents.listAgents()[0];
    const conversation = conversations.createConversation(agent.id, "Workspace check");
    const run = conversations.startPromptRun(conversation.id, "Review with a diff, form and chart");
    expect(conversations.listMessages(conversation.id)).toMatchObject([{ role: "user", runId: run.runId }]);
    expect(() => conversations.startPromptRun(conversation.id, "Overlapping run")).toThrow("already has an active run");
    const tool = await waitForEvent(journal, run.runId, "tool_call");
    expect(tool.payload.step).toMatchObject({ kind: "tool", label: "inspect_workspace" });

    const terminal = await waitForEvent(journal, run.runId, "run_finished");
    const history = journal.listEventsSince(0, { runId: run.runId });
    expect(history[0]).toMatchObject({ type: "run_started", ...run });
    const content = history.filter(({ type }) => type === "message_delta").map(({ payload }) => payload.delta).join("");
    const [, assistant] = conversations.listMessages(conversation.id);
    expect(MessageSchema.parse(terminal.payload.message)).toEqual(assistant);
    expect(assistant).toMatchObject({
      content, role: "assistant", runId: run.runId,
      artifacts: [{ kind: "diff" }],
      a2uiSurfaces: [{ version: "0.9.1" }, { version: "0.9.1" }],
      traceMetrics: { outputTokens: expect.any(Number), cacheHitRate: expect.any(Number) },
      traceSteps: expect.arrayContaining([{ ...tool.payload.step as object, status: "completed", durationMs: expect.any(Number),
        detail: "Simulated workspace inspection complete." }]),
    });
    const trace = conversations.getRunTrace(run.runId);
    expect(trace.traceSteps).toEqual(assistant.traceSteps);
    expect(trace.traceMetrics).toEqual(assistant.traceMetrics);
    expect(trace.run).toMatchObject({ status: "COMPLETED", sessionId: expect.any(String), finishedAt: terminal.createdAt });
    expect(db.getAgentSession(trace.run.sessionId!)).toMatchObject({ status: "idle", agentId: agent.id, providerId: "simulated" });
    expect(db.getTask(run.taskId)?.status).toBe("COMPLETED");
    expect(db.getConversation(conversation.id)?.activeRunId).toBeNull();
  });

  it("resumes only the same conversation and supplies context after a resume failure", async () => {
    const { agents, db, driver, journal, conversations } = await setup();
    const create = vi.spyOn(driver, "createSession");
    const resume = vi.spyOn(driver, "resume");
    const prompt = vi.spyOn(driver, "prompt");
    const agent = agents.listAgents()[0];
    const conversation = conversations.createConversation(agent.id, "Continuity");
    const other = conversations.createConversation(agent.id, "Independent");
    const run = async (id: string, text: string) => {
      const { runId } = conversations.startPromptRun(id, text);
      await waitForEvent(journal, runId, "run_finished");
      return conversations.getRunTrace(runId).run.sessionId!;
    };
    const sessionId = await run(conversation.id, "Remember the cedar tree");
    const otherId = await run(other.id, "Remember the oak tree");
    expect(otherId).not.toBe(sessionId);
    expect(await run(conversation.id, "Continue")).toBe(sessionId);
    expect(create).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ sessionId }));
    expect(prompt.mock.lastCall?.[1].text).toBe("Continue");

    resume.mockRejectedValueOnce(new Error("Native session expired"));
    expect(await run(conversation.id, "Finish the review")).not.toBe(sessionId);
    expect(db.getAgentSession(sessionId)?.status).toBe("invalid");
    const input = prompt.mock.lastCall?.[1].text;
    expect(input).toContain("user: Remember the cedar tree");
    expect(input).toContain("Current user request:\nFinish the review");
    expect(input).not.toContain("oak");
    expect(conversations.listMessages(conversation.id).map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("uses isolated Git worktrees and snapshots bounded diffs and regular files", async () => {
    const repository = await mkdtemp(join(import.meta.dirname, ".entra-repo-"));
    cleanups.push(() => rm(repository, { recursive: true, force: true }));
    await writeFile(join(repository, "tracked.txt"), "original\n");
    execFileSync("git", ["init", "-q"], { cwd: repository });
    execFileSync("git", ["add", "tracked.txt"], { cwd: repository });
    execFileSync("git", ["-c", "user.name=Entra Test", "-c", "user.email=entra@example.com", "commit", "-qm", "Initial"],
      { cwd: repository });
    const { agents, files, driver, journal, conversations } = await setup();
    const agent = agents.createAgent({ name: "Git agent", providerId: "simulated", workspacePath: repository });
    const conversation = conversations.createConversation(agent.id, "Git");
    const create = vi.spyOn(driver, "createSession");
    const prompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementationOnce(async (id, input) => {
      const { worktreePath } = create.mock.lastCall![0];
      expect(worktreePath).toBeTruthy();
      await Promise.all([
        writeFile(join(worktreePath!, "tracked.txt"), "changed\n"),
        writeFile(join(worktreePath!, "new.txt"), "new file\n"),
        writeFile(join(worktreePath!, "large.bin"), Buffer.alloc(1024 * 1024 + 1)),
        symlink(join(repository, "tracked.txt"), join(worktreePath!, "unsafe.txt")),
      ]);
      await prompt(id, input);
    });
    const { runId } = conversations.startPromptRun(conversation.id, "Review files");
    const terminal = await waitForEvent(journal, runId, "run_finished");
    expect(conversations.getRunTrace(runId).run.worktreePath).toBe(create.mock.lastCall?.[0].worktreePath);
    expect(await readFile(join(repository, "tracked.txt"), "utf8")).toBe("original\n");
    const refs = MessageSchema.parse(terminal.payload.message).artifacts;
    expect(refs.map(({ name, kind }) => [name, kind])).toEqual([
      ["Workspace changes.diff", "diff"], ["tracked.txt", "file"], ["new.txt", "file"],
    ]);
    const artifacts = new RunArtifacts(files);
    expect(artifacts.read(refs[0].id).content.toString()).toContain("+changed");
    expect(artifacts.read(refs[2].id).content.toString()).toBe("new file\n");
    const next = conversations.startPromptRun(conversation.id, "Review again");
    await waitForEvent(journal, next.runId, "run_finished");
    expect(conversations.getRunTrace(next.runId).run.worktreePath).toBe(conversations.getRunTrace(runId).run.worktreePath);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("carries conversation context for sessions without native resume", async () => {
    const { agents, driver, journal, conversations } = await setup();
    const create = driver.createSession.bind(driver);
    vi.spyOn(driver, "createSession").mockImplementation(async (config) => ({
      ...await create(config), supportsResume: false,
    }));
    const resume = vi.spyOn(driver, "resume");
    const prompt = vi.spyOn(driver, "prompt");
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Continuity");
    const first = conversations.startPromptRun(conversation.id, "Review the spruce tree");
    await waitForEvent(journal, first.runId, "run_finished");
    const next = conversations.startPromptRun(conversation.id, "Keep reviewing");
    await waitForEvent(journal, next.runId, "run_finished");
    expect(resume).not.toHaveBeenCalled();
    expect(prompt.mock.lastCall?.[1].text).toContain("user: Review the spruce tree");
    expect(conversations.getRunTrace(next.runId).run.sessionId).not.toBe(conversations.getRunTrace(first.runId).run.sessionId);
  });

  it("settles provider-originated approval resolutions and normalizes omitted cache metrics", async () => {
    const { db, agents, driver, journal, conversations } = await setup();
    const subscribe = driver.subscribe.bind(driver);
    vi.spyOn(driver, "subscribe").mockImplementation((sessionId, handler) => subscribe(sessionId, (event) => {
      if (event.type === "trace_metrics") {
        const { cachedInputTokens: _cached, cacheHitRate: _rate, ...metrics } = event.metrics;
        handler({ ...event, metrics });
      } else {
        handler(event);
      }
      if (event.type === "approval_requested") {
        handler({ type: "approval_resolved", sessionId, runId: event.runId, approvalId: event.approvalId, decision: "cancelled" });
      }
    }));
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Provider resolution");
    const { runId } = conversations.startPromptRun(conversation.id, "Ask for approval");
    const resolved = await waitForEvent(journal, runId, "approval_resolved");
    const approval = db.listApprovals(runId)[0];
    expect(resolved.payload).toMatchObject({ approvalId: approval.id, decision: "cancelled", approval: { status: "rejected" } });
    expect(conversations.getRunTrace(runId)).toMatchObject({
      run: { status: "RUNNING" }, traceMetrics: { cachedInputTokens: 0, cacheHitRate: 0 },
      traceSteps: expect.arrayContaining([expect.objectContaining({ id: approval.id, status: "failed" })]),
    });
    await conversations.cancelRun(conversation.id);
    expect(journal.listEventsSince(0, { runId }).filter(({ type }) => type === "approval_resolved")).toHaveLength(1);
  });

  it("forwards an approval once and retains the first decision across retries", async () => {
    const { db, agents, driver, journal, conversations } = await setup();
    const forward = vi.spyOn(driver, "resolveApproval");
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Approval");
    const { runId } = conversations.startPromptRun(conversation.id, "Request approval for the review");
    const requested = await waitForEvent(journal, runId, "approval_requested");
    const approvalId = requested.payload.approvalId as string;
    expect(conversations.getRunTrace(runId).run.status).toBe("WAITING_APPROVAL");
    const [approved, retried] = await Promise.all([
      conversations.resolveApproval(approvalId, { approved: true, parameters: { scope: "review" }, note: "Go ahead" }),
      conversations.resolveApproval(approvalId, { approved: false, note: "Different decision" }),
    ]);
    expect(retried).toEqual(approved);
    expect(db.getApproval(approvalId)).toEqual(approved);
    expect(approved).toMatchObject({ id: approvalId, status: "approved", resolutionNote: "Go ahead" });
    expect(forward).toHaveBeenCalledExactlyOnceWith(conversations.getRunTrace(runId).run.sessionId,
      expect.any(String), "approved");
    const resolved = await waitForEvent(journal, runId, "approval_resolved");
    expect(resolved.payload).toEqual({ approvalId, approval: approved, parameters: { scope: "review" } });
    const terminal = await waitForEvent(journal, runId, "run_finished");
    expect(resolved.seq).toBeLessThan(terminal.seq);
    expect(journal.listEventsSince(resolved.seq, { runId }).some((item) => item.type === "approval_resolved")).toBe(false);
  });

  it("cancels a provider turn, resolves outstanding approvals, and permits the next run", async () => {
    const { db, agents, driver, journal, conversations } = await setup();
    const cancel = vi.spyOn(driver, "cancel");
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Cancellation");
    const run = conversations.startPromptRun(conversation.id, "Wait for approval");
    await waitForEvent(journal, run.runId, "approval_requested");
    expect(await conversations.cancelRun(conversation.id)).toBe(true);
    expect(await conversations.cancelRun(conversation.id)).toBe(false);
    const terminal = await waitForEvent(journal, run.runId, "run_cancelled");
    const sessionId = conversations.getRunTrace(run.runId).run.sessionId;
    expect(cancel).toHaveBeenCalledWith(sessionId);
    expect(db.getTask(run.taskId)?.status).toBe("CANCELLED");
    expect(db.listApprovals(run.runId)).toMatchObject([{ status: "rejected" }]);
    expect(conversations.listMessages(conversation.id)[1]).toEqual(terminal.payload.message);
    const next = conversations.startPromptRun(conversation.id, "Continue the review");
    expect((await waitForEvent(journal, next.runId, "run_finished")).seq).toBeGreaterThan(terminal.seq);
  });

  it("closes a session opened after cancellation without submitting the prompt", async () => {
    const { agents, driver, journal, conversations } = await setup();
    const create = driver.createSession.bind(driver);
    const close = vi.spyOn(driver, "close");
    const prompt = vi.spyOn(driver, "prompt");
    let releaseSession: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => { releaseSession = resolve; });
    const open = vi.spyOn(driver, "createSession").mockImplementation(async (config: SessionConfig) => {
      await ready;
      return create(config);
    });
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Opening a session");
    const { runId } = conversations.startPromptRun(conversation.id, "Review");
    try {
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      expect(await conversations.cancelRun(conversation.id)).toBe(true);
      expect((await waitForEvent(journal, runId, "run_cancelled")).payload.message).toMatchObject({ content: "" });
    } finally {
      releaseSession!();
    }
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(prompt).not.toHaveBeenCalled();
    expect(conversations.getRunTrace(runId).run.sessionId).toBeNull();
  });

  it("records provider startup failures and clears the active run", async () => {
    const { db, agents, driver, journal, conversations } = await setup();
    vi.spyOn(driver, "createSession").mockRejectedValueOnce(new Error("Provider disconnected"));
    const conversation = conversations.createConversation(agents.listAgents()[0].id, "Failure");
    const { runId, taskId } = conversations.startPromptRun(conversation.id, "Review");
    const event = await waitForEvent(journal, runId, "run_failed");
    expect(event.payload.error).toBe("Provider disconnected");
    expect(db.getTask(taskId)).toMatchObject({ status: "FAILED", errorMessage: "Provider disconnected" });
    expect(db.getConversation(conversation.id)?.activeRunId).toBeNull();
    expect(conversations.listMessages(conversation.id)).toMatchObject([{ role: "user" }, { role: "assistant" }]);
  });
});
