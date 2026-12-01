import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const agentId = "codex-engineer";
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
