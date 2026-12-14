import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { channel, github } from "../../edge-relay/src/github.js";
import { createEntraServer } from "../src/app.js";
import { ConnectorService } from "../src/connectors.js";

it("delivers the owner's signed @entra-bot mention through the relay and starts exactly one local task", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-mention-"));
  const start = ConnectorService.prototype.startGitHubStreams;
  const socket = { close: vi.fn(), onopen: null, onclose: null, onmessage: null, onerror: null };
  const streams = vi.spyOn(ConnectorService.prototype, "startGitHubStreams").mockImplementation(function (this: ConnectorService, receive) {
    start.call(this, receive, () => socket);
  });
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
    connectors: { githubRelayUrl: undefined, githubClientId: undefined, githubAppSlug: undefined,
      fetch: async input => {
        switch (new URL(String(input)).pathname) {
          case "/login/device/code": return Response.json({ user_code: "TEST-CODE", device_code: "fixture", interval: 1,
            verification_uri: "https://github.com/login/device", expires_in: 60 });
          case "/login/oauth/access_token": return Response.json({ access_token: "ghu_fixture" });
          case "/user": return Response.json({ login: "owner", id: 27 });
          default: throw Error("Unexpected GitHub request");
        }
      } } });
  const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object) => {
    const response = await app.inject({ method, url: "/api/" + path, payload, headers: { authorization: "Bearer " + app.authToken } });
    expect(response.statusCode).toBeLessThan(300);
    return response.body && response.json();
  };
  try {
    await app.ready();
    expect((await api("GET", "connectors")).signInAvailable.github).toBe(false);
    const options = { githubRelayUrl: "https://my-worker.user.workers.dev", clientId: "fixture", githubSlug: "entra-bot" };
    for (const githubRelayUrl of ["http://my-worker.user.workers.dev", "https://my-worker.user.workers.dev.evil.test", "https://127.0.0.1"]) {
      const rejected = await app.inject({ method: "PATCH", url: "/api/connectors/oauth/github",
        headers: { authorization: "Bearer " + app.authToken }, payload: { ...options, githubRelayUrl } });
      expect(rejected.statusCode).toBe(400);
    }
    const saved = await api("PATCH", "connectors/oauth/github", options);
    expect(saved.github.relayUrl).toBe(options.githubRelayUrl);
    const login = await api("POST", "connectors/logins", { kind: "github" });
    await vi.waitFor(async () => expect((await api("GET", "connectors/logins/" + login.id)).status).toBe("connected"), { timeout: 5000 });
    const connectionId = (await api("GET", "connectors")).accounts[0].id;
    const { agent } = await api("POST", "agents", { name: "Relay test", providerId: "simulated" });
    const target = { connectionId, agentId: agent.id, repositories: ["owner/demo"] };
    await api("PATCH", "connectors/grants", { ...target, access: "read" });
    await api("POST", "connectors/github/rules", { ...target, events: ["mention"], instruction: "Verify mention." });
    const body = JSON.stringify({ installation: { id: 1 }, repository: { id: 2, owner: { id: 27 }, full_name: "Owner/Demo" },
      action: "created", sender: { login: "owner", type: "User" }, issue: { number: 90 },
      comment: { body: "@ENTRA-bot Review this pull request." } });
    const secret = "test-webhook";
    const deliver = () => github(new Request("https://relay.example.test/github/events", {
      method: "POST", body, headers: { "X-GitHub-Event": "issue_comment",
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") },
    }), { GITHUB_OWNER_ID: "27", GITHUB_WEBHOOK_SECRET: secret, GITHUB_CLIENT_ID: "fixture", GITHUB_CLIENT_SECRET: "fixture", GITHUB_PRIVATE_KEY: "fixture",
      RELAY_STORE: { idFromName: name => name, get: id => ({ fetch: request => channel(request, {
        acceptWebSocket: vi.fn(), getWebSockets: () => id !== "github:1:2" ? [] : [{
          deserializeAttachment: () => Date.now() + 10000, serializeAttachment: vi.fn(), close: vi.fn(),
          send(data) { (socket.onmessage as unknown as (event: { data: string }) => void)({ data }); },
        }],
      }) }) } });
    expect((await deliver()).status).toBe(204);
    expect((await deliver()).status).toBe(204);
    const deliveries = (await api("GET", "connectors")).github.deliveries;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ event: "mention", number: 90, repository: "owner/demo" });
    await vi.waitFor(async () => {
      const { task } = await api("GET", "tasks/" + deliveries[0].taskId);
      expect(task).toMatchObject({ agentId: agent.id, status: "COMPLETED", source: "automation" });
    }, { timeout: 5000 });
    await api("DELETE", "connectors/oauth/github");
    expect(socket.close).toHaveBeenCalledOnce();
    const cleared = await api("GET", "connectors");
    expect(cleared.github.relayUrl).toBeUndefined();
    expect(cleared.signInAvailable.github).toBe(false);
    expect(cleared.accounts[0].needsSignIn).toBe(true);
  } finally {
    streams.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
