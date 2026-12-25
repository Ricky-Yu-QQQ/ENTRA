import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { supportsConnectorCapability, workspaceItemId, type ConnectorSettings } from "@entra/contracts";
import { LocalFileStore } from "@entra/storage";
import { ConnectorOAuth, validateApplication } from "../src/connector-auth.js";
import { ConnectorService } from "../src/connectors.js";
import { createEntraServer } from "../src/app.js";

it("shares only after joining, replicates grants, fans out and catches up without the original host", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-connector-mesh-"));
  const key = "fixture-only-signature";
  const live = new Set<ReturnType<typeof createEntraServer>>();
  const start = async (name: string, port = 0) => {
    const app = createEntraServer({ dataDir: join(root, name), workspaceName: name,
      acpProviders: [], simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
      connectors: { githubWebhookSecret: key, fetch: async input => {
        if (new URL(String(input)).pathname === "/user") return Response.json({ id: 42, login: "fixture" });
        return Response.json([{ full_name: "team/demo", private: true }]);
      } } });
    const endpoint = await app.listen({ host: "127.0.0.1", port });
    live.add(app);
    async function api(route: string, body?: object, method: "POST" | "GET" | "PATCH" | "DELETE" = body ? "POST" : "GET") {
      const response = await app.inject({ method, url: "/api/" + route, payload: body, headers: { authorization: "Bearer " + app.authToken } });
      expect(response.statusCode, route + " " + response.body.slice(0, 100)).toBeLessThan(300);
      return response.body ? response.json() : undefined;
    }
    const hostId = (await api("workspace")).hostId;
    const bot = port ? undefined : (await api("agents", { name: "Bot " + name, providerId: "simulated" })).agent.id;
    return { app, endpoint, api, hostId, bot, port: Number(new URL(endpoint).port),
      stop: async () => { await app.close(); live.delete(app); },
      settings: (): Promise<ConnectorSettings> => api("connectors") };
  };
  type Node = Awaited<ReturnType<typeof start>>;
  const pair = async (a: Node, b: Node) => {
    const { invite } = await a.api("workspace/invites", { endpoint: a.endpoint });
    await b.api("workspace/join", invite);
  };
  const eventually = (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 15000, interval: 150 });
  const event = async (node: Node, number: number) => {
    const payload = JSON.stringify({ action: "opened", repository: { full_name: "team/demo" },
      sender: { login: "other", type: "User" }, issue: { number } });
    const result = await node.app.inject({ method: "POST", url: "/hooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "issues",
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
    } });
    expect(result.statusCode).toBe(204);
  };
  try {
    const a = await start("one"), b = await start("two"), c = await start("three");
    await pair(a, b);
    const { id } = await a.api("connectors/github/token", { token: "github_pat_fixture" });
    const accountPath = "connectors/accounts/" + id;
    const joinConnector = async (node: Node) => {
      await eventually(async () => expect((await node.settings()).availableAccounts?.[0]?.id).toBe(id));
      expect((await node.settings()).accounts).toHaveLength(0);
      expect(JSON.stringify(await node.settings())).not.toContain("github_pat_fixture");
      await node.api(accountPath + "/join", {});
      expect((await node.settings()).accounts[0]?.id).toBe(id);
    };
    await joinConnector(b);
    await a.stop();
    await pair(b, c);
    await joinConnector(c);
    expect((await c.api("connectors/github/" + id + "/repositories?page=1")).repositories).toHaveLength(1);
    const remote = workspaceItemId(c.hostId, c.bot);
    await eventually(async () => expect((await b.settings()).connectorHosts?.find(h => h.id === c.hostId)?.accounts).toContain(id));
    for (const agentId of [remote, b.bot]) {
      const grant = { connectionId: id, repositories: ["team/demo"], agentId };
      await b.api("connectors/grants", { ...grant, access: "read" }, "PATCH");
      await b.api("connectors/github/rules", { ...grant, events: ["issue.opened"], instruction: "Summarize" });
    }
    await eventually(async () => expect((await c.settings()).github?.rules).toHaveLength(2));
    await event(b, 1);
    await eventually(async () => expect((await c.settings()).github?.deliveries).toHaveLength(1));
    await event(c, 1);
    for (const node of [b, c]) expect((await node.settings()).github?.deliveries?.map(d => d.agentId)).toEqual([node.bot]);
    await c.stop();
    await b.api("connectors/grants", { agentId: remote, connectionId: id, access: "read", repositories: ["team/demo", "team/docs"] }, "PATCH");
    await event(b, 2);
    const d = await start("three", c.port);
    await eventually(async () => expect((await d.settings()).github?.deliveries?.map(v => v.number)).toEqual([2, 1]));
    expect((await d.settings()).grants.find(g => g.agentId === c.bot)?.repositories).toContain("team/docs");
    await b.api("connectors/grants/revoke", { connectionId: id, agentId: remote });
    await eventually(async () => expect((await d.settings()).github?.rules).toHaveLength(1));
    await b.api(accountPath + "/hosts", { host: c.hostId, blocked: true }, "PATCH");
    await eventually(async () => expect((await d.settings()).accounts).toHaveLength(0));
    expect((await b.settings()).accounts).toHaveLength(1);
    expect((await d.settings()).availableAccounts).toHaveLength(0);
    await b.api(accountPath + "/hosts", { host: c.hostId, blocked: false }, "PATCH");
    await joinConnector(d);
    expect((await d.settings()).grants.some(g => g.agentId === c.bot)).toBe(false);
    await d.api(accountPath + "/leave", {});
    expect((await b.settings()).accounts).toHaveLength(1);
    await joinConnector(d);
    await d.api(accountPath, undefined, "DELETE");
    await eventually(async () => expect((await b.settings()).accounts).toHaveLength(0));
  } finally {
    await Promise.all([...live].map(app => app.close()));
    await rm(root, { recursive: true, force: true });
  }
}, 90000);

