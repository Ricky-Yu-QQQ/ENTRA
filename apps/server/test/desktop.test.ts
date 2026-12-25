import { DatabaseSync } from "node:sqlite";
import { seedObligation } from "./fixtures/legacy-obligation.js";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuleAssistedDreamProvider, type AuditedDreamRun } from "@entra/cognition";
import { AssistantChatSchema, DailyTokenUsageSchema, MemoryItemSchema, RunnerLoginSchema, restrictedUsageId, workspaceItemId, type Approval, type DailyTokenUsage, type Message, type TaskEvent } from "@entra/contracts";
import { TaskEngine } from "@entra/core";
import { AntigravityAcpDriver, CodexAppServerDriver, GrokAcpDriver, SimulatedProviderDriver, type AcpMcpServer } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { StdioRpc } from "../../../packages/providers/src/stdio-rpc.js";
import { createEntraServer } from "../src/app.js";
import { WorkspaceWire } from "../src/workspace-wire.js";
import { LocalRunMcp } from "../src/local-mcp.js";

it("continues a desktop conversation on another runner and keeps the user's selection after restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-runner-test-"));
  const database = new EntraDatabase(join(dataDir, "entra.sqlite"));
  // Both profiles run entirely in process, including the starter agent's preferred runner.
  database.upsertProvider({
    id: "codex-app-server",
    name: "Test runner",
    kind: "simulated",
    command: "",
    args: [],
    isolatedHomeDir: dataDir,
    isolationMode: "l1-home",
    status: "ready",
    updatedAt: new Date().toISOString(),
    capabilities: {
      nativeSystemPrompt: true,
      projectInstructions: true,
      supportsResume: true,
      supportsSteer: false,
      supportsMcp: false,
      supportsMediaInput: false,
      reportsCacheMetrics: true,
    },
  });
  database.close();
  const options = {
    dataDir,
    simulatedProviders: true,
    worktrees: false,
    dreamOnRunFinished: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    acpProviders: [],
  };
  let app = createEntraServer(options);
  const prompts = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
  async function request(
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: Record<string, string>,
    status = 200,
  ) {
    const response = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${app.authToken}` },
      payload,
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { agent: { id: agentId } } = await request("POST", "/api/agents", {
      name: "Runner tester", providerId: "codex-app-server",
    }, 201);
    const { conversation } = await request(
      "POST",
      "/api/conversations",
      { agentId, title: "Continue this conversation" },
      201,
    );
    const path = `/api/conversations/${conversation.id}`;
    await request("POST", `${path}/prompt`, { content: "Remember blue-river." }, 202);
    expect(app.beginDesktopShutdown()).toBe(false);
    await request("PATCH", `/api/agents/${agentId}/provider`, { providerId: "simulated" }, 409);
    await vi.waitFor(async () => expect((await request("GET", `${path}/messages`)).messages).toHaveLength(2), {
      timeout: 6000,
    });
    await request("PATCH", `/api/agents/${agentId}/provider`, { providerId: "unavailable-profile" }, 503);
    expect(
      (await request("PATCH", `/api/agents/${agentId}/provider`, { providerId: "simulated" })).agent,
    ).toMatchObject({ id: agentId, providerId: "simulated" });
    const snapshot = await request("GET", "/api/conversations?cursor=1");
    expect(snapshot).toMatchObject({
      journalGeneration: expect.any(String),
      maxSeq: expect.any(Number),
      conversations: [{ id: conversation.id, agentId }],
    });
    expect(app.beginDesktopShutdown()).toBe(true);
    await request("POST", `${path}/prompt`, { content: "Arriving during desktop shutdown." }, 503);
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    expect(
      (await request("GET", "/api/agents")).agents.find((a: { id: string }) => a.id === agentId).providerId,
    ).toBe("simulated");
    await request("POST", `${path}/prompt`, { content: "What did I ask you to remember?" }, 202);
    await vi.waitFor(async () => expect((await request("GET", `${path}/messages`)).messages).toHaveLength(4), {
      timeout: 6000,
    });
    expect(prompts.mock.calls.at(-1)?.[1].text).toContain('"role":"user","excerpt":"Remember blue-river."');
  } finally {
    prompts.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("edits the bot profile and its workspace instructions while preserving conversation history", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-bot-profile-"));
  const app = createEntraServer({
    dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
  });
  const sessions = vi.spyOn(SimulatedProviderDriver.prototype, "createSession");
  async function request(method: "GET" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { agent } = await request("POST", "/api/agents", {
      name: "Briefing bot", description: "Old profile", providerId: "simulated", avatarId: "jade",
    }, 201);
    const { conversation } = await request("POST", "/api/conversations", { agentId: agent.id, title: "Briefing" }, 201);
    expect(await request("POST", "/api/conversations", {agentId:agent.id,title:agent.name,ensureMain:true},201))
      .toMatchObject({conversation:{id:conversation.id},thread:{kind:"main"}});
    const profile = `/api/agents/${agent.id}`;
    const instructions = `${profile}/instructions`;
    const file = join(agent.workspacePath, "AGENTS.md");
    const chat = `/api/conversations/${conversation.id}`;
    const submit = async (content: string, count: number) => {
      await request("POST", `${chat}/prompt`, { content }, 202);
      await vi.waitFor(async () => {
        const { conversations } = await request("GET", "/api/conversations");
        expect(conversations.find((row: { id: string }) => row.id === conversation.id)?.activeRunId).toBeFalsy();
        expect((await request("GET", `${chat}/messages`)).messages).toHaveLength(count);
      }, { timeout: 6000 });
    };

    expect(await request("GET", instructions)).toEqual({ content: "", version: null });
    const first = "Retain a short source list.\n";
    const saved = await request("PATCH", instructions, { content: first, expectedVersion: null });
    expect(await readFile(file, "utf8")).toBe(first);
    await submit("Build the first briefing", 2);
    expect(sessions.mock.lastCall?.[0].systemPrompt).toContain(first.trim());

    await request("PATCH", profile, { name: " " }, 400);
    await request("PATCH", profile, { workspacePath: dataDir }, 400);
    await request("PATCH", profile, { avatarId: "invalid" }, 400);
    await request("PATCH", profile, { avatarDesign: { shape: "cat" } }, 400);
    const avatarDesign = { shape: "cat", accessory: "bowtie", brows: "raised", eyes: "classic", glasses: "round", material: "toon" };
    const appearance = await request("PATCH", profile, { avatarId: "iris", avatarDesign });
    expect(appearance.agent).toMatchObject({ id: agent.id, name: "Briefing bot", description: "", avatarId: "iris", avatarDesign });
    await request("PATCH", profile, { description: "Track the project notes." }, 400);
    const profileChange = await request("PATCH", profile, { name: "  Project desk  " });
    expect(profileChange.agent).toMatchObject({
      id: agent.id, name: "Project desk", workspacePath: agent.workspacePath,
      providerId: "simulated", avatarId: "iris", avatarDesign,
    });

    const external = "Group sources by date.\r\n";
    await writeFile(file, external);
    await request("PATCH", instructions, { content: "Stale edit", expectedVersion: saved.version }, 409);
    expect(await readFile(file, "utf8")).toBe(external);
    const latest = await request("GET", instructions);
    const next = "List each source's date.\r\n";
    await request("PATCH", instructions, { content: next, expectedVersion: latest.version });
    expect(await readFile(file, "utf8")).toBe(next);
    await submit("Continue the briefing", 4);
    expect(sessions.mock.lastCall?.[0].systemPrompt).toContain(next.trim());
    expect(sessions.mock.lastCall?.[0].systemPrompt).not.toContain("Old profile");
    expect(sessions.mock.lastCall?.[0].systemPrompt).toContain("Project desk");
    expect((await request("GET", `${chat}/messages`)).messages[0].content).toBe("Build the first briefing");

    const { agent: other } = await request("POST", "/api/agents", { name: "Other bot", providerId: "simulated" }, 201);
    const otherInstructions = `/api/agents/${other.id}/instructions`;
    await symlink(file, join(other.workspacePath, "AGENTS.md"));
    await request("GET", otherInstructions, undefined, 422);
    await request("PATCH", otherInstructions, { content: "Replace another workspace's rules", expectedVersion: null }, 422);
    expect(await readFile(file, "utf8")).toBe(next);
  } finally {
    sessions.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});


it("reserves gray avatars for offline state on both creation routes without rejecting stored profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-bot-colors-"));
  const fixture = await nativeRunnerFixture(root);
  const app = createEntraServer(fixture.options);
  try {
    await fixture.install("codex");
    const profile = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await app.ready();
    const headers = { authorization: `Bearer ${app.authToken}` };
    const design = { shape: "orb", eyes: "glance", brows: "none", accessory: "none", material: "plush", tint: "#919191" };
    const bot = { name: "Color test", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "en" };
    for (const route of ["/api/agents", "/api/agents/workspace-create"]) {
      const payload = { ...bot, avatarDesign: design, ...(route.endsWith("workspace-create") ? { requestId: randomUUID() } : {}) };
      const result = await app.inject({ method: "POST", url: route, headers, payload });
      expect(result.statusCode, result.body).toBe(400);
      expect(result.json().message).toContain("Gray");
    }
    const created = await app.inject({ method: "POST", url: "/api/agents", headers, payload: bot });
    expect(created.statusCode, created.body).toBe(201);
    const updated = await app.inject({ method: "PATCH", url: "/api/agents/" + created.json().agent.id,
      headers, payload: { avatarDesign: design } });
    expect(updated.json().agent.avatarDesign.tint).toBe(design.tint);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("uses persisted workspace models for concurrent prompts and scheduled turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-workspace-runtime-"));
  const fixture = await nativeRunnerFixture(root, { supportsForks: true, antigravity:true });
  const providerId = "codex-app-server";
  const held = Promise.withResolvers<void>();
  const driver = CodexAppServerDriver.prototype;
  const prompt = driver.prompt;
  const prompts = vi.spyOn(driver, "prompt").mockImplementation(async function (session, input) {
    if (input.text.includes("Hold this independent turn")) await held.promise;
    await prompt.call(this, session, input);
  });
  const wire = vi.spyOn(StdioRpc.prototype, "request");
  let app = createEntraServer(fixture.options);
  async function api(method: "GET" | "POST" | "PATCH", path: string, status = 200, payload?: object) {
    const result = await app.inject({ method, url: `/api/${path}`, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(result.statusCode, result.body).toBe(status);
    return result.json();
  }
  const start = async (id: string, content: string) => (await api("POST", `conversations/${id}/prompt`, 202, { content })).runId;
  const finish = (id: string) => vi.waitFor(async () => {
    const { run } = await api("GET", `runs/${id}/trace`);
    expect(run.status, JSON.stringify(run)).toBe("COMPLETED");
    return run;
  }, { timeout: 4000 });
  const change = (id: string, runtime: object | null, status = 200) =>
    api("PATCH", `conversations/${id}/runtime`, status, { runtime });
  const deep = { providerId, modelName: "codex-deep" };
  const fast = { providerId, modelName: "codex-fast" };
  try {
    await fixture.install("codex");
    await fixture.install("grok");
    const profile = join(fixture.dataDir, "homes", providerId, ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await fixture.install("agy");
    await writeFile(join(root,"bin","agy.fixture"),'{"fixture":true}');
    const agyProfile = join(fixture.dataDir,"homes","antigravity-acp",".profile");
    await mkdir(join(agyProfile,".data"),{recursive:true});
    await writeFile(join(agyProfile,"auth.json"),'{"fixture":true}',{mode:0o600});
    const grokProfile = join(fixture.dataDir, "homes", "grok-acp", ".profile");
    await mkdir(grokProfile, { recursive: true });
    await writeFile(join(grokProfile, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await app.ready();
    const { agent, conversation: main } = await api("POST", "agents", 201, {
      name: "Runtime tester", ...deep, reasoningEffort: "high", greetingLanguage: "en",
    });
    const workspace = async (title: string) => (await api("POST", `conversations/${main.id}/side-threads`, 201, { title })).conversation;
    const independent = await workspace("Independent");
    const inherited = await workspace("Inherited");
    expect(agent.workspaceRuntime).toEqual({ ...deep, reasoningEffort: "high" });
    expect(agent.memoryRuntime).toBeNull();
    const memoryPath = "agents/"+agent.id+"/memory-runtime";
    await api("PATCH",memoryPath,409,{runtime:fast});
    expect((await api("PATCH",memoryPath,200,{runtime:null})).agent.memoryRuntime).toBeNull();
    expect(inherited.runtimeOverride).toEqual(agent.workspaceRuntime);
    await change(inherited.id, null);
    await change(main.id, deep, 409);
    await change(independent.id, { ...fast, reasoningEffort: "high" }, 400);
    const first = await finish(await start(independent.id, "Keep the independent ledger green."));
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBe("high");
    await change(independent.id, fast);
    const second = await finish(await start(independent.id, "Read the independent ledger again."));
    expect(wire.mock.calls.filter(([method]) => method === "thread/start").at(-1)?.[1]?.model).toBe("codex-fast");
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBeUndefined();
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(prompts.mock.lastCall?.[1].text).toContain("Keep the independent ledger green.");

    const active = await start(independent.id, "Hold this independent turn");
    await vi.waitFor(() => expect(prompts.mock.lastCall?.[1].runId).toBe(active));
    await change(independent.id, null, 409);
    const inheritedRun = await finish(await start(inherited.id, "Keep the inherited ledger blue."));
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBe("high");
    expect(inheritedRun.sessionId).not.toBe(second.sessionId);
    expect(prompts.mock.lastCall?.[1].text).not.toContain("independent ledger");
    await api("PATCH", `agents/${agent.id}/provider`, 200, { ...deep, reasoningEffort: "medium" });
    const defaults = `agents/${agent.id}/workspace-runtime`;
    expect((await workspace("After main change")).runtimeOverride).toEqual(agent.workspaceRuntime);
    await api("PATCH", defaults, 400, { ...fast, reasoningEffort: "high" });
    await api("PATCH", defaults, 400, { ...fast, modelName: "missing" });
    await api("PATCH", defaults, 200, fast);
    expect((await workspace("New default")).runtimeOverride).toMatchObject(fast);
    await api("PATCH", defaults, 200, agent.workspaceRuntime);
    held.resolve();
    expect((await finish(active)).sessionId).toBe(second.sessionId);
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBeUndefined();
    expect((await finish(await start(inherited.id, "Continue the inherited ledger."))).sessionId).not.toBe(inheritedRun.sessionId);
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBe("medium");

    await app.close();
    app = createEntraServer(fixture.options);
    await app.ready();
    expect((await api("GET", "conversations")).conversations).toContainEqual(expect.objectContaining({
      id: independent.id, runtimeOverride: expect.objectContaining(fast),
    }));
    expect((await finish(await start(independent.id, "Resume the saved independent ledger."))).sessionId).toBe(second.sessionId);
    const archivePath = `conversations/${independent.id}/archive`;
    expect((await api("PATCH",archivePath,200,{archived:true})).thread.archivedAt).toBeTruthy();
    expect((await api("PATCH",archivePath,200,{archived:false})).thread.archivedAt).toBeNull();
    const reopened = await finish(await start(independent.id,"Continue the reopened independent ledger."));
    expect(reopened.sessionId).toBe(second.sessionId);
    expect(wire.mock.calls.filter(([method])=>method==="turn/start").at(-1)?.[1]?.effort).toBeUndefined();
    const { messages } = await api("GET", `conversations/${independent.id}/messages`);
    const { conversation: branch } = await api("POST", `conversations/${independent.id}/side-threads`, 201, {
      title: "Inherited branch", branchMessageId: messages.at(-1).id,
    });
    const priorForks = wire.mock.calls.filter(([method]) => method === "thread/fork").length;
    await finish(await start(branch.id, "Read the ledger in this new branch."));
    expect(wire.mock.calls.filter(([method]) => method === "thread/fork")).toHaveLength(priorForks);
    expect(wire.mock.calls.filter(([method]) => method === "thread/start").at(-1)?.[1]?.model).toBe("codex-deep");
    expect(prompts.mock.lastCall?.[1].text).toContain("Keep the independent ledger green.");

    await change(independent.id, { providerId: "grok-acp", modelName: "grok-deep", reasoningEffort: "high" });
    const { task } = await api("POST", "tasks", 201, {
      agentId: agent.id, conversationId: independent.id, title: "Ledger audit", description: "Check the saved ledger.", autoStart: true,
    });
    await vi.waitFor(async () => expect((await api("GET", `tasks/${task.id}`)).task.status).toBe("COMPLETED"), { timeout: 4000 });
    const { events }: { events: TaskEvent[] } = await api("GET", `tasks/${task.id}/events`);
    const scheduledRun = await finish(events.find(({ type }) => type === "run_started")!.runId!);
    expect(scheduledRun).toMatchObject({ conversationId: independent.id, providerId: "grok-acp" });
    expect(wire.mock.calls).toContainEqual(["session/set_config_option", expect.objectContaining({ configId: "model", value: "grok-deep" })]);
    expect(wire.mock.calls).toContainEqual(["session/set_config_option", expect.objectContaining({ configId: "reasoning_effort", value: "high" })]);
    expect((await change(independent.id, null)).conversation.runtimeOverride).toBeNull();
    const resumed = await finish(await start(independent.id, "Continue using the Bot default."));
    expect(resumed.sessionId).not.toBe(second.sessionId);
    expect(wire.mock.calls.filter(([method]) => method === "thread/start").at(-1)?.[1]?.model).toBe("codex-deep");
    expect(wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]?.effort).toBe("medium");
    // The scheduled task can wake the main Bot after the workspace prompt.
    const resumedInput = prompts.mock.calls.find(([, input]) => input.runId === resumed.id)?.[1].text;
    expect(resumedInput).toContain("Keep the independent ledger green.");
    expect(resumedInput).not.toContain("inherited ledger blue");
    const retryWorkspace=await workspace("Failed then resumed");
    await change(retryWorkspace.id,{...deep,reasoningEffort:"high"});
    const failedId=await start(retryWorkspace.id,"Fixture failed reply: Model unavailable on this host");
    await vi.waitFor(async()=>{
      const {run}=await api("GET","runs/"+failedId+"/trace");
      expect(run.status).toBe("FAILED");
      const stored=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
      try{expect(stored.getTask(run.taskId)?.errorMessage).toContain("Model unavailable");}finally{stored.close()}
    },{timeout:4000});
    const retryFrom=wire.mock.calls.length;
    const retried=await finish(await start(retryWorkspace.id,"Retry the saved selection."));
    expect(retried.providerId).toBe(providerId);
    expect(wire.mock.calls.slice(retryFrom)).toContainEqual(["turn/start",expect.objectContaining({effort:"high"})]);
    expect((await api("GET","conversations")).conversations).toContainEqual(expect.objectContaining({
      id:retryWorkspace.id,runtimeOverride:expect.objectContaining({...deep,reasoningEffort:"high"})
    }));
    const agy = {providerId:"antigravity-acp",modelName:"gemini-4-hydrogen",reasoningEffort:"high"};
    await api("PATCH",defaults,200,agy);
    const third = await workspace("Third runtime");
    expect(third.runtimeOverride).toMatchObject(agy);
    const from = wire.mock.calls.length;
    expect(await finish(await start(third.id,"Check the installation."))).toMatchObject({providerId:agy.providerId});
    expect(wire.mock.calls.slice(from)).toContainEqual(["session/set_config_option",expect.objectContaining({value:agy.modelName})]);
    expect((await api("GET","conversations")).conversations).toContainEqual(expect.objectContaining({id:independent.id,runtimeOverride:null}));
  } finally {
    held.resolve();
    await app.close();
    prompts.mockRestore();
    wire.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("applies explicit and inherited reasoning effort on first turn of draft workspaces", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-draft-effort-"));
  const fixture = await nativeRunnerFixture(root);
  const providerId = "codex-app-server";
  const deep = { providerId, modelName: "codex-deep" };
  const fast = { providerId, modelName: "codex-fast" };
  const wire = vi.spyOn(StdioRpc.prototype, "request");
  const app = createEntraServer(fixture.options);
  async function api(method: "GET" | "POST" | "PATCH", path: string, status = 200, payload?: object) {
    const result = await app.inject({ method, url: `/api/${path}`, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(result.statusCode, result.body).toBe(status);
    return result.json();
  }
  const start = async (id: string, content: string) => (await api("POST", `conversations/${id}/prompt`, 202, { content })).runId;
  const finish = (id: string) => vi.waitFor(async () => {
    const { run } = await api("GET", `runs/${id}/trace`);
    expect(run.status, JSON.stringify(run)).toBe("COMPLETED");
    return run;
  }, { timeout: 4000 });
  const lastTurnEffort = () => {
    const call = wire.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1] as Record<string, unknown> | undefined;
    return call && "effort" in call ? call.effort : undefined;
  };
  try {
    await fixture.install("codex");
    const profile = join(fixture.dataDir, "homes", providerId, ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await app.ready();

    // 1. Bot=high, workspaceRuntime=medium -> implicit side-thread sends effort=medium; explicit runtime:null sends effort=high.
    const { conversation: splitMain } = await api("POST", "agents", 201, {
      name: "Split effort", ...deep, reasoningEffort: "high",
      workspaceRuntime: { ...deep, reasoningEffort: "medium" }, greetingLanguage: "en",
    });
    const inheritedDraft = (await api("POST", `conversations/${splitMain.id}/side-threads?draftId=${randomUUID()}`, 201, {
      title: "Inherited medium",
    })).conversation;
    expect(inheritedDraft.runtimeOverride).toEqual({ ...deep, reasoningEffort: "medium" });
    await finish(await start(inheritedDraft.id, "Check inherited medium."));
    expect(lastTurnEffort()).toBe("medium");

    const botDefaultDraft = (await api("POST", `conversations/${splitMain.id}/side-threads?draftId=${randomUUID()}`, 201, {
      title: "Explicit Bot default", runtime: null,
    })).conversation;
    expect(botDefaultDraft.runtimeOverride).toBeNull();
    await finish(await start(botDefaultDraft.id, "Check Bot default high."));
    expect(lastTurnEffort()).toBe("high");

    // 2. Bot=null, workspaceRuntime=null -> draft explicit high overrides only this workspace and sends effort=high.
    const { agent: unsetBot, conversation: unsetMain } = await api("POST", "agents", 201, {
      name: "Unset effort", ...deep, reasoningEffort: null, greetingLanguage: "en",
    });
    expect(unsetBot.reasoningEffort).toBeNull();
    expect(unsetBot.workspaceRuntime).toEqual({ ...deep, reasoningEffort: null });

    const draftId = randomUUID();
    const override = { ...deep, reasoningEffort: "high" };
    const overridden = (await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${draftId}`, 201, {
      title: "Draft high", runtime: override,
    })).conversation;
    expect(overridden.runtimeOverride).toEqual(override);
    await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${draftId}`, 200, {
      title: "Draft high", runtime: override,
    });
    await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${draftId}`, 409, {
      title: "Draft high", runtime: { ...deep, reasoningEffort: "medium" },
    });
    await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${draftId}`, 409, {
      title: "Draft high", runtime: null,
    });
    const { agents } = await api("GET", "agents");
    expect(agents.find(({ id }: { id: string }) => id === unsetBot.id)).toMatchObject({
      reasoningEffort: null,
      workspaceRuntime: { ...deep, reasoningEffort: null },
    });
    await finish(await start(overridden.id, "Check explicit high."));
    expect(lastTurnEffort()).toBe("high");

    // Unmodified draft with unset Bot & workspaceRuntime omits effort on turn/start.
    const plainDraft = (await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${randomUUID()}`, 201, {
      title: "Draft unset",
    })).conversation;
    expect(plainDraft.runtimeOverride).toEqual({ ...deep, reasoningEffort: null });
    await finish(await start(plainDraft.id, "Check unset effort."));
    expect(lastTurnEffort()).toBeUndefined();

    // 3. Invalid runtime returns 400 without creating a conversation; updating workspaceRuntime leaves existing workspaces intact.
    const beforeCount = (await api("GET", "conversations")).conversations.length;
    await api("POST", `conversations/${unsetMain.id}/side-threads?draftId=${randomUUID()}`, 400, {
      title: "Invalid effort", runtime: { ...fast, reasoningEffort: "high" },
    });
    expect((await api("GET", "conversations")).conversations).toHaveLength(beforeCount);

    await api("PATCH", `agents/${unsetBot.id}/workspace-runtime`, 200, { ...deep, reasoningEffort: "medium" });
    const { conversations } = await api("GET", "conversations");
    expect(conversations.find(({ id }: { id: string }) => id === overridden.id)?.runtimeOverride).toEqual(override);
    expect(conversations.find(({ id }: { id: string }) => id === plainDraft.id)?.runtimeOverride).toEqual({ ...deep, reasoningEffort: null });
  } finally {
    await app.close();
    wire.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it.each(["codex-app-server", "grok-acp"] as const)(
  "keeps the main %s chat available while the same Bot works in a private workspace",
  async (providerId) => {
    const root = await mkdtemp(join(tmpdir(), "entra-bot-workspace-"));
    const fixture = await nativeRunnerFixture(root);
    let app = createEntraServer(fixture.options);
    const mounts = vi.spyOn(LocalRunMcp.prototype, "mount");
    const inputs = new Map<string, { session: string; text: string }>();
    const mainTurn = Promise.withResolvers<void>();
    const workerTurn = Promise.withResolvers<void>();
    const followUpTurn = Promise.withResolvers<void>();
    const supplementTurn = Promise.withResolvers<void>();
    const maintenanceTurn = Promise.withResolvers<void>();
    const assignmentTurn = Promise.withResolvers<void>();
    const keptTurn = Promise.withResolvers<void>();
    const sharedWorkspaceTurn = Promise.withResolvers<void>();
    const directUpdateTurn = Promise.withResolvers<void>();
    const summaryPrompt = "All related tasks in this workspace have ended";
    const summaryInputs = () => [...inputs].filter(([, { text }]) => text.includes(summaryPrompt));
    const driver = providerId === "codex-app-server" ? CodexAppServerDriver.prototype : GrokAcpDriver.prototype;
    const prompt = driver.prompt;
    const stub = vi.spyOn(driver, "prompt").mockImplementation(async function (session, input) {
      inputs.set(input.runId, { session, text: input.text });
      if (input.text.includes("<workspace_results>")) {
        const rows = JSON.parse(input.text.split("<workspace_results>\n")[1].split("\n")[0]);
        const reviews = Array.isArray(rows) && rows.filter((r: {revision?:number;request:string;title:string}) => r.revision &&
          (r.title==="Write release notes" || ["Check the signature","Find signature evidence"].includes(r.request) || (r.title === "Audit installer" && r.revision === 3)))
          .map(({taskId,revision,messageId}:{taskId:string;revision:number;messageId:string}) => ({taskId,revision,messageId}));
        if (reviews?.length) expect(await callTool(input.runId, "send_to_user",
          { kind:"final",content:"Signature evidence verified.",reviews })).toHaveProperty("messageId");
      }
      if (input.text.includes("Start the release verification")) await mainTurn.promise;
      if (input.text.includes('"body":"Verify the release artifacts"')) await workerTurn.promise;
      if (input.text.includes("Send a note and archive")) await followUpTurn.promise;
      if (input.text.includes("Manage the finished workspaces")) await assignmentTurn.promise;
      if (input.text.includes("Resume maintenance after delivery")) await maintenanceTurn.promise;
      if (input.text.includes('"body":"Check the checksum"')) await keptTurn.promise;
      if (input.text.includes('"body":"Verify the installer"')) await sharedWorkspaceTurn.promise;
      if (input.text.includes('"body":"Check only the desktop packages"')) {
        await supplementTurn.promise;
        throw new Error("The fixture could not verify the desktop packages");
      }
      if (input.text.endsWith("Continue from this workspace")) {
        await directUpdateTurn.promise;
      }
      if (input.text.endsWith("Fail this workspace update")) {
        throw new Error("The fixture could not finish this update");
      }
      await Reflect.apply(prompt, this, [session, input]);
    });
    async function api(method: "GET" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
      const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    }
    let rpc=0;
    async function callTool(runId: string, name: string, args: object, call=++rpc) {
      const index = mounts.mock.calls.findIndex(([context]) => context.run.id === runId);
      const server = mounts.mock.results[index]?.value?.server;
      if (!server || !("url" in server)) throw new Error("Missing run MCP listener");
      const response = await fetch(server.url, { method: "POST", headers: {
        ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        "content-type": "application/json", accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: call, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : {} }) });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      if (!name) return result.tools.map((tool: { name: string }) => tool.name);
      return result.isError ? result : JSON.parse(result.content[0].text);
    }
    async function send(id: string, content: string) {
      const { runId } = await api("POST", `/api/conversations/${id}/prompt`, { content }, 202);
      await vi.waitFor(() => expect(inputs.has(runId)).toBe(true));
      return runId as string;
    }
    async function assign(run: string, input: { title: string; description: string; threadId?: string; outcomeId?: string }) {
      return callTool(run, "start_task", input.threadId ? input : { ...input, newWorkspace: input.title });
    }
    const history = async (id: string): Promise<Message[]> => (await api("GET", `/api/conversations/${id}/messages`)).messages;
    const state = async (id: string) => (await api("GET", "/api/tasks?view=executions")).tasks.find((task: { id: string }) => task.id === id)?.status;
    const thread = async (id: string) => (await api("GET", "/api/conversations?threads=1")).threads.find((entry: { id: string }) => entry.id === id);
    const waitForIdle = (id: string) => vi.waitFor(async () => {
      const { conversations } = await api("GET", "/api/conversations");
      expect(conversations.find((conversation: { id: string }) => conversation.id === id)?.activeRunId).toBeNull();
    });

    try {
      const { command } = fixture.drivers.find(({ id }) => id === providerId)!;
      await fixture.install(command);
      const home = join(fixture.dataDir, "homes", providerId, ".profile");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      const { agent } = await api("POST", "/api/agents", { name: "Release Bot", providerId }, 201);
      const { conversation: main } = await api("POST", "/api/conversations", { agentId: agent.id, title: "Main" }, 201);
      const { conversation: manual } = await api("POST", `/api/conversations/${main.id}/side-threads`, { title: "Review" }, 201);
      expect(await thread(manual.id)).toMatchObject({ workspaceOrigin: "user", autoArchive: false });
      await api("PATCH", `/api/conversations/${manual.id}/archive`, { autoArchive: true }, 409);
      const { agent: other } = await api("POST", "/api/agents", { name: "Other Bot", providerId }, 201);
      const { conversation: foreign } = await api("POST", "/api/conversations", { agentId: other.id, title: "Other main" }, 201);
      const { conversation: foreignSide } = await api("POST", `/api/conversations/${foreign.id}/side-threads`, { title: "Other workspace" }, 201);
      const origin = await send(main.id, "Start the release verification");
      expect(await callTool(origin, "send_to_user", { kind: "ack", content: "I will prepare the release checks." })).toHaveProperty("messageId");
      const empty = await callTool(origin, "create_workspace", { title: "Future work" });
      expect(empty).toMatchObject({ threadId: expect.any(String), title: "Future work" });
      expect(await callTool(origin, "create_workspace", { title: "Future work" })).toEqual(empty);
      expect(await history(empty.threadId)).toEqual([]);
      expect(await thread(empty.threadId)).toMatchObject({ workspaceOrigin: "bot", autoArchive: true });
      const policy = await callTool(origin, "create_workspace", { title: "Explicit policy", autoArchive: false });
      expect(await thread(policy.threadId)).toMatchObject({ workspaceOrigin: "bot", autoArchive: true });
      const brief = { title: "Release verification", description: "Verify the release artifacts" };
      const draft = await callTool(origin, "start_task", brief);
      expect(draft).toEqual({ taskId: expect.any(String) });
      expect(await state(draft.taskId)).toBe("CREATED");
      expect(await callTool(origin, "list_tasks", {})).toMatchObject({ tasks: [{ id: draft.taskId, status: "CREATED" }] });
      expect(await callTool(origin, "list_workspaces", {})).toMatchObject({
        workspaces: expect.arrayContaining([{ threadId: empty.threadId, title: "Future work", archived: false }]),
      });
      expect(await callTool(origin, "start_task", { taskId: draft.taskId, threadId: foreignSide.id })).toMatchObject({ isError: true });
      expect(await state(draft.taskId)).toBe("CREATED");
      expect(await callTool(origin, "start_task", { ...brief, threadId: empty.threadId, newWorkspace: "Conflict" }))
        .toMatchObject({ isError: true });
      expect(await callTool(origin, "start_task", { title: "Rollback", description: "No orphan draft", threadId: foreignSide.id }))
        .toMatchObject({ isError: true });
      expect((await callTool(origin, "list_tasks", {})).tasks).toHaveLength(1);
      const work = await assign(origin, brief);
      expect(work.taskId).toBe(draft.taskId);
      expect(work).toMatchObject({ taskId: expect.any(String), threadId: expect.any(String) });
      expect(await assign(origin, brief)).toEqual(work);
      const worker = await vi.waitFor(() => {
        const entry = [...inputs].find(([, input]) => input.text.includes('"body":"Verify the release artifacts"'));
        expect(entry).toBeDefined();
        return entry!;
      });
      expect(worker[1].session).not.toBe(inputs.get(origin)?.session);
      const names = await callTool(worker[0], "", {});
      expect.soft(names).not.toContain("send_to_agent");
      expect(names).not.toContain("report_workspace_progress");
      expect(names).toContain("set_result_summary");
      const releaseBrief = {requestId:randomUUID(),taskId:work.taskId,revision:1,conclusion:"Release verified"};
      expect(await callTool(worker[0],"set_result_summary",{...releaseBrief,revision:9})).toMatchObject({isError:true});
      expect(await callTool(worker[0],"set_result_summary",{...releaseBrief,conclusion:"中".repeat(1500)})).toMatchObject({isError:true});
      const staged = await callTool(worker[0],"set_result_summary",releaseBrief);
      expect(staged).toMatchObject({staged:true});
      expect(await callTool(worker[0],"set_result_summary",releaseBrief)).toEqual(staged);
      expect(names).toEqual(expect.arrayContaining(["wake_parent", "history_search", "list_tasks", "task_status"]));
      for (const name of ["start_task", "update_task", "create_workspace", "message_workspace", "send_to_user", "create_automation"]) {
        expect(names).not.toContain(name);
      }
      const assignment = await callTool(worker[0], "list_tasks", {});
      expect(assignment).toMatchObject({ tasks: [{ id: work.taskId }] });
      expect(assignment.tasks[0]).not.toHaveProperty("executionContext");
      expect(await callTool(worker[0], "task_status", { taskId: work.taskId })).toMatchObject({ task: { id: work.taskId } });
      const recalled = await callTool(worker[0], "history_search", { query: "Start the release", scope: "main" });
      expect(recalled.messages[0]).toMatchObject({ threadId: main.id, kind: "main" });
      expect(await callTool(worker[0], "history_search", { query: "other", threadId: foreign.id })).toMatchObject({ isError: true });
      expect(await thread(work.threadId)).toMatchObject({
        kind: "side", parentThreadId: main.id, archivedAt: null, workspaceOrigin: "bot", autoArchive: true,
      });
      expect(await state(work.taskId)).toBe("RUNNING");
      const started = (await history(main.id)).find(({ assistantInteraction }) => assistantInteraction?.workspaceActivity === "started")!;
      expect(started.assistantInteraction).toMatchObject({
        peerConversationId: work.threadId, workspaceTitle: brief.title, taskId: work.taskId, taskTitle: brief.title,
      });
      expect((await history(work.threadId)).find(({ id }) => id === started.assistantInteraction?.peerMessageId)).toMatchObject({
        assistantInteraction: { kind: "received", peerMessageId: started.id },
      });
      expect((await history(main.id)).some(m=>m.assistantInteraction?.workspaceActivity==="progress")).toBe(false);
      expect(await api("GET", `/api/tasks/${work.taskId}`)).toMatchObject({
        input: { conversationId: main.id, messageId: started.id },
        dispatch: { conversationId: work.threadId, messageId: started.assistantInteraction?.peerMessageId },
      });
      mainTurn.resolve();
      await waitForIdle(main.id);
      expect((await history(main.id)).filter(m => m.runId === origin && m.role === "assistant")
        .map(m => m.content)).toContain(providerId === "grok-acp" ? "Grok fixture reply." : "Codex fixture reply.");

      await send(main.id, "What changed in this release?");
      await waitForIdle(main.id);
      expect((await history(main.id)).at(-1)).toMatchObject({ role: "assistant" });
      expect(await state(work.taskId)).toBe("RUNNING");

      const followUp = await send(main.id, "Send a note and archive when ready");
      expect(await callTool(followUp, "send_to_user", { kind: "ack", content: "I will pass along your note." })).toHaveProperty("messageId");
      const progress = {requestId:randomUUID(),kind:"progress",content:"Check signature",notificationIntent:"attention"};
      const earlier = await callTool(followUp,"send_to_user",{...progress,requestId:randomUUID(),content:"Earlier attention"});
      expect(earlier).toHaveProperty("messageId");
      const alertReceipt = await callTool(followUp,"send_to_user",progress);
      expect(alertReceipt).toHaveProperty("messageId");
      expect(await callTool(followUp,"send_to_user",progress)).toEqual(alertReceipt);
      const notifications = "/api/conversations/"+main.id+"/notifications";
      expect((await api("GET",notifications)).items).toContainEqual(expect.objectContaining({messageId:alertReceipt.messageId,intent:"attention",version:1}));
      const notificationIndex = async () => (await api("GET","/api/conversations?replies=1")).notifications[main.id];
      expect(await notificationIndex()).toMatchObject({messageId:alertReceipt.messageId,read:false});
      const attempt = {messageId:alertReceipt.messageId,version:1,client:randomUUID(),mode:"standard",zone:"Asia/Shanghai"};
      const claim = (extra={})=>api("POST",notifications+"/delivery",{...attempt,...extra});
      expect(await claim({client:randomUUID(),mode:"quiet"})).toMatchObject({decision:"quiet"});
      for(const [decision,settings] of [["dnd",{start:0,end:1440}],["foreground",{foreground:true}]] as const){
        const client=randomUUID();
        expect(await claim({client,...settings})).toMatchObject({decision});
        expect(await claim({client})).toMatchObject({decision:"duplicate"});
        expect(await notificationIndex()).toMatchObject({read:false});
      }
      expect(await claim({messageId:earlier.messageId})).toMatchObject({decision:"superseded"});
      expect(await claim()).toMatchObject({decision:"deliver"});
      expect(await claim()).toMatchObject({decision:"duplicate"});
      expect(await claim({result:"shown"})).toMatchObject({decision:"shown"});
      expect(await notificationIndex()).toMatchObject({read:false});
      for (let i=0;i<2;i++) expect(await api("POST",notifications+"/read",{messageId:alertReceipt.messageId})).toMatchObject({version:2});
      expect(await notificationIndex()).toMatchObject({messageId:alertReceipt.messageId,read:true});
      expect(await claim({client:randomUUID()})).toMatchObject({decision:"stale"});
      expect((await api("GET",notifications)).items.map((item:{messageId:string})=>item.messageId)).not.toContain(earlier.messageId);
      expect(await api("POST",notifications+"/read",{messageId:earlier.messageId})).toMatchObject({version:2});
      expect((await api("GET",notifications)).items.some((item:{messageId:string})=>item.messageId===alertReceipt.messageId)).toBe(false);
      const publish = (intent: string) => callTool(followUp, "send_to_user", {
        ...progress, requestId: randomUUID(), content: "Batch " + intent, notificationIntent: intent,
      });
      const batchResult = await publish("result");
      const update = await publish("progress");
      const client = randomUUID();
      const standard = { messageId: batchResult.messageId, client };
      expect.soft(await claim(standard)).toMatchObject({decision:"deliver"});
      expect(await notificationIndex()).toMatchObject({
        messageId: update.messageId, read:false, candidates: {
          standard:{messageId:batchResult.messageId}, active:{messageId:update.messageId},
        },
      });
      expect(await claim(standard)).toMatchObject({decision:"duplicate"});
      expect(await claim({...standard, client:randomUUID(), mode:"active"})).toMatchObject({decision:"superseded"});
      expect(await claim({...standard, client:randomUUID(), foreground:true})).toMatchObject({decision:"foreground"});
      expect(await claim({...standard, client:randomUUID(), start:0, end:1440})).toMatchObject({decision:"dnd"});
      await api("POST",notifications+"/read",{messageId:batchResult.messageId});
      expect((await notificationIndex()).candidates.standard).toBeUndefined();
      await api("POST",notifications+"/read",{messageId:update.messageId});
      expect(await notificationIndex()).toMatchObject({read:true, candidates:{}});
      expect(await claim(standard)).toMatchObject({decision:"stale"});
      expect(await callTool(followUp, "message_workspace", { threadId: foreignSide.id, message: "Unrelated" }))
        .toMatchObject({ isError: true });
      const note = { taskId: work.taskId, message: "Check only the desktop packages", requestId: randomUUID(),
        deliveryMode: providerId === "codex-app-server" ? "immediate" : "normal" };
      const steering = vi.spyOn(CodexAppServerDriver.prototype, "steer").mockResolvedValue(undefined);
      const receipt = await callTool(followUp, "update_task", note);
      try {
        expect(receipt).toMatchObject({ delivery: "queued", guidance: expect.stringContaining("Warn the user") });
        expect(await callTool(followUp, "update_task", note, rpc)).toEqual(receipt);
        expect(await callTool(followUp, "update_task", note)).toMatchObject({isError:true,content:[{text:expect.stringContaining("DUPLICATE_DELIVERY")}]});
        expect(await callTool(followUp,"message_workspace",{...note,threadId:work.threadId}))
          .toMatchObject({isError:true,content:[{text:expect.stringContaining("REQUEST_ID_CONFLICT")}]});
        expect(await callTool(followUp,"message_workspace",{...note,threadId:foreignSide.id})).toMatchObject({isError:true});
        expect(await callTool(followUp,"update_task",{...note,message:"changed"})).toMatchObject({isError:true});
        expect(steering).not.toHaveBeenCalled();
        expect(await state(work.taskId)).toBe("RUNNING");
      } finally { steering.mockRestore(); }
      const queued = { taskId: receipt.executionId };
      expect(await state(queued.taskId)).toBe("QUEUED");
      expect((await history(main.id)).find(m => m.content.includes(note.message))?.assistantInteraction)
        .toMatchObject({ workspaceDelivery: "queued" });
      const cancelled = await callTool(followUp, "message_workspace", { threadId: work.threadId, message: "Check the mobile package" });
      await api("POST", `/api/tasks/${cancelled.taskId}/cancel`);
      expect(await state(cancelled.taskId)).toBe("CANCELLED");
      expect(cancelled.trackedTaskId).toBeUndefined();
      const updated = (await history(main.id)).findLast(({ assistantInteraction, content }) => assistantInteraction?.workspaceActivity === "updated" && content.includes(note.message))!;
      expect((await history(main.id)).find(m => m.content.includes("Check the mobile package") &&
        m.assistantInteraction?.kind === "sent")?.assistantInteraction?.workspaceDelivery).toBe("recorded");
      expect((await history(work.threadId)).find(({ id }) => id === updated.assistantInteraction?.peerMessageId)?.content).toContain(note.message);
      expect(await callTool(followUp, "archive_workspace", { threadId: work.threadId })).toMatchObject({ isError: true });
      followUpTurn.resolve();
      await waitForIdle(main.id);
      workerTurn.resolve();
      await vi.waitFor(async () => {
        expect(await state(work.taskId)).toBe("COMPLETED");
        expect((await history(main.id)).find(m => m.id === started.id)?.assistantInteraction)
          .toMatchObject({ workspaceDelivery: "context", contextRunId: worker[0] });
        expect(await state(queued.taskId)).toBe("RUNNING");
        expect(await thread(work.threadId)).toMatchObject({ archivedAt: null });
        const activities = (await history(main.id)).filter(({ assistantInteraction }) => assistantInteraction?.kind === "reply");
        expect(activities).toHaveLength(2);
        expect(activities.filter(m=>m.assistantInteraction?.workspaceActivity==="cancelled")).toHaveLength(1);
        expect(activities.filter(m=>m.assistantInteraction?.workspaceActivity==="progress")).toHaveLength(activities.length-1);
      });
      await vi.waitFor(() => expect([...inputs.values()].filter(i => i.text.includes("Work remains queued"))).toHaveLength(1));
      await waitForIdle(main.id);
      const stages = (await history(main.id)).filter(m => m.assistantInteraction?.workspaceStage);
      expect(stages).toHaveLength(1);
      expect(stages[0].assistantInteraction).toMatchObject({ workspaceDelivery: "reported", reportMessageId: expect.any(String) });
      // The cancellation came from the follow-up user turn, separate from the original assignment.
      expect(summaryInputs()).toHaveLength(1);
      expect(summaryInputs()[0][1].text).toContain("Check the mobile package");
      expect(summaryInputs()[0][1].text).not.toContain("Verify the release artifacts");
      // Leave the durable summary in the queue, then exercise the daemon's normal startup drain.
      const createTask = TaskEngine.prototype.createTask;
      const deferSummary = vi.spyOn(TaskEngine.prototype, "createTask").mockImplementation(function (input, options) {
        return Reflect.apply(createTask, this, [input, input.title === "Respond to a Bot reply" ? { ...options, deferStart: true } : options]);
      });
      try {
        supplementTurn.resolve();
        await vi.waitFor(async () => expect(await state(queued.taskId)).toBe("FAILED"));
        expect(summaryInputs()).toHaveLength(1);
        await app.close();
      } finally {
        deferSummary.mockRestore();
      }
      app = createEntraServer(fixture.options);
      await app.ready();
      const result = (await history(main.id)).find(({ assistantInteraction }) => assistantInteraction?.workspaceActivity === "failed")!;
      expect((await history(work.threadId)).find(({ id }) => id === result.assistantInteraction?.peerMessageId)?.role).toBe("assistant");
      await vi.waitFor(async () => {
        expect(summaryInputs()).toHaveLength(2);
        expect((await history(main.id)).filter(({ role, replyToMessageId }) =>
          role === "assistant" && replyToMessageId === result.id)).toEqual([
          expect.objectContaining({ content: expect.stringContaining("fixture reply.") }),
        ]);
      });
      expect((await history(main.id)).find(m => m.id === result.id)?.assistantInteraction)
        .toMatchObject({ workspaceDelivery: "reported", reportMessageId: expect.any(String) });
      expect((await history(work.threadId)).find(m => m.assistantInteraction?.peerMessageId === result.id)?.assistantInteraction)
        .toMatchObject({ workspaceDelivery: "reported", reportMessageId: expect.any(String) });
      const summary = summaryInputs()[1][1].text;
      expect(summary).not.toContain("COMPLETED · Verify the release artifacts");
      expect(summary).toContain("FAILED · Check only the desktop packages");
      // A standalone workspace message must not change this task's result.
      expect(summary).not.toContain("Check the mobile package");
      await waitForIdle(main.id);
      const detailPath = `/api/tasks/${work.taskId}`;
      const promptPath = `/api/conversations/${work.threadId}/prompt`;
      const original = await api("GET", detailPath);
      const originalResult = original.results[0];
      const directPrompt = {
        content: "Continue from this workspace", runId: randomUUID(), allowFollowUp: true,
        replyToMessageId: originalResult.messageId,
        attachments: [{ name: "check.txt", mimeType: "text/plain", bytes: Buffer.from("release check").toString("base64") }],
      };
      const direct = await api("POST", promptPath, directPrompt, 202);
      expect(await api("POST", promptPath, directPrompt, 202)).toEqual(direct);
      await api("POST", promptPath, { ...directPrompt, content: "Duplicate with changed text" }, 409);
      const userMessage = (await history(work.threadId)).find(({ role, content }) =>
        role === "user" && content === directPrompt.content)!;
      expect(userMessage).toMatchObject({
        replyToMessageId: originalResult.messageId, artifacts: [{ name: "check.txt" }],
      });
      expect(await api("GET", detailPath)).toMatchObject({
        updates: [...original.updates, {
          id: direct.taskId, status: "RUNNING", description: directPrompt.content,
          conversationId: work.threadId, messageId: userMessage.id,
        }],
        results: original.results,
      });
      const nextPrompt = {
        content: "Continue with the second check", runId: randomUUID(), allowFollowUp: true, followUpMode:"queue", replyToMessageId: userMessage.id,
      };
      const nextCheck = await api("POST", promptPath, nextPrompt, 202);
      expect(nextCheck).toMatchObject({ delivery: "queued" });
      expect(await api("POST", promptPath, nextPrompt, 202)).toEqual(nextCheck);
      const cancelledUpdate = await api("POST", promptPath, { ...nextPrompt, content: "Cancel this workspace update", runId: randomUUID() }, 202);
      await api("POST", `/api/tasks/${cancelledUpdate.taskId}/cancel`);
      expect(await api("GET", detailPath)).toMatchObject({
        updates: [...original.updates, { status: "RUNNING" }, { status: "QUEUED" }, { status: "CANCELLED" }],
        results: original.results,
      });
      directUpdateTurn.resolve();
      await vi.waitFor(async () => {
        expect(await state(direct.taskId)).toBe("COMPLETED");
        expect(await state(nextCheck.taskId)).toBe("COMPLETED");
      });
      await waitForIdle(work.threadId);
      const failing = await api("POST", promptPath, { content: "Fail this workspace update", runId: randomUUID(), allowFollowUp: true }, 202);
      await vi.waitFor(async () => {
        const detail = await api("GET", detailPath);
        expect(detail.updates).toEqual([
          ...original.updates,
          expect.objectContaining({ id: direct.taskId, status: "COMPLETED", messageId: userMessage.id }),
          expect.objectContaining({ id: nextCheck.taskId, status: "COMPLETED", messageId: nextCheck.requestId }),
          expect.objectContaining({ id: cancelledUpdate.taskId, status: "CANCELLED" }),
          expect.objectContaining({ id: failing.taskId, status: "FAILED" }),
        ]);
        expect(detail.results).toEqual([
          ...original.results,
          expect.objectContaining({ runId: direct.runId, status: "COMPLETED", summary: expect.stringContaining("fixture reply.") }),
          expect.objectContaining({ status: "COMPLETED" }),
          expect.objectContaining({ runId: failing.runId, status: "FAILED" }),
        ]);
        const directResult = detail.results.find(({ runId }: { runId: string }) => runId === direct.runId);
        const messages = await history(main.id);
        const receipt = messages.find(({ assistantInteraction }) => assistantInteraction?.traceRunId === direct.runId &&
          assistantInteraction.workspaceActivity === "completed")!;
        expect(receipt.assistantInteraction).toMatchObject({
          taskId: work.taskId, taskTitle: brief.title, peerMessageId: directResult.messageId,
        });
        expect(receipt.content).toContain(directPrompt.content);
        expect(receipt.content).toContain(directResult.summary);
        expect(receipt.content).not.toContain("Check the mobile package");
        expect(messages.filter(({ role, replyToMessageId }) => role === "assistant" && replyToMessageId === receipt.id)).toHaveLength(1);
        for (const [description, activity] of [
          [nextPrompt.content, "completed"], ["Cancel this workspace update", "cancelled"], ["Fail this workspace update", "failed"],
        ]) {
          const reply = messages.find(({ content, assistantInteraction }) =>
            assistantInteraction?.kind === "reply" && content.includes(description));
          expect(reply?.assistantInteraction).toMatchObject({ workspaceActivity: activity, taskId: work.taskId });
          expect(messages.filter(({ role, replyToMessageId }) => role === "assistant" && replyToMessageId === reply!.id)).toHaveLength(1);
        }
      }, { timeout: 5000 });
      expect(await api("POST", promptPath, directPrompt, 202)).toEqual(direct);
      expect((await history(work.threadId)).filter(({ role, content }) => role === "user" && content === directPrompt.content)).toHaveLength(1);
      expect(stub.mock.calls.filter(([, input]) => input.runId === direct.runId)).toHaveLength(1);
      expect(inputs.get(direct.runId)?.text).toContain("<user_attachments>");
      expect(inputs.get(direct.runId)?.text).toContain("<reply_context>");
      expect((await history(work.threadId)).find(({ id }) => id === nextCheck.requestId)).toMatchObject({
        role: "user", replyToMessageId: userMessage.id, content: nextPrompt.content,
      });
      expect([...inputs.values()].find(({ text }) => text.includes("<workspace_results>") &&
        text.includes(directPrompt.content))?.text).toContain('Task title: "Release verification"');
      await waitForIdle(main.id);
      const { conversation: unassigned } = await api("POST", `/api/conversations/${main.id}/side-threads`, { title: "Unassigned" }, 201);
      await send(unassigned.id, "A workspace with no task");
      await waitForIdle(unassigned.id);
      expect((await history(main.id)).some(({ assistantInteraction }) => assistantInteraction?.peerConversationId === unassigned.id)).toBe(false);
      let maintenance = await send(main.id, "Manage the finished workspaces");
      expect(await callTool(maintenance, "send_to_user", { kind: "ack", content: "I will check completed workspaces." })).toHaveProperty("messageId");
      const report = await callTool(maintenance, "message_workspace", { threadId: manual.id, message: "Review the notes" });
      await vi.waitFor(async () => expect(await state(report.taskId)).toBe("COMPLETED"));
      expect(await callTool(maintenance, "archive_workspace", { threadId: work.threadId })).toMatchObject({ archivedAt: expect.any(String) });
      await api("POST", `/api/conversations/${work.threadId}/prompt`, { content: "Archived" }, 409);
      expect(await callTool(maintenance, "task_status", { taskId: work.taskId })).toMatchObject({
        task: { archived: true, threadId: work.threadId },
      });
      expect(await callTool(maintenance, "message_workspace", { threadId: work.threadId, message: "Still archived" })).toMatchObject({ isError: true });
      expect(await callTool(maintenance, "reopen_workspace", { threadId: main.id })).toMatchObject({ isError: true });
      expect(await callTool(maintenance, "reopen_workspace", { threadId: work.threadId })).toMatchObject({ archivedAt: null });
      await send(work.threadId, "Reopened workspace");
      await waitForIdle(work.threadId);

      const complete = await assign(maintenance, { title: "Signature check", description: "Check the signature" });
      const investigation = await assign(maintenance, { title: "Inspect", description: "Find signature evidence" });
      await vi.waitFor(async () => expect((await api("GET", `/api/tasks/${complete.taskId}`)).task.reviewPending).toBe(true));
      expect((await thread(complete.threadId)).archivedAt).toBeNull();
      assignmentTurn.resolve();
      for (const item of [complete,investigation]) {
        await vi.waitFor(async () => expect(await thread(item.threadId)).toMatchObject({ archivedAt: expect.any(String) }), {timeout:8000});
        expect((await api("GET", `/api/tasks/${item.taskId}`)).task.reviewPending).toBeFalsy();
      }
      // The main chat can briefly be idle between two queued review turns.
      // Wait for both the active run and the persisted queue in one snapshot.
      const snapshot = new DatabaseSync(join(fixture.dataDir, "entra.sqlite"), { readOnly: true });
      try {
        const pending = snapshot.prepare(`SELECT 1 FROM conversations c WHERE c.id=? AND
          (c.active_run_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM tasks t WHERE t.conversation_id=c.id AND t.status IN ('QUEUED','RUNNING')
          ))`);
        await vi.waitFor(() => expect(pending.get(main.id)).toBeUndefined(), { timeout: 8000 });
      } finally {
        snapshot.close();
      }
      maintenance = await send(main.id, "Resume maintenance after delivery");
      expect(await callTool(maintenance, "send_to_user", { kind: "ack", content: "I will resume cleanup." })).toHaveProperty("messageId");
      const delivered = (await history(main.id)).find(({ assistantInteraction }) =>
        assistantInteraction?.peerConversationId === complete.threadId && assistantInteraction?.workspaceActivity === "completed");
      expect(delivered?.assistantInteraction?.peerMessageId).toBeTruthy();
      expect((await history(complete.threadId)).some(({ id }) => id === delivered?.assistantInteraction?.peerMessageId)).toBe(true);
      await api("PATCH", `/api/conversations/${complete.threadId}/archive`, { archived: false });
      await send(complete.threadId, "Continue after automatic archive");
      await waitForIdle(complete.threadId);
      expect(await api("GET", `/api/tasks/${complete.taskId}`)).toMatchObject({
        updates: [{ description: "Continue after automatic archive", status: "COMPLETED" }],
      });
      expect(await thread(complete.threadId)).toMatchObject({ archivedAt: null });

      await vi.waitFor(async () => expect(await thread(investigation.threadId)).toMatchObject({ archivedAt: expect.any(String) }));
      const recent = (await callTool(maintenance, "list_tasks", { limit: 12 })).tasks;
      expect(recent).toContainEqual(expect.objectContaining({
        id: investigation.taskId, executionContext: expect.objectContaining({
          workspacePath: main.workspacePath, lastActivity: expect.any(String), contextUsed: null,
          conclusion: expect.any(String),
        }),
      }));
      expect(await callTool(maintenance, "task_status", { taskId: investigation.taskId })).toMatchObject({
        task: { executionContext: { git: null } },
      });
      const separate = await callTool(maintenance, "start_task", {
        sourceTaskId: investigation.taskId, title: "Independent review", description: "Verify isolated snapshot", newWorkspace: "Review",
      });
      expect(separate).toMatchObject({ threadId: expect.any(String), taskId: expect.any(String) });
      expect(separate.threadId).not.toBe(investigation.threadId);
      expect(separate.taskId).not.toBe(investigation.taskId);
      await waitForIdle(separate.threadId);
      expect(await api("GET", "/api/tasks/" + separate.taskId)).toMatchObject({ sourceTaskId: investigation.taskId });
      const sessionFor = (body: string) => [...inputs.values()].find(input => input.text.includes('"body":"' + body + '"'))?.session;
      const priorSession = sessionFor("Find signature evidence");
      expect(priorSession).toBeTruthy();
      expect(sessionFor("Verify isolated snapshot")).toEqual(expect.any(String));
      expect(sessionFor("Verify isolated snapshot")).not.toBe(priorSession);
      expect((await thread(investigation.threadId)).archivedAt).toBeTruthy();
      const followBrief = { sourceTaskId: investigation.taskId, title: "File issue", description: "Include signature evidence", threadId: investigation.threadId };
      const follow = await callTool(maintenance, "start_task", followBrief);
      expect(follow).toMatchObject({ threadId: investigation.threadId, taskId: expect.any(String) });
      expect(await callTool(maintenance, "start_task", followBrief)).toMatchObject(follow);
      await waitForIdle(investigation.threadId);
      expect(await state(follow.taskId)).toBe("COMPLETED");

      const kept = await assign(maintenance, { title: "Checksum check", description: "Check the checksum" });
      await vi.waitFor(async () => expect(await state(kept.taskId)).toBe("RUNNING"));
      expect(await api("PATCH", `/api/conversations/${kept.threadId}/archive`, { autoArchive: false })).toMatchObject({
        thread: { archivedAt: null, autoArchive: false },
      });
      const checksum = await vi.waitFor(() => {
        const worker = [...inputs].find(([, input]) => input.text.includes('"body":"Check the checksum"'));
        expect(worker).toBeDefined();
        return worker![0];
      });
      const blocker = { message: "Linux needed for the final checksum", reason: "blocked" };
      expect(await callTool(checksum, "wake_parent", blocker)).toEqual({ handedOff: true });
      await vi.waitFor(async () => expect(await state(kept.taskId)).toBe("COMPLETED"));
      expect((await history(main.id)).filter(m=>m.assistantInteraction?.taskId===kept.taskId &&
        m.assistantInteraction?.workspaceActivity==="completed")).toHaveLength(0);
      expect((await history(main.id)).filter(message => message.content.includes(blocker.message))).toHaveLength(1);
      expect(await callTool(maintenance,"task_status",{taskId:kept.taskId})).toMatchObject({task:{status:"WAITING_EXTERNAL"}});
      keptTurn.resolve();
      await vi.waitFor(async () => expect(await state(kept.taskId)).toBe("COMPLETED"));
      expect(await thread(kept.threadId)).toMatchObject({ archivedAt: null, autoArchive: false });

      const goalFields = { title: "Release criteria", aim: "Verify both deliverables", needs: ["Signature accepted"] };
      expect(await callTool(maintenance, "save_outcome", goalFields)).toMatchObject({ isError: true });
      expect(await callTool(maintenance, "save_outcome", { ...goalFields, creationReason: "long_term",
        milestones: ["Delegate", "Delegate"] })).toMatchObject({ isError: true });
      expect((await api("GET", `/api/outcomes?agentId=${agent.id}`)).outcomes).toEqual([]);
      const { outcome } = await callTool(maintenance, "save_outcome", { ...goalFields, creationReason: "user_requested" });
      expect(outcome).toMatchObject({ ...goalFields, agentId: agent.id });
      expect(await callTool(maintenance, "save_outcome", { ...goalFields, creationReason: "user_requested" })).toEqual({ outcome });
      expect((await api("GET", `/api/outcomes?agentId=${other.id}`)).outcomes).toEqual([]);
      const { routine } = await callTool(maintenance, "create_automation", {
        title: "Review release status", prompt: "Review the release", intervalMinutes: 60, enabled: false, outcomeId: outcome.id,
      });
      expect(routine).toMatchObject({ agentId: agent.id, outcomeId: outcome.id, enabled: false });

      const first = await assign(maintenance, {
        threadId: manual.id, title: "Audit installer", description: "Verify the installer", outcomeId: outcome.id,
      });
      const second = await assign(maintenance, {
        threadId: manual.id, title: "Write release notes", description: "Summarize the changes", outcomeId: outcome.id,
      });
      expect(first.taskId).not.toBe(second.taskId);
      expect(await callTool(maintenance, "start_task", {
        taskId: first.taskId, threadId: empty.threadId,
      })).toMatchObject({ isError: true });
      const dependent = await callTool(maintenance, "start_task", {
        title: "Publish report", description: "Await installer", dependsOn: [first.taskId],
      });
      expect(await callTool(maintenance, "update_task", { taskId: dependent.taskId, message: "Prepare the final report" }))
        .toEqual({...dependent,requestId:expect.any(String),status:"accepted"});
      expect(await callTool(maintenance, "start_task", { ...dependent, threadId: empty.threadId }))
        .toMatchObject({ ...dependent, threadId: empty.threadId });
      expect(await state(dependent.taskId)).toBe("QUEUED");
      expect(await history(empty.threadId)).toHaveLength(1);
      expect((await history(empty.threadId))[0].content).toContain("Prepare the final report");
      const noteForBoth = await callTool(maintenance, "message_workspace", { threadId: manual.id, message: "The release date is Friday." });
      expect(noteForBoth.trackedTaskId).toBeUndefined();
      const updatePath = `/api/tasks/${first.taskId}/updates`;
      const userNote = { requestId: randomUUID(), message: "Include the signing identity." };
      expect(await api("GET", `/api/tasks/${first.taskId}`)).toMatchObject({ canUpdate: true, task: { status: "RUNNING" } });
      await api("POST", updatePath, { ...userNote, message: "  " }, 400);
      const userUpdate = await api("POST", updatePath, userNote, 202);
      expect(userUpdate).toMatchObject({ taskId: first.taskId, updateId: expect.any(String) });
      expect(await api("POST", updatePath, userNote, 202)).toEqual(userUpdate);
      await api("POST", updatePath, { ...userNote, message: "Different input with the same request ID" }, 409);
      await api("POST", `/api/tasks/${userUpdate.updateId}/updates`, { ...userNote, requestId: randomUUID() }, 404);
      expect(await state(userUpdate.updateId)).toBe("QUEUED");
      sharedWorkspaceTurn.resolve();
      await vi.waitFor(async () => expect(await state(first.taskId)).toBe("COMPLETED"));
      const clarification = await callTool(maintenance, "message_workspace", {
        threadId: manual.id, taskId: first.taskId, message: "Replace the checksum with SHA256.",
      });
      expect(clarification).toMatchObject({ trackedTaskId: first.taskId, threadId: manual.id });
      expect(await callTool(maintenance, "message_workspace", { threadId: manual.id, taskId: kept.taskId, message: "Wrong workspace" }))
        .toMatchObject({ isError: true });
      // The first execution is already complete, but the two supplements run serially
      // behind the second task. Wait for the final execution before checking the aggregate.
      await vi.waitFor(async () => expect(await state(clarification.taskId)).toBe("COMPLETED"), { timeout: 5000 });
      await vi.waitFor(async () => {
        const { tasks } = await api("GET", `/api/tasks?agentId=${agent.id}&conversationId=${manual.id}`);
        expect(tasks).toHaveLength(2);
        expect(tasks).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: first.taskId, title: "Audit installer", status: "COMPLETED" }),
          expect.objectContaining({ id: second.taskId, title: "Write release notes", status: "COMPLETED" }),
        ]));
        expect(await api("GET", `/api/tasks/${first.taskId}`)).toMatchObject({
          workspaceTitle: "Review",
          updates: [
            { id: userUpdate.updateId, description: userNote.message, kind: "supplement", status: "COMPLETED",
              conversationId: manual.id, messageId: expect.any(String) },
            { id: clarification.taskId, description: "Replace the checksum with SHA256.", kind: "change", status: "COMPLETED",
              conversationId: manual.id, messageId: expect.any(String) },
          ],
          results: [{ messageId: expect.any(String) }, { messageId: expect.any(String) }, { messageId: expect.any(String) }],
        });
        expect(await api("GET", `/api/tasks/${second.taskId}`)).toMatchObject({ updates: [], results: [{ messageId: expect.any(String) }] });
      });
      await send(manual.id, "A workspace with two tasks");
      await waitForIdle(manual.id);
      expect(await api("GET", `/api/tasks/${first.taskId}`)).toMatchObject({ updates: [{ id: userUpdate.updateId }, { id: clarification.taskId }] });
      expect(await api("GET", `/api/tasks/${second.taskId}`)).toMatchObject({ updates: [] });
      expect((await history(main.id)).some(({ content }) => content.includes("A workspace with two tasks"))).toBe(false);
      const notices = (await history(main.id)).map(({ assistantInteraction }) => assistantInteraction);
      expect(notices.filter((notice) => notice?.taskUpdateByUser && notice.peerConversationId === manual.id)).toEqual([
        expect.objectContaining({ workspaceActivity: "updated", taskId: first.taskId, taskTitle: "Audit installer" }),
      ]);
      expect([...inputs.values()].find(({ text }) => text.includes(userNote.message))?.text).toContain('"title":"Audit installer"');
      expect(notices).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcomeId: outcome.id }),
        expect.objectContaining({ routineId: routine.id }),
        expect.objectContaining({ workspaceActivity: "started", taskId: second.taskId, taskTitle: "Write release notes", workspaceTitle: "Review" }),
        expect.objectContaining({ workspaceActivity: "updated", taskId: first.taskId, taskTitle: "Audit installer", workspaceTitle: "Review" }),
        expect.objectContaining({ workspaceActivity: "completed", taskId: first.taskId, taskTitle: "Audit installer", workspaceTitle: "Review" }),
      ]));
      expect((await api("GET", `/api/outcomes?agentId=${agent.id}`)).outcomes).toEqual([
        expect.objectContaining({ id: outcome.id, taskIds: [first.taskId, second.taskId], routineIds: [routine.id] }),
      ]);
      expect((await api("GET", `/api/tasks?agentId=${agent.id}&conversationId=${main.id}`)).tasks).toEqual([]);
      expect(await state(dependent.taskId)).toBe("QUEUED");
      expect(await callTool(maintenance, "start_task", { taskId: second.taskId, threadId: empty.threadId }))
        .toMatchObject({ isError: true });
      const handoff = { title: "Linux check", description: "Release notes complete. Check the package on Linux.",
        sourceTaskId: second.taskId, threadId: empty.threadId };
      const next = await callTool(maintenance, "start_task", handoff);
      expect(next.taskId).not.toBe(second.taskId);
      expect(await callTool(maintenance, "start_task", handoff)).toEqual(next);
      expect(await api("GET", "/api/tasks/" + next.taskId)).toMatchObject({
        sourceTaskId: second.taskId, task: { conversationId: empty.threadId, outcomeId: null },
      });
      const extra = await callTool(maintenance, "update_task", { taskId: second.taskId, message: "Also cover Linux" });
      expect(extra.threadId).toBe(manual.id);
      await vi.waitFor(async () => expect(await state(extra.executionId)).toBe("COMPLETED"));
      const detail = await api("GET", "/api/tasks/" + second.taskId);
      expect(detail.task).toMatchObject({ id: second.taskId, conversationId: manual.id, status: "COMPLETED" });
      expect(detail.results).toHaveLength(2);
      const { outcome: sustained } = await callTool(maintenance, "save_outcome", {
        title: "Release rollout", aim: "Ship stable packages over two weeks", creationReason: "long_term",
        milestones: ["Pilot", "General release"], needs: ["Both builds signed"], taskIds: [next.taskId],
      });
      expect(await callTool(maintenance, "outcome_status", { id: sustained.id }))
        .toMatchObject({ tasks: [{ taskId: next.taskId }], automations: [] });
      expect(sustained).toMatchObject({ taskIds: [next.taskId], needs: ["Pilot", "General release", "Both builds signed"] });
      expect(await thread(manual.id)).toMatchObject({ archivedAt: null });
      const cancelHandoff = providerId === "codex-app-server";
      if (cancelHandoff) {
        expect((await api("POST","/api/tasks/"+kept.taskId+"/cancel",{})).task.status).toBe("CANCELLED");
        const store = new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
        try {
          expect.soft(store.sqlite.prepare(`SELECT t.state FROM turns t JOIN parent_requests p ON p.parent_turn=t.id
            WHERE p.task_id=?`).get(kept.taskId)?.state).toBe("CANCELLED");
        } finally { store.close(); }
      }
      maintenanceTurn.resolve();
      await vi.waitFor(async () => expect(await state(dependent.taskId)).toBe("COMPLETED"), { timeout: 10000 });
      await vi.waitFor(() => {
        expect([...inputs.values()].filter(({ text }) =>
          text.includes("A workspace requests coordination") && text.includes(blocker.message),
        )).toHaveLength(cancelHandoff ? 0 : 1);
      }, { timeout: 10_000 });
      if (!cancelHandoff) {
        const continued = await api("POST","/api/tasks/"+kept.taskId+"/resume",{});
        expect(continued.task.id).toBe(kept.taskId);
        expect(continued.task.status).not.toBe("WAITING_EXTERNAL");
      }
    } finally {
      mainTurn.resolve();
      workerTurn.resolve();
      followUpTurn.resolve();
      supplementTurn.resolve();
      assignmentTurn.resolve();
      maintenanceTurn.resolve();
      keptTurn.resolve();
      sharedWorkspaceTurn.resolve();
      directUpdateTurn.resolve();
      await app.close();
      stub.mockRestore();
      mounts.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it.each(["codex-app-server", "grok-acp"] as const)(
  "forks %s at a verified completed turn and restores snapshots when the boundary differs",
  async (providerId) => {
    const root = await mkdtemp(join(tmpdir(), "entra-native-fork-"));
    const fixture = await nativeRunnerFixture(root, { supportsForks: true });
    let app = createEntraServer(fixture.options);
    const driver = providerId === "codex-app-server" ? CodexAppServerDriver.prototype : GrokAcpDriver.prototype;
    const fork = vi.spyOn(driver, "forkSession");
    const fresh = vi.spyOn(driver, "createSession");
    const prompts = vi.spyOn(driver, "prompt");
    const requests = vi.spyOn(StdioRpc.prototype, "request");
    const db = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    async function api(method: "GET" | "POST", url: string, payload?: object, status = 200) {
      const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    }
    async function submit(id: string, content: string) {
      const { runId } = await api("POST", `/api/conversations/${id}/prompt`, { content }, 202);
      return vi.waitFor(async () => {
        const { run } = await api("GET", `/api/runs/${runId}/trace`);
        expect(run.status).toBe("COMPLETED");
        return run;
      });
    }

    try {
      await fixture.install(fixture.drivers.find(({ id }) => id === providerId)!.command);
      const profile = join(fixture.dataDir, "homes", providerId, ".profile");
      const auth = join(profile, "auth.json");
      await mkdir(profile, { recursive: true });
      await writeFile(auth, '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      const { agent } = await api("POST", "/api/agents", { name: "Fork tester", providerId }, 201);
      const { conversation: main } = await api("POST", "/api/conversations", { agentId: agent.id, title: "Main" }, 201);
      const { conversation } = await api("POST", `/api/conversations/${main.id}/side-threads`, { title: "Source" }, 201);
      const path = `/api/conversations/${conversation.id}`;
      await submit(conversation.id, "Opening message.");
      const parentServer = fresh.mock.lastCall?.[0].mcpServers?.[0];
      const parentPrefix = fresh.mock.lastCall?.[0].systemPrompt;
      const anchorRun = await submit(conversation.id, "Earlier agreement.");
      await submit(conversation.id, "Later details in the main conversation.");
      const { messages } = await api("GET", `${path}/messages`);
      const anchor = db.getNativeTurn(messages[3].id)!;
      const source = db.getAgentSession(anchorRun.sessionId)!;
      expect(anchor.sessionId).toBe(source.id);
      const branch = async (title: string, branchMessageId: string) =>
        (await api("POST", `${path}/side-threads`, { title, branchMessageId }, 201)).conversation;
      const exact = await branch("Completed turn", messages[3].id);
      const partial = await branch("Mid-turn user message", messages[2].id);
      const mismatched = await branch("Provider rejects the cutoff", messages[3].id);

      await app.close();
      app = createEntraServer(fixture.options);
      await app.ready();
      expect(db.getProvider(providerId)).toMatchObject({ status: "ready", isolationMode: "l1-home" });
      expect(await readFile(auth, "utf8")).toBe('{"fixture":true}');
      const first = await submit(exact.id, "Use the completed branch.");
      expect(first.sessionId).not.toBe(source.id);
      expect(db.getAgentSession(first.sessionId)?.externalSessionId).not.toBe(source.externalSessionId);
      expect(fork.mock.lastCall?.[0]).toMatchObject({ externalSessionId: source.externalSessionId, turnId: anchor.turnId });
      expect(requests.mock.calls).toContainEqual(expect.arrayContaining(providerId === "codex-app-server"
        ? ["thread/fork", expect.objectContaining({ threadId: source.externalSessionId, lastTurnId: anchor.turnId })]
        : ["_x.ai/session/fork", expect.objectContaining({ sourceSessionId: source.externalSessionId, targetPromptIndex: 1 })]));
      const branchServer = fork.mock.lastCall?.[1].mcpServers?.[0];
      expect(fork.mock.lastCall?.[1].systemPrompt).toBe(parentPrefix);
      expect(parentPrefix).not.toContain("<side_context>");
      expect(branchServer).toBeDefined();
      expect(parentServer).toBeDefined();
      expect(branchServer).not.toEqual(parentServer);
      const resume = await submit(exact.id, "Continue this native branch.");
      expect(resume.sessionId).toBe(first.sessionId);
      const forkInput = prompts.mock.calls.find(([, input]) => input.runId === first.id)?.[1].text;
      expect(forkInput).toContain("<side_context>");
      expect(forkInput).not.toContain("<conversation_recovery>");

      await submit(partial.id, "Use the user message only.");
      expect(fork).toHaveBeenCalledTimes(1);
      expect(prompts.mock.lastCall?.[1].text).toContain("<conversation_recovery>");
      expect(prompts.mock.lastCall?.[1].text).toContain("<side_context>");
      expect(prompts.mock.lastCall?.[1].text).toContain("Earlier agreement.");
      expect(prompts.mock.lastCall?.[1].text).not.toContain("Later details");

      await writeFile(join(source.isolatedHomeDir, "ignore-fork-boundary"), "fixture");
      await submit(mismatched.id, "Reconstruct the exact history.");
      expect(fork).toHaveBeenCalledTimes(2);
      expect(fresh.mock.lastCall?.[0].mcpServers?.[0]).not.toEqual(fork.mock.lastCall?.[1].mcpServers?.[0]);
      expect(prompts.mock.lastCall?.[1].text).toContain("<conversation_recovery>");
      expect(prompts.mock.lastCall?.[1].text).not.toContain("Later details");
      expect((await api("GET", `${path}/messages`)).messages).toHaveLength(6);
      expect((await submit(conversation.id, "Continue the main conversation.")).sessionId).toBe(source.id);
      if (providerId === "codex-app-server") {
        for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
          expect(requests.mock.calls).toContainEqual([method, expect.objectContaining({
            sandbox: "danger-full-access", approvalPolicy: "on-request",
          })]);
        }
      }
    } finally {
      await app.close();
      db.close();
      fork.mockRestore();
      fresh.mockRestore();
      prompts.mockRestore();
      requests.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it.each([
  ["codex-app-server", "grok-acp"],
  ["grok-acp", "codex-app-server"],
  ["codex-app-server", "antigravity-acp"],
  ["antigravity-acp", "codex-app-server"],
  ["antigravity-acp", "antigravity-acp"],
] as const)("passes private assistant messages from %s to %s", async (senderProvider, recipientProvider) => {
  const root = await mkdtemp(join(tmpdir(), "entra-assistant-message-"));
  const fixture = await nativeRunnerFixture(root, { antigravity: true });
  let app = createEntraServer(fixture.options);
  const originalMount = LocalRunMcp.prototype.mount;
  const mounts = vi.spyOn(LocalRunMcp.prototype, "mount");
  const wire = vi.spyOn(StdioRpc.prototype, "request");
  const inputs = new Map<string, string>();
  const hold = new Map(["Hold recipient", "Ask for signature verification", "Signature work", "Queue restart request",
    "Route explicit collaboration", '"body":"What model is in use?"', "Scoped delegation work", "Verification workspace output", "Hold a private check in the room",
    "Check another thread's task", "Check task scope after access changes"].map((text) =>
    [text, Promise.withResolvers<void>()]));
  const spies = [CodexAppServerDriver.prototype, GrokAcpDriver.prototype, AntigravityAcpDriver.prototype].map((driver) => {
    const prompt = driver.prompt;
    return vi.spyOn(driver, "prompt").mockImplementation(async function (sessionId, input) {
      inputs.set(input.runId, input.text);
      // A role change can restore earlier requests, including already released holds.
      const current=input.text.split("</conversation_recovery>").at(-1)!;
      const entry = [...hold].find(([text]) => current.includes(text));
      if (entry) await entry[1].promise;
      await Reflect.apply(prompt, this, [sessionId, input]);
    });
  });
  async function api(method: "GET" | "POST", url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  async function start(conversationId: string, content: string): Promise<string> {
    const { runId } = await api("POST", `/api/conversations/${conversationId}/prompt`, { content }, 202);
    await vi.waitFor(() => expect(inputs.has(runId)).toBe(true));
    return runId;
  }
  function mcp(runId: string, method: string, params = {}, id: string = randomUUID()) {
    const index = mounts.mock.calls.findIndex(([context]) => context.run.id === runId);
    const server = mounts.mock.results[index]?.value?.server;
    if (!server || !("url" in server)) throw new Error("The run has no MCP listener");
    return fetch(server.url, { method: "POST", headers: {
      ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      "content-type": "application/json", accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  }
  // Seed pre-cutover automatic assignments through the internal ledger.
  // The current MCP schema must reject those fields, even on a resumed run.
  function legacyAssignment(runId: string,input:{targetAgentId:string;message:string;taskId?:string;artifactIds?:string[]}) {
    const context = mounts.mock.calls.find(([ctx])=>ctx.run.id===runId)![0];
    return context.assistantTools!.send({...input,priority:true,expectsReply:true,
      route:input.taskId ? "follow_up" : "task"});
  }
  async function tool(runId: string, name: string, args: object, id?:string) {
    const response = await mcp(runId, "tools/call", { name, arguments: args }, id);
    expect(response.status).toBe(200);
    const { result } = await response.json();
    return result.isError ? result : JSON.parse(result.content[0].text);
  }
  async function assign(runId: string, brief: { title: string; description: string }) {
    return tool(runId, "start_task", { ...brief, newWorkspace: brief.title });
  }
  const messages = async (id: string) => (await api("GET", `/api/conversations/${id}/messages`)).messages;
  const task = async (id: string) => (await api("GET", "/api/tasks?view=executions")).tasks.find((item: { id: string }) => item.id === id);
  const waitForIdle = async (id: string) => {
    await vi.waitFor(async () => {
      const { conversations } = await api("GET", "/api/conversations");
      expect(conversations.find((c: { id: string }) => c.id === id)?.activeRunId).toBeNull();
    }, { timeout: 6000 });
  };

  try {
    for (const { id, command } of fixture.drivers) {
      await fixture.install(command);
      const home = join(fixture.dataDir, "homes", id, ".profile");
      await mkdir(join(home, ".data"), { recursive: true });
      if (id === "antigravity-acp") await writeFile(join(root, "bin", "agy.fixture"), '{"fixture":true}');
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    }
    await app.ready();
    expect((await api("POST", "/api/providers/antigravity-acp/check")).provider.status).toBe("ready");
    const { agent: sender } = await api("POST", "/api/agents", {
      name: "发布助手", providerId: senderProvider, ...(senderProvider === "antigravity-acp" && { modelName: "gemini-4-hydrogen", reasoningEffort: "high" }), memoryScopes: ["agent.private"],
    }, 201);
    const { agent: recipient } = await api("POST", "/api/agents", { name: "验收助手", providerId: recipientProvider, ...(recipientProvider === "antigravity-acp" && { modelName: "gemini-4-hydrogen", reasoningEffort: "high" }) }, 201);
    const { conversation: origin } = await api("POST", "/api/conversations", { agentId: sender.id, title: "Release" }, 201);
    const { conversation: normalChat } = await api("POST", "/api/conversations", { agentId: recipient.id, title: "Acceptance" }, 201);
    const { conversation: unrelated } = await api("POST", "/api/conversations", { agentId: sender.id, title: "Unrelated" }, 201);
    await start(normalChat.id, "Hold recipient");
    let attempts = 0;
    mounts.mockImplementationOnce(function (this: LocalRunMcp, context) {
      return originalMount.call(this, { ...context, publishUser(...args) {
        if (++attempts === 1) throw new Error("Temporary write failure");
        return context.publishUser!(...args);
      } });
    });
    const sourceRunId = await start(origin.id, "Ask for signature verification. Sender-only detail.");
    const ack = { kind: "ack", content: "收到，我来核对签名。", requestId: randomUUID() };
    expect(await tool(sourceRunId, "send_to_user", ack)).toMatchObject({ isError: true });
    expect(attempts).toBe(1);
    expect((await tool(sourceRunId, "send_to_user", ack)).messageId).toBeTruthy();
    expect(attempts).toBe(2);
    expect((await tool(sourceRunId, "send_to_user", ack)).messageId).toBeTruthy();
    expect((await messages(origin.id)).filter((m: Message) => m.content === ack.content)).toHaveLength(1);

    const artifactId = randomUUID();
    const database = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    const fileStore = new LocalFileStore(fixture.dataDir);
    const file = { id: artifactId, name: "signature.txt", path: `${artifactId}/content`, kind: "file" as const,
      mimeType: "text/plain", sizeBytes: 9, createdAt: new Date().toISOString() };
    try {
      fileStore.write("artifacts", file.path, "signature");
      fileStore.write("artifacts", `${artifactId}/metadata.json`, JSON.stringify(file));
      database.upsertMessage({ id: randomUUID(), conversationId: origin.id, role: "assistant",
        content: "Approved attachment", artifacts: [file], createdAt: file.createdAt });
    } finally {
      database.close();
    }
    expect(await tool(sourceRunId, "assistant_search", { query: "验收" })).toMatchObject({ agents: [{ id: recipient.id }] });
    expect.soft(await tool(sourceRunId,"history_search",{query:"signature.txt"})).toMatchObject({messages:[{excerpt:expect.stringContaining("signature.txt")}]});
    expect.soft(await tool(sourceRunId,"read_attachment",{artifactId})).toMatchObject({bytes:Buffer.from("signature").toString("base64"),nextOffset:null});
    expect.soft(await tool(sourceRunId,"read_attachment",{artifactId:randomUUID()})).toMatchObject({isError:true});
    const fileBrief = { title: "File review", description: "Read the signature file", newWorkspace: "Signature files" };
    expect(await tool(sourceRunId, "start_task", { ...fileBrief, artifactIds: [randomUUID()] })).toMatchObject({ isError: true });
    const fileWork = await tool(sourceRunId, "start_task", { ...fileBrief, artifactIds: [artifactId] });
    expect(fileWork.threadId).toBeTruthy();
    expect((await messages(fileWork.threadId)).some((m: Message) => m.artifacts.some(a => a.id === artifactId))).toBe(true);
    const brief = { targetAgentId: recipient.id, message: "Signature work" };
    expect(await tool(sourceRunId, "send_to_agent", botEnvelope({ ...brief, targetAgentId: sender.id }))).toMatchObject({ status:"rejected",accepted:false });
    expect(await tool(sourceRunId, "send_to_agent", botEnvelope({ ...brief, artifactIds: [randomUUID()] }))).toMatchObject({ status:"rejected",accepted:false });
    for(const field of ["response","sourceTaskId","relatedRequestId","trackTask"])
      expect(await tool(sourceRunId,"send_to_agent",{...botEnvelope(brief),[field]:"result"})).toMatchObject({isError:true});
    const request = legacyAssignment(sourceRunId,{ ...brief, artifactIds: [artifactId] });
    expect(request).toMatchObject({ accepted: true, requestId: expect.any(String), taskId: expect.any(String), recipientConversationId: normalChat.id });
    expect(await task(request.taskId)).toMatchObject({ status: "QUEUED", conversationId: normalChat.id });
    expect(await messages(normalChat.id)).toContainEqual(expect.objectContaining({
      assistantInteraction: expect.objectContaining({ requestId: request.requestId, kind: "received", peerAgentId: sender.id }),
      content: "← 发布助手\nSignature work",
    }));
    expect(await messages(origin.id)).toContainEqual(expect.objectContaining({
      assistantInteraction: expect.objectContaining({
        kind: "sent", requestId: request.requestId, peerAgentId: recipient.id, traceRunId: sourceRunId,
      }),
    }));
    expect(legacyAssignment(sourceRunId,{ ...brief, artifactIds: [artifactId] })).toEqual(request);
    const cancel = await tool(sourceRunId, "send_to_agent", botEnvelope({
      ...brief, message: "Cancel this queued check",
    }));
    expect(cancel).toMatchObject({ recipientConversationId: normalChat.id });
    expect(await api("POST", `/api/tasks/${cancel.taskId}/cancel`, {})).toMatchObject({ task: { status: "CANCELLED" } });
    const noteText = "Background progress".padEnd(7996, "中") + "😀é";
    const noteId = randomUUID();
    expect(await tool(sourceRunId, "send_to_agent", botEnvelope({
      ...brief, priority: false, requestId: noteId, message: noteText + " ",
    }))).toMatchObject({ isError: true });
    const note = await tool(sourceRunId, "send_to_agent", botEnvelope({
      ...brief, priority: false, requestId: noteId, message: noteText,
    }));
    expect(note).toMatchObject({ accepted: true, requestId: expect.any(String), priority: false,status:"delivered" });
    expect(await tool(sourceRunId,"get_presence",{botId:recipient.id})).toMatchObject({online:true});
    expect(await tool(sourceRunId,"watch_presence",{botId:recipient.id})).toMatchObject({watching:false});

    hold.get("Ask for signature verification")!.resolve();
    await waitForIdle(origin.id);
    expect((await mcp(sourceRunId, "tools/list")).status).toBe(401);
    hold.get("Hold recipient")!.resolve();
    let recipientRunId = "";
    await vi.waitFor(() => {
      recipientRunId = [...inputs].find(([, text]) => text.includes('"body":"Signature work"'))?.[0] ?? "";
      expect(recipientRunId).not.toBe("");
    }, { timeout: 6000 });
    expect(await task(request.taskId)).toMatchObject({ status: "RUNNING" });
    const requestText = inputs.get(recipientRunId)!;
    expect(requestText).toContain("Use the supplied brief and attachments");
    expect(requestText).not.toContain("Sender-only detail");
    expect(requestText).not.toContain(noteText);
    const inbox = JSON.parse(/<assistant_inbox>\n([^\n]+)\n<\/assistant_inbox>/u.exec(requestText)![1]);
    expect(inbox).toMatchObject([{ requestId: request.requestId, from: "发布助手", attachments: [{ name: "signature.txt" }] }]);
    const attachmentPath = inbox[0].attachments[0].path;
    expect(await readFile(attachmentPath, "utf8")).toBe("signature");
    const listing = await (await mcp(recipientRunId, "tools/list")).json();
    expect(listing.result.tools.map(({ name }: { name: string }) => name)).toEqual([
      "history_search", "read_attachment", "history_read", "memory_search", "skill_search", "skill_read",
      "get_presence", "watch_presence", "unwatch_presence", "get_delivery", "assistant_search", "send_to_user", "send_to_agent", "start_task", "update_task", "list_workspaces", "create_workspace", "message_workspace", "reopen_workspace", "archive_workspace",
      "list_tasks", "task_result", "task_status", "wait_for", "start_background", "background_waits",
    ]);
    expect(await tool(recipientRunId, "task_status", { taskId: request.taskId })).toMatchObject({ isError: true });
    hold.get("Signature work")!.resolve();
    await vi.waitFor(async () => {
      expect(await task(request.taskId)).toMatchObject({ status: "COMPLETED" });
      expect(await messages(origin.id)).toContainEqual(expect.objectContaining({
        role: "system", content: expect.stringMatching(/^← 验收助手\n.*fixture reply\./u),
        assistantInteraction: expect.objectContaining({
          kind: "reply", requestId: request.requestId, peerAgentId: recipient.id,
          traceRunId: recipientRunId, durationMs: expect.any(Number),
        }),
      }));
      await expect(stat(attachmentPath)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 6000 });
    expect(await messages(unrelated.id)).toEqual([]);
    expect((await messages(origin.id)).filter((row: { content: string }) => row.content === "→ 验收助手\nSignature work")).toHaveLength(1);

    const originMessages: Message[] = await messages(origin.id);
    const reply = originMessages.find((row) => row.assistantInteraction?.kind === "reply"
      && row.assistantInteraction.requestId === request.requestId)!;
    const resumedInputs = () => [...inputs.values()].filter((text) =>
      text.includes("A Bot finished work requested in this conversation") && text.includes(reply.id));
    await vi.waitFor(() => expect(resumedInputs()).toEqual([expect.stringContaining(request.requestId)]));
    await waitForIdle(origin.id);
    const runnerMessages: Message[] = await messages(request.recipientConversationId);
    const received = runnerMessages.find((row) => row.assistantInteraction?.kind === "received"
      && row.assistantInteraction.requestId === request.requestId)!;
    const assistantChatPath = (conversationId: string, messageId: string) =>
      `/api/conversations/${conversationId}/messages/${messageId}/assistant-chat`;
    const chat = AssistantChatSchema.parse(await api("GET", assistantChatPath(origin.id, reply.id)));
    expect(chat.participants.map(({ id }) => id)).toEqual([sender.id, recipient.id]);
    expect(chat.focusMessageId).toBe(reply.id);
    const exchange = chat.messages.filter(({ requestId }) => requestId === request.requestId);
    expect(exchange).toMatchObject([
      { kind: "sent", authorAgentId: sender.id, content: brief.message, artifacts: [file] },
      { kind: "reply", authorAgentId: recipient.id, content: expect.stringContaining("fixture reply.") },
    ]);
    expect(chat.messages.map(({ content }) => content)).toContain(noteText);
    expect(chat.messages.map(({ content }) => content).join(" ")).not.toContain("Sender-only detail");
    const openedByRecipient = AssistantChatSchema.parse(await api("GET", assistantChatPath(received.conversationId, received.id)));
    expect(openedByRecipient.participants.map(({ id }) => id)).toEqual([recipient.id, sender.id]);
    expect(openedByRecipient.messages).toEqual(chat.messages);
    expect(openedByRecipient.focusMessageId).toBe(exchange[0].id);
    await api("GET", assistantChatPath(unrelated.id, reply.id), undefined, 404);

    const nextRecipient = await start(normalChat.id, "Continue my normal check");
    expect(inputs.get(nextRecipient)).toContain(JSON.stringify(noteText));
    await waitForIdle(normalChat.id);
    const laterRecipient = await start(normalChat.id, "One more normal check");
    expect(inputs.get(laterRecipient)).not.toContain(noteText);
    await waitForIdle(origin.id);
    const nextOrigin = await start(origin.id, "What did the verifier say?");
    expect(inputs.get(nextOrigin)).not.toContain('"kind":"reply"');
    expect(resumedInputs()).toHaveLength(1);
    await Promise.all([waitForIdle(normalChat.id), waitForIdle(origin.id)]);

    const unrelatedRun = await start(unrelated.id, "Check another thread's task");
    expect(await tool(unrelatedRun, "list_tasks", {})).toEqual({ tasks: [], nextOffset: null });
    expect(await tool(unrelatedRun, "task_status", { taskId: request.taskId })).toMatchObject({ isError: true });
    hold.get("Check another thread's task")!.resolve();
    await waitForIdle(unrelated.id);

    const deferQueue = vi.spyOn(TaskEngine.prototype, "drainQueued").mockImplementation(() => {});
    let queued;
    try {
      const run = await start(origin.id, "Queue restart request");
      queued = legacyAssignment(run,{ ...brief, message: "Verify after restart" });
      expect(await task(queued.taskId)).toMatchObject({ status: "QUEUED" });
      expect(await tool(run, "task_status", { taskId: queued.taskId })).toMatchObject({ task: { status: "QUEUED", attemptCount: 0 } });
      hold.get("Queue restart request")!.resolve();
      await waitForIdle(origin.id);
      await app.close();
    } finally {
      deferQueue.mockRestore();
    }
    app = createEntraServer(fixture.options);
    await app.ready();
    await vi.waitFor(async () => expect(await task(queued.taskId)).toMatchObject({ status: "COMPLETED", attemptCount: 1 }));
    expect((await messages(origin.id)).filter((row: { content: string }) =>
      row.content.startsWith("← 验收助手\n") && row.content.includes("fixture reply."))).toHaveLength(2);
    await waitForIdle(origin.id);

    vi.stubEnv("ENTRA_DELEGATION_REMINDER_PROVIDERS", "antigravity-acp,codex-app-server");
    const routingRun = await start(origin.id, "Route explicit collaboration");
    expect(inputs.get(routingRun)?.match(/<delegation_reminder>/g)?.length ?? 0)
      .toBe(senderProvider === "grok-acp" ? 0 : 1);
    if (senderProvider === "antigravity-acp") {
      expect(wire.mock.calls).toContainEqual(expect.arrayContaining([
        "session/new", expect.objectContaining({ _meta: { antigravity: { systemPrompt: {
          append: expect.stringMatching(/two business tool rounds[\s\S]*sourceTaskId[\s\S]*terminal result/u),
        } } } }),
      ]));
    }
    const catalog = (await (await mcp(routingRun, "tools/list")).json()).result.tools;
    expect(catalog.map((item: { name: string }) => item.name)).toEqual(expect.arrayContaining([
      "list_tasks", "list_workspaces", "start_task", "update_task", "task_result",
    ]));
    expect(catalog.find((item: { name: string }) => item.name === "start_task").description).toContain("before a third");
    expect(await tool(routingRun, "send_to_user", { kind: "ack", content: "I will ask for a second review." })).toHaveProperty("messageId");
    expect(await tool(routingRun, "task_status", { taskId: queued.taskId })).toMatchObject({
      task: { id: queued.taskId, status: "COMPLETED", attemptCount: 1 },
    });
    const toRecipient = { targetAgentId: recipient.id, message: "What model is in use?" };
    const callId=randomUUID();
    const normal = await tool(routingRun, "send_to_agent", botEnvelope(toRecipient),callId);
    expect(normal).toMatchObject({ recipientConversationId: normalChat.id,status:"delivered" });
    expect(await tool(routingRun,"send_to_agent", botEnvelope(toRecipient),callId)).toEqual(normal);
    await vi.waitFor(async () => expect(await messages(normalChat.id))
      .toContainEqual(expect.objectContaining({ content: expect.stringContaining(toRecipient.message), role: "system" })));
    expect(await tool(routingRun,"send_to_agent", botEnvelope({...toRecipient,requestId:normal.requestId}))).toMatchObject({isError:true,content:[{text:expect.stringContaining("DUPLICATE_DELIVERY")}]});
    expect(await tool(routingRun,"send_to_agent", botEnvelope({...toRecipient,requestId:normal.requestId,message:"different"}))).toMatchObject({isError:true,content:[{text:expect.stringContaining("REQUEST_ID_CONFLICT")}]});
    const questionKey='"body":"What model is in use?"';
    const receiving=await vi.waitFor(()=>{
      const turn=[...inputs].find(([,text])=>text.includes(questionKey));
      expect(turn).toBeDefined();
      return turn![0];
    });
    expect(inputs.get(receiving)).not.toContain("<delegation_reminder>");
    const receipt = { deliveryId: normal.requestId };
    expect(await tool(routingRun, "get_delivery", receipt)).toMatchObject({ reply: "pending" });
    expect(await tool(receiving, "get_delivery", receipt)).toMatchObject({ isError: true });
    const respond=(text:string)=>tool(receiving,"send_to_agent",{target:{type:"agent",id:sender.id},replyTo:normal.requestId,message:text,priority:true,artifactIds:[artifactId]});
    expect(await respond("Model answer")).toMatchObject({status:"delivered"});
    expect(await respond("Model answer")).toMatchObject({isError:true,content:[{text:expect.stringContaining("ALREADY_REPLIED")}]});
    expect((await messages(origin.id)).find((m:Message)=>m.assistantInteraction?.kind==="reply" &&
      m.assistantInteraction.requestId===normal.requestId)?.artifacts.map((a:{id:string})=>a.id)).toEqual([artifactId]);
    expect(await tool(routingRun, "get_delivery", receipt)).toMatchObject({ reply: "delivered" });
    expect(await respond("Other answer")).toMatchObject({isError:true});
    const exchangeFor = async (id: string) => (await messages(id)).filter((m: Message) =>
      m.assistantInteraction?.requestId === normal.requestId) as Message[];
    const sentReply = (await exchangeFor(normalChat.id)).find(m => m.assistantInteraction?.kind === "sent");
    expect(sentReply).toMatchObject({ assistantInteraction: { peerAgentId: sender.id, peerName: sender.name } });
    const opened = AssistantChatSchema.parse(await api("GET", assistantChatPath(normalChat.id, sentReply!.id)));
    expect(opened.messages.filter(m => m.requestId === normal.requestId)).toMatchObject([
      { kind: "sent", content: toRecipient.message },
      { id: opened.focusMessageId, kind: "reply", content: "Model answer", authorAgentId: recipient.id },
    ]);
    await api("GET", assistantChatPath(unrelated.id, sentReply!.id), undefined, 404);
    hold.get(questionKey)!.resolve();
    await waitForIdle(normalChat.id);
    expect((await messages(origin.id)).filter((m:Message)=>m.assistantInteraction?.kind==="reply" && m.assistantInteraction.requestId===normal.requestId)).toHaveLength(1);
    expect((await exchangeFor(normalChat.id)).map(m => m.assistantInteraction?.kind)).toEqual(["received", "sent"]);
    expect((await exchangeFor(origin.id)).map(m => m.assistantInteraction?.kind)).toEqual(["sent", "reply"]);
    expect(await task(normal.taskId)).toBeUndefined();

    if (recipientProvider === "antigravity-acp") {
      const silent = await tool(routingRun, "send_to_agent", botEnvelope({ ...toRecipient, message: "Check without tool call" }));
      await vi.waitFor(async () => expect(await tool(routingRun, "get_delivery", { deliveryId: silent.requestId }))
        .toMatchObject({ execution: "COMPLETED", reply: "awaiting_explicit_reply" }));
      expect((await messages(origin.id)).filter((m: Message) => m.assistantInteraction?.kind === "reply" &&
        m.assistantInteraction.requestId === silent.requestId)).toHaveLength(0);
    }

    const selfTask = await assign(routingRun, {
      title: "Prepare a verification checklist", description: "List two candidate verification steps.",
    });
    await vi.waitFor(async () => {
      expect(await task(selfTask.taskId)).toMatchObject({ status: "COMPLETED", conversationId: selfTask.threadId });
      expect(await messages(origin.id)).toContainEqual(expect.objectContaining({
        assistantInteraction: expect.objectContaining({ kind: "reply", peerConversationId: selfTask.threadId }),
      }));
    });
    expect(await tool(routingRun, "list_tasks", { status: "COMPLETED", limit: 1 })).toMatchObject({
      tasks: [{ id: selfTask.taskId, agentId: sender.id, status: "COMPLETED" }], nextOffset: 1,
    });
    expect(await tool(routingRun, "list_tasks", { status: "COMPLETED", offset: 1 })).toMatchObject({
      tasks: [{ id: queued.taskId }, { id: request.taskId }, { id: fileWork.taskId }], nextOffset: null,
    });
    expect(await tool(routingRun, "task_status", { taskId: normal.taskId })).toMatchObject({ isError: true });

    const delegation = legacyAssignment(routingRun,{ ...toRecipient, message: "Scoped delegation work" });
    expect(delegation.recipientConversationId).toBe(normalChat.id);
    const intake = await vi.waitFor(() => {
      const runId = [...inputs].find(([, text]) => text.includes('"body":"Scoped delegation work"'))?.[0];
      expect(runId).toBeDefined();
      return runId!;
    });
    const owned = await assign(intake, { title: "Verification work", description: "Verification workspace output" });
    expect(await tool(routingRun, "list_tasks", { status: "RUNNING" })).toMatchObject({
      tasks: [{ id: delegation.taskId, agentId: recipient.id, status: "RUNNING", attemptCount: 1 }], nextOffset: null,
    });
    const steer = recipientProvider === "codex-app-server"
      ? vi.spyOn(CodexAppServerDriver.prototype, "steer").mockResolvedValueOnce(undefined) : undefined;
    try {
      const followUp = legacyAssignment(routingRun,{ ...toRecipient,taskId:delegation.taskId,message:"Keep the workspace unchanged." });
      expect(followUp).toMatchObject({ taskId: delegation.taskId, recipientConversationId: delegation.recipientConversationId });
      // The ledger schedules routing after commit. Let it attempt delivery before releasing the original turn.
      await new Promise<void>(resolve=>setImmediate(resolve));
      if (steer) expect(steer).not.toHaveBeenCalled();
      hold.get("Scoped delegation work")!.resolve();
      await vi.waitFor(async () => {
        expect(await task(delegation.taskId)).toMatchObject({ status: "COMPLETED" });
        expect(await tool(routingRun, "task_status", { taskId: delegation.taskId })).toMatchObject({ task: { status: "RUNNING" } });
      });
      expect((await messages(origin.id)).some((message: Message) => message.assistantInteraction?.requestId === delegation.requestId
        && message.assistantInteraction.kind === "reply")).toBe(false);
      await vi.waitFor(async () => {
        const { threads } = await api("GET", "/api/conversations?threads=1");
        expect(threads.find(({ id }: { id: string }) => id === owned.threadId)).toMatchObject({
          kind: "side", parentThreadId: normalChat.id, archivedAt: null,
        });
      }, { timeout: 6000 });
      hold.get("Verification workspace output")!.resolve();
      await vi.waitFor(async () => {
        expect(await messages(origin.id)).toContainEqual(expect.objectContaining({
          assistantInteraction: expect.objectContaining({ requestId: delegation.requestId, kind: "reply",
            peerConversationId: owned.threadId, peerMessageId: expect.any(String) }),
        }));
      }, { timeout: 6000 });
      await waitForIdle(normalChat.id);
      hold.get("Route explicit collaboration")!.resolve();
      await vi.waitFor(async () => {
        expect((await api("GET", `/api/tasks/${followUp.turnTaskId}/events`)).events)
          .toContainEqual(expect.objectContaining({ type: "task_updated", payload: expect.objectContaining({ task: expect.objectContaining({ status: "COMPLETED" }) }) }));
      });
      const followUpUsed = [...inputs.values()].some((text) => text.includes('"body":"Keep the workspace unchanged."'));
      expect(followUpUsed).toBe(true);
    } finally {
      steer?.mockRestore();
    }

    const { channel } = await api("POST", "/api/channels", {
      title: "Release room", leadAgentId: sender.id, memberIds: [sender.id, recipient.id],
    }, 201);
    const room = `/api/channels/${channel.id}`;
    const threadId = (await api("GET", room)).members.find(({ agentId }: { agentId: string }) => agentId === sender.id).threadId;
    await api("POST", `${room}/messages`, { content: " ".repeat(16000)+"x",targetAgentIds:[sender.id] }, 400);
    await api("POST", `${room}/messages`, { content: "Hold a private check in the room",targetAgentIds:[sender.id] }, 202);
    const heldRun = await vi.waitFor(() => {
      const id = [...inputs].find(([, text]) => text.includes("Hold a private check in the room"))?.[0];
      expect(id).toBeDefined();
      return id!;
    });
    // A group run may create its own fresh workspace, never target a private one by ID.
    expect(await tool(heldRun, "start_task", {title:"Wrong workspace",description:"Private",threadId:owned.threadId}))
      .toMatchObject({isError:true});
    const statusPost={content:"Private status",to:"dm",kind:"progress",requestId:randomUUID()};
    const dm=await tool(heldRun,"send_to_user",statusPost);
    expect(dm.messageId).toBeTruthy();
    expect(await tool(heldRun,"send_to_user",statusPost)).toEqual(dm);
    expect(await tool(heldRun,"send_to_user",{...statusPost,content:"Conflicting private status"})).toMatchObject({isError:true});
    expect((await api("GET",room)).messages.map((m:Message)=>m.content)).toEqual([
      "Hold a private check in the room"]);
    const channelAck = await tool(heldRun,"send_to_user",{content:"I will check the public release.",kind:"ack"});
    expect(channelAck.messageId).toBeTruthy();
    const probe = new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
    try {
      expect(probe.getChannelDelivery(probe.getTaskRun(heldRun)!.taskId)?.publicMessageId).toBeNull();
    } finally { probe.close(); }
    const privateTask = legacyAssignment(heldRun,{ ...toRecipient, message: "Internal signing detail" });
    expect(privateTask).toMatchObject({ accepted: true });
    await vi.waitFor(async () => expect(await messages(threadId)).toContainEqual(expect.objectContaining({
      role: "system", content: expect.stringMatching(/^← 验收助手/u),
    })));
    const publicResult = await tool(heldRun,"send_to_user",{content:"The private check is complete."});
    expect(publicResult.messageId).toBeTruthy();
    for (const retired of ["channel_post","channel_assign","send_message","delegate_task"])
      expect(await tool(heldRun,retired,{})).toMatchObject({isError:true});
    hold.get("Hold a private check in the room")!.resolve();
    await waitForIdle(threadId);
    expect((await api("GET", room)).messages.map(({ content }: { content: string }) => content)).toEqual([
      "Hold a private check in the room", "I will check the public release.", "The private check is complete.",
    ]);
    await api("POST", `${room}/messages`, { content: "Continue the public discussion",targetAgentIds:[sender.id] }, 202);
    await vi.waitFor(() => {
      const prompt = [...inputs.values()].find((text) => text.includes("Continue the public discussion"));
      expect(prompt).toContain('"kind":"reply"');
      expect(prompt).toContain(privateTask.requestId);
    });
    await waitForIdle(threadId);

    const changed = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    try {
      // A private reply can wake another thread after the room itself becomes idle.
      await vi.waitFor(() => {
        expect(changed.sqlite.prepare("SELECT 1 FROM agent_sessions WHERE agent_id = ? AND status = 'active'")
          .get(sender.id)).toBeUndefined();
      }, { timeout: 6000 });
      changed.upsertAgent({ ...changed.getAgent(sender.id)!, memoryScopes: [] });
    } finally {
      changed.close();
    }
    const scopedRun = await start(origin.id, "Check task scope after access changes");
    expect(await tool(scopedRun, "send_to_user", { kind: "ack", content: "I will verify the new permissions." })).toHaveProperty("messageId");
    expect(await tool(scopedRun, "list_tasks", {})).toEqual({ tasks: [], nextOffset: null });
    expect(await tool(scopedRun, "task_status", { taskId: request.taskId })).toMatchObject({ isError: true });
    const newTask = await assign(scopedRun, { title: "New task", description: "Run a check under current access." });
    expect(await tool(scopedRun, "list_tasks", {})).toMatchObject({ tasks: [{ id: newTask.taskId }], nextOffset: null });
    await vi.waitFor(async () => expect(await task(newTask.taskId)).toMatchObject({ status: "COMPLETED" }));
    hold.get("Check task scope after access changes")!.resolve();
    await waitForIdle(origin.id);
  } finally {
    for (const gate of hold.values()) gate.resolve();
    await app.close();
    mounts.mockRestore();
    wire.mockRestore();
    for (const spy of spies) spy.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it.each([
  { scenario: "does not relearn a forgotten memory from old chat", replayDream: true },
  { scenario: "allows a new explicit request to remember a forgotten memory", replayDream: false },
])("$scenario after approving forget_memory", async ({ replayDream }) => {
  const root = await mkdtemp(join(tmpdir(), "entra-dream-forget-"));
  const fixture = await nativeRunnerFixture(root);
  const app = createEntraServer({ ...fixture.options, dreamProvider: new RuleAssistedDreamProvider() });

  async function api(url: string, payload?: object, status = 200) {
    const response = await app.inject({
      url, payload, method: payload === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${app.authToken}` },
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }

  async function complete(runId: string) {
    await vi.waitFor(async () => {
      expect((await api(`/api/runs/${runId}/trace`)).run.status).toBe("COMPLETED");
    }, { timeout: 6_000 });
  }

  try {
    await fixture.install("codex");
    const home = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await app.ready();
    const { agent } = await api("/api/agents", { name: "Dream forget test", providerId: "codex-app-server" }, 201);
    const { conversation } = await api("/api/conversations", { agentId: agent.id, title: "Writing preferences" }, 201);
    const path = `/api/conversations/${conversation.id}`;
    const scope = "agent.private";
    const fact = "I prefer Larkspur release summaries.";
    const search = async (q: string) => MemoryItemSchema.array().parse(
      (await api(`/api/memories?agentId=${agent.id}&scope=${scope}&q=${encodeURIComponent(q)}`)).memories,
    );
    const dream = async (): Promise<AuditedDreamRun> =>
      (await api(`/api/agents/${agent.id}/dream/runs`, { conversationId: conversation.id, scope })).run;
    const history = async (): Promise<Message[]> => (await api(`${path}/messages`)).messages;
    const prompt = async (content: string): Promise<{ runId: string; taskId: string }> => api(`${path}/prompt`, { content }, 202);

    await complete((await prompt(fact)).runId);
    const originalMessages = await history();
    const source = originalMessages.find(({ role }) => role === "user")!;
    const initialDream = await dream();
    expect(initialDream).toMatchObject({ status: "completed", transcriptCount: 1, appliedCount: 1 });
    const [original] = await search("Larkspur");
    expect(original).toMatchObject({
      content: fact, editedBy: "dream", sources: [{ messageId: source.id }],
    });
    expect(initialDream.proposals).toMatchObject([{ createdMemoryId: original.id }]);
    expect((await dream()).proposals).toEqual([]);

    const { memory: unrelated } = await api("/api/memories", {
      agentId: agent.id, scope, ownerId: agent.id, type: "note",
      title: "Orchid calendar", content: "The integration workshop is on Tuesday.",
    }, 201);

    async function resolveForget(approved: boolean) {
      const { taskId, runId } = await prompt(
        `Fixture forget memory: ${JSON.stringify({ memoryId: original.id, expectedVersion: original.version })}`,
      );
      const approval = await vi.waitFor(async () => {
        const { events }: { events: TaskEvent[] } = await api(`/api/tasks/${taskId}/events`);
        const pending = events.find(({ type }) => type === "approval_requested")?.payload.approval as Approval | undefined;
        expect(pending).toMatchObject({ toolName: "entra.forget_memory", status: "pending" });
        return pending!;
      }, { timeout: 6_000 });
      const approvalPath = `/api/approvals/${approval.id}`;
      expect(await api(`${approvalPath}/memory`)).toEqual({ title: original.title, content: fact });
      const { approval: resolved } = await api(`${approvalPath}/resolve`, { approved });
      expect(resolved.status).toBe(approved ? "approved" : "rejected");
      await complete(runId);
    }

    if (!replayDream) {
      await resolveForget(false);
      expect(await search("Larkspur")).toEqual([original]);
    }
    await resolveForget(true);
    expect(await search("Larkspur")).toEqual([]);
    const beforeReplay = await history();
    expect(beforeReplay.slice(0, originalMessages.length)).toEqual(originalMessages);

    if (replayDream) {
      const replay = await dream();
      expect(replay).toMatchObject({ status: "completed", transcriptCount: 1 });
      expect(await history()).toEqual(beforeReplay);
      expect(await search("Orchid")).toEqual([unrelated]);
      expect.soft(replay.proposals, "Dream proposals from the existing chat").toEqual([]);
      expect(await search("Larkspur"), `Search after Dream replays the chat about forgotten memory ${original.id}`).toEqual([]);
    } else {
      await complete((await prompt(`Please remember this: ${fact}`)).runId);
      const saved = await search("Larkspur");
      expect(saved).toMatchObject([{ content: fact, editedBy: "agent" }]);
      expect(saved[0].id).not.toBe(original.id);
      expect((await history()).slice(0, originalMessages.length)).toEqual(originalMessages);
      expect(await search("Orchid")).toEqual([unrelated]);
    }
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("scopes GitHub and mailbox connectors to Bot grants and rechecks them after approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-connector-test-"));
  const fixture = await nativeRunnerFixture(root);
  const held = Promise.withResolvers<void>();
  const mounted = Promise.withResolvers<Extract<AcpMcpServer, { type: "http" | "sse" }>>();
  const driver = CodexAppServerDriver.prototype;
  const open = vi.spyOn(driver, "createSession");
  const wire = vi.spyOn(StdioRpc.prototype, "request");
  const original = driver.prompt;
  vi.spyOn(driver, "prompt").mockImplementation(async function (sessionId, input) {
    const server = open.mock.lastCall?.[0].mcpServers?.[0];
    if (server && "url" in server) mounted.resolve(server);
    else mounted.reject(new Error("Connector MCP server was not mounted"));
    await held.promise;
    await original.call(this, sessionId, input);
  });
  const requests: { path: string; method?: string; auth: string | null; body: unknown }[] = [];
  const fetchConnector: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.hostname + url.pathname;
    requests.push({ path, method: init?.method, auth: new Headers(init?.headers).get("authorization"), body: init?.body });
    switch (path) {
      case "api.github.com/repos/team/approved/contents/src/main.ts":
        return Response.json({ type: "file", name: "main.ts", path: "src/main.ts", sha: "e".repeat(40), size: 5,
          content: Buffer.from("hello").toString("base64"), encoding: "base64" });
      case "api.github.com/repos/team/approved/actions/runs/50460387466":
        return Response.json({ head_sha: "a".repeat(40), status: "completed", conclusion: "failure" });
      case "api.github.com/repos/team/approved/actions/runs":
        return Response.json({ total_count: 1, workflow_runs: [{ id: 50460387466, name: "Desktop release",
          event: "push", run_attempt: 1, head_branch: "v1.3.20", head_sha: "a".repeat(40), status: "completed", conclusion: "failure", unrelated: "omit" }] });
      case "api.github.com/repos/team/approved/actions/runs/50460387466/jobs":
        return Response.json({ total_count: 1, jobs: [{ id: 155337538522, name: "linux", status: "completed", conclusion: "failure",
          steps: [{ name: "Build", status: "completed", conclusion: "failure" }] }] });
      case "api.github.com/repos/team/approved/commits/main/check-runs":
        return Response.json({ total_count: 1, check_runs: [{ id: 42, name: "Build", status: "completed", conclusion: "success" }] });
      case "api.github.com/repos/team/approved/issues/8": return Response.json({ number: 8, pull_request: {}, state: "closed" });
      case "api.github.com/repos/team/approved/issues/7": return Response.json({ number: 7, state: "closed" });
      case "api.github.com/repos/team/approved/issues/2": return Response.json({ number: 2, state: "closed" });
      case "api.github.com/repos/team/approved/pulls/8": return Response.json({ number: 8, state: "closed" });
      case "api.github.com/repos/team/approved/pulls": return Response.json({ number: 8, title: "Fixture PR" });
      case "api.github.com/repos/team/approved/pulls/8/merge": return Response.json({ sha: "a".repeat(40), merged: true });
      case "api.github.com/user": return Response.json({ id: 214, login: "entra-test" });
      case "oauth2.googleapis.com/token": return Response.json({ access_token: "gmail-fixture-token", refresh_token: "gmail-fixture-refresh",
        expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
      case "gmail.googleapis.com/gmail/v1/users/me/profile": return Response.json({ emailAddress: "gmail@example.test" });
      case "api.github.com/repos/team/approved/issues": return init?.method === "POST"
        ? Response.json({ number: 2, title: "New fixture issue" })
        : Response.json([{ number: 1, title: "Fixture issue" }]);
      case "gmail.googleapis.com/gmail/v1/users/me/messages": return Response.json({ messages: [{ id: "mail1", threadId: "thread1" }] });
      case "gmail.googleapis.com/gmail/v1/users/me/messages/send": return Response.json({ id: "sent1" });
      default: throw new Error("Unexpected fixture connector request " + path);
    }
  };
  const options = { ...fixture.options, connectors: { gmailClientId: "gmail-fixture-client", gmailClientSecret: "gmail-fixture-secret",
    fetch: fetchConnector } };
  let app = createEntraServer(options);
  async function api(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + path, payload, headers: { authorization: "Bearer " + app.authToken } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  async function mcp(method: string, params = {}) {
    const server = await mounted.promise;
    const response = await fetch(server.url, { method: "POST", headers: {
      ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  }
  async function call(name: string, args: object) {
    const result = await mcp("tools/call", { name, arguments: args });
    return result.isError ? result : JSON.parse(result.content[0].text);
  }
  try {
    await fixture.install("codex");
    const home = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    await app.ready();
    expect((await app.inject("/api/connectors")).statusCode).toBe(401);
    const { agent } = await api("POST", "agents", { name: "Connector fixture", providerId: "codex-app-server" }, 201);
    const { conversation } = await api("POST", "conversations", { agentId: agent.id, title: "Connector fixture" }, 201);
    const github = await api("POST", "connectors/github/token", { token: "github_pat_localfixture", write: true }, 201);
    expect(github).toMatchObject({ label: "entra-test", canWrite: true });
    expect(github).not.toHaveProperty("token");
    const gmailLogin = await api("POST", "connectors/logins", { kind: "gmail", write: true, nickname: "Work" }, 201);
    const authorization = new URL(gmailLogin.url);
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorization.searchParams.get("prompt")?.split(" ")).toContain("select_account");
    callback.searchParams.set("code", "gmail-fixture-code");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    expect((await fetch(callback)).status).toBe(200);
    await api("POST", "connectors/logins", { kind: "outlook", write: true }, 410);
    await api("PATCH", "connectors/oauth/outlook", { clientId: "legacy" }, 410);
    await vi.waitFor(async () => expect((await api("GET", "connectors/logins/" + gmailLogin.id)).status).toBe("connected"), { timeout: 5000 });
    const settings = await api("GET", "connectors");
    const gmail = settings.accounts.find(({ kind }: { kind: string }) => kind === "gmail");
    expect(gmail).toMatchObject({ nickname: "Work", label: "gmail@example.test" });
    const status = await api("GET", "connectors/logins/" + gmailLogin.id);
    expect(status.account).toEqual(gmail);
    expect(status.account).not.toHaveProperty("token");
    await api("PATCH", "connectors/accounts/" + gmail.id, { nickname: "x".repeat(41) }, 400);
    await api("PATCH", "connectors/accounts/" + gmail.id, { nickname: "Studio" });
    const outlook = settings.accounts.find(({ kind }: { kind: string }) => kind === "outlook");
    const grant = (connectionId: string, access: string, repositories: string[] = []) =>
      api("PATCH", "connectors/grants", { connectionId, agentId: agent.id, access, repositories });
    await grant(github.id, "read", ["TEAM/approved"]);
    await grant(gmail.id, "write");
    await api("PATCH", "connectors/runtimes/codex-app-server", { disabled: true });

    const { runId, taskId } = await api("POST", `conversations/${conversation.id}/prompt`, { content: "Hold a fixture turn." }, 202);
    const inventory = await mcp("tools/list");
    const snapshot=()=>{
      const db=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
      try {
        const version=db.sqlite.prepare("SELECT version FROM tool_catalogs WHERE run_id=?").get(runId)?.version;
        const rules=db.sqlite.prepare("SELECT rules_hash FROM prompt_snapshots WHERE conversation=?").get(conversation.id)?.rules_hash;
        expect(version).toBeTruthy();
        expect(String(rules)).toContain(String(version));
      }finally{db.close()}
    };
    snapshot();
    const tools = inventory.tools.map(({ name }: { name: string }) => name);
    expect(tools).toContain("github_read_issues");
    expect(tools).not.toContain("github_write_issue");
    expect(tools).not.toContain("outlook_search");
    expect(tools).not.toContain("github_write_pull_request");
    expect(tools).not.toContain("github_git_push");
    expect(inventory.tools.find((tool: {name:string}) => tool.name==="gmail_send")?.description)
      .toMatch(/new UUID requestId.*reuse.*retr/i);
    const target = { connectionId: github.id, repository: "team/approved" };
    expect(await call("github_repository", { ...target, action: "file", path: "../secret" })).toMatchObject({ isError: true });
    expect(await call("github_repository", { ...target, action: "file", path: "src/main.ts" })).toMatchObject({ text: "hello" });
    expect(await call("github_repository", { ...target, action: "runs", ref: "v1.3.20", limit: 5 }))
      .toEqual({ total_count: 1, workflow_runs: [{ id: 50460387466, name: "Desktop release",
        event: "push", run_attempt: 1, head_branch: "v1.3.20", head_sha: "a".repeat(40), status: "completed", conclusion: "failure" }] });
    expect(await call("github_repository", { ...target, action: "jobs", number: 50460387466 }))
      .toMatchObject({ jobs: [{ id: 155337538522, steps: [{ name: "Build", conclusion: "failure" }] }] });
    const watch = { type: "github_ci", ...target, runId: 50460387466, sha: "a".repeat(40) };
    expect(await call("start_background", { job: { ...watch, repository: "team/other" } })).toMatchObject({ isError: true });
    expect(await call("start_background", { job: watch })).toMatchObject({ isError: true });
    expect(await call("send_to_user", { kind: "ack", content: "I will monitor your CI jobs." })).toHaveProperty("messageId");
    const ci = await call("start_background", { job: watch, onComplete: "silent" });
    const mismatch = await call("start_background", { job: { ...watch, sha: "b".repeat(40) }, onComplete: "silent" });
    await vi.waitFor(async () => {
      expect(await call("background_waits", {})).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ci.waitId, result: "CI 50460387466 · failure" }),
        expect.objectContaining({ id: mismatch.waitId, result: "FAILED · CI SHA mismatch" }),
      ]));
    }, { timeout: 4000 });
    expect(await call("github_repository", { ...target, action: "checks", ref: "main" }))
      .toMatchObject({ check_runs: [{ conclusion: "success" }] });
    expect(wire.mock.calls).toContainEqual(expect.arrayContaining(["thread/start", expect.objectContaining({
      config: expect.objectContaining({ features: expect.objectContaining({ apps: false }) }),
    })]));
    await api("PATCH", "connectors/runtimes/codex-app-server", { disabled: false }, 409);
    expect(await call("github_read_issues", { connectionId: github.id, repository: "team/other" })).toMatchObject({ isError: true });
    expect(await call("github_read_issues", { connectionId: github.id, repository: "team/approved" }))
      .toMatchObject({ items: [{ number: 1, title: "Fixture issue" }] });
    expect(requests.some(({ path }) => path.includes("team/other"))).toBe(false);
    expect(outlook).toBeUndefined();
    expect(requests.some(({ path }) => path.includes("microsoft"))).toBe(false);

    const email = { connectionId: gmail.id, to: ["recipient@example.test"], subject: "Fixture delivery", body: "Approval fixture." };
    const nextApproval = async (count: number) => {
      let approval: Approval | undefined;
      await vi.waitFor(async () => {
        const { events } = await api("GET", "tasks/" + taskId + "/events");
        const found = events.filter(({ type }: TaskEvent) => type === "approval_requested");
        expect(found).toHaveLength(count);
        approval = found.at(-1).payload.approval;
      }, { timeout: 5000 });
      return approval!;
    };
    const first = call("gmail_send", email);
    const approval = await nextApproval(1);
    expect(approval.commandOrArgs).toContain("recipient@example.test");
    await api("DELETE", `connectors/grants/${gmail.id}/${agent.id}`);
    await api("POST", "approvals/" + approval.id + "/resolve", { approved: true });
    expect(await first).toMatchObject({ isError: true });
    expect(requests.filter(({ path }) => path.endsWith("messages/send"))).toHaveLength(0);
    await grant(gmail.id, "write");
    const second = call("gmail_send", { ...email, subject: "Second fixture delivery" });
    const duplicate = call("gmail_send", { ...email, subject: "Second fixture delivery" });
    const confirmed = await nextApproval(2);
    await api("POST", "approvals/" + confirmed.id + "/resolve", { approved: true });
    expect(await Promise.all([second, duplicate])).toEqual([{ sent: true }, { sent: true }]);
    expect(requests.filter(({ path }) => path.endsWith("messages/send"))).toMatchObject([{ auth: "Bearer gmail-fixture-token" }]);
    await api("PATCH", "connectors/grants", { connectionId: github.id, agentId: agent.id, access: "write",
      repositories: ["team/approved", "team/reference"], writeRepositories: ["team/approved"] });
    expect(await call("github_write_issue", {
      connectionId: github.id, repository: "team/reference", action: "create", title: "No permission fixture",
    })).toMatchObject({ isError: true });
    const issue = call("github_write_issue", {
      connectionId: github.id, repository: "team/approved", action: "create", title: "New fixture issue",
    });
    const issueApproval = await nextApproval(3);
    await api("POST", "approvals/" + issueApproval.id + "/resolve", { approved: true });
    expect(await issue).toMatchObject({ number: 2 });
    const rejectedSend = call("gmail_send", { ...email, subject: "Rejected delivery" });
    const rejected = await nextApproval(4);
    await api("POST", "approvals/" + rejected.id + "/resolve", { approved: false });
    expect(await rejectedSend).toMatchObject({ isError: true });
    expect(requests.some(({ path }) => path.endsWith("/sendMail"))).toBe(false);
    const prTool = "github_write_pull_request";
    const openPr = { ...target, action: "create", title: "Fixture PR", head: "fix/test", base: "main" };
    expect(await call(prTool, { ...openPr, repository: "team/reference" })).toMatchObject({ isError: true });
    const pr = call(prTool, openPr);
    const prApproval = await nextApproval(5);
    expect(prApproval.commandOrArgs).toContain("fix/test");
    expect(requests.some(r => r.path.endsWith("/pulls"))).toBe(false);
    await api("POST", "approvals/" + prApproval.id + "/resolve", { approved: true });
    expect(await pr).toMatchObject({ number: 8 });
    const mergeArgs = { ...target, action: "merge", number: 8, sha: "b".repeat(40), method: "squash" };
    const merge = call(prTool, mergeArgs);
    const mergeApproval = await nextApproval(6);
    expect(mergeApproval.commandOrArgs).toContain(mergeArgs.sha);
    await api("DELETE", "connectors/grants/" + github.id + "/" + agent.id);
    await grant(github.id, "write", [target.repository]);
    await api("POST", "approvals/" + mergeApproval.id + "/resolve", { approved: true });
    expect(await merge).toMatchObject({ isError: true });
    expect(requests.some(r => r.path.endsWith("/merge"))).toBe(false);
    const corrected = { ...mergeArgs, sha: "c".repeat(40) };
    const approvedMerge = call(prTool, corrected);
    const duplicateMerge = call(prTool, corrected);
    const finalApproval = await nextApproval(7);
    await api("POST", "approvals/" + finalApproval.id + "/resolve", { approved: true });
    expect(await Promise.all([approvedMerge, duplicateMerge])).toMatchObject([{ merged: true }, { merged: true }]);
    expect(requests.filter(r => r.path.endsWith("/merge"))).toMatchObject([
      { method: "PUT", body: JSON.stringify({ sha: corrected.sha, merge_method: "squash" }) },
    ]);
    const automatic = { agentId: agent.id, access: "write", autoApproveWrites: true };
    await api("PATCH", "connectors/grants", { ...automatic, connectionId: gmail.id, access: "read" }, 400);
    await api("PATCH", "connectors/grants", { ...automatic, connectionId: gmail.id });
    await api("PATCH", "connectors/grants", { ...automatic, connectionId: github.id,
      repositories: ["team/approved", "team/reference"], writeRepositories: ["team/approved"] });
    expect(await call("github_delete_branch", { ...target, branch: "feature/temp", sha: "a".repeat(40) })).toMatchObject({ isError: true });
    const direct = { ...email, subject: "Automatic delivery" };
    expect(await Promise.all([call("gmail_send", direct), call("gmail_send", direct)])).toEqual([{ sent: true }, { sent: true }]);
    expect(requests.filter(r => r.path.endsWith("messages/send"))).toHaveLength(2);
    const independent={...direct,requestId:randomUUID()};
    expect(await call("gmail_send",independent)).toMatchObject({sent:true});
    expect(await call("gmail_send",independent)).toMatchObject({sent:true});
    expect(await call("gmail_send",{...independent,body:"changed"})).toMatchObject({isError:true});
    expect(await call("gmail_send",{...direct,requestId:randomUUID()})).toMatchObject({sent:true});
    expect(requests.filter(r=>r.path.endsWith("messages/send"))).toHaveLength(4);
    const ids = requests.filter(r=>r.path.endsWith("messages/send")).map(r=>
      Buffer.from(JSON.parse(String(r.body)).raw,"base64url").toString().split("\r\n")[0]);
    expect(new Set(ids).size).toBe(4);
    for(const id of ids) expect(id).toMatch(/^Message-ID: <[a-f0-9]{64}@entra\.invalid>$/u);
    const autoIssue = { ...target, action: "create", title: "Automatic issue" };
    expect(await call("github_write_issue", { ...autoIssue, repository: "team/reference" })).toMatchObject({ isError: true });
    expect(await call("github_write_issue", autoIssue)).toMatchObject({ number: 2 });
    await grant(github.id, "write", [target.repository]);
    const again = call("github_write_issue", { ...autoIssue, title: "Ask again" });
    const restored = await nextApproval(8);
    await api("POST", "approvals/" + restored.id + "/resolve", { approved: false });
    expect(await again).toMatchObject({ isError: true });
    const createAgain = call("github_write_issue", { ...autoIssue, title: "Require separate approvals" });
    const created = await nextApproval(9);
    await api("POST", "approvals/" + created.id + "/resolve", { approved: true });
    expect(await createAgain).toMatchObject({ entraApproval: { operation: "issues", decision: "approved" } });
    const close = call("github_write_issue", { ...target, action: "close", number: 7 });
    const closed = await nextApproval(10);
    expect(closed.id).not.toBe(created.id);
    expect(requests.some(r => r.method === "PATCH" && r.path.endsWith("/issues/7"))).toBe(false);
    await api("POST", "approvals/" + closed.id + "/resolve", { approved: true });
    expect(await close).toMatchObject({ entraApproval: { operation: "issues", decision: "approved" } });
    const granular = { agentId: agent.id, connectionId: github.id, access: "write", repositories: [target.repository],
      githubAccess: [{ repository: target.repository, issues: "auto", pulls: "ask", code: "deny", merge: "deny" }] };
    await api("PATCH", "connectors/grants", { ...granular, autoApproveWrites: true }, 400);
    await api("PATCH", "connectors/grants", { ...granular, githubAccess: [{ ...granular.githubAccess[0], pulls: "deny" }] });
    expect(await call("github_write_issue", { ...target, action: "close", number: 8 })).toMatchObject({ isError: true });
    expect(requests.some(r => r.method === "PATCH" && r.path.endsWith("/issues/8"))).toBe(false);
    await api("PATCH", "connectors/grants", granular);
    expect(await call("github_write_issue", { ...autoIssue, title: "Scoped" })).toMatchObject({ number: 2 });
    expect(await call(prTool, { ...mergeArgs, sha: "d".repeat(40) })).toMatchObject({ isError: true });
    expect(await call(prTool, { ...openPr, head: "main" })).toMatchObject({ isError: true });
    expect(await call("github_write_issue", { ...target, action: "close", number: 2 }))
      .toMatchObject({ entraApproval: { operation: "issues", decision: "automatic" } });
    const scoped = call("github_manage_issue", { ...target, action: "close", number: 8 });
    const scope = await nextApproval(11);
    expect(JSON.parse(scope.commandOrArgs)).toMatchObject({ repository: target.repository, operation: "pulls" });
    await api("POST", "approvals/" + scope.id + "/resolve", { approved: true, rememberConnector: true });
    expect(await scoped).toMatchObject({ number: 8, entraApproval: { operation: "pulls", decision: "approved" } });
    expect(await call(prTool, { ...target, action: "close", number: 8 }))
      .toMatchObject({ number: 8, entraApproval: { operation: "pulls", decision: "automatic" } });
    expect(await call(prTool, { ...openPr, title: "Next PR" })).toMatchObject({ number: 8 });
    const audit = JSON.stringify(await api("GET", "connectors/activity"));
    expect(audit).toContain("gmail_send");
    expect(audit).not.toContain("Approval fixture.");
    expect((await readFile(join(fixture.dataDir, "connectors", "settings.enc"))).includes("gmail-fixture-token")).toBe(false);
    held.resolve();
    await vi.waitFor(async () => expect((await api("GET", `runs/${runId}/trace`)).run.status).toBe("COMPLETED"), { timeout: 6000 });
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    expect((await api("GET", "connectors")).grants).toContainEqual(expect.objectContaining({
      githubAccess: [{ ...granular.githubAccess[0], pulls: "auto", deleteBranch: "deny" }],
    }));
    expect((await api("GET", "connectors")).nativeDisabled).toEqual(["codex-app-server"]);
    expect((await api("GET", "connectors")).accounts).toContainEqual(expect.objectContaining({ id: gmail.id, nickname: "Studio" }));
    expect((await api("GET", "connectors")).grants).toContainEqual(expect.objectContaining({ connectionId: gmail.id, autoApproveWrites: true }));
    await api("DELETE", "connectors/accounts/" + gmail.id, undefined, 204);
    expect((await api("GET", "connectors")).grants.some(({ connectionId }: { connectionId: string }) => connectionId === gmail.id)).toBe(false);
    const next=async()=>{
      const response=await api("POST","conversations/"+conversation.id+"/prompt",{content:"Check the available tools."},202);
      return vi.waitFor(async()=>{
        const {run}=await api("GET","runs/"+response.runId+"/trace");
        expect(run.status).toBe("COMPLETED");
        return run.sessionId;
      },{timeout:4000});
    };
    const previous=(await api("GET","runs/"+runId+"/trace")).run.sessionId;
    const changed=await next();
    expect(changed).not.toBe(previous);
    expect(await next()).toBe(changed);
  } finally {
    held.resolve();
    vi.restoreAllMocks();
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it.each(["codex-app-server", "grok-acp"] as const)(
  "mounts scoped ENTRA tools and rotates credentials when %s resumes",
  async (providerId) => {
    const root = await mkdtemp(join(tmpdir(), "entra-local-mcp-"));
    const fixture = await nativeRunnerFixture(root);
    const app = createEntraServer(fixture.options);
    const driver = providerId === "codex-app-server" ? CodexAppServerDriver.prototype : GrokAcpDriver.prototype;
    const open = vi.spyOn(driver, "createSession");
    const resume = vi.spyOn(driver, "resume");
    const rpc = vi.spyOn(StdioRpc.prototype, "request");
    const originalPrompt = driver.prompt;
    let scheduled = { mounted: Promise.withResolvers<Extract<AcpMcpServer, { type: string }>>(),
      proceed: Promise.withResolvers<void>() };
    const prompt = vi.spyOn(driver, "prompt").mockImplementation(async function (sessionId, input) {
      const current = scheduled;
      const server = (resume.mock.lastCall?.[1] ?? open.mock.lastCall?.[0])?.mcpServers?.[0];
      if (!server || !("url" in server)) {
        current.mounted.reject(new Error("The run did not receive a local MCP server"));
        return;
      }
      current.mounted.resolve(server);
      await current.proceed.promise;
      await Reflect.apply(originalPrompt, this, [sessionId, input]);
    });

    async function api(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object, status = 200) {
      const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    }

    async function mcp(server: Extract<AcpMcpServer, { type: string }>, method: string, params = {}, origin?: string) {
      const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
      return fetch(server.url, {
        method: "POST",
        headers: { ...headers, ...(origin && { origin }), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    }

    async function tool(server: Extract<AcpMcpServer, { type: string }>, name: string, args: object) {
      const response = await mcp(server, "tools/call", { name, arguments: args });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      return result.isError ? result : JSON.parse(result.content[0].text);
    }

    try {
      const { command } = fixture.drivers.find(({ id }) => id === providerId)!;
      await fixture.install(command);
      const home = join(fixture.dataDir, "homes", providerId, ".profile");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      const { agent } = await api("POST", "/api/agents", { name: "MCP tester", providerId }, 201);
      const { conversation } = await api("POST", "/api/conversations", { agentId: agent.id, title: "MCP tester" }, 201);
      const path = `/api/conversations/${conversation.id}`;
      const saved = await api("POST", "/api/memories", { agentId: agent.id, scope: "agent.private", ownerId: agent.id,
        type: "note", title: "Handwritten fixture", content: "上海办公室的邀请使用北京时间。" }, 201);
      const skillDraft = { slug: "fixture-check", name: "Fixture Check", description: "Verify the fixture.",
        scope: "agent.private", ownerId: agent.id, markdownContent: "# Fixture\n\n## Steps\n\n1. Verify the fixture response.\n" };
      const { skill } = await api("POST", "/api/skills", skillDraft, 201);
      expect(await api("POST", `/api/skills/${skill.id}/validate`, {})).toMatchObject({ passed: true });
      await api("POST", `/api/skills/${skill.id}/install`, { agentId: agent.id });

      let taskId: string;
      const begin = async (content: string) => {
        scheduled = { mounted: Promise.withResolvers(), proceed: Promise.withResolvers() };
        ({ taskId } = await api("POST", `${path}/prompt`, { content }, 202));
        return scheduled.mounted.promise;
      };
      const end = async (count: number) => {
        scheduled.proceed.resolve();
        await vi.waitFor(async () => expect((await api("GET", `${path}/messages`)).messages).toHaveLength(count), { timeout: 6_000 });
      };

      vi.stubEnv("ENTRA_DELEGATION_REMINDER_PROVIDERS", "");
      const first = await begin("History fixture alder");
      const firstPrefix = open.mock.lastCall?.[0].systemPrompt;
      for (const text of ["## Conversation history", "history_search", "history_read", "history_threads",
        "## Private and shared memory", "agent.private", "project.shared", "user.public", "remember", "forget_memory",
        "## Skills", "skill_search", "skill_read", "## Bot discovery and private messages", "assistant_search",
        "send_to_agent", "## Tasks and results", "send_to_user", "start_task", "update_task", "list_tasks", "task_status",
        "task_status git", "Module names alone", "same commit or snapshot", "before business tools", "without repeating your acknowledgement", "One input can combine",
        "two business tool rounds", "parallel batch", "before a third", "automatic wakes", "do not count",
        "even when it takes seconds", "filing or updating issues", "check for duplicates before writing",
        "read back the saved issue", "explicitly asks to do the work in this chat", "Three Linux acceptance checks", "Ask the user to choose", "reopen_workspace"]) {
        expect(firstPrefix).toContain(text);
      }
      expect(rpc.mock.calls).toContainEqual(expect.arrayContaining(providerId === "codex-app-server"
        ? ["thread/start", expect.objectContaining({ developerInstructions: firstPrefix,
          config: expect.objectContaining({ project_doc_max_bytes: 0 }) })]
        : ["session/new", expect.objectContaining({ _meta: expect.objectContaining({ rules: firstPrefix,
          agentProfile: expect.objectContaining({ agentsMd: false }) }) })]));
      const firstPrompt = prompt.mock.lastCall![1].text;
      expect(firstPrompt).not.toContain("<delegation_reminder>");
      expect(firstPrompt).toContain(`"skillId":"${skill.id}"`);
      expect(firstPrompt).not.toContain("SKILL.md");
      expect(firstPrompt).not.toContain("Verify the fixture response.");
      const inventory = await (await mcp(first, "tools/list")).json();
      const startTool = inventory.result.tools.find((item: { name: string }) => item.name === "start_task");
      expect(startTool.description).toContain("two business tool rounds");
      expect(startTool.description).toContain("before a third");
      expect(firstPrefix).toContain("integer limit 1–12 (default 5)");
      for (const name of ["history_threads", "list_tasks", "history_search"]) {
        const spec = inventory.result.tools.find((item: { name: string }) => item.name === name);
        expect(spec.description).toContain("integer 1–12, default 5");
        expect(spec.inputSchema.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 12, default: 5 });
        if (name === "history_search") expect(spec.inputSchema.properties.query).toMatchObject({ minLength: 1, maxLength: 300 });
        const args = name === "history_search" ? { query: "x" } : {};
        for (const limit of [undefined, 1, 12]) expect(await tool(first, name, { ...args, limit })).not.toHaveProperty("isError");
        const invalid = await (await mcp(first, "tools/call", { name, arguments: { ...args, limit: 13 } })).json();
        expect(invalid.error?.code ?? invalid.result?.isError).toBeTruthy();
      }
      for (const query of [" ", "x", "x".repeat(300), "x".repeat(301)]) {
        const response = await (await mcp(first, "tools/call", { name: "history_search", arguments: { query } })).json();
        expect(Boolean(response.error || response.result?.isError)).toBe(!query.trim() || query.length > 300);
      }
      expect(inventory.result.tools.map(({ name }: { name: string }) => name)).toEqual([
        "list_outcomes", "outcome_status", "save_outcome", "create_automation",
        "history_search", "read_attachment", "history_read", "history_threads", "memory_search", "skill_search", "skill_read", "remember", "forget_memory",
        "get_presence", "watch_presence", "unwatch_presence", "get_delivery", "assistant_search", "send_to_user", "send_to_agent", "start_task", "update_task", "list_workspaces", "create_workspace", "message_workspace", "reopen_workspace", "archive_workspace", "list_tasks", "task_result", "task_status", "wait_for", "start_background", "background_waits",
      ]);
      expect((await mcp(first, "tools/list", {}, "https://example.invalid")).status).toBe(403);
      expect(await tool(first, "skill_search", { query: "fixture" })).toMatchObject({ skills: [{ id: skill.id, version: skill.currentVersion }] });
      const loaded = await tool(first, "skill_read", { skillId: skill.id, version: skill.currentVersion });
      expect(loaded.text).toContain("Verify the fixture response.");
      const note = { title: "Alder fixture note", content: "Remember the fixture label." };
      await tool(first,"send_to_user",{kind:"ack",content:"I will record it."});
      const remembered = await tool(first, "remember", note);
      expect(remembered).toMatchObject({ id: expect.any(String), version: 1, created: true });
      expect(await tool(first, "remember", note)).toMatchObject({ id: remembered.id, created: false });
      await end(3);

      const { skill: revised } = await api("POST", `/api/skills?expectedVersion=${skill.currentVersion}`, {
        ...skillDraft, markdownContent: "# Fixture\n\n## Steps\n\n1. Verify the revised fixture response.\n",
      }, 201);
      expect(revised).toMatchObject({ id: skill.id, currentVersion: skill.currentVersion + 1 });
      expect(await api("POST", `/api/skills/${skill.id}/validate`, {})).toMatchObject({ passed: true });
      vi.stubEnv("ENTRA_DELEGATION_REMINDER_PROVIDERS", providerId);
      const second = await begin("Search prior work and verify the fixture");
      const secondPrompt = prompt.mock.lastCall![1].text;
      expect(secondPrompt.match(/<delegation_reminder>/g)).toHaveLength(1);
      expect(secondPrompt).toContain(`"version":${revised.currentVersion},"skillId":"${skill.id}"`);
      expect(secondPrompt).not.toContain("SKILL.md");
      expect(second.headers).not.toEqual(first.headers);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume.mock.lastCall?.[1]?.systemPrompt).toBe(firstPrefix);
      const wireMethod = providerId === "codex-app-server" ? "thread/resume" : "session/load";
      const wireParams = rpc.mock.calls.find(([method]) => method === wireMethod)?.[1];
      const [header] = second.headers;
      expect(wireParams).toMatchObject(providerId === "codex-app-server" ? {
        config: { mcp_servers: { entra: { url: second.url, http_headers: { [header.name]: header.value } } } },
      } : { mcpServers: [{ type: "http", name: "entra", url: second.url, headers: second.headers }] });
      expect((await mcp(first, "tools/call", { name: "remember", arguments: note })).status).toBe(401);
      const history = await tool(second, "history_search", { query: "History fixture" });
      expect(history.messages).toEqual([expect.objectContaining({ excerpt: "History fixture alder" })]);
      expect(await tool(second, "history_read", { messageId: history.messages[0].id })).toMatchObject({
        message: { text: "History fixture alder" },
      });
      expect(await tool(second, "memory_search", { query: "Alder fixture" })).toMatchObject({
        memories: [{ id: remembered.id, version: 1, scope: "agent.private" }],
      });
      expect(await tool(second, "memory_search", { query: "上海办公室" })).toMatchObject({
        memories: [{ id: saved.memory.id, content: "上海办公室的邀请使用北京时间。" }],
      });
      expect(await tool(second, "skill_read", { skillId: skill.id, version: revised.currentVersion }))
        .toMatchObject({ version: revised.currentVersion, text: revised.markdownContent });
      await tool(second,"send_to_user",{kind:"ack",content:"I will check the saved facts."});
      expect(await tool(second, "forget_memory", { memoryId: remembered.id, expectedVersion: 2 })).toMatchObject({ isError: true });
      expect(await tool(second, "forget_memory", { memoryId: saved.memory.id, expectedVersion: 1 })).toMatchObject({ isError: true });
      let approvalCount = 0;
      async function requestForget(memoryId: string) {
        const forgetting = tool(second, "forget_memory", { memoryId, expectedVersion: 1 });
        const count = ++approvalCount;
        const approval = await vi.waitFor(async () => {
          const { events } = await api("GET", `/api/tasks/${taskId}/events`);
          const requests = events.filter(({ type }: { type: string }) => type === "approval_requested");
          expect(requests).toHaveLength(count);
          expect(JSON.stringify(requests)).not.toContain(note.content);
          return requests[count - 1].payload.approval;
        }, { timeout: 2_000 });
        expect(approval).toMatchObject({ toolName: "entra.forget_memory", status: "pending" });
        const path = `/api/approvals/${approval.id}`;
        return { forgetting, preview: `${path}/memory`, resolve: `${path}/resolve` };
      }
      for (const approved of [false, true]) {
        const { forgetting, preview, resolve } = await requestForget(remembered.id);
        expect(await api("GET", preview)).toEqual(note);
        expect((await app.inject({ method: "GET", url: preview })).statusCode).toBe(401);
        expect(await tool(second, "memory_search", { query: note.title })).toMatchObject({ memories: [{ id: remembered.id }] });
        await api("POST", resolve, { approved });
        expect(await forgetting).toMatchObject(approved ? { forgotten: remembered.id } : { isError: true });
        await api("GET", preview, undefined, 404);
      }
      expect(await tool(second, "memory_search", { query: "Alder fixture" })).toMatchObject({ memories: [], quota: {count: expect.any(Number)} });
      const edited = await tool(second, "remember", { title: "Editable fixture", content: "Before the edit." });
      const stale = await requestForget(edited.id);
      const content = "Edited while approval was pending.";
      await api("PATCH", `/api/memories/${edited.id}`, { agentId: agent.id, expectedVersion: 1, content });
      await api("GET", stale.preview, undefined, 409);
      await api("POST", stale.resolve, { approved: true }, 409);
      expect(await tool(second, "memory_search", { query: "Editable fixture" })).toMatchObject({ memories: [{ content, version: 2 }] });
      await api("POST", stale.resolve, { approved: false });
      expect(await stale.forgetting).toMatchObject({ isError: true });
      await end(6);
      expect((await mcp(second, "tools/list")).status).toBe(401);

      await api("DELETE", `/api/skills/${skill.id}/installations/${agent.id}`);
      const third = await begin("Verify the fixture again");
      expect(prompt.mock.lastCall![1].text.match(/<delegation_reminder>/g)).toHaveLength(1);
      expect(prompt.mock.lastCall![1].text).not.toContain(skill.id);
      expect(await tool(third, "skill_read", { skillId: skill.id, version: revised.currentVersion })).toMatchObject({ isError: true });
      await end(8);
    } finally {
      scheduled.proceed.resolve();
      prompt.mockRestore();
      open.mockRestore();
      resume.mockRestore();
      rpc.mockRestore();
      vi.unstubAllEnvs();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it("lists native models, saves the selected avatar and model, and reports the last assistant reply", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-agent-models-"));
  const { dataDir, drivers, install, options } = await nativeRunnerFixture(root);
  const app = createEntraServer(options);
  async function request(method: "GET" | "POST", url: string, status = 200, payload?: object) {
    const reply = await app.inject({ method, url, headers: { authorization: `Bearer ${app.authToken}` }, payload });
    expect(reply.statusCode, reply.body).toBe(status);
    return reply.json();
  }
  try {
    for (const { id, command } of drivers) {
      await install(command);
      const home = join(dataDir, "homes", id, ".profile");
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    }
    await app.ready();
    const choices = [];
    const avatarDesign = { shape: "square", accessory: "glasses", brows: "raised", eyes: "wink" };
    for (const { id, command } of drivers) {
      const { models } = await request("GET", `/api/providers/${id}/models`);
      const modelName = `${command}-deep`;
      expect(models.map((model: { id: string }) => model.id)).toEqual([`${command}-fast`, modelName]);
      expect(models[1]).toMatchObject({ reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" });
      await request("POST", "/api/agents", 400, { name: "Unknown model", providerId: id, modelName: "unlisted" });
      await request("POST", "/api/agents", 400, { name: "Invalid avatar", providerId: id, avatarId: "unknown" });
      await request("POST", "/api/agents", 400, { name: "No model", providerId: id, avatarDesign });
      await request("POST", "/api/agents", 400, { name: "Invalid effort", providerId: id, modelName, reasoningEffort: "max" });
      const { agent } = await request("POST", "/api/agents", 201, {
        name: `${command} avatar`, providerId: id, modelName, avatarId: "lagoon",
        avatarDesign, reasoningEffort: "high",
      });
      choices.push({ id: agent.id, providerId: id, modelName, avatarId: "lagoon", avatarDesign, reasoningEffort: "high" });
      const { conversation } = await request("POST", "/api/conversations", 201, { agentId: agent.id, title: `${command} chat` });
      const path = `/api/conversations/${conversation.id}`;
      await request("POST", `${path}/prompt`, 202, { content: "Report the active model" });
      await vi.waitFor(async () => {
        const { messages } = await request("GET", `${path}/messages`);
        expect(messages.at(-1)).toMatchObject({ role: "assistant", seq: 2, content: modelName + ":high" });
      }, { timeout: 4000 });
      expect((await request("GET", "/api/conversations?cursor=1&replies=1")).replySeqs[conversation.id]).toBe(2);
    }
    expect((await request("GET", "/api/agents")).agents).toEqual(expect.arrayContaining(choices.map((choice) => expect.objectContaining(choice))));
    await app.close();
    const stored = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      for (const choice of choices) expect(stored.getAgent(choice.id)).toMatchObject(choice);
    } finally {
      stored.close();
    }
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("connects native runners, cancels and retries login, and continues the same chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-device-login-"));
  const { dataDir, drivers, install, options } = await nativeRunnerFixture(root);
  await install("codex");
  let app = createEntraServer(options);
  async function request(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, status = 200, payload?: object) {
    const reply = await app.inject({ method, url, headers: { authorization: `Bearer ${app.authToken}` }, payload });
    expect(reply.statusCode, reply.body).toBe(status);
    return reply.json();
  }
  try {
    await app.ready();
    const grok = "/api/providers/grok-acp";
    const codex = "/api/providers/codex-app-server";
    expect((await request("POST", `${grok}/check`)).provider.status).toBe("unavailable");
    await request("POST", `${grok}/login`, 409);
    await install("grok");
    expect((await request("POST", `${grok}/check`)).provider.status).toBe("auth_required");
    const challenge = await request("POST", `${codex}/login`);
    expect(RunnerLoginSchema.parse(challenge)).toEqual({
      status: "pending", verificationUrl: "https://auth.openai.com/codex/device", userCode: "DEMO-CODEX",
    });
    expect(await request("POST", `${codex}/login`)).toEqual(challenge);
    expect(await request("DELETE", `${codex}/login`)).toEqual({ status: "idle" });
    expect(await request("GET", `${codex}/login`)).toEqual({ status: "idle" });

    const { agent: { id: agentId } } = await request("POST", "/api/agents", 201, {
      name: "Login tester", providerId: "simulated",
    });
    const { conversation } = await request("POST", "/api/conversations", 201, { agentId, title: "Device sign-in chat" });
    const messages = `/api/conversations/${conversation.id}/messages`;
    let turns = 0;
    for (const { id, command } of drivers) {
      const resource = `/api/providers/${id}/login`;
      const home = join(dataDir, "homes", id, ".profile");
      expect(RunnerLoginSchema.parse(await request("POST", resource))).toMatchObject({ status: "pending" });
      if (command === "grok") {
        const rejected = join(home, "reject-login");
        await writeFile(rejected, "");
        await vi.waitFor(async () => expect(await request("GET", resource)).toEqual({ status: "failed" }));
        await rm(rejected);
        expect(await request("POST", resource)).toMatchObject({ status: "pending", userCode: "DEMO-GROK" });
      }
      await writeFile(join(home, "finish-login"), "");
      await vi.waitFor(async () => expect(await request("GET", resource)).toEqual({ status: "ready" }));
      expect((await request("PATCH", `/api/agents/${agentId}/provider`, 200, { providerId: id })).agent)
        .toMatchObject({ id: agentId, providerId: id });
      await request("POST", `/api/conversations/${conversation.id}/prompt`, 202, { content: `Test ${command}` });
      turns++;
      await vi.waitFor(async () => {
        const result = (await request("GET", messages)).messages;
        expect(result).toHaveLength(turns * 2);
        expect(result.at(-1).content.toLowerCase()).toBe(`${command} fixture reply.`);
      }, { timeout: 3000 });
    }
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    expect(await request("GET", `${grok}/login`)).toEqual({ status: "ready" });
    expect((await request("GET", "/api/agents")).agents.find((a: { id: string }) => a.id === agentId))
      .toMatchObject({ providerId: "grok-acp" });
    expect((await request("GET", messages)).messages).toHaveLength(4);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("detects local CLI authorizations and installs only an explicitly imported, verified copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-auth-import-"));
  const { dataDir, drivers, install, options } = await nativeRunnerFixture(root);
  const local = { codex: join(root, "local-codex"), grok: join(root, "local-grok") };
  const valid = '{"fixture":true,"refresh_token":"fixture-refresh"}';
  const expired = '{"fixture":false}';
  await mkdir(local.codex, { mode: 0o700 });
  await mkdir(local.grok, { mode: 0o700 });
  vi.stubEnv("CODEX_HOME", local.codex);
  vi.stubEnv("GROK_HOME", local.grok);
  await Promise.all(drivers.map(({ command }) => install(command)));
  const app = createEntraServer(options);
  async function request(method: "GET" | "POST" | "DELETE", url: string, status = 200, payload?: object) {
    const reply = await app.inject({ method, url, headers: { authorization: `Bearer ${app.authToken}` }, payload });
    expect(reply.statusCode, reply.body).toBe(status);
    return reply.json();
  }
  const detect = () => request("GET", "/api/providers/local-auth");
  try {
    await app.ready();
    expect((await app.inject("/api/providers/local-auth")).statusCode).toBe(401);
    expect(await request("GET", "/api/agents")).toEqual({ agents: [] });
    expect(await detect()).toEqual({ providerIds: [] });
    const codex = "/api/providers/codex-app-server";
    const codexSource = join(local.codex, "auth.json");
    const grokSource = join(local.grok, "auth.json");
    const codexProfile = join(dataDir, "homes", "codex-app-server", ".profile", "auth.json");
    await writeFile(codexSource, expired, { mode: 0o600 });
    await symlink(codexSource, grokSource);
    expect(await detect()).toEqual({ providerIds: ["codex-app-server"] });
    await expect(stat(codexProfile)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(codexProfile, "{}", { mode: 0o600 });
    await request("POST", `${codex}/import`, 400, { path: codexSource });
    await request("POST", `${codex}/import`, 422);
    expect(await readFile(codexProfile, "utf8")).toBe("{}");
    expect(await readFile(codexSource, "utf8")).toBe(expired);
    await request("POST", `${codex}/login`);
    await request("POST", `${codex}/import`, 409);
    await request("DELETE", `${codex}/login`);

    await rm(grokSource);
    await Promise.all([local.codex, local.grok].map((home) => writeFile(join(home, "auth.json"), valid, { mode: 0o600 })));
    expect((await detect()).providerIds.sort()).toEqual(["codex-app-server", "grok-acp"]);
    for (const { id, command } of drivers) {
      const path = `/api/providers/${id}/import`;
      const imports = await Promise.all([request("POST", path), request("POST", path)]);
      expect(imports.map((r) => r.provider.status)).toEqual(["ready", "ready"]);
      const directory = join(dataDir, "homes", id);
      expect((await readdir(directory)).some((name) => name.startsWith(".import-"))).toBe(false);
      const saved = join(directory, ".profile", "auth.json");
      expect((await stat(saved)).mode & 0o777).toBe(0o600);
      const snapshot = command === "codex" ? { fixture: true, refresh_token: "" } : { fixture: true };
      expect(JSON.parse(await readFile(saved, "utf8"))).toEqual(snapshot);
      expect(await readFile(join(local[command], "auth.json"), "utf8")).toBe(valid);

      const names = command === "codex" ? ["Author", "Reviewer"] : ["Builder"];
      const ids = new Set<string>();
      for (const name of names) {
        const { agent } = await request("POST", "/api/agents", 201, { name, providerId: id });
        expect(agent.providerId).toBe(id);
        ids.add(agent.id);
        const { conversation } = await request("POST", "/api/conversations", 201, {
          agentId: agent.id, title: "Imported runner",
        });
        await request("POST", `/api/conversations/${conversation.id}/prompt`, 202, { content: "Start a test turn." });
        await vi.waitFor(async () => {
          const { messages } = await request("GET", `/api/conversations/${conversation.id}/messages`);
          expect(messages.at(-1)?.content.toLowerCase()).toBe(`${command} fixture reply.`);
        });
      }
      expect(ids.size).toBe(names.length);
      const scopes = (await readdir(directory)).filter((name) => !name.startsWith("."));
      expect(scopes).toHaveLength(names.length);
      for (const scope of scopes) {
        expect(JSON.parse(await readFile(join(directory, scope, "auth.json"), "utf8"))).toEqual(snapshot);
      }
    }
    expect((await detect()).providerIds.sort()).toEqual(["codex-app-server", "grok-acp"]);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it.each(["codex-app-server", "grok-acp"] as const)(
  "initializes %s with the host sign-in and resumes its native session after restart", async (id) => {
    const root = await mkdtemp(join(tmpdir(), "entra-host-auth-"));
    const { dataDir, drivers, install, options } = await nativeRunnerFixture(root, { supportsForks: true, isolated: false });
    const command = drivers.find((runner) => runner.id === id)!.command;
    const host = join(root, "host");
    const localCodex = join(host, "codex-config");
    const localGrok = join(host, ".grok");
    const hostHome = command === "codex" ? localCodex : localGrok;
    const hostAuth = join(hostHome, "auth.json");
    const hostCredentials = '{"fixture":true,"source":"host"}';
    const loginUrl = `/api/providers/${id}/login`;
    const checkUrl = `/api/providers/${id}/check`;
    const driver = command === "codex" ? CodexAppServerDriver.prototype : GrokAcpDriver.prototype;
    const prompts = vi.spyOn(driver, "prompt");
    const login = vi.spyOn(driver, "startDeviceLogin");
    vi.stubEnv("HOME", host);
    vi.stubEnv("CODEX_HOME", localCodex);
    vi.stubEnv("GROK_HOME", undefined);
    vi.stubEnv("XDG_DATA_HOME", join(host, "data"));
    let app = createEntraServer(options);
    async function api(method: "GET" | "POST", url: string, status = 200, payload?: object) {
      const reply = await app.inject({ method, url, headers: { authorization: `Bearer ${app.authToken}` }, payload });
      expect(reply.statusCode, reply.body).toBe(status);
      return reply.json();
    }
    async function turn(chat: string, content: string) {
      const { runId } = await api("POST", `/api/conversations/${chat}/prompt`, 202, { content });
      return vi.waitFor(async () => {
        const { run } = await api("GET", `/api/runs/${runId}/trace`);
        expect(run.status).toBe("COMPLETED");
        return run;
      }, { timeout: 4000 });
    }
    try {
      await install(command);
      await mkdir(hostHome, { recursive: true, mode: 0o700 });
      await writeFile(hostAuth, hostCredentials, { mode: 0o600 });
      await app.ready();
      const { providers } = await api("GET", "/api/providers");
      expect(providers).toContainEqual(expect.objectContaining({ id, status: "ready", isolationMode: "host" }));
      expect(await readdir(join(dataDir, "homes", ".host", id, ".profile"))).toEqual([]);
      expect(await api("POST", loginUrl)).toEqual({ status: "ready" });
      expect(await api("GET", "/api/providers/local-auth")).toEqual({ providerIds: [] });
      await api("POST", `/api/providers/${id}/import`, 409);
      const { agent } = await api("POST", "/api/agents", 201, { name: "Review assistant", providerId: id });
      const { conversation } = await api("POST", "/api/conversations", 201, { agentId: agent.id, title: "Review the ledger" });
      const first = await turn(conversation.id, "Label the ledger green.");
      expect((await turn(conversation.id, "Continue in the native session.")).sessionId).toBe(first.sessionId);
      expect(prompts.mock.lastCall?.[1].text).not.toContain("<conversation_recovery>");
      expect(await readFile(hostAuth, "utf8")).toBe(hostCredentials);

      await app.close();
      app = createEntraServer(options);
      await app.ready();
      expect((await turn(conversation.id, "Continue after restarting ENTRA.")).sessionId).toBe(first.sessionId);
      expect(prompts.mock.lastCall?.[1].text).not.toContain("<conversation_recovery>");

      await rm(hostAuth);
      expect((await api("POST", checkUrl)).provider.status).toBe("auth_required");
      await writeFile(hostAuth, hostCredentials, { mode: 0o600 });
      expect(await api("POST", loginUrl)).toEqual({ status: "ready" });
      expect(login).not.toHaveBeenCalled();

      await rm(hostAuth);
      expect((await api("POST", checkUrl)).provider.status).toBe("auth_required");
      expect(await api("POST", loginUrl)).toMatchObject({ status: "pending" });
      await writeFile(join(hostHome, "finish-login"), "");
      await vi.waitFor(async () => expect(await api("GET", loginUrl)).toEqual({ status: "ready" }));
      expect(await readFile(hostAuth, "utf8")).toBe('{"fixture":true}');
      await expect(stat(join(dataDir, "homes", id))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await app.close();
      prompts.mockRestore();
      login.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it("lets a running Bot find and delegate to a Bot owned by another daemon", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-cross-host-mcp-"));
  const fixture = await nativeRunnerFixture(root);
  const mac = createEntraServer({ ...fixture.options, workspaceName: "Mac fixture" });
  const linuxData = join(root, "linux");
  const linux = createEntraServer({
    ...fixture.options, dataDir: linuxData, workspaceName: "Linux fixture",
  });
  const mounts = vi.spyOn(LocalRunMcp.prototype, "mount");
  const continuation = "A Bot finished work requested in this conversation";
  const quiet = '"body":"Silent package check"';
  const privateCheck='"body":"Reply directly across hosts"';
  const privateReview = Promise.withResolvers<string>();
  const reviewEnd = Promise.withResolvers<void>();
  const turns = new Map([quiet,privateCheck,'"body":"Investigate handoff"', "Prepare cross-host regression", '"body":"Perform the Linux regression"', '"body":"Verify the Linux packages"', continuation]
    .map((text) => [text, { started: Promise.withResolvers<string>(), done: Promise.withResolvers<void>() }]));
  const summaries: string[] = [];
  const resumedInputs: string[] = [];
  // The original run must drain queued work before a follow-up can start.
  // Wait for the provider event, keeping the test's overall timeout as the bound.
  const waitTurn = (phrase: string) => turns.get(phrase)!.started.promise;
  const prompt = CodexAppServerDriver.prototype.prompt;
  const hold = vi.spyOn(CodexAppServerDriver.prototype, "prompt").mockImplementation(async function (id, input) {
    const turn = input.text.includes(continuation) ? turns.get(continuation)
      : [...turns].find(([phrase]) => input.text.includes(phrase))?.[1];
    if (input.text.includes("<workspace_results>") && input.text.includes("Peer evidence")) {
      privateReview.resolve(input.runId);
      expect(input.text).toContain("Private workspace evidence");
      await reviewEnd.promise;
    }
    if (input.text.includes(continuation)) resumedInputs.push(input.text);
    if (input.text.includes("All related tasks in this workspace have ended")) summaries.push(input.runId);
    turn?.started.resolve(input.runId);
    await turn?.done.promise;
    await Reflect.apply(prompt, this, [id, input]);
  });
  async function api(app: typeof mac, path: string, payload?: object, status = 200) {
    const response = await app.inject({ method: payload ? "POST" : "GET", url: "/api/" + path, payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  try {
    await fixture.install("codex");
    const sourceData = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    const targetData = new EntraDatabase(join(linuxData, "entra.sqlite"));
    try {
      const provider = sourceData.getProvider("codex-app-server")!;
      targetData.upsertProvider({ ...provider, isolatedHomeDir: join(linuxData, "homes", provider.id, ".profile") });
    } finally {
      sourceData.close();
      targetData.close();
    }
    for (const dataDir of [fixture.dataDir, linuxData]) {
      const home = join(dataDir, "homes", "codex-app-server", ".profile");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    }
    const [endpoint] = await Promise.all([mac.listen({ host: "127.0.0.1", port: 0 }), linux.listen({ host: "127.0.0.1", port: 0 })]);
    const [source, destination] = await Promise.all([
      api(mac, "agents", { name: "Release owner", providerId: "codex-app-server", greetingLanguage: "en" }, 201),
      api(linux, "agents", { name: "Linux regression", providerId: "codex-app-server", greetingLanguage: "en" }, 201),
    ]);
    const { invite } = await api(mac, "workspace/invites", { endpoint }, 201);
    await api(linux, "workspace/join", invite, 204);
    const hostId = (await api(linux, "workspace")).hostId;
    await vi.waitFor(async () => expect((await api(mac, "workspace")).hosts).toContainEqual(
      expect.objectContaining({ id: hostId, online: true })), { timeout: 5_000 });
    const fileBytes = Buffer.alloc(4 * 1024 * 1024, 65).toString("base64");
    const { runId } = await api(mac, `conversations/${source.conversation.id}/prompt`, { content: "Prepare cross-host regression",
      attachments:[{name:"four.txt",mimeType:"text/plain",bytes:fileBytes}] }, 202);
    const fileId = (await api(mac,`conversations/${source.conversation.id}/messages`)).messages.at(-1).artifacts[0].id;
    await waitTurn("Prepare cross-host regression");
    async function tool(name: string, args: object, targetRunId = runId) {
      const at = mounts.mock.calls.findIndex(([context]) => context.run.id === targetRunId);
      const server = mounts.mock.results[at]?.value?.server;
      if (!server || !("url" in server)) throw new Error("The Bot did not mount ENTRA tools");
      const response = await fetch(server.url, { method: "POST", headers: {
        ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        "content-type": "application/json", accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }) });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const { agents } = await tool("assistant_search", { query: "Linux regression" });
    expect(agents).toEqual([expect.objectContaining({ id: `${hostId}~${destination.agent.id}`, host: "Linux fixture", online: true })]);
    await tool("send_to_user", { kind: "ack", content: "I will contact the Linux Bot." });
    const note = {target:{type:"agent",id:agents[0].id},artifactIds:[fileId],message:"Package information only".padEnd(7998,"中")+"😀",priority:false,requestId:randomUUID()};
    expect(await tool("send_to_agent",note)).toMatchObject({accepted:true,status:"delivered"});
    await expect(tool("send_to_agent",note)).rejects.toThrow("DUPLICATE_DELIVERY");
    await expect(tool("send_to_agent",{...note,priority:undefined,deliveryMode:"note"})).rejects.toThrow("DUPLICATE_DELIVERY");
    await expect(tool("send_to_agent",{...note,deliveryMode:"immediate"})).rejects.toThrow();
    expect((await api(linux,"conversations")).conversations.find((c:{id:string})=>c.id===destination.conversation.id).activeRunId).toBeNull();
    const sourcePlan = await tool("start_task", { title: "Package review", description: "Prepare the review" });
    const args = { targetAgentId: agents[0].id, message: "Perform the Linux regression", sourceTaskId: sourcePlan.taskId };
    const original = mounts.mock.calls.find(([ctx])=>ctx.run.id===runId)![0];
    const macId=(await api(mac,"workspace")).hostId;
    const commitmentId = randomUUID();
    const legacyRemote = (requestId = commitmentId) => original.workspace!.send(original.run,
      {...args,requestId,priority:true,route:"task",expectsReply:true},original.historyAfterSeq,()=>original.authorize(true));
    await expect(legacyRemote(randomUUID())).rejects.toMatchObject({statusCode:410});
    seedObligation(fixture.dataDir,macId,{requestId:commitmentId,conversationId:source.conversation.id,
      target:args.targetAgentId,message:args.message},destination.agent.name,{originRunId:runId,sourceTaskId:sourcePlan.taskId});
    const receipt = await legacyRemote();
    expect(await tool("task_status", { taskId: receipt.taskId })).toMatchObject({ task: { sourceTaskId: sourcePlan.taskId } });
    expect(await legacyRemote()).toMatchObject({ taskId: receipt.taskId });
    const incoming = turns.get('"body":"Perform the Linux regression"')!;
    const intake = await waitTurn('"body":"Perform the Linux regression"');
    const entryPath = `conversations/${destination.conversation.id}/messages`;
    const { messages: recipientMessages }: { messages: Message[] } = await api(linux, entryPath);
    const received = recipientMessages.find(({ assistantInteraction }) => assistantInteraction?.requestId === receipt.taskId)!;
    expect(received).toMatchObject({ runId: intake, content: expect.stringContaining(args.message) });
    const work = await tool("start_task", { title: "Linux packages", description: "Verify the Linux packages", newWorkspace: "Linux packages" }, intake);
    const worker = turns.get('"body":"Verify the Linux packages"')!;
    await waitTurn('"body":"Verify the Linux packages"');
    incoming.done.resolve();
    await vi.waitFor(async () => {
      expect((await api(linux, "tasks")).tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ conversationId: destination.conversation.id, status: "COMPLETED" }),
        expect.objectContaining({ conversationId: work.threadId, status: "RUNNING" }),
      ]));
      expect(await tool("task_status", { taskId: receipt.taskId })).toMatchObject({ task: { status: "RUNNING" } });
    }, { timeout: 5_000 }); // The source polls every 1.2 s, longer than the default wait.
    // The fixture produces identical text for intake and worker runs.
    // Compare IDs on either side of worker completion, not text alone.
    const replies = async () => ((await api(linux, entryPath)).messages as Message[])
      .filter(m => m.role === "assistant").map(m => m.id);
    const beforeCompletion = await replies();
    worker.done.resolve();
    await vi.waitFor(async () => expect(await tool("task_status", { taskId: receipt.taskId })).toMatchObject({
      task: { status: "COMPLETED", attemptCount: 1 },
      result: expect.stringContaining("fixture reply."),
    }), { timeout: 7_000 });
    const path = `conversations/${source.conversation.id}/messages`;
    const { messages }: { messages: Message[] } = await api(mac, path);
    const result = messages.find(({ assistantInteraction }) => assistantInteraction?.kind === "reply")!;
    const { messages: workMessages }: { messages: Message[] } = await api(linux, `conversations/${work.threadId}/messages`);
    const workReply = workMessages.findLast(({ role }) => role === "assistant")!;
    expect(result.assistantInteraction).toMatchObject({
      peerConversationId: workspaceItemId(hostId, work.threadId),
      peerMessageId: workspaceItemId(hostId, workReply.id),
    });
    const outgoingChat = AssistantChatSchema.parse(await api(mac, `${path}/${result.id}/assistant-chat`));
    const incomingChat = AssistantChatSchema.parse(await api(linux, `${entryPath}/${received.id}/assistant-chat`));
    expect(outgoingChat.messages.map(({ content }) => content)).toEqual(incomingChat.messages.map(({ content }) => content));
    expect(outgoingChat.focusMessageId).toBe(result.id);
    expect(incomingChat.focusMessageId).toBe(received.id);
    const remote = (await api(mac,"tasks/"+sourcePlan.taskId)).peerUsage;
    expect(remote.runs.map((r:{id:string})=>r.id)).toContain(intake);
    expect(remote.runs.find((r:{id:string})=>r.id===intake).sources).toContainEqual(
      expect.objectContaining({dispatchId:expect.any(String),parentEventId:original.run.id}));
    expect(remote.runs.length).toBe(new Set(remote.runs.map((r:{id:string})=>r.id)).size);
    expect(JSON.stringify(remote)).not.toContain("Linux packages");
    // Only the requesting host may receive the automatic workspace result.
    // Polling task_status above already established completion and delivery.
    const assertPrivate = async () => {
      expect(await replies()).toEqual(beforeCompletion);
      expect(summaries).toEqual([]);
    };
    await assertPrivate();
    // Reproduce an older, active but explicitly no-reply request.
    const silent = await original.workspace!.sendMessage(original.run,{
      targetAgentId:agents[0].id,message:"Silent package check",priority:true,route:"message",
      manual:true,expectsReply:false,
    },original.historyAfterSeq,()=>original.authorize(true),()=>{throw Error("Expected the paired host");});
    expect(silent).toMatchObject({status:"delivered",delivered:true});
    const silentRun = await waitTurn(quiet);
    await tool("start_task", { title: "Silent child", description: "Quiet check", newWorkspace: "Quiet worker" }, silentRun);
    turns.get(quiet)!.done.resolve();
    await vi.waitFor(async () => {
      expect(await tool("task_status", { taskId: silent.taskId })).toMatchObject({ task: { status: "COMPLETED" } });
    }, { timeout: 7_000 });
    expect(summaries).toEqual([]);
    expect((await api(mac, path)).messages.filter((m: Message) => m.assistantInteraction?.kind === "reply")).toHaveLength(1);
    expect(resumedInputs).toEqual([]);
    const botId=agents[0].id;
    const remoteDb=new EntraDatabase(join(linuxData,"entra.sqlite"));
    const destinationBot=remoteDb.getAgent(destination.agent.id)!;
    try {
      remoteDb.upsertAgent({...destinationBot,status:"paused"});
      expect(await tool("get_presence",{botId})).toMatchObject({status:"offline"});
      expect(await tool("send_to_agent", botEnvelope({targetAgentId:botId,message:"Not queued"}))).toMatchObject({status:"offline",delivered:false});
      expect(await tool("watch_presence",{botId})).toMatchObject({watching:true});
      expect(await tool("unwatch_presence",{botId})).toMatchObject({watching:false});
      expect(await tool("watch_presence",{botId})).toMatchObject({watching:true});
    } finally {
      remoteDb.upsertAgent(destinationBot);
      remoteDb.close();
    }
    await vi.waitFor(async()=>expect(await tool("get_presence",{botId})).toMatchObject({watching:false,online:true}),{timeout:5000});
    const current=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
    try {
      expect(current.listTasks().filter(t=>t.description.includes("entra.bot_online"))).toHaveLength(1);
    } finally { current.close(); }
    turns.get("Prepare cross-host regression")!.done.resolve();
    const resumed = await waitTurn(continuation);
    expect(resumedInputs).toEqual([expect.stringContaining(result.id)]);
    expect((await api(mac, `runs/${resumed}/trace`)).run.conversationId).toBe(source.conversation.id);
    const direct=await tool("send_to_agent", {...botEnvelope({targetAgentId:botId,message:"Reply directly across hosts"}),urgency:"immediate"},resumed);
    expect(direct.status).toBe("delivered");
    await expect(tool("send_to_agent", {...botEnvelope({targetAgentId:botId,message:"Reply directly across hosts",requestId:direct.requestId}),urgency:"immediate"},resumed)).rejects.toThrow("DUPLICATE_DELIVERY");
    const receiver=await waitTurn(privateCheck);
    const checkRemote=new EntraDatabase(join(linuxData,"entra.sqlite"));
    try {
      const task=checkRemote.getTaskRun(receiver)!.taskId;
      const row=checkRemote.sqlite.prepare("SELECT * FROM automatic_dispatches WHERE dispatch_id=?").get(task);
      expect(row).toMatchObject({immediate:1,claimed:1});
      const incoming=JSON.parse(String(checkRemote.sqlite.prepare("SELECT request FROM workspace_incoming WHERE task_id=?").get(task)!.request));
      expect(incoming.dispatch).toMatchObject({dispatchId:direct.requestId,cycle:1,originHostId:macId,urgency:"immediate",parentEventId:resumed,causalChainId:row!.causal_chain_id});
    } finally {checkRemote.close();}

    const handoffKey = '"body":"Investigate handoff"';
    const privateWork = await tool("start_task", { title:"Pending decision", description:"Investigate handoff", newWorkspace:"Pending decision" },receiver);
    expect(privateWork.taskId).toBeTruthy();
    expect.soft(JSON.stringify(await api(linux,entryPath))).not.toContain("Investigate handoff");
    expect.soft((await api(linux,"tasks?view=executions")).tasks.map((item:{id:string})=>item.id)).not.toContain(direct.taskId);
    await api(linux,"runs/"+receiver+"/trace",undefined,404);
    let lastSeq=0;
    for (;;) {
      const page=await api(mac,"workspace/hosts/"+hostId+"/events?lastSeq="+lastSeq);
      expect(JSON.stringify(page.events)).not.toContain("Investigate handoff");
      expect(page.events.some((e:{runId?:string})=>e.runId===receiver)).toBe(false);
      if(page.events.length<100) break;
      expect(page.events.at(-1).seq).toBeGreaterThan(lastSeq);
      lastSeq=page.events.at(-1).seq;
    }
    const workerId = await waitTurn(handoffKey);
    const peerGuard=mounts.mock.calls.find(([ctx])=>ctx.run.id===workerId)![0];
    await peerGuard.workspace!.verifyOrigin(peerGuard.run);
    const sourceState=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
    try {
      await vi.waitFor(()=>expect(sourceState.sqlite.prepare("SELECT count(*) n FROM remote_claims WHERE host=?").get(hostId)?.n).toBeGreaterThan(0),{timeout:6000});
      const {UserInputs}=await import("@entra/core");
      new UserInputs(sourceState.sqlite).record(source.conversation.id,"fixture-revoke");
    } finally {sourceState.close()}
    await expect(peerGuard.workspace!.verifyOrigin(peerGuard.run)).rejects.toThrow(/authority/);
    const secret = "Secret decision for the requesting peer";
    expect(await tool("wake_parent",{reason:"needs_decision",message:secret},workerId)).toMatchObject({handedOff:true});
    turns.get(handoffKey)!.done.resolve();
    expect(JSON.stringify(await api(linux,entryPath))).not.toContain(secret);
    expect.soft((await api(linux,"tasks")).tasks.map((task:{id:string})=>task.id)).not.toContain(privateWork.taskId);
    await api(linux,"tasks/"+privateWork.taskId,undefined,404);
    const delegated = await tool("start_task", { title:"Peer evidence", description:"Check private artifact", newWorkspace:"Private evidence" },receiver);
    turns.get(privateCheck)!.done.resolve();
    const reviewer=await privateReview.promise;
    const context=mounts.mock.calls.find(([ctx])=>ctx.run.id===reviewer)![0];
    expect(()=>context.publishUser!("Internal review", "final")).toThrow(/private request/);
    const answer=(text:string)=>tool("send_to_agent",{target:{type:"agent",id:macId+"~"+source.agent.id},replyTo:direct.requestId,message:text,priority:true},reviewer);
    expect(await answer("confirmed")).toMatchObject({status:"delivered"});
    await expect(answer("confirmed")).rejects.toThrow("ALREADY_REPLIED");
    await expect(answer("other")).rejects.toThrow("ALREADY_REPLIED");
    reviewEnd.resolve();
    await vi.waitFor(async()=>{
      const state = new EntraDatabase(join(linuxData, "entra.sqlite"));
      try {
        expect(state.getTaskRun(reviewer)?.status).toBe("COMPLETED");
        expect(state.getThread(delegated.threadId)?.archivedAt).toBeTruthy();
        const last=state.sqlite.prepare("SELECT payload FROM task_events WHERE task_id=? AND type='task_updated' ORDER BY seq DESC LIMIT 1").get(delegated.taskId);
        expect(JSON.parse(String(last?.payload)).task.reviewPending).toBe(false);
        expect(state.sqlite.prepare(`SELECT d.state,w.body FROM deliveries d JOIN delivery_items l ON l.delivery_id=d.id
          JOIN work_results w ON w.message_id=l.message_id WHERE l.task_id=?`).all(delegated.taskId))
          .toEqual([{state:"closed",body:"Private workspace evidence"}]);
        expect(state.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(delegated.taskId)?.status).toBe("COMPLETED");
      } finally { state.close(); }
      const main = (await api(linux,entryPath)).messages as Message[];
      expect(main.filter(m=>m.runId===reviewer && m.role==="assistant" && !!m.content)).toEqual([]);
      expect(main.some(m=>m.content.includes("Private workspace evidence"))).toBe(false);
    },{timeout:5000});
    const evidence = new EntraDatabase(join(linuxData, "entra.sqlite"));
    try {
      const privateReplies = [receiver, reviewer].flatMap(id => evidence.listRunReplies(id));
      expect(privateReplies.some(m => m.runId === receiver && m.content.length > 0)).toBe(true);
      const hidden = new Set(privateReplies.map(m => m.id));
      const history = await api(linux, entryPath + "?replyParts=1");
      const index = await api(linux,"conversations?previews=1&replies=1");
      const id = destination.conversation.id;
      expect.soft(history.messages.some((m:Message) => hidden.has(m.id))).toBe(false);
      expect.soft(Object.keys(history.replyPositions).some(key => hidden.has(key))).toBe(false);
      expect.soft(Object.keys(history.replyParts).some(key => hidden.has(key))).toBe(false);
      expect.soft(privateReplies.some(m => m.seq === index.previews[id]?.seq)).toBe(false);
      expect.soft(privateReplies.some(m => m.seq === index.replySeqs[id])).toBe(false);
      expect(history.messages.some((m:Message) => m.id === received.id)).toBe(true);
      expect(history.messages.some((m:Message) => m.runId === receiver || m.runId === reviewer)).toBe(false);
    } finally { evidence.close(); }
    await vi.waitFor(async()=>expect(await tool("task_status",{taskId:direct.taskId},resumed)).toMatchObject({task:{status:"COMPLETED"}}),{timeout:6000});
    expect((await api(mac,path)).messages.filter((m:Message)=>m.assistantInteraction?.requestId===direct.requestId && m.assistantInteraction.kind==="reply")).toHaveLength(1);
    // Hold one mail envelope without breaking heartbeats. The sending run can query its
    // receipt before the other host has seen a message.
    const receive = WorkspaceWire.prototype.receive;
    let release: (() => void) | undefined;
    const gate = vi.spyOn(WorkspaceWire.prototype, "receive").mockImplementation(function (this: WorkspaceWire, raw) {
      if ((raw as {call?: {action?: string}})?.call?.action === "mail" && JSON.stringify(raw).includes("Delayed note")) {
        release = () => receive.call(this, raw);
        return;
      }
      receive.call(this, raw);
    });
    try {
      const requestId = randomUUID();
      const pending = await tool("send_to_agent", botEnvelope({ targetAgentId: botId, message: "Delayed note", requestId }), resumed);
      expect(pending).toMatchObject({ status: "pending", requestId, delivered: false, retryable: false });
      const lookup = () => tool("get_delivery", { deliveryId: pending.deliveryId }, resumed);
      expect(await lookup()).toMatchObject({status:"pending",requestId});
      expect(release).toBeDefined();
      // Simulate a client whose pending receipt survived the originating poller.
      const recorded = new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
      const restoredId = randomUUID();
      try {
        recorded.sqlite.prepare(`INSERT INTO bot_receipts SELECT ?,'internal',owner,thread,request,target,deadline,status,-1
          FROM bot_receipts WHERE id=?`).run(restoredId,pending.deliveryId);
      } finally { recorded.close(); }
      release!();
      await vi.waitFor(async () => expect(await lookup()).toMatchObject({ status:"delivered", requestId }), {timeout:5000});
      await vi.waitFor(async () => expect(await tool("get_delivery",{deliveryId:restoredId},resumed))
        .toMatchObject({status:"delivered",requestId}),{timeout:4000});
    } finally {
      gate.mockRestore();
    }
    // Use the real paired transport for both response controls, including
    // after the original delegation completed. Inject only isolated ledger work.
    const {DispatchChain}=await import("@entra/core");
    const senderStore=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
    const receiverStore=new EntraDatabase(join(linuxData,"entra.sqlite"));
    try {
      const sender=new DispatchChain(senderStore.sqlite);
      const target=new DispatchChain(receiverStore.sqlite);
      const sourceChain=sender.lineage(sender.requestParent(source.conversation.id,direct.requestId)!);
      const targetChain=target.lineage(receiverStore.getTaskRun(receiver)!.taskId);
      sender.setLimit(1);
      await vi.waitFor(()=>expect(target.snapshot(targetChain,hostId).policy?.limit).toBe(1),{timeout:6000});
      target.link("probe",receiverStore.getTaskRun(receiver)!.taskId,"normal");
      expect(target.claim("probe")).toBe(false);
      // No transport round trip between the pause and user action.
      expect(sender.snapshot(sourceChain,macId).state).toBe("active");
      target.control(targetChain,1,"continue","peer-resume");
      sender.setLimit(2);
      await vi.waitFor(()=>expect(sender.snapshot(sourceChain,macId).cycle).toBe(2),{timeout:6000});
      target.setLimit(1);
      expect(target.claim("probe")).toBe(true);
      target.link("over","probe","normal");
      expect(target.claim("over")).toBe(false);
      target.control(targetChain,2,"continue","peer-again");
      target.control(targetChain,3,"stop","peer-stop");
      sender.setLimit(3);
      await vi.waitFor(()=>expect(sender.snapshot(sourceChain,macId)).toMatchObject({cycle:3,state:"stopped"}),{timeout:6000});
    } finally {senderStore.close();receiverStore.close()}
    turns.get(continuation)!.done.resolve();
  } finally {
    reviewEnd.resolve();
    for (const turn of turns.values()) turn.done.resolve();
    await Promise.allSettled([linux.close(), mac.close()]);
    hold.mockRestore();
    mounts.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

function botEnvelope({targetAgentId, priority=true, ...body}: {
  targetAgentId:string; message:string; priority?:boolean;
  artifactIds?:string[]; requestId?:string;
}) {
  return {target:{type:"agent",id:targetAgentId},priority,...body};
}

it("redacts cross-host DM-derived workspace usage while attributing visible archived workspaces", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-usage-privacy-"));
  const fixture = await nativeRunnerFixture(root);
  const linuxData = join(root, "linux");
  const mac = createEntraServer({ ...fixture.options, workspaceName: "Mac fixture" });
  const linux = createEntraServer({ ...fixture.options, dataDir: linuxData, workspaceName: "Linux fixture" });
  async function api(app: typeof mac, method: "GET" | "POST" | "PATCH", path: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + path, payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  const waitReply = async (app: typeof mac, conversationId: string, content: string) =>
    vi.waitFor(async () => {
      const { messages } = await api(app, "GET", `conversations/${conversationId}/messages`) as { messages: Message[] };
      const reply = messages.find((m) => m.role === "assistant" && m.content === content && m.traceMetrics);
      expect(reply).toBeDefined();
      return reply!;
    }, { timeout: 5_000 });
  try {
    await fixture.install("codex");
    for (const dataDir of [fixture.dataDir, linuxData]) {
      const home = join(dataDir, "homes", "codex-app-server", ".profile");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    }
    const targetData = new EntraDatabase(join(linuxData, "entra.sqlite"));
    const sourceData = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    try {
      const provider = sourceData.getProvider("codex-app-server")!;
      targetData.upsertProvider({ ...provider, isolatedHomeDir: join(linuxData, "homes", provider.id, ".profile") });
    } finally {
      sourceData.close();
      targetData.close();
    }
    const [endpoint] = await Promise.all([mac.listen({ host: "127.0.0.1", port: 0 }), linux.listen({ host: "127.0.0.1", port: 0 })]);
    const linuxBot = await api(linux, "POST", "agents", { name: "Linux 测试 Bot", providerId: "codex-app-server", greetingLanguage: "zh-CN" }, 201);
    const { invite } = await api(mac, "POST", "workspace/invites", { endpoint }, 201);
    await api(linux, "POST", "workspace/join", invite, 204);
    const macHostId = (await api(mac, "GET", "workspace")).hostId;
    const linuxHostId = (await api(linux, "GET", "workspace")).hostId;
    await vi.waitFor(async () => expect((await api(mac, "GET", "workspace")).hosts).toContainEqual(
      expect.objectContaining({ id: linuxHostId, online: true })), { timeout: 5_000 });

    const { conversation: visibleSide } = await api(linux, "POST", `conversations/${linuxBot.conversation.id}/side-threads`, { title: "可见核对工作区" }, 201);
    const { conversation: privateSide } = await api(linux, "POST", `conversations/${linuxBot.conversation.id}/side-threads`, { title: "私密派生工作区" }, 201);
    await api(linux, "POST", `conversations/${linuxBot.conversation.id}/prompt`, {
      content: `Fixture metered reply: ${JSON.stringify({ reply: "主聊计量", inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 })}`,
    }, 202);
    await api(linux, "POST", `conversations/${visibleSide.id}/prompt`, {
      content: `Fixture metered reply: ${JSON.stringify({ reply: "可见工作区计量", inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 200 })}`,
    }, 202);
    await api(linux, "POST", `conversations/${privateSide.id}/prompt`, {
      content: `Fixture metered reply: ${JSON.stringify({ reply: "私密工作区计量", inputTokens: 11_021_535, cachedInputTokens: 10_881_848, outputTokens: 32_723 })}`,
    }, 202);
    await waitReply(linux, linuxBot.conversation.id, "主聊计量");
    await waitReply(linux, visibleSide.id, "可见工作区计量");
    const privateReply = await waitReply(linux, privateSide.id, "私密工作区计量");
    await vi.waitFor(async () => {
      const { conversations } = await api(linux, "GET", "conversations") as { conversations: { id: string; activeRunId: string | null }[] };
      expect(conversations.find((c) => c.id === linuxBot.conversation.id)?.activeRunId).toBeNull();
    }, { timeout: 5_000 });
    const intake = await api(linux, "POST", `conversations/${linuxBot.conversation.id}/prompt`, {
      content: "Fixture reply: 跨主机私信入口",
    }, 202);
    await vi.waitFor(async () => {
      const { messages } = await api(linux, "GET", `conversations/${linuxBot.conversation.id}/messages`) as { messages: Message[] };
      expect(messages.some((m) => m.role === "assistant" && m.runId === intake.runId)).toBe(true);
    }, { timeout: 5_000 });

    // Link privateSide's task as derived via task_plans from a cross-host manual DM intake on main.
    const linuxDb = new EntraDatabase(join(linuxData, "entra.sqlite"));
    let expectedTotals: { inputTokens: number; cachedInputTokens: number; outputTokens: number; total: number; cacheHitRate: number };
    try {
      const intakeRun = linuxDb.getTaskRun(intake.runId)!;
      const privateRun = linuxDb.getTaskRun(privateReply.runId!)!;
      linuxDb.sqlite.prepare("INSERT INTO workspace_incoming (host_id, id, task_id, request) VALUES (?, ?, ?, ?)")
        .run(macHostId, randomUUID(), intakeRun.taskId, JSON.stringify({ manual: true }));
      linuxDb.sqlite.prepare("INSERT INTO task_plans (task_id, origin_run_id) VALUES (?, ?)")
        .run(privateRun.taskId, intakeRun.id);
      const raw = linuxDb.listDailyTokenUsage("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
      const inputTokens = raw.reduce((s, r) => s + r.inputTokens, 0);
      const cachedInputTokens = raw.reduce((s, r) => s + r.cachedInputTokens, 0);
      const outputTokens = raw.reduce((s, r) => s + r.outputTokens, 0);
      expectedTotals = {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        total: inputTokens + outputTokens,
        cacheHitRate: cachedInputTokens / inputTokens,
      };
    } finally {
      linuxDb.close();
    }
    // Bump total_changes() on the daemon's own SQLite connection so privateWork reloads the seeded durable origins.
    await api(linux, "PATCH", `conversations/${visibleSide.id}/archive`, { archived: false });

    const assertUsage = async () => {
      const local = await api(linux, "GET", "usage?days=30") as { usage: DailyTokenUsage[] };
      const relayed = await api(mac, "POST", `workspace/hosts/${linuxHostId}/relay`, { method: "GET", resource: "usage?days=30" }) as { usage: DailyTokenUsage[] };
      const index = await api(linux, "GET", "conversations") as { conversations: { id: string }[] };
      expect(index.conversations.map((c) => c.id)).toContain(visibleSide.id);
      expect(index.conversations.map((c) => c.id)).not.toContain(privateSide.id);
      await api(linux, "GET", `conversations/${privateSide.id}/messages`, undefined, 404);
      await api(linux, "GET", `conversations/${privateSide.id}/usage`, undefined, 404);

      for (const report of [local, relayed]) {
        const rows = DailyTokenUsageSchema.array().parse(report.usage);
        const rawJson = JSON.stringify(report);
        expect(rawJson).not.toContain(privateSide.id);
        expect(rawJson).not.toContain("私密派生工作区");

        const visibleMainRow = rows.find((r) => r.conversationId === linuxBot.conversation.id);
        const visibleSideRow = rows.find((r) => r.conversationId === visibleSide.id);
        const restrictedRow = rows.find((r) => r.restricted === true);
        expect(visibleMainRow).toMatchObject({
          agentId: linuxBot.agent.id,
          conversationKind: "main",
          agentName: "Linux 测试 Bot",
        });
        expect(visibleSideRow).toMatchObject({
          agentId: linuxBot.agent.id,
          conversationTitle: "可见核对工作区",
          conversationKind: "side",
          agentName: "Linux 测试 Bot",
        });
        expect(restrictedRow).toMatchObject({
          conversationId: restrictedUsageId,
          agentId: restrictedUsageId,
          restricted: true,
          inputTokens: 11_021_535,
          cachedInputTokens: 10_881_848,
          outputTokens: 32_723,
        });
        expect(restrictedRow?.conversationTitle).toBeUndefined();
        expect(restrictedRow?.conversationKind).toBeUndefined();
        expect(restrictedRow?.agentName).toBeUndefined();
        expect(JSON.stringify(restrictedRow)).not.toContain(linuxBot.agent.id);
        expect(JSON.stringify(restrictedRow)).not.toContain("Linux 测试 Bot");

        const inputTokens = rows.reduce((s, r) => s + r.inputTokens, 0);
        const cachedInputTokens = rows.reduce((s, r) => s + r.cachedInputTokens, 0);
        const outputTokens = rows.reduce((s, r) => s + r.outputTokens, 0);
        expect({
          inputTokens,
          cachedInputTokens,
          outputTokens,
          total: inputTokens + outputTokens,
          cacheHitRate: cachedInputTokens / inputTokens,
        }).toEqual(expectedTotals);
      }
    };

    await assertUsage();
    await api(linux, "PATCH", `conversations/${visibleSide.id}/archive`, { archived: true });
    await api(linux, "PATCH", `conversations/${privateSide.id}/archive`, { archived: true }, 404);
    const archiveDb = new EntraDatabase(join(linuxData, "entra.sqlite"));
    try {
      archiveDb.archiveThread(privateSide.id, new Date().toISOString());
    } finally {
      archiveDb.close();
    }
    await assertUsage();
  } finally {
    await Promise.allSettled([linux.close(), mac.close()]);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it.each(["plain","memory"])("resident native idle compaction %s respects opt-in and restores the exact thread",async mode=>{
  const root=await mkdtemp(join(tmpdir(),"entra-idle-native-"));
  const fixture=await nativeRunnerFixture(root,{supportsForks:true});
  const {IdleJobScheduler}=await import("../src/idle-jobs.js");
  const schedule=IdleJobScheduler.prototype.scheduleCompaction;
  const clock=vi.spyOn(IdleJobScheduler.prototype,"scheduleCompaction").mockImplementation(function(this:InstanceType<typeof IdleJobScheduler>,input,now){
    return schedule.call(this,input,now-600001);
  });
  const wire=vi.spyOn(StdioRpc.prototype,"request");
  let enabled=false;
  const proposeChanges=vi.fn(async()=>[]);
  const runtime={providerId:"codex-app-server",modelName:"codex-fast"};
  const app=createEntraServer({...fixture.options,dreamIntervalMs:50,allowIdleCompaction:()=>enabled,
    memoryAdapters:new Map([[runtime.providerId,()=>({proposeChanges})]])});
  const api=async(path:string,payload?:object)=>{
    const response=await app.inject({url:"/api/"+path,method:payload?"POST":"GET",payload,headers:{authorization:"Bearer "+app.authToken}});
    expect(response.statusCode,response.body).toBeLessThan(300);
    return response.json();
  };
  try{
    await fixture.install("codex");
    const profile=join(fixture.dataDir,"homes","codex-app-server",".profile");
    await mkdir(profile,{recursive:true});
    await writeFile(join(profile,"auth.json"),'{"fixture":true}',{mode:0o600});
    await app.ready();
    const {conversation}=await api("agents",{providerId:"codex-app-server",modelName:"codex-fast",name:"Idle fixture",greetingLanguage:"en",memoryRuntime:mode==="memory"?runtime:null});
    const ask=async(content:string)=>{
      const {runId}=await api("conversations/"+conversation.id+"/prompt",{content});
      return vi.waitFor(async()=>{
        const {run}=await api("runs/"+runId+"/trace");
        expect(run.status).toBe("COMPLETED");
        return run;
      },{timeout:5000});
    };
    const content="Fixture metered reply: "+JSON.stringify({inputTokens:150000,cachedInputTokens:120000,outputTokens:50,modelContextWindow:200000,reply:"Keep release-315.txt."});
    const first=await ask(content);
    if(mode==="memory")await vi.waitFor(()=>expect(proposeChanges).toHaveBeenCalled(),{timeout:4000});
    expect(clock).not.toHaveBeenCalled();
    enabled=true;
    const second=await ask(content);
    expect(second.sessionId).toBe(first.sessionId);
    const db=new EntraDatabase(join(fixture.dataDir,"entra.sqlite"));
    try{
      await vi.waitFor(()=>expect(db.sqlite.prepare("SELECT state FROM native_compactions WHERE run=?").get(second.id)).toMatchObject({state:"completed"}),{timeout:4000});
      const baseline=db.sqlite.prepare("SELECT system_prompt FROM cognition_prompt_baselines WHERE conversation_id=?").get(conversation.id);
      const resume=wire.mock.calls.filter(([method])=>method==="thread/resume").at(-1)?.[1];
      expect(resume?.developerInstructions).toBe(baseline?.system_prompt);
      enabled=false;
      const third=await ask("Fixture reply: Check release-315.txt again.");
      expect(third.sessionId).toBe(first.sessionId);
      if(mode==="plain")expect(proposeChanges).not.toHaveBeenCalled();
      expect(wire.mock.calls.filter(([method])=>method==="thread/compact/start")).toHaveLength(1);
      expect(db.listMessages(conversation.id).some(m=>m.content.includes("release-315.txt"))).toBe(true);
    }finally{db.close()}
  }finally{
    await app.close();clock.mockRestore();wire.mockRestore();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});
  }
},15000);
