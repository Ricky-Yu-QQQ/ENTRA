import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { createEntraServer } from "../src/app.js";
import { dotConfig } from "../src/dot-mcp/service.js";

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!addr || typeof addr === "string") throw Error("Missing address");
  return addr.port;
}

it("only enables a dedicated Dot listener with an explicit HTTPS origin", () => {
  expect(dotConfig({})).toBeUndefined();
  expect(dotConfig({ ENTRA_DOT_ORIGIN: "https://dot.example" })).toEqual({ issuer: "https://dot.example", port: 3293 });
  for (const origin of ["http://localhost", "https://example.org/path", "https://user@example.org"]) {
    expect(() => dotConfig({ ENTRA_DOT_ORIGIN: origin })).toThrow();
  }
});

it("pairs through the authenticated daemon, negotiates MCP over HTTP, rotates credentials and revokes after restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-dot-service-"));
  const port = await unusedPort();
  const issuer = "https://dot.example";
  const origin = "http://127.0.0.1:" + port;
  const start = () => createEntraServer({ dataDir, dotMcp: { issuer, port }, simulatedProviders: true, worktrees: false,
    acpProviders: [], dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  let app = start();
  const api = (url: string, method: "GET" | "POST" | "PATCH" = "GET", payload?: object) =>
    app.inject({ url, method, payload, headers: { authorization: "Bearer " + app.authToken } });
  const status = async () => (await api("/api/dot/activities")).json();
  const form = (path: string, body: Record<string, string>) => fetch(origin + path, {
    method: "POST", headers: { origin: issuer }, body: new URLSearchParams(body), redirect: "manual",
  });
  const ping = (token: string) => fetch(origin + "/mcp", { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  try {
    await app.ready();
    const { agentId, conversationId, connected } = await status();
    expect(connected).toBe(false);
    expect((await fetch(origin + "/api/agents")).status).toBe(404);
    expect((await ping(app.authToken)).status).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/dot/pairing" })).statusCode).toBe(401);
    expect((await api("/api/agents/" + agentId + "/provider", "PATCH", { providerId: "simulated" })).statusCode).toBe(409);
    const pair = (await api("/api/dot/pairing", "POST")).json();
    expect(pair.resource).toBe(issuer + "/mcp");
    const redirect_uri = "https://chatgpt.com/connector/oauth/example";
    const { client_id } = await (await fetch(origin + "/register", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect_uri] }) })).json();
    const code_verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", state: "test", client_id, redirect_uri,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(code_verifier).digest("base64url") });
    const approve = await form("/authorize?" + query, { pin: pair.code });
    expect(approve.status).toBe(303);
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const tokens = await (await form("/token", { grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier })).json();
    const client = new Client({ name: "entra-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + tokens.access_token } },
      }));
      expect((await client.listTools()).tools.map(t => t.name)).toContain("entra_reply_files");
    } finally { await client.close(); }
    await app.close();
    await expect(fetch(origin + "/mcp")).rejects.toThrow();
    app = start();
    await app.ready();
    expect(await status()).toMatchObject({ agentId, conversationId, connected: true, subscribed: false });
    expect((await ping(tokens.access_token)).status).toBe(200);
    const refresh = (refresh_token: string) => form("/token", { grant_type: "refresh_token", client_id, refresh_token });
    const next = await (await refresh(tokens.refresh_token)).json();
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await ping(next.access_token)).status).toBe(200);
    expect((await api("/api/dot/disconnect", "POST")).statusCode).toBe(204);
    expect((await ping(next.access_token)).status).toBe(401);
    expect((await refresh(next.refresh_token)).status).toBe(400);
    expect(await status()).toMatchObject({ agentId, connected: false, subscribed: false });
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 20000);
