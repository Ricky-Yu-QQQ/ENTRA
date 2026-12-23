import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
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
