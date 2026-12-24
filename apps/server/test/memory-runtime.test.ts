import { randomUUID } from "node:crypto";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AgentService } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { createEntraServer } from "../src/app.js";

it("lists only verified adapters and isolates automatic private memory by Bot", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-check-"));
  const fixture = await nativeRunnerFixture(root);
  const proposeChanges = vi.fn(async (_input: unknown) => []);
  const adapter = vi.fn(() => ({ proposeChanges }));
  const providerId = "codex-app-server";
  const app = createEntraServer({
    ...fixture.options,
    dreamIntervalMs: 60,
    memoryAdapters: new Map([[providerId, adapter]]),
  });
  const request = async (
    method: "GET" | "POST" | "PATCH",
    path: string,
    payload?: object,
  ) => {
    const result = await app.inject({
      method,
      url: "/api/" + path,
      headers: { authorization: "Bearer " + app.authToken },
      payload,
    });
    expect(result.statusCode, result.body).toBeLessThan(300);
    return result.json();
  };
  try {
    await fixture.install("codex");
    const profile = join(fixture.dataDir, "homes", providerId, ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}');
    await app.ready();
    const runtime = { providerId, modelName: "codex-fast" };
    expect((await request("GET","usage")).background).toEqual([]);
    const { models } = await request("GET", "memory-runtimes");
    expect(models).toContainEqual(expect.objectContaining(runtime));
    const make = (name: string, active: boolean) =>
      request("POST", "agents", {
        providerId,
        name,
        greetingLanguage: "en",
        modelName: "codex-deep",
        memoryRuntime: active ? runtime : null,
      });
    const a = await make("A", true);
    const b = await make("B", false);
    const prompt = async (id: string, content: string) => {
      const { runId } = await request(
        "POST",
        "conversations/" + id + "/prompt",
        { content },
      );
      await vi.waitFor(
        async () =>
          expect(
            (await request("GET", "runs/" + runId + "/trace")).run.status,
          ).toBe("COMPLETED"),
        { timeout: 5000 },
      );
    };
    await prompt(b.conversation.id, "private disabled fact");
    await prompt(a.conversation.id, "private enabled fact");
    await vi.waitFor(() => expect(proposeChanges).toHaveBeenCalledOnce(), {
      timeout: 3000,
    });
    expect(adapter).toHaveBeenCalledWith(
      expect.objectContaining(runtime),
      expect.any(AbortSignal),
    );
    expect(proposeChanges.mock.calls[0][0]).toMatchObject({
      destination: { ownerId: a.agent.id, scope: "agent.private" },
    });
    expect(JSON.stringify(proposeChanges.mock.calls)).not.toContain(
      "private disabled fact",
    );
    await request("PATCH", "agents/" + a.agent.id + "/memory-runtime", {
      runtime: null,
    });
    await prompt(a.conversation.id, "after disable");
    await new Promise((resolve) => setTimeout(resolve, 240));
    expect(proposeChanges).toHaveBeenCalledOnce();
    await request("PATCH", "agents/" + a.agent.id + "/memory-runtime", {
      runtime,
    });
    await prompt(a.conversation.id, "after reactivation");
    await vi.waitFor(() => expect(proposeChanges).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    const batch = JSON.stringify(proposeChanges.mock.calls[1]);
    expect(batch).toContain("after reactivation");
    expect(batch).not.toContain("after disable");
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces admin auth, reports empty reasons, clears stale memory configs, and saves explicit workspace/memory defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-meta-"));
  const modelsSpy = vi.spyOn(AgentService.prototype, "listProviderModels").mockResolvedValue([
    { id: "mem-a", name: "Memory A", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
    { id: "chat-main", name: "Chat Main", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
    { id: "ws-default", name: "Workspace Default", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
  ]);
  const call = async (
    app: ReturnType<typeof createEntraServer>,
    method: "GET" | "POST" | "PATCH",
    path: string,
    status: number,
    payload?: object,
    token = app.authToken,
  ) => {
    const res = await app.inject({
      method,
      url: "/api/" + path,
      headers: { authorization: "Bearer " + token },
      payload,
    });
    expect(res.statusCode, res.body).toBe(status);
    return res.json();
  };
  const unsupported = createEntraServer({
    dataDir: join(root, "unsupported"),
    simulatedProviders: true,
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
  });
  const supported = createEntraServer({
    dataDir: join(root, "supported"),
    simulatedProviders: true,
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    memoryAdapters: new Map([["simulated", () => ({ proposeChanges: async () => [] })]]),
  });
  try {
    await Promise.all([unsupported.ready(), supported.ready()]);
    // Unsupported host reports reason explicitly and rejects non-null memory configs, but allows clearing stale values.
    expect(await call(unsupported, "GET", "memory-runtimes", 200)).toEqual({
      models: [],
      reason: "unsupported_platform",
    });
    const createdUnsupported = await call(unsupported, "POST", "agents", 201, {
      name: "Stale Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "low" },
    });
    const staleDb = new EntraDatabase(join(root, "unsupported", "entra.sqlite"));
    try {
      staleDb.upsertAgent({
        ...createdUnsupported.agent,
        memoryRuntime: { providerId: "simulated", modelName: "removed-model", reasoningEffort: "low" },
      });
    } finally {
      staleDb.close();
    }
    await call(unsupported, "PATCH", `agents/${createdUnsupported.agent.id}/memory-runtime`, 409, {
      runtime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
    });
    const cleared = await call(unsupported, "PATCH", `agents/${createdUnsupported.agent.id}/memory-runtime`, 200, {
      runtime: null,
    });
    expect(cleared.agent).toMatchObject({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "low" },
      memoryRuntime: null,
    });

    // Supported host exposes metadata and rejects non-admin paired device tokens.
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({
      models: [
        { providerId: "simulated", modelName: "mem-a", name: "Memory A", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
        { providerId: "simulated", modelName: "chat-main", name: "Chat Main", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
        { providerId: "simulated", modelName: "ws-default", name: "Workspace Default", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
      ],
    });
    const { pairing } = await call(supported, "POST", "pairing/sessions", 201, { tailnetEndpoint: "127.0.0.1:3192" });
    const redeemed = await supported.inject({
      method: "POST",
      url: "/api/pairing/redeem",
      payload: { pairCode: pairing.pairCode, name: "Phone", platform: "android" },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const deviceToken = redeemed.json().deviceToken as string;
    await call(supported, "GET", "memory-runtimes", 403, undefined, deviceToken);

    const created = await call(supported, "POST", "agents/workspace-create", 201, {
      requestId: randomUUID(),
      name: "Explicit Defaults Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
      greetingLanguage: "zh-CN",
    });
    expect(created.agent).toMatchObject({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
    });
    await call(supported, "PATCH", `agents/${created.agent.id}/memory-runtime`, 403, { runtime: null }, deviceToken);
    const inherited = await call(supported, "POST", "agents/workspace-create", 201, {
      requestId: randomUUID(),
      name: "Inherited Workspace Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "high",
      greetingLanguage: "en",
    });
    expect(inherited.agent.workspaceRuntime).toEqual({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "high",
    });
    expect(inherited.agent.memoryRuntime).toBeNull();

    // Empty model list reports no_models; unavailable provider reports runtime_unavailable.
    modelsSpy.mockResolvedValueOnce([]);
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({ models: [], reason: "no_models" });
    const offlineDb = new EntraDatabase(join(root, "supported", "entra.sqlite"));
    try {
      const provider = offlineDb.getProvider("simulated")!;
      offlineDb.upsertProvider({ ...provider, status: "unavailable" });
    } finally {
      offlineDb.close();
    }
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({ models: [], reason: "runtime_unavailable" });
  } finally {
    modelsSpy.mockRestore();
    await Promise.allSettled([unsupported.close(), supported.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
