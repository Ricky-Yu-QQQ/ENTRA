import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createEntraServer } from "../src/app.js";
import { DotBridge } from "../src/dot-mcp/bridge.js";
import { deployWorker, forward, loadWorker, saveWorker } from "../src/dot-mcp/personal-worker.js";

const credentials = { account: "a".repeat(32), token: "test-only".repeat(4) };
it("deploys a personal Worker with its own secret and persists only connection settings", async () => {
  const methods: string[] = [];
  let secret = "";
  const worker = await deployWorker(credentials, async (url, init) => {
    expect(String(url)).toContain("https://api.cloudflare.com/client/v4/accounts/" + credentials.account + "/workers/");
    expect(init?.redirect).toBe("error");
    methods.push(init!.method!);
    if (init?.body instanceof FormData) {
      const metadata = String(init.body.get("metadata"));
      expect(metadata).not.toContain(credentials.token);
      secret = JSON.parse(metadata).bindings.find((b: { name: string }) => b.name === "LINK_KEY").text;
      expect(init.body.get("worker.mjs")).toBeInstanceOf(Blob);
    }
    return Response.json({ success: true, result: { subdomain: "personal" } });
  });
  expect(methods).toEqual(["GET", "PUT", "POST"]);
  expect(worker.issuer).toMatch(/^https:\/\/entra-dot-[a-f0-9]{16}\.personal\.workers\.dev$/);
  expect(worker.key).toBe(secret);
  const dataDir = mkdtempSync(join(tmpdir(), "entra-worker-"));
  saveWorker(dataDir, { ...worker, enabled: false });
  const app = createEntraServer({ dataDir, simulatedProviders: true, acpProviders: [], worktrees: false,
    dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  try {
    expect(readFileSync(join(dataDir, "dot-mcp/worker.json"), "utf8")).not.toContain(credentials.token);
    expect(loadWorker(dataDir)).toEqual({ ...worker, enabled: false });
    await app.ready();
    const headers = { authorization: "Bearer " + app.authToken };
    const url = "/api/dot/worker";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const state = await app.inject({ method: "GET", url, headers });
    expect(state.json()).toMatchObject({ enabled: false, online: false, issuer: worker.issuer });
    expect(state.body).not.toContain(secret);
    expect((await app.inject({ method: "POST", url, headers, payload: credentials })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/dot/pairing", headers, payload: {} })).statusCode).toBe(409);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("rejects an unconfigured account and does not echo provider secrets", async () => {
  await expect(deployWorker(credentials, async () => Response.json({ success: true }))).rejects.toThrow(/workers.dev/);
  await expect(deployWorker(credentials, async () => Response.json({ errors: [{ code: 100, message: credentials.token }] },
    { status: 403 }))).rejects.toThrow(/\(403, 100\)$/);
});

it("forwards only MCP requests into the isolated server and preserves authentication checks", async () => {
  const bridge = new DotBridge(randomBytes(32).toString("hex"));
  const request = { id: randomUUID(), method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
  const send = (path: string) => forward(bridge, JSON.stringify({ ...request, path }));
  try {
    expect(JSON.parse(await send("/mcp"))).toMatchObject({ status: 401, id: request.id });
    for (const path of ["/api/agents", "/mcp/../api/dot/worker", "//localhost", "/_entra/connect"]) {
      await expect(send(path)).rejects.toThrow();
    }
  } finally { await bridge.mcp.close(); }
});
