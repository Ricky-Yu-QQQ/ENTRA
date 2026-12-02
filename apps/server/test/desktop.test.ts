import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerLoginSchema } from "@entra/contracts";
import { SimulatedProviderDriver } from "@entra/providers";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";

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
    expect(prompts.mock.calls.at(-1)?.[1].text).toContain("user: Remember blue-river.");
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
    expect(appearance.agent).toMatchObject({ id: agent.id, name: "Briefing bot", description: "Old profile", avatarId: "iris", avatarDesign });
    const profileChange = await request("PATCH", profile, { name: "  Project desk  ", description: "Track the project notes." });
    expect(profileChange.agent).toMatchObject({
      id: agent.id, name: "Project desk", description: "Track the project notes.", workspacePath: agent.workspacePath,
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
    expect(sessions.mock.lastCall?.[0].systemPrompt).toContain("Track the project notes.");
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

async function nativeRunnerFixture(root: string) {
  const dataDir = join(root, "data");
  const bin = join(root, "bin");
  const fixture = await readFile(new URL("./fixtures/runner-device-login.cjs", import.meta.url), "utf8");
  const install = (command: string) =>
    writeFile(join(bin, command), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const drivers = [
    { id: "codex-app-server", command: "codex", args: ["app-server"] },
    { id: "grok-acp", command: "grok", args: ["agent", "stdio"] },
  ] as const;
  await mkdir(bin);
  const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
  for (const driver of drivers) {
    db.upsertProvider({
      ...driver, kind: driver.id, name: driver.command, args: [...driver.args],
      isolatedHomeDir: join(dataDir, "homes", driver.id), isolationMode: "l1-home", status: "unavailable",
      updatedAt: new Date().toISOString(), capabilities: {
        nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
        supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
      },
    });
  }
  db.close();
  vi.stubEnv("PATH", bin);
  const options = {
    dataDir, simulatedProviders: false, worktrees: false, dreamOnRunFinished: false,
    dreamIntervalMs: 0, routinePollIntervalMs: 0, acpProviders: [],
  };
  return { dataDir, drivers, install, options };
}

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
      await request("POST", "/api/agents", 400, { name: "No responsibility", providerId: id, modelName, avatarDesign });
      await request("POST", "/api/agents", 400, { name: "No model", description: "Check", providerId: id, avatarDesign });
      await request("POST", "/api/agents", 400, { name: "Invalid effort", providerId: id, modelName, reasoningEffort: "max" });
      const { agent } = await request("POST", "/api/agents", 201, {
        name: `${command} avatar`, description: "Check this workspace", providerId: id, modelName, avatarId: "lagoon",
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