it("joins GitHub App and Gmail independently and renews through the personal Worker with the publisher offline", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-connector-oauth-"));
  const calls: string[] = [];
  const relay = "https://fixture.localtest.workers.dev";
  const options = { simulatedProviders: true, worktrees: false, acpProviders: [], dreamIntervalMs: 0, routinePollIntervalMs: 0,
    connectors: { fetch: async (input: URL | Request | string, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") return Response.json({ id: 42, login: "fixture" });
      if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: "me@example.test" });
      if (url.pathname.endsWith("/me")) return Response.json({ id: "42", userPrincipalName: "office@example.test" });
      if (url.href === relay + "/github/refresh") {
        calls.push("renew");
        return Response.json({ access_token: "renewed-fixture", refresh_token: "rotated-fixture", expires_in: 3600 });
      }
      if (url.pathname === "/user/repos" && new Headers(init?.headers).get("authorization") === "Bearer renewed-fixture") {
        calls.push("list");
        return Response.json([]);
      }
      throw new Error("Unexpected request");
    } } };
  const origin = join(root, "origin");
  const initial = new ConnectorService(new LocalFileStore(origin), new ConnectorOAuth(options.connectors));
  initial.setApplication("github", { clientId: "sample", githubSlug: "demo", githubRelayUrl: relay });
  initial.setApplication("gmail", { clientId: "sample", secret: "sensitive-fixture" });
  expect(() => validateApplication("gmail", { clientId: "demo", secret: "fixture", tenant: "common" })).toThrow(/different service/);
  // @ts-expect-error Retired kinds are only valid when decoding historical settings.
  expect(() => validateApplication("outlook", { clientId: "demo", tenant: "common" })).toThrow(/different service/);
  expect(() => initial.setApplication("outlook", { clientId: "sample", tenant: "common" })).toThrow(/retired/);
  const accounts = [];
  for (const kind of ["github", "gmail"] as const) {
    accounts.push(await initial.connect(kind, { access: "token-fixture", refresh: "refresh-fixture", expiresAt: 1 },
      false, AbortSignal.timeout(5000), {}));
  }
  initial.close();
  const source = createEntraServer({ ...options, dataDir: origin });
  const receiver = createEntraServer({ ...options, dataDir: join(root, "receiver") });
  const api = async (app: typeof source, route: string, payload?: object) => {
    const res = await app.inject({ url: "/api/" + route, method: payload ? "POST" : "GET", payload,
      headers: { authorization: "Bearer " + app.authToken } });
    expect(res.statusCode, route).toBeLessThan(300);
    expect(res.body).not.toMatch(/(?:sensitive|token|refresh|renewed|rotated)-fixture/u);
    return res.body ? res.json() : null;
  };
  try {
    const endpoint = await source.listen({ host: "127.0.0.1", port: 0 });
    await receiver.listen({ host: "127.0.0.1", port: 0 });
    await api(receiver, "workspace/join", (await api(source, "workspace/invites", { endpoint })).invite);
    await vi.waitFor(async () => expect((await api(receiver, "connectors")).availableAccounts).toHaveLength(2), { timeout: 10000 });
    const available = await api(receiver, "connectors");
    expect(available.signInAvailable).toEqual({ github: true, gmail: true });
    expect(available.accounts).toEqual([]);
    expect(available.grants).toEqual([]);
    const path = "connectors/accounts/";
    for (const [i, account] of accounts.entries()) {
      const result = await api(receiver, path + account.id + "/join", {});
      expect(result.accounts).toHaveLength(i + 1);
      expect(result.github.relayUrl).toBe(relay);
    }
    await source.close();
    const list = "connectors/github/" + accounts[0]!.id + "/repositories?page=1";
    await api(receiver, list);
    await api(receiver, list);
    expect(calls).toEqual(["renew", "list", "list"]);
    const after = await api(receiver, path + accounts[0]!.id + "/leave", {});
    expect(after.github.relayUrl).toBe(relay);
    expect(after.signInAvailable.github).toBe(true);
    expect(after.accounts.map((a: { kind: string }) => a.kind)).toEqual(["gmail"]);
  } finally {
    await Promise.all([source.close(), receiver.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("replicates login settings before account creation and relays changes and deletion without the first host", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-app-mesh-"));
  const live = new Set<ReturnType<typeof createEntraServer>>();
  const start = async (name: string, port = 0) => {
    const app = createEntraServer({ dataDir: join(root, name), workspaceName: name, simulatedProviders: true,
      acpProviders: [], worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 });
    const endpoint = await app.listen({ host: "127.0.0.1", port });
    live.add(app);
    async function api(path: string, method: "GET" | "POST" | "PATCH" | "DELETE" = "GET", payload?: object) {
      const result = await app.inject({ url: "/api/" + path, method, payload, headers: { authorization: "Bearer " + app.authToken } });
      expect(result.statusCode, path).toBeLessThan(300);
      expect(result.body).not.toContain("desktop-secret-fixture");
      return result.body ? result.json() : undefined;
    }
    return { api, port: Number(new URL(endpoint).port),
      invite: async () => (await api("workspace/invites", "POST", { endpoint })).invite,
      settings: (): Promise<ConnectorSettings> => api("connectors"),
      stop: async () => { await app.close(); live.delete(app); } };
  };
  const check = (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 12000, interval: 100 });
  const github = "connectors/oauth/github";
  const relay = "https://test.fixture.workers.dev";
  try {
    const a = await start("A"), b = await start("B");
    await b.api("workspace/join", "POST", await a.invite());
    await a.api(github, "PATCH", { clientId: "sample", githubSlug: "example", githubRelayUrl: relay });
    await a.api("connectors/oauth/gmail", "PATCH", { clientId: "desktop", secret: "desktop-secret-fixture" });

    for (const host of [a, b]) await check(async () => {
      const settings = await host.settings();
      expect(settings.signInAvailable).toEqual({ github: true, gmail: true });
      expect(settings.github?.relayUrl).toBe(relay);
      expect(settings.accounts).toEqual([]);
      expect(settings.availableAccounts).toEqual([]);
    });
    await a.stop();
    await b.stop();
    const restart = await start("B", b.port);
    expect((await restart.settings()).github?.relayUrl).toBe(relay);
    const c = await start("C");
    await c.api("workspace/join", "POST", await restart.invite());
    await check(async () => expect((await c.settings()).github?.relayUrl).toBe(relay));
    await c.api(github, "PATCH", { clientId: "changed", githubSlug: "changed", githubRelayUrl: relay });
    await check(async () => expect((await restart.settings()).github?.installUrl).toContain("/changed/"));
    await c.api(github, "DELETE");
    await restart.api("connectors/oauth/gmail", "DELETE");
    await check(async () => expect((await c.settings()).signInAvailable.gmail).toBe(false));
    await check(async () => expect((await restart.settings()).signInAvailable.github).toBe(false));
    const returned = await start("A", a.port);
    await check(async () => expect((await returned.settings()).signInAvailable).toEqual({ github: false, gmail: false }));
    expect((await returned.settings()).github?.relayUrl).toBeUndefined();
  } finally {
    await Promise.all([...live].map(app => app.close()));
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it("retains retired mailbox labels without active grants and removes credentials across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-retired-"));
  const transport = vi.fn(async () => { throw Error("retired provider contacted"); });
  const open = () => new ConnectorService(new LocalFileStore(root), new ConnectorOAuth({ fetch: transport }));
  try {
    const service = open();
    const id = crypto.randomUUID();
    service["save"]({
      ...service["state"],
      accounts: [{ id, kind: "outlook", label: "old", subject: "legacy", canWrite: true, needsSignIn: false,
        token: { access: "fixture", refresh: "old-token", expiresAt: 1 }, oauth: true }],
      grants: [{ connectionId: id, agentId: "bot", access: "write", repositories: [] }],
    });
    const upgraded = open();
    expect(upgraded.forBot("bot")).toEqual([]);
    expect(upgraded.settings().grants).toEqual([]);
    expect(upgraded.settings().accounts).toMatchObject([{ id, kind: "outlook", canWrite: false }]);
    await upgraded.disconnect(id);
    expect(open().settings().accounts).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("quarantines legacy peer catalogs, schedules and credentials while allowing cleanup retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-legacy-peer-"));
  try {
    const files = new LocalFileStore(root);
    const fetch = vi.fn(async () => { throw Error("unexpected network"); });
    const open = () => new ConnectorService(files, new ConnectorOAuth({ fetch }));
    const workspace = "a".repeat(64);
    const peer = { id: "b".repeat(64), name: "peer", online: true };
    const id = crypto.randomUUID();
    const account = { id, kind: "outlook" as const, label: "legacy", canWrite: true, needsSignIn: false };
    const token = { access: "old-fixture", refresh: "secret-fixture", expiresAt: 1 };
    const service = open();
    const delivery = { taskId: crypto.randomUUID(), agentId: "bot", connectionId: id, repository: "team/demo",
      event: "issue.opened" as const, number: 1, receivedAt: new Date().toISOString() };
    service["save"]({ ...service["state"], accounts: [{ ...account, subject: "legacy", oauth: true, token }],
      applications: { outlook: { clientId: "old-client", tenant: "common" } },
      grants: [{ agentId: "bot", connectionId: id, access: "write", repositories: ["team/demo"] }],
      replica: { workspace, versions: {}, imported: [], importedApps: [], appVersions: {}, members: [], webhooks: [],
        tickets: [{ ...delivery, ruleId: crypto.randomUUID() }] },
      deliveries: [delivery], audit: [{ at: delivery.receivedAt, agentId: "bot", runId: "old", connectionId: id,
        tool: "outlook_read", status: "completed" }] });
    const upgraded = open();
    expect(upgraded.recentActivity()).toContainEqual(expect.objectContaining({
      taskId: delivery.taskId, status: "denied", reason: "connector_retired",
    }));
    expect(upgraded["state"].replica?.tickets).toEqual([]);
    const other = { ...account, id: crypto.randomUUID() };
    const connectorCall = vi.fn(async (_peer: string, _data: unknown) => ({
      workspace, accounts: [account, other], member: { id: peer.id, accounts: [id, other.id], bots: [] },
      updates: [], blocked: [], removed: [],
    }));
    const hosts = { id: "c".repeat(64), connectorDirectory: () => ({ workspace, peers: [peer] }),
      revokedConnectorHosts: () => new Set(), connectorCall };
    upgraded.attachWorkspace(hosts as unknown as import("../src/workspace-hosts.js").WorkspaceHosts,
      () => [], () => false, () => {});
    const replica = upgraded.peers!;
    replica.tick();
    await vi.waitFor(() => expect(replica["busy"].size).toBe(0));
    expect(connectorCall.mock.calls[0]?.[1]).toEqual({ workspace, wanted: {} });
    expect(replica.exchange(peer.id, { workspace, wanted: { [id]: "" } }).accounts).toEqual([]);
    expect(upgraded.settings().availableAccounts).toEqual([]);
    expect(upgraded.settings().accounts[0]).toMatchObject({ retired: true, canWrite: false });
    expect(() => upgraded.rename(id, "changed")).toThrow(/retired/);
    await expect(upgraded.connect("outlook", token, true, AbortSignal.timeout(1000))).rejects.toMatchObject({ statusCode: 410 });
    for (const kind of ["outlook", "gmail"] as const) {
      await expect(upgraded.request("bot", id, kind, true, undefined, "/send", {}, AbortSignal.timeout(1000), () => true))
        .rejects.toMatchObject({ statusCode: kind === "outlook" ? 410 : 403 });
    }
    expect(() => upgraded.setGrant({ connectionId: id, agentId: "bot", access: "write", repositories: [] })).toThrow(/retired/);
    await expect(replica.join(id)).rejects.toMatchObject({ statusCode: 410 });
    await expect(replica.join(other.id)).rejects.toMatchObject({ statusCode: 503 });
    expect(JSON.stringify(upgraded.settings())).not.toContain(token.access);
    expect(JSON.stringify(upgraded.recentActivity())).not.toContain(token.refresh);
    vi.spyOn(files, "write").mockImplementationOnce(() => { throw Error("disk full"); });
    await expect(upgraded.disconnect(id)).rejects.toThrow("disk full");
    expect(open().settings().accounts).toHaveLength(1);
    await upgraded.disconnect(id);
    const restarted = open();
    expect(restarted.settings().accounts).toEqual([]);
    expect(restarted["state"].applications.outlook).toBeUndefined();
    expect(restarted.settings().github?.deliveries).toEqual([delivery]);
    expect(restarted.recentActivity()).toContainEqual(expect.objectContaining({ tool: "outlook_read" }));
    expect(restarted.recentActivity()).toContainEqual(expect.objectContaining({ taskId: delivery.taskId, reason: "connector_retired" }));
    expect(JSON.stringify(restarted["state"])).not.toContain(token.refresh);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("ignores retired capabilities even on old clients", () => {
  expect(supportsConnectorCapability({}, "outlook")).toBe(false);
  expect(supportsConnectorCapability({ connectorCapabilities: ["outlook"] }, "outlook")).toBe(false);
});
