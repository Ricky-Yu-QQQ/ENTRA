import { seedObligation } from "./fixtures/legacy-obligation.js";
import { legacyFixture } from "./legacy-database.js";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WorkspaceInviteSchema, WorkspaceJoinAttemptSchema, workspaceItemId, type WorkspaceInvite } from "@entra/contracts";
import { AgentService, ServiceError, TailscaleService } from "@entra/core";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";
import { WorkspaceWire } from "../src/workspace-wire.js";
import { createTailnetFixture, fixtureHostname, fixtureLoginUrl } from "./fixtures/workspace-tailnet.js";

it("waits for Tailnet login and approval, then pairs and reconnects using the original invitation", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-guided-join-"));
  const fixture = await createTailnetFixture(join(root, "tailnet"));
  const hostname = "join-fixture.example.ts.net";
  let pingOutput = "pong from member (100.64.0.2) via DERP(sea) in 68ms\n";
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const coordinator = createEntraServer({ ...options, dataDir: join(root, "coordinator"), tailscale: new TailscaleService({
    exec: async (_command, args) => {
      if (args[0] === "ping") {
        expect(args.at(-1)).toBe(fixtureHostname);
        if (!pingOutput) throw new Error("ping timed out");
        return { stdout: pingOutput };
      }
      return { stdout: args[0] === "status"
        ? JSON.stringify({ BackendState: "Running", Self: { DNSName: hostname + "." } }) : "{}" };
    },
  }) });
  const newMember = () => createEntraServer({ ...options, dataDir: join(root, "member"), workspaceTailnet: fixture.create() });
  let member = newMember();
  const directFetch = globalThis.fetch;
  const failDirect = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (typeof input === "string" && URL.parse(input)?.hostname === hostname && !init?.dispatcher) {
      return Promise.reject(new TypeError("Direct Tailnet unavailable", { cause: Object.assign(new Error(), { code: "ENOTFOUND" }) }));
    }
    return directFetch(input, init);
  });
  const inject = (app: FastifyInstance, url: string, method: "GET" | "POST" | "DELETE" = "GET", payload?: unknown) => app.inject({
    url: "/api/" + url, method, payload, headers: { authorization: "Bearer " + app.authToken },
  });
  const attemptPath = "workspace/join/attempts";
  const phase = async (id: string, expected: string) => vi.waitFor(async () => {
    const attempt = WorkspaceJoinAttemptSchema.parse((await inject(member, attemptPath + "/" + id)).json());
    expect(attempt.phase, attempt.failure?.message).toBe(expected);
    return attempt;
  }, { timeout: 6_000, interval: 90 });
  try {
    const [localOrigin, memberOrigin] = await Promise.all([
      coordinator.listen({ host: "127.0.0.1", port: 0 }), member.listen({ host: "127.0.0.1", port: 0 }),
    ]);
    const bot = (await inject(coordinator, "agents", "POST", { name: "Cached Mac Bot", providerId: "simulated" })).json().agent;
    const endpoint = localOrigin.replace("127.0.0.1", hostname);
    await fixture.target(endpoint);
    const invitation = await inject(coordinator, "workspace/invites", "POST", { endpoint });
    expect(invitation.statusCode).toBe(201);
    const { invite } = invitation.json<{ invite: WorkspaceInvite }>();
    const begin = async () => {
      const result = await inject(member, attemptPath, "POST", { invite });
      expect(result.statusCode, result.body).toBe(202);
      return WorkspaceJoinAttemptSchema.parse(result.json()).id;
    };

    const cancelled = await begin();
    expect((await phase(cancelled, "login")).loginUrl).toBe(fixtureLoginUrl);
    expect((await member.inject("/api/" + attemptPath + "/" + cancelled)).statusCode).toBe(401);
    expect((await inject(member, attemptPath, "POST", { invite })).statusCode).toBe(409);
    expect((await inject(member, attemptPath + "/" + cancelled, "DELETE")).statusCode).toBe(204);
    expect((await phase(cancelled, "cancelled")).loginUrl).toBeUndefined();

    const expiring = await inject(member, attemptPath, "POST", {
      invite: { ...invite, expiresAt: new Date(Date.now() + 500).toISOString() },
    });
    expect(expiring.statusCode).toBe(202);
    expect((await phase(WorkspaceJoinAttemptSchema.parse(expiring.json()).id, "failed")).failure?.code).toBe("WORKSPACE_JOIN_EXPIRED");

    const diagnostics = vi.spyOn(member.log, "info");
    const joining = await begin();
    await phase(joining, "login");
    await fixture.setStatus("NeedsMachineAuth");
    expect((await phase(joining, "approval")).loginUrl).toBeUndefined();
    expect((await inject(coordinator, "workspace")).json().hosts).toHaveLength(1);
    await fixture.failNextDial();
    await fixture.login();
    await phase(joining, "joined");
    const stages = diagnostics.mock.calls.map(([entry]) => entry)
      .filter((entry) => typeof entry === "object" && entry && "stage" in entry && entry.stage === "join");
    expect(stages).toEqual(expect.arrayContaining(
      ["direct", "starting", "connecting", "login", "approval", "identity", "listening", "redeeming", "joined"]
        .map((outcome) => ({ stage: "join", outcome, durationMs: expect.any(Number) })),
    ));
    expect(JSON.stringify(stages)).not.toContain(fixtureLoginUrl);
    diagnostics.mockRestore();
    const memberPort = new URL(memberOrigin).port;
    expect(await fixture.forwarding()).toEqual(["/entra/listen?port=" + memberPort]);
    const memberInvite = await inject(member, "workspace/invites", "POST", {});
    expect(memberInvite.statusCode).toBe(201);
    expect(memberInvite.json().invite.endpoint).toBe("http://" + fixtureHostname + ":" + memberPort);

    const memberId = (await inject(member, "workspace")).json().hostId;
    const online = () => vi.waitFor(async () => expect((await inject(coordinator, "workspace")).json().hosts)
      .toContainEqual(expect.objectContaining({ id: memberId, online: true })), { timeout: 6_000, interval: 100 });
    await online();
    const cachedHost = { id: (await inject(coordinator, "workspace")).json().hostId, agents: [expect.objectContaining({ id: bot.id })] };
    expect((await inject(member, "workspace")).json().hosts).toContainEqual(expect.objectContaining(cachedHost));
    const connections = async (app: FastifyInstance) => {
      const response = await inject(app, "workspace/tailscale");
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    expect((await member.inject("/api/workspace/tailscale")).statusCode).toBe(401);
    expect(await connections(member)).toEqual({ hosts: { [cachedHost.id]: { path: "peer-relay", latencyMs: 17.3 } } });
    expect(await connections(coordinator)).toEqual({ hosts: { [memberId]: { path: "derp", latencyMs: 68 } } });
    pingOutput = "";
    expect(await connections(coordinator)).toEqual({ hosts: { [memberId]: null } });
    pingOutput = "pong from member (100.64.0.2) via 192.0.2.8:41641 in 8ms\n";
    expect(await connections(coordinator)).toEqual({ hosts: { [memberId]: { path: "direct", latencyMs: 8 } } });
    await member.close();
    await vi.waitFor(async () => expect((await inject(coordinator, "workspace")).json().hosts)
      .toContainEqual(expect.objectContaining({ id: memberId, online: false })));
    expect(await connections(coordinator)).toEqual({ hosts: {} });
    await fixture.setStatus("NoState");
    member = newMember();
    await member.listen({ host: "127.0.0.1", port: Number(memberPort) });
    expect((await inject(member, "workspace?cached=1")).json().hosts).toContainEqual(expect.objectContaining({
      ...cachedHost, online: false, reconnecting: true,
    }));
    const network = async () => {
      const response = await inject(member, "network/tailscale");
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    expect(await network()).toMatchObject({ embedded: true, waitingFor: "control", running: false, serveTcpActive: false });
    const starts = await fixture.starts();
    await fixture.setStatus("NeedsLogin");
    expect(await network()).toMatchObject({ waitingFor: "login" });
    await fixture.setStatus("Starting");
    expect(await network()).toMatchObject({ waitingFor: "startup" });
    await fixture.login();
    await online();
    expect(await network()).toMatchObject({ embedded: true, running: true, serveTcpActive: true });
    expect(await fixture.starts()).toBe(starts);
    await vi.waitFor(async () => expect((await inject(member, "workspace?cached=1")).json().hosts)
      .toContainEqual(expect.objectContaining({ ...cachedHost, online: true, reconnecting: false })), { timeout: 6_000 });
    expect((await inject(member, "workspace/membership", "DELETE")).statusCode).toBe(204);
    expect((await inject(member, "workspace?cached=1")).json().hosts).toHaveLength(1);
    expect((await inject(coordinator, "workspace")).json().hosts).toHaveLength(1);
  } finally {
    failDirect.mockRestore();
    await Promise.allSettled([coordinator.close(), member.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);

it("distinguishes workspace connection failures and logs only safe diagnostics", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-workspace-errors-"));
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  const peer = createServer((socket) => socket.once("data", () => socket.end()));
  const warn = vi.fn();
  app.addHook("onRequest", async (request) => { request.log = { ...request.log, warn }; });
  try {
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const invite: WorkspaceInvite = {
      kind: "entra-workspace", version: 1, name: "Fixture host",
      endpoint: `http://127.0.0.1:${(peer.address() as AddressInfo).port}`,
      pairCode: randomBytes(32).toString("base64url"), serverPubKey: randomBytes(44).toString("base64url"),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await app.ready();
    async function expectFailure(status: number, reason: string, transportCode?: string) {
      const code = `WORKSPACE_JOIN_IDENTITY_${reason}`;
      const response = await app.inject({
        method: "POST", url: "/api/workspace/join", payload: invite, headers: { authorization: `Bearer ${app.authToken}` },
      });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json()).toMatchObject({ code, message: expect.stringContaining("computer running the joining ENTRA daemon") });
      expect(response.json()).not.toHaveProperty("transportCode");
      expect(warn).toHaveBeenLastCalledWith({ stage: "identity", code, transportCode }, "Workspace join failed");
      for (const value of [invite.endpoint, invite.pairCode, invite.serverPubKey, app.authToken]) {
        expect(response.body + JSON.stringify(warn.mock.lastCall)).not.toContain(value);
      }
    }

    await expectFailure(503, "NO_RESPONSE", "UND_ERR_SOCKET");
    const transportError = (code: string) => {
      const privateDetails = JSON.stringify(invite) + app.authToken;
      return new TypeError(privateDetails, { cause: Object.assign(new Error(privateDetails), { code }) });
    };
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      fetch.mockRejectedValueOnce(transportError("ECONNREFUSED"));
      await expectFailure(503, "REFUSED", "ECONNREFUSED");
      fetch.mockRejectedValueOnce(transportError("UND_ERR_CONNECT_TIMEOUT"));
      await expectFailure(504, "TIMEOUT", "UND_ERR_CONNECT_TIMEOUT");
      fetch.mockRejectedValueOnce(transportError(invite.pairCode));
      await expectFailure(503, "CONNECTION");
      const interrupted = new ReadableStream({ start: (stream) => stream.error(transportError("UND_ERR_SOCKET")) });
      fetch.mockResolvedValueOnce(new Response(interrupted));
      await expectFailure(503, "CONNECTION", "UND_ERR_SOCKET");
    } finally { fetch.mockRestore(); }
  } finally {
    await Promise.all([app.close(), new Promise<void>((resolve) => peer.close(() => resolve()))]);
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("pairs two daemons, routes their chats, and settles delegations on the owning host", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-workspace-test-"));
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const first = createEntraServer({ ...options, dataDir: join(root, "first"), workspaceName: "Mac fixture" });
  const secondOptions = { ...options, dataDir: join(root, "second"), workspaceName: "Linux fixture" };
  let second = createEntraServer(secondOptions);
  async function api(app: FastifyInstance, url: string, method: "GET" | "POST" | "PATCH" | "DELETE" = "GET", payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body && response.statusCode !== 204 && response.headers["content-type"]?.includes("json") ? response.json() : response.body;
  }
  const linked = async (app: FastifyInstance, id: string) => vi.waitFor(async () => {
    expect((await api(app, "workspace")).hosts).toContainEqual(expect.objectContaining({ id, online: true }));
  }, { timeout: 7_000, interval: 100 });

  try {
    const [endpoint] = await Promise.all([first.listen({ host: "127.0.0.1", port: 0 }), second.listen({ host: "127.0.0.1", port: 0 })]);
    const [a, b] = await Promise.all([
      api(first, "agents", "POST", { name: "Mac Bot", providerId: "simulated", greetingLanguage: "en" }, 201),
      api(second, "agents", "POST", { name: "Linux Bot", providerId: "simulated", greetingLanguage: "en" }, 201),
    ]);
    const original = a.conversation.id;
    const receiptUrl = "workspace/delegations?conversationId=" + original;
    const firstId = (await api(first, "workspace")).hostId;
    const firstHost = `workspace/hosts/${firstId}`;
    const denied = await first.inject({ method: "PATCH", url: "/api/" + firstHost, payload: { name: "Unauthenticated" } });
    expect(denied.statusCode).toBe(401);
    await api(first, firstHost, "PATCH", { name: "  " }, 400);
    await api(first, firstHost, "PATCH", { name: "Test\u0000host" }, 400);
    await api(first, firstHost, "PATCH", { name: "  Mac 开发台  " }, 204);
    expect((await api(first, "workspace")).hosts).toEqual([expect.objectContaining({ id: firstId, name: "Mac 开发台" })]);
    const { invite } = await api(first, "workspace/invites", "POST", { endpoint }, 201) as { invite: WorkspaceInvite };
    expect(invite.name).toBe("Mac 开发台");
    await api(second, "workspace/join", "POST", { ...invite, serverPubKey: "A".repeat(59) }, 403);
    const originalFetch = globalThis.fetch;
    const redeemTimeout = vi.spyOn(globalThis, "fetch").mockImplementationOnce(originalFetch)
      .mockImplementationOnce(async (...args) => {
        const response = await originalFetch(...args);
        expect(response.ok).toBe(true);
        await response.body?.cancel();
        throw new DOMException("Timed out", "TimeoutError");
      });
    try {
      expect(await api(second, "workspace/join", "POST", invite, 504)).toMatchObject({ code: "WORKSPACE_JOIN_REDEEM_TIMEOUT" });
    } finally { redeemTimeout.mockRestore(); }
    const sockets: WebSocket[] = [];
    vi.stubGlobal("WebSocket", class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        sockets.push(this);
      }
    });
    await api(second, "workspace/join", "POST", { ...invite, endpoint: `[${endpoint}](${endpoint})` }, 204);
    const secondId = (await api(second, "workspace")).hostId;
    const secondHost = `workspace/hosts/${secondId}`;
    await linked(first, secondId);
    await linked(second, firstId);
    const stale = sockets.find(socket => new URL(socket.url).port === new URL(endpoint).port && socket.readyState === 1)!;
    const burst = async (label: string) => {
      const read = async (app: FastifyInstance, host: string, target: string, index: number) => {
        const start = performance.now();
        if (index === 0) await api(app, host + "/events?lastSeq=0");
        else if (index === 1) await api(app, "workspace");
        else await api(app, host + "/relay", "POST", { method: "GET",
          resource: index % 2 ? "conversations" : "conversations/" + target + "/messages?replyParts=1" });
        return Math.round(performance.now() - start);
      };
      const times = (await Promise.all([
        ...Array.from({ length: 5 }, (_, i) => read(first, secondHost, b.conversation.id, i)),
        ...Array.from({ length: 9 }, (_, i) => read(second, firstHost, original, i)),
      ])).sort((a, b) => a - b);
      console.info("Paired loopback", label, { count: times.length, median: times[6], max: times.at(-1) });
      expect(times.at(-1)).toBeLessThan(8000);
    };
    await burst("stable");
    // Lose three responses while the original socket still looks healthy to the caller.
    const dropped = new Set<string>();
    stale.addEventListener("message", event => {
      const frame = JSON.parse(String(event.data));
      if (frame.type === "request" && frame.call?.data?.resource === "conversations") dropped.add(frame.id);
    });
    const send = stale.send.bind(stale);
    const gate = vi.spyOn(stale, "send").mockImplementation(data => {
      if (typeof data === "string" && dropped.has(JSON.parse(data).id)) return;
      send(data);
    });
    const inFlight = Array.from({ length: 3 }, () =>
      api(first, secondHost + "/relay", "POST", { method: "GET", resource: "conversations" }));
    await vi.waitFor(() => expect(dropped.size).toBe(3), { timeout: 3000 });
    // Keep the transport alive so its close callback cannot trigger recovery.
    Object.defineProperty(stale, "readyState", { configurable: true, value: WebSocket.CLOSING });
    try {
      expect((await api(second, "workspace?cached=1")).hosts)
        .toContainEqual(expect.objectContaining({ id: firstId, online: false, reconnecting: true }));
      await linked(second, firstId);
    } finally {
      gate.mockRestore();
      Reflect.deleteProperty(stale, "readyState");
      stale.close();
    }
    await burst("reconnected");
    for (const result of await Promise.all(inFlight)) expect(result.conversations).toContainEqual(expect.objectContaining({ id: b.conversation.id }));
    await burst("subsequent");
    await api(second, firstHost, "PATCH", { name: "Mac 回归机" }, 204);
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: firstId, name: "Mac 回归机" }));
    await api(first, secondHost, "PATCH", { name: "Linux 测试机" }, 204);
    expect((await api(second, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 测试机" }));
    await api(second, secondHost, "PATCH", { name: "Linux 回归机" }, 204);
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 回归机" }));
    expect((await api(first, "workspace")).hosts.flatMap((host: { agents: { id: string }[] }) => host.agents.map(({ id }) => id)))
      .toEqual(expect.arrayContaining([a.agent.id, b.agent.id]));
    const remoteId = secondId + "~" + b.agent.id;
    const {channel} = await api(first,"channels","POST",{title:"Across hosts",memberIds:[a.agent.id,remoteId]},201);
    const room = "channels/"+channel.id;
    const sent = {content:"@Linux Bot hello", requestId:randomUUID()};
    const delivery = await api(first,room+"/messages","POST",sent,202);
    expect(delivery.taskIds).toHaveLength(0);
    await api(first,room+"/messages","POST",sent,202);
    await vi.waitFor(async()=>{
      const view = await api(first,room);
      expect(view.pending).toBe(0);
      expect(view.messages[1]).toMatchObject({authorAgentId:remoteId,replyToMessageId:sent.requestId});
      expect(view.messages.map((m: {authorAgentId:string|null}) => m.authorAgentId))
        .toEqual([null,remoteId,a.agent.id,remoteId]);
    },{timeout:8000});
    const sharedRoom = "channels/" + firstId + "~" + channel.id;
    const solo = await api(first, "channels", "POST", { title: "First host only", memberIds: [a.agent.id] }, 201);
    const index = await api(second, "channels?previews=1");
    expect(index.channels.map((item: {id:string}) => item.id)).toEqual(expect.arrayContaining([
      firstId + "~" + channel.id, firstId + "~" + solo.channel.id,
    ]));
    const shared = await api(second, sharedRoom);
    expect(shared.messages).toHaveLength(4);
    expect(shared.messages[1]).toMatchObject({authorAgentId:b.agent.id,replyToMessageId:sent.requestId});
    expect(shared.channel.memberIds).toContain(firstId + "~" + a.agent.id);
    await api(second, sharedRoom, "PATCH", {title:"Renamed",leadAgentId:b.agent.id});
    expect((await api(first,room)).channel).toMatchObject({title:"Renamed",leadAgentId:remoteId});
    const bytes = Buffer.from("paired attachment").toString("base64");
    const note = {requestId:randomUUID(),content:"follow-up",attachments:[{name:"paired.txt",mimeType:"text/plain",bytes}],targetAgentIds:[firstId+"~"+a.agent.id],replyToMessageId:sent.requestId};
    await api(second,sharedRoom+"/messages","POST",note,202);
    await api(second,sharedRoom+"/messages","POST",note,202);
    await vi.waitFor(async () => {
      const view = await api(first,room);
      expect(view.pending).toBe(0);
      expect(view.messages.filter((m:{id:string}) => m.id === note.requestId)).toHaveLength(1);
    },{timeout:8000});
    const page = await api(second, sharedRoom + "?before=" + (shared.messages.at(-1).seq + 2));
    const file = page.messages.find((m:{id:string})=>m.id===note.requestId).artifacts[0];
    expect(file.id).toMatch(new RegExp("^"+firstId+"~"));
    const download = {method:"GET", resource:"artifacts/"+file.id.split("~")[1]+"?encoding=base64"};
    expect(await api(second,firstHost+"/relay","POST",download)).toEqual({content:bytes});
    await api(first,room,"PATCH",{memberIds:[a.agent.id]});
    expect((await api(first,room,"PATCH",{memberIds:[remoteId,a.agent.id]})).channel.memberIds).toContain(remoteId);
    const rpcStarted = Promise.withResolvers<void>();
    const releaseRpc = Promise.withResolvers<void>();
    const call = WorkspaceWire.prototype.call;
    const slowRoster = vi.spyOn(WorkspaceWire.prototype, "call").mockImplementation(function (this: WorkspaceWire, request) {
      if (request.action !== "agents" || request.hostId !== firstId) return call.call(this, request);
      rpcStarted.resolve();
      return releaseRpc.promise.then(() => call.call(this, request));
    });
    const refresh = api(second, "workspace");
    try {
      await rpcStarted.promise;
      const cached = await api(second, "workspace?cached=1");
      expect(cached.hosts).toContainEqual(expect.objectContaining({ id: firstId, online: true,
        agents: expect.arrayContaining([expect.objectContaining({ id: a.agent.id })]),
      }));
    } finally {
      releaseRpc.resolve();
      slowRoster.mockRestore();
      await refresh;
    }
    const relay = `workspace/hosts/${secondId}/relay`;
    expect(await api(first, relay, "POST", { method: "GET", resource: "conversations" })).toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({ id: b.conversation.id, agentId: b.agent.id })]),
    });
    expect(await api(first, relay, "POST", { method: "GET", resource: "usage?days=365" }))
      .toEqual(await api(second, "usage?days=365"));
    await api(first, relay, "POST", { method: "POST", resource: "usage" }, 403);
    expect(await api(first, relay, "POST", { method: "GET", resource: "providers/grok-acp/quota" }))
      .toEqual({ status: "unavailable", windows: [] });
    await api(first, relay, "POST", { method: "GET", resource: "providers/grok-acp/login" }, 403);
    await api(first, relay, "POST", { method: "POST", resource: "network/tailscale/serve" }, 403);
    await api(first, "workspace/selection", "POST", { hostId: secondId, conversationId: b.conversation.id }, 204);
    expect((await api(second, "workspace")).selection).toEqual({ hostId: secondId, conversationId: b.conversation.id });

    const requestId = randomUUID();
    const target = workspaceItemId(secondId, b.agent.id);
    const draft = { requestId, target, conversationId: original, message: "Run release regression with approval and diff" };
    await api(first, "workspace/delegations", "POST", { ...draft, requestId: randomUUID() }, 410);
    const outbound = vi.spyOn(WorkspaceWire.prototype, "call");
    try {
      seedObligation(join(root,"first"),firstId,draft,b.agent.name);
      await api(first, "workspace/delegations", "POST", draft, 202);
      await api(first, "workspace/delegations", "POST", draft, 202);
      await vi.waitFor(async () => expect((await api(first, receiptUrl)).delegations[0].status).toBe("WAITING_APPROVAL"), { timeout: 6_000 });
      const index = outbound.mock.calls.findIndex(([frame]) => frame.action === "mail" && frame.hostId === secondId && JSON.stringify(frame.data).includes(requestId));
      expect(index).toBeGreaterThanOrEqual(0);
      const [dispatch] = outbound.mock.calls[index];
      const link = outbound.mock.contexts[index] as WorkspaceWire;
      await expect(call.call(link, dispatch)).resolves.toMatchObject({through:1});
      const changed=structuredClone(dispatch.data) as {rows:{body:{content:string}}[]};
      changed.rows[0].body.content="Changed body with the same ID";
      await expect(call.call(link,{...dispatch,data:changed})).rejects.toMatchObject({statusCode:409});
    } finally {
      outbound.mockRestore();
    }
    const [task] = (await api(second, "tasks")).tasks;
    expect(task.agentId).toBe(b.agent.id);
    expect(task.conversationId).toBe(b.conversation.id);
    expect((await api(second, "tasks")).tasks).toHaveLength(1);
    const { events } = await api(second, `tasks/${task.id}/events`);
    const approval = events.find(({ type }: { type: string }) => type === "approval_requested").payload.approval;
    await api(first, relay, "POST", { method: "POST", resource: `approvals/${approval.id}/resolve`, body: { approved: true } });
    await vi.waitFor(async () => expect((await api(first, receiptUrl)).delegations[0].status).toBe("COMPLETED"), { timeout: 7_000 });
    const replies = (await api(first, `conversations/${original}/messages`)).messages.filter(({ assistantInteraction }: any) =>
      assistantInteraction?.requestId === requestId && assistantInteraction.kind === "reply");
    expect(replies).toHaveLength(1);
    const assetId = replies[0].artifacts[0].id;
    expect(Buffer.from((await api(first, `artifacts/${assetId}?encoding=base64`)).content,"base64").toString()).toContain("diff --git");
    expect((await api(first, "tasks")).tasks).toHaveLength(0);
    const followUp = { requestId: randomUUID(), message: "Check the regression summary again" };
    await api(first, `workspace/delegations/${requestId}/follow-up`, "POST", followUp);
    await api(first, `workspace/delegations/${requestId}/follow-up`, "POST", followUp);
    await vi.waitFor(async () => expect((await api(first, `conversations/${original}/messages`)).messages
      .filter(({ assistantInteraction }: any) => assistantInteraction?.workspaceDelegationId === requestId && assistantInteraction.kind === "reply"))
      .toHaveLength(2), { timeout: 6_000 });
    expect((await api(second, "tasks")).tasks).toHaveLength(2);

    await api(second, "workspace/delegations", "POST", seedObligation(join(root,"second"),secondId,{
      requestId: randomUUID(), target: workspaceItemId(firstId, a.agent.id), conversationId: b.conversation.id, message: "Run the Mac checks",
    },a.agent.name), 202);
    await vi.waitFor(async () => expect((await api(second, "workspace/delegations?conversationId=" + b.conversation.id)).delegations[0].status)
      .toBe("COMPLETED"), { timeout: 7_000 });

    await second.close();
    await vi.waitFor(async () => expect((await api(first, "channels?previews=1")).unavailableHosts).toContain(secondId));
    await api(first, room, "PATCH", {title:"Changed while offline"});
    await api(first, secondHost, "PATCH", { name: "Linux 测试台" }, 204);
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 测试台", online: false }));
    const cancellationId = randomUUID();
    await api(first, "workspace/delegations", "POST", seedObligation(join(root,"first"),firstId,{ ...draft, requestId: cancellationId, message: "Do not run after cancellation" },b.agent.name), 202);
    await api(first, `workspace/delegations/${cancellationId}/cancel`, "POST", {});
    expect((await api(first, receiptUrl)).delegations.find(({ id }: { id: string }) => id === cancellationId)).toMatchObject({
      status: "PENDING_DELIVERY", cancellationPending: true,
    });
    second = createEntraServer(secondOptions);
    await second.listen({ host: "127.0.0.1", port: 0 });
    await linked(first, secondId);
    expect((await api(second, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 测试台", online: true }));
    await vi.waitFor(async () => expect((await api(first, receiptUrl)).delegations.find(({ id }: { id: string }) => id === cancellationId))
      .toMatchObject({ status: "CANCELLED", attemptCount: 0 }), { timeout: 6_000 });
    expect((await api(second,sharedRoom)).channel.title).toBe("Changed while offline");
    expect((await api(second,sharedRoom)).messages.filter((m:{id:string})=>m.id===note.requestId)).toHaveLength(1);
    await api(first, secondHost, "DELETE", undefined, 204);
    await vi.waitFor(async () => expect((await api(second, "workspace")).hosts)
      .toEqual([expect.objectContaining({ id: secondId, name: "Linux 测试台" })]), { timeout: 6_000 });
    await api(first, relay, "POST", { method: "GET", resource: "conversations" }, 404);
    await api(first, secondHost, "PATCH", { name: "Revoked" }, 404);
    expect((await api(second,"channels")).channels).toHaveLength(0);
    await api(second,sharedRoom,"GET",undefined,404);
    await api(second,firstHost+"/relay","POST",download,404);
    const lost=await api(first,room+"/messages","POST",{content:"After revocation",targetAgentIds:[remoteId]},202);
    await vi.waitFor(async()=>expect((await api(first,room)).failed).toContainEqual(
      {agentId:remoteId,prompt:lost.message.id,attempts:3}),{timeout:7000});
    await api(first,room,"PATCH",{memberIds:[a.agent.id]});
    await api(first,room,"PATCH",{memberIds:[a.agent.id,remoteId]},404);
    await api(second, "workspace/join", "POST", invite, 400);
    expect((await api(second, "agents")).agents[0].id).toBe(b.agent.id);
  } finally {
    vi.unstubAllGlobals();
    await Promise.allSettled([second.close(), first.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps direct phone chats and peer delegations working across outages and restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-peer-outage-"));
  const running = new Set<FastifyInstance>();
  const create = (name: string) => createEntraServer({
    dataDir: join(root, name), workspaceName: name, acpProviders: [], simulatedProviders: true,
    worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
  });
  const start = async (name: string, port = 0) => {
    const app = create(name);
    const endpoint = await app.listen({ host: "127.0.0.1", port });
    running.add(app);
    return { app, endpoint, name, port: Number(new URL(endpoint).port) };
  };
  type Host = Awaited<ReturnType<typeof start>>;
  const stop = async ({ app }: Host) => {
    await app.close();
    running.delete(app);
  };
  const api = async (host: Host, route: string, input?: object, status = 200, token = host.app.authToken, method?: string) => {
    const response = await host.app.inject({
      url: "/api/" + route, method: (method ?? (input ? "POST" : "GET")) as "GET" | "POST" | "DELETE",
      payload: input, headers: { authorization: "Bearer " + token },
    });
    expect(response.statusCode, route).toBe(status);
    return response.body ? response.json() : undefined;
  };
  const joinPeer = async (from: Host, peer: Host) => {
    const { invite } = await api(from, "workspace/invites", { endpoint: from.endpoint }, 201);
    await api(peer, "workspace/join", invite, 204);
  };
  const online = (from: Host, peer: string, connected = true) => vi.waitFor(async () => {
    expect((await api(from, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: peer, online: connected }));
  }, { timeout: 8_000, interval: 100 });
  const createBot = (host: Host) =>
    api(host, "agents", { name: host.name + " Bot", providerId: "simulated", greetingLanguage: "en" }, 201);
  const identity = async (host: Host) => (await api(host, "workspace")).hostId as string;

  try {
    const [first, initialSecond, initialThird] = await Promise.all([start("Mac"), start("Ubuntu"), start("Linux")]);
    const [secondBot, thirdBot] = await Promise.all([createBot(initialSecond), createBot(initialThird)]);
    await joinPeer(first, initialSecond);
    await joinPeer(first, initialThird);
    const [firstId, secondId, thirdId] = await Promise.all([identity(first), identity(initialSecond), identity(initialThird)]);
    await Promise.all([online(initialSecond, thirdId), online(initialThird, secondId)]);

    const { pairing } = await api(first, "pairing/sessions", { tailnetEndpoint: first.endpoint }, 201);
    const { deviceToken, device } = await api(first, "pairing/redeem", {
      pairCode: pairing.pairCode, name: "Android fixture", platform: "android",
    });
    await vi.waitFor(async () => {
      const discovery = await api(initialSecond, "workspace/mobile", {}, 200, deviceToken);
      expect(discovery.hosts.map(({ id }: { id: string }) => id)).toEqual(expect.arrayContaining([firstId, secondId, thirdId]));
    }, { timeout: 8_000 });

    const recipient = workspaceItemId(thirdId, thirdBot.agent.id);
    const { channel } = await api(initialSecond, "channels", {
      title: "Queued remote messages", memberIds: [secondBot.agent.id, recipient],
    }, 201);
    const room = "channels/" + channel.id;
    const shared = (await api(first, "channels", {
      title: "Peer conversation", memberIds: [workspaceItemId(secondId,secondBot.agent.id), recipient],
    }, 201)).channel;
    const address = workspaceItemId(firstId, shared.id);
    const thread = "channels/" + address;
    for (const view of [await api(first, "channels/" + shared.id), await api(initialSecond, thread)]) {
      expect(view.members).toContainEqual(expect.objectContaining({ agentId: recipient, name: thirdBot.agent.name }));
    }
    const ambiguous = {requestId:randomUUID(), content:"First delivery", targetAgentIds:[recipient]};
    const originalCall = WorkspaceWire.prototype.call;
    const interrupt = vi.spyOn(WorkspaceWire.prototype,"call").mockImplementation(async function(this:WorkspaceWire,input) {
      const result = await originalCall.call(this,input);
      if (input.action === "api" && JSON.stringify(input.data).includes(ambiguous.requestId))
        throw new ServiceError(504, "Dropped channel send response");
      return result;
    });
    try { await api(initialSecond, thread+"/messages", ambiguous, 504); }
    finally { interrupt.mockRestore(); }
    await vi.waitFor(async()=>expect((await api(first,"channels/"+shared.id)).pending).toBe(0),{timeout:6000});
    await Promise.all([api(initialSecond, thread), api(initialThird, thread)]);
    await stop(first);
    await Promise.all([online(initialSecond, firstId, false), online(initialSecond, thirdId)]);
    await stop(initialThird);
    await online(initialSecond, thirdId, false);
    const draft = { requestId: randomUUID(), content: "Please check this offline request", targetAgentIds: [recipient] };
    await api(initialSecond, room + "/messages", draft, 202);
    expect((await api(initialSecond, room)).pending).toBe(1);
    await stop(initialSecond);
    const second = await start("Ubuntu", initialSecond.port);
    const call = WorkspaceWire.prototype.call;
    let dropped = false;
    const lostAck = vi.spyOn(WorkspaceWire.prototype, "call").mockImplementation(async function (this: WorkspaceWire, input) {
      const result = await call.call(this, input);
      if (input.action === "channel_status" && !dropped) {
        dropped = true;
        throw new ServiceError(504, "Fixture lost peer acknowledgement");
      }
      return result;
    });
    const third = await start("Linux", initialThird.port);
    try {
      await Promise.all([online(second, thirdId), online(third, secondId)]);
      await vi.waitFor(async () => {
        const view = await api(second, room);
        expect(dropped).toBe(true);
        expect(view.pending).toBe(0);
        expect(view.messages.filter((m: { replyToMessageId?: string; authorAgentId?: string }) =>
          m.replyToMessageId === draft.requestId && m.authorAgentId === recipient)).toHaveLength(1);
      }, { timeout: 10000 });
      const remoteDb = new DatabaseSync(join(root, "Linux", "entra.sqlite"), { readOnly: true });
      try {
        expect(remoteDb.prepare("SELECT count(*) n FROM channel_receipts WHERE prompt=?").get(draft.requestId)?.n).toBe(1);
      } finally { remoteDb.close(); }
    } finally { lostAck.mockRestore(); }

    const directory = await api(second, "workspace/mobile", {}, 200, deviceToken);
    expect(directory).toMatchObject({ workspaceId: firstId, hostId: secondId });
    expect(directory.hosts).toContainEqual(expect.objectContaining({ id: thirdId, endpoint: third.endpoint, online: true }));
    expect(directory.hosts).toContainEqual(expect.objectContaining({ id: firstId, online: false }));
    const chat = `conversations/${thirdBot.conversation.id}`;
    const request = "Check the Linux fixture";
    const { runId } = await api(third, chat + "/prompt", { content: request }, 202, deviceToken);
    await vi.waitFor(async () => {
      expect((await api(third, `runs/${runId}/trace`)).run.status).toBe("COMPLETED");
    }, { timeout: 7_000 });
    const events: { seq: number; type: string; runId?: string }[] = [];
    for (let page = 0; page < 10; page++) {
      const journal = await api(third, `workspace/hosts/${thirdId}/events?lastSeq=${events.at(-1)?.seq ?? 0}`, undefined, 200, deviceToken);
      events.push(...journal.events);
      if (!journal.events.length || events.some(event => event.type === "run_finished" && event.runId === runId)) break;
    }
    expect(events).toContainEqual(expect.objectContaining({ type: "run_finished", runId }));
    expect((await api(third, chat + "/messages", undefined, 200, deviceToken)).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "user", content: request }),
      expect.objectContaining({ role: "assistant", runId, content: expect.stringContaining("The simulated review is complete") }),
    ]));
    const requestId = randomUUID();
    await api(second, "workspace/delegations", seedObligation(join(root,"Ubuntu"),secondId,{
      requestId, target: workspaceItemId(thirdId, thirdBot.agent.id),
      conversationId: secondBot.conversation.id, message: "Run the cross-host check",
    },thirdBot.agent.name), 202);
    await vi.waitFor(async () => {
      const { delegations } = await api(second, "workspace/delegations?conversationId=" + secondBot.conversation.id);
      expect(delegations[0]).toMatchObject({ id: requestId, status: "COMPLETED" });
    }, { timeout: 8_000 });

    // The machine that created the room is offline. Both surviving peers
    // have restarted since reading it. Each writes and targets the other.
    const forward = { requestId:randomUUID(), content:"Please review on Linux", attachments:[{name:"check.txt",mimeType:"text/plain",bytes:Buffer.from("offline file").toString("base64")}], targetAgentIds:[recipient] };
    expect((await api(second, "channels")).channels.filter((c:{id:string})=>c.id===address)).toHaveLength(1);
    await api(second,thread+"/messages",ambiguous,503);
    await api(second,thread+"/messages",forward,202);
    await api(second,thread+"/messages",forward,202);
    await api(second,thread+"/messages",{...forward,content:"different"},409);
    const answered = async (host:Host,path:string,prompt:string) => {
      const view = await api(host,path);
      expect(view.messages.filter((m:{id:string})=>m.id===prompt)).toHaveLength(1);
      const replies = view.messages.filter((m:{replyToMessageId:string})=>m.replyToMessageId===prompt);
      expect(replies).toHaveLength(1);
      return replies[0].id;
    };
    const quote = await vi.waitFor(()=>answered(third,thread,forward.requestId),{timeout:8000});
    expect((await api(third,"channels?previews=1")).previews[address]).toBe((await api(third,thread)).messages.at(-1).content.slice(0,240));
    const reverse = {requestId:randomUUID(),content:"Check on Ubuntu",replyToMessageId:quote,
      targetAgentIds:[workspaceItemId(secondId,secondBot.agent.id)]};
    await api(third,thread+"/messages",reverse,202);
    await vi.waitFor(()=>answered(second,thread,reverse.requestId),{timeout:8000});
    const recovered = await start("Mac",first.port);
    await online(second,firstId);
    await api(second,thread+"/messages",ambiguous,202);
    await api(second,thread+"/messages",forward,202);
    await answered(recovered,"channels/"+shared.id,ambiguous.requestId);
    await vi.waitFor(async()=>{
      expect(await answered(recovered,"channels/"+shared.id,forward.requestId)).toBe(quote);
      await answered(recovered,"channels/"+shared.id,reverse.requestId);
      const asset=(await api(recovered,"channels/"+shared.id)).messages.find((m:{id:string})=>m.id===forward.requestId).artifacts[0];
      expect(await api(recovered,"artifacts/"+asset.id+"?encoding=base64")).toEqual({content:forward.attachments[0].bytes});
      expect((await api(recovered,"channels/"+shared.id)).pending).toBe(0);
    },{timeout:8000});
    const fourth = await start("Spare");
    await api(fourth, "agents", undefined, 401, deviceToken);
    const mobileInvite = await api(third, "workspace/mobile/invites", { target: "host" }, 201, deviceToken);
    expect(mobileInvite.qr).toMatch(/^data:image\/png;base64,/u);
    expect(WorkspaceInviteSchema.parse(mobileInvite.invitation).endpoint).toBe(third.endpoint);
    await api(fourth, "workspace/join", mobileInvite.invitation, 204);
    const fourthId = await identity(fourth);
    await online(second, fourthId);
    await stop(second);
    await online(fourth, thirdId);
    const followUp = await api(third, chat + "/prompt", { content: "Confirm the Linux checks" }, 202, deviceToken);
    await vi.waitFor(async () => {
      const { messages } = await api(third, chat + "/messages", undefined, 200, deviceToken);
      expect(messages).toContainEqual(expect.objectContaining({
        role: "assistant", runId: followUp.runId, content: expect.stringContaining("The simulated review is complete"),
      }));
    }, { timeout: 7_000 });
    const phoneInvite = await api(fourth, "workspace/mobile/invites", { target: "device" }, 201, deviceToken);
    expect(phoneInvite.invitation).toMatchObject({ tailnetEndpoint: fourth.endpoint, version: 1 });
    expect(phoneInvite.qr).toMatch(/^data:image\/png;base64,/u);
    await api(fourth, "devices/" + device.id, undefined, 200, fourth.app.authToken, "DELETE");
    await vi.waitFor(() => api(third, "agents", undefined, 401, deviceToken), { timeout: 8_000 });
    await api(fourth, "agents", undefined, 401, deviceToken);
  } finally {
    await Promise.allSettled([...running].map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("upgrades saved hub pairings and device grants to direct peers without a new invitation", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-legacy-workspace-"));
  const live = new Set<FastifyInstance>();
  const make = (name: string) => createEntraServer({
    dataDir: join(root, name), workspaceName: name, acpProviders: [], simulatedProviders: true,
    worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
  });
  const call = (app: FastifyInstance, path: string, body?: object, token = app.authToken) => app.inject({
    url: "/api/" + path, method: body ? "POST" : "GET", payload: body, headers: { authorization: "Bearer " + token },
  });
  const start = async (name: string, port = 0) => {
    const app = make(name);
    const address = await app.listen({ host: "127.0.0.1", port });
    live.add(app);
    const proof = (await call(app, "pairing/identity?nonce=legacy-test")).json();
    return { app, address, name, port: Number(new URL(address).port),
      id: (await call(app, "workspace")).json().hostId as string, publicKey: proof.serverPubKey as string };
  };
  try {
    const network = await Promise.all(["Mac", "Ubuntu", "Linux"].map((name) => start(name)));
    const [original, ...members] = network;
    const { pairing } = (await call(original.app, "pairing/sessions", { tailnetEndpoint: original.address })).json();
    const { deviceToken } = (await call(original.app, "pairing/redeem", {
      pairCode: pairing.pairCode, name: "Previously paired phone", platform: "android",
    })).json();
    await Promise.all(network.map(async ({ app }) => { await app.close(); live.delete(app); }));
    for (const host of network) {
      legacyFixture(join(root, host.name, "entra.sqlite"));
      const db = new DatabaseSync(join(root, host.name, "entra.sqlite"));
      try {
        db.exec(`
          DROP TABLE workspace_mesh_records;
          DROP TABLE workspace_mesh;
          DROP TABLE workspace_agent_creations;
          ALTER TABLE approvals DROP COLUMN interaction;
          ALTER TABLE conversation_threads DROP COLUMN workspace_origin;
          ALTER TABLE conversation_threads DROP COLUMN auto_archive;
          ALTER TABLE outcomes DROP COLUMN agent_id;
          ALTER TABLE tasks DROP COLUMN source;
          ALTER TABLE routines DROP COLUMN schedule;
          ALTER TABLE conversations DROP COLUMN runtime_override;
          DROP TABLE task_plans;
          DROP TABLE channel_copy_ack; DROP TABLE channel_copy_log; DROP TABLE channel_send_routes; DROP TABLE channel_copies;
          DROP TABLE IF EXISTS channel_review_wakes; DROP TABLE IF EXISTS channel_rounds;
          DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts;
          ALTER TABLE assistant_messages DROP COLUMN prompt_message_id;
          PRAGMA user_version = 16;
        `);
        if (host === original) {
          const insert = db.prepare("INSERT INTO workspace_hosts (id, public_key, name, platform) VALUES (?, ?, ?, 'linux')");
          for (const member of members) insert.run(member.id, member.publicKey, member.name);
        } else {
          db.prepare("INSERT INTO workspace_membership (singleton, endpoint, public_key, name) VALUES (1, ?, ?, ?)")
            .run(original.address, original.publicKey, original.name);
        }
      } finally { db.close(); }
    }
    const [mac, ubuntu, linux] = await Promise.all(network.map(({ name, port }) => start(name, port)));
    await vi.waitFor(async () => {
      const result = await call(ubuntu.app, "workspace");
      expect(result.json().hosts).toContainEqual(expect.objectContaining({ id: linux.id, online: true }));
    }, { timeout: 8_000 });
    const discovery = await call(mac.app, "workspace/mobile", {}, deviceToken);
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json().hosts).toHaveLength(3);
    await mac.app.close();
    live.delete(mac.app);
    expect((await call(linux.app, "workspace/mobile", {}, deviceToken)).json()).toMatchObject({
      hostId: linux.id, workspaceId: original.id,
    });
    expect((await call(ubuntu.app, "agents", undefined, deviceToken)).statusCode).toBe(200);
  } finally {
    await Promise.allSettled([...live].map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  }
}, 24_000);

it("creates a Bot and its main chat on a peer exactly once across a lost response and restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-remote-create-"));
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const first = createEntraServer({ ...options, dataDir: join(root, "sender") });
  const peerOptions = { ...options, dataDir: join(root, "owner") };
  let peer = createEntraServer(peerOptions);
  const models = vi.spyOn(AgentService.prototype, "listProviderModels").mockResolvedValue([
    { id: "fixture-model", name: "Fixture model", reasoningEfforts: ["high"] },
  ]);
  async function api(app: FastifyInstance, path: string, status = 200, payload?: object) {
    const response = await app.inject({ method: payload ? "POST" : "GET", url: "/api/" + path, payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  try {
    const [, endpoint] = await Promise.all([first.listen({ host: "127.0.0.1", port: 0 }), peer.listen({ host: "127.0.0.1", port: 0 })]);
    const local = await api(first, "agents", 201, { name: "Local entry", providerId: "simulated", greetingLanguage: "en" });
    expect(local.conversation.agentId).toBe(local.agent.id);
    const { invite } = await api(peer, "workspace/invites", 201, { endpoint });
    await api(first, "workspace/join", 204, invite);
    const { hostId } = await api(peer, "workspace");
    const online = (wanted: boolean) => vi.waitFor(async () => expect((await api(first, "workspace")).hosts)
      .toContainEqual(expect.objectContaining({ id: hostId, online: wanted })), { timeout: 7_000 });
    await online(true);
    const relay = `workspace/hosts/${hostId}/relay`;
    const body = { requestId: randomUUID(), name: "Created on B", providerId: "simulated", modelName: "fixture-model",
      reasoningEffort: "high", greetingLanguage: "en" };
    const relayCreation = { method: "POST", resource: "agents/workspace-create", body };
    const create = (status: number, input: object = body) => api(first, relay, status, { ...relayCreation, body: input });
    expect((await first.inject({ url: "/api/" + relay, method: "POST", payload: relayCreation })).statusCode).toBe(401);
    await create(400, { ...body, modelName: "unknown" });
    await create(400, { ...body, reasoningEffort: "low" });
    await create(400, { ...body, workspacePath: root });
    const call = WorkspaceWire.prototype.call;
    const lost = vi.spyOn(WorkspaceWire.prototype, "call").mockImplementation(async function (this: WorkspaceWire, request) {
      const result = await call.call(this, request);
      if (request.action === "api" && (request.data as { resource?: string }).resource === "agents/workspace-create") {
        throw new ServiceError(503, "The host connection closed");
      }
      return result;
    });
    try {
      expect(await Promise.all([create(503), create(503)])).toMatchObject([
        { message: "The host connection closed" }, { message: "The host connection closed" },
      ]);
    } finally { lost.mockRestore(); }
    const savedBots = (await api(peer, "agents")).agents.filter(({ name }: { name: string }) => name === body.name);
    expect(savedBots).toMatchObject([{ modelName: body.modelName, reasoningEffort: body.reasoningEffort }]);
    const [saved] = savedBots;
    await peer.close();
    await online(false);
    expect(await create(503)).toMatchObject({ message: "The target host is offline" });
    peer = createEntraServer(peerOptions);
    await peer.listen({ host: "127.0.0.1", port: Number(new URL(endpoint).port) });
    await online(true);
    const [created, replay] = await Promise.all([create(200), create(200)]);
    expect(replay).toEqual(created);
    expect(created).toMatchObject({ agent: { id: saved.id }, conversation: { agentId: saved.id }, thread: { kind: "main" } });
    await create(409, { ...body, name: "Different draft" });
    const chat = created.conversation.id;
    const messages = async () => (await api(peer, `conversations/${chat}/messages`)).messages;
    expect(await messages()).toMatchObject([{ content: "Hi! What can I help you with?" }]);
    await api(first, relay, 200, { method: "POST", resource: `conversations/${chat}/prompt`, body: { content: "Check the new Bot" } });
    await vi.waitFor(async () => expect(await messages()).toHaveLength(3), { timeout: 6_000 });
    expect((await messages()).at(-1)).toMatchObject({ role: "assistant" });
    expect((await api(first, "agents")).agents).not.toContainEqual(expect.objectContaining({ id: saved.id }));
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: hostId,
      agents: expect.arrayContaining([expect.objectContaining({ id: saved.id })]) }));
    expect((await api(peer, "agents")).agents.filter(({ name }: { name: string }) => name === body.name)).toHaveLength(1);
    expect((await api(peer, "conversations")).conversations.filter(({ agentId }: { agentId: string }) => agentId === saved.id)).toHaveLength(1);
  } finally {
    models.mockRestore();
    await Promise.allSettled([first.close(), peer.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

it("recovers a quoted queue entry and its attachment after the paired sender reconnects", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-chat-assets-"));
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  let first = createEntraServer({ ...options, dataDir: join(root, "sender") });
  const second = createEntraServer({ ...options, dataDir: join(root, "owner") });
  async function api(app: FastifyInstance, url: string, method: "GET" | "POST" = "GET", payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  try {
    const [, endpoint] = await Promise.all([first.listen({ host: "127.0.0.1", port: 0 }), second.listen({ host: "127.0.0.1", port: 0 })]);
    const peer = await api(second, "agents", "POST", { name: "Attachment Bot", providerId: "simulated", greetingLanguage: "en" }, 201);
    const { invite } = await api(second, "workspace/invites", "POST", { endpoint }, 201);
    await api(first, "workspace/join", "POST", invite, 204);
    const { hostId } = await api(second, "workspace");
    await vi.waitFor(async () => expect((await api(first, "workspace")).hosts)
      .toContainEqual(expect.objectContaining({ id: hostId, online: true })), { timeout: 6_000 });
    const relay = `workspace/hosts/${hostId}/relay`;
    const chat = peer.conversation.id;

    const call = (resource: string, body?: object, status = 200) =>
      api(first, relay, "POST", { method: body ? "POST" : "GET", resource, body }, status);
    const path = `conversations/${chat}`;
    const history = () => call(path + "/messages?replyParts=1&limit=30&historyVersion=0");
    const active = await call(path + "/prompt", { content: "Request approval for the fixture inspection" });
    const trace = () => call(`runs/${active.runId}/trace`);
    const pending = await vi.waitFor(async () => {
      expect((await trace()).run.status).toBe("WAITING_APPROVAL");
      return history();
    }, { timeout: 5000 });
    const quote = pending.messages.find((m: { role: string }) => m.role === "user");
    const file = { name: "fixture.txt", mimeType: "text/plain", bytes: Buffer.from("original bytes").toString("base64") };
    const body = { runId: randomUUID(), content: "Review this", allowFollowUp: true,
      replyToMessageId: quote.id, attachments: [file] };
    const receipt = await call(path + "/prompt", body);
    expect(receipt).toMatchObject({ delivery: "queued", requestId: body.runId });
    await first.close();
    first = createEntraServer({ ...options, dataDir: join(root, "sender") });
    await first.listen({ host: "127.0.0.1", port: 0 });
    await vi.waitFor(async () => expect((await api(first, "workspace")).hosts)
      .toContainEqual(expect.objectContaining({ id: hostId, online: true })), { timeout: 6000 });
    const recovered = await history();
    expect((await trace()).run.status).toBe("WAITING_APPROVAL");
    expect(recovered.queuedPrompts).toMatchObject([{ id: body.runId, replyToMessageId: quote.id,
      artifacts: [{ name: file.name }] }]);
    expect(recovered.queuedPrompts[0]).not.toHaveProperty("replyToContent");
    const delta = await call(path + "/messages?replyParts=1&limit=30&historyVersion=" + recovered.historyVersion);
    expect(delta.messages).toEqual([]);
    expect(delta.queuedPrompts).toEqual(recovered.queuedPrompts);
    expect(await call(path + "/prompt", body)).toEqual(receipt);
    await call(path + "/prompt", { ...body, replyToMessageId: undefined }, 409);
    const asset = recovered.queuedPrompts[0].artifacts[0];
    expect(await call(`artifacts/${asset.id}?encoding=base64`)).toEqual({ content: file.bytes });
    await call(path + "/cancel", { runId: active.runId });
    await vi.waitFor(async () => {
      const view = await history();
      expect(view.queuedPrompts).toEqual([]);
      expect(view.messages.filter((m: { content: string }) => m.content === body.content))
        .toMatchObject([{ replyToMessageId: quote.id, artifacts: [{ id: asset.id }] }]);
    }, { timeout: 5000 });
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

it("writes chat attachments on the owning host and keeps them through a remote edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-chat-assets-"));
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const first = createEntraServer({ ...options, dataDir: join(root, "sender") });
  const second = createEntraServer({ ...options, dataDir: join(root, "owner") });
  async function api(app: FastifyInstance, url: string, method: "GET" | "POST" = "GET", payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  try {
    const [, endpoint] = await Promise.all([first.listen({ host: "127.0.0.1", port: 0 }), second.listen({ host: "127.0.0.1", port: 0 })]);
    const peer = await api(second, "agents", "POST", { name: "Attachment Bot", providerId: "simulated", greetingLanguage: "en" }, 201);
    const { invite } = await api(second, "workspace/invites", "POST", { endpoint }, 201);
    await api(first, "workspace/join", "POST", invite, 204);
    const { hostId } = await api(second, "workspace");
    await vi.waitFor(async () => expect((await api(first, "workspace")).hosts)
      .toContainEqual(expect.objectContaining({ id: hostId, online: true })), { timeout: 6_000 });
    const relay = `workspace/hosts/${hostId}/relay`;
    const chat = peer.conversation.id;
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=", "base64");
    const attachment = (index: number, content = bytes) => ({
      name: `pasted-${index}.png`, mimeType: "image/png", bytes: content.toString("base64"),
    });
    const send = (attachments: ReturnType<typeof attachment>[], status = 200) =>
      api(first, relay, "POST", { method: "POST", resource: `conversations/${chat}/prompt`,
        body: { content: "Initial draft", attachments } }, status);
    expect(await api(first, relay, "POST", { method: "GET", resource: "conversations?attachmentLimits=1" }))
      .toEqual({ maxChatAttachments: 8 });
    expect((await send(Array.from({ length: 9 }, (_, index) => attachment(index)), 400)).message).toContain("up to 8 attachments");
    const threeMiB = Buffer.alloc(3 * 1024 * 1024);
    expect((await send([attachment(0, threeMiB), attachment(1, threeMiB), attachment(2)], 400)).message).toContain("exceed 6 MiB");
    const incoming = await send(Array.from({ length: 5 }, (_, index) => attachment(index)));
    const transcript = () => api(first, relay, "POST", { method: "GET", resource: `conversations/${chat}/messages` });
    const originalMessage = (await transcript()).messages.find(({ content }: { content: string }) => content === "Initial draft");
    expect(originalMessage.artifacts).toEqual(Array.from({ length: 5 }, (_, index) =>
      expect.objectContaining({ name: `pasted-${index}.png`, sizeBytes: bytes.length })));
    for (const { id } of originalMessage.artifacts) {
      expect(await api(first, relay, "POST", { method: "GET", resource: `artifacts/${id}?encoding=base64` }))
        .toEqual({ content: bytes.toString("base64") });
    }
    const asset = originalMessage.artifacts[0].id;
    expect(await api(first, relay, "POST", { method: "GET", resource: `artifacts/${asset}?encoding=base64` }))
      .toEqual({ content: bytes.toString("base64") });
    const editPath = `conversations/${chat}/messages/${originalMessage.id}/reprocess`;
    const edit = { content: "Revised draft", expectedRunId: incoming.runId };
    const revised = await api(first, relay, "POST", { method: "POST", resource: editPath, body: edit });
    expect(revised.runId).not.toBe(incoming.runId);
    expect((await transcript()).messages).toContainEqual({ ...originalMessage, content: "Revised draft", runId: revised.runId });
    await api(first, relay, "POST", { method: "POST", resource: editPath, body: edit }, 409);


    expect((await api(second, `artifacts/${asset}?encoding=base64`)).content).toBe(bytes.toString("base64"));
    await api(first, `artifacts/${asset}?encoding=base64`, "GET", undefined, 404);

    const reply = await vi.waitFor(async () => {
      const message = (await transcript()).messages.find((row: {role:string;runId:string}) =>
        row.role === "assistant" && row.runId === revised.runId);
      expect(message).toBeDefined();
      return message;
    }, {timeout:5000});
    const file = join(root,"remote.png");
    await (await import("node:fs/promises")).writeFile(file,bytes);
    const url = (await import("node:url")).pathToFileURL(file).href;
    const {EntraDatabase} = await import("@entra/storage");
    const db = new EntraDatabase(join(root,"owner","entra.sqlite"));
    try {
      db.upsertMessage({...db.getMessage(reply.id)!,content:"![img]("+url+")"});
    } finally { db.close(); }
    const body = {messageId:reply.id,url,inline:true};
    const read = {method:"POST",resource:"message-files",body};
    vi.stubEnv("ENTRA_MESSAGE_FILE_ROOTS","");
    await api(first,relay,"POST",read,403);
    await api(first,relay,"POST",{...read,resource:"message-files?open=local",body:{...body,inline:false}},403);
    vi.stubEnv("ENTRA_MESSAGE_FILE_ROOTS",root);
    expect(await api(first,relay,"POST",read)).toEqual({src:"data:image/png;base64,"+bytes.toString("base64")});
    await api(first,"message-files","POST",body,403);
  } finally {
    vi.unstubAllEnvs();
    await Promise.allSettled([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

it("bounds unacknowledged Bot delivery at five minutes",async()=>{
  vi.useFakeTimers();
  const wire=new WorkspaceWire(()=>{},()=>{});
  try {
    const pending=wire.call({hostId:"a".repeat(64),action:"mail",data:{kind:"bot_reply"}});
    const rejected=expect(pending).rejects.toMatchObject({statusCode:504});
    await vi.advanceTimersByTimeAsync(299999);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
  } finally {
    wire.close();
    vi.useRealTimers();
  }
});

it("relays memory runtime listing, validation, creation, updates, and admin checks across paired hosts", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-remote-memory-"));
  const baseOptions = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const local = createEntraServer({ ...baseOptions, dataDir: join(root, "local") });
  const peerOptions = {
    ...baseOptions,
    dataDir: join(root, "peer"),
    memoryAdapters: new Map([["simulated", () => ({ proposeChanges: async () => [] })]]),
  };
  let peer = createEntraServer(peerOptions);
  const models = vi.spyOn(AgentService.prototype, "listProviderModels").mockResolvedValue([
    { id: "chat-q", name: "Chat Q", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
    { id: "ws-q", name: "Workspace Q", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "mem-a", name: "Memory A", reasoningEfforts: ["low"], defaultReasoningEffort: "low" },
    { id: "mem-b", name: "Memory B", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
  ]);
  const call = async (app: FastifyInstance, method: "GET" | "POST" | "PATCH", path: string, status = 200, payload?: object, token = app.authToken) => {
    const response = await app.inject({
      method,
      url: "/api/" + path,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  };
  try {
    const [, endpoint] = await Promise.all([
      local.listen({ host: "127.0.0.1", port: 0 }),
      peer.listen({ host: "127.0.0.1", port: 0 }),
    ]);
    const { invite } = await call(peer, "POST", "workspace/invites", 201, { endpoint });
    await call(local, "POST", "workspace/join", 204, invite);
    const { hostId } = await call(peer, "GET", "workspace");
    const waitOnline = (wanted: boolean) => vi.waitFor(async () => expect((await call(local, "GET", "workspace")).hosts)
      .toContainEqual(expect.objectContaining({ id: hostId, online: wanted })), { timeout: 7_000 });
    await waitOnline(true);

    // Local host has no memory adapters; remote host B does.
    expect(await call(local, "GET", "memory-runtimes")).toEqual({ models: [], reason: "unsupported_platform" });
    const relay = `workspace/hosts/${hostId}/relay`;
    const listed = await call(local, "POST", relay, 200, { method: "GET", resource: "memory-runtimes" });
    expect(listed.models).toContainEqual({
      providerId: "simulated", modelName: "mem-a", name: "Memory A", reasoningEfforts: ["low"], defaultReasoningEffort: "low",
    });

    // Non-admin paired device token cannot list or mutate remote memory runtime settings or create remote agents.
    const { pairing } = await call(local, "POST", "pairing/sessions", 201, { tailnetEndpoint: endpoint });
    const redeemed = await local.inject({
      method: "POST",
      url: "/api/pairing/redeem",
      payload: { pairCode: pairing.pairCode, name: "Phone", platform: "android" },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const deviceToken = redeemed.json().deviceToken as string;
    await call(local, "POST", relay, 403, { method: "GET", resource: "memory-runtimes" }, deviceToken);
    await call(local, "POST", relay, 403, {
      method: "POST",
      resource: "agents/workspace-create",
      body: {
        requestId: randomUUID(), name: "Blocked", providerId: "simulated", modelName: "chat-q",
        memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" }, greetingLanguage: "en",
      },
    }, deviceToken);

    // Invalid memory runtime rejected on remote create.
    const baseBody = {
      name: "Remote Memory Bot",
      providerId: "simulated",
      modelName: "chat-q",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-q", reasoningEffort: "high" },
      greetingLanguage: "zh-CN",
    };
    await call(local, "POST", relay, 400, {
      method: "POST",
      resource: "agents/workspace-create",
      body: { ...baseBody, requestId: randomUUID(), memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "high" } },
    });
    await call(local, "POST", relay, 409, {
      method: "POST",
      resource: "agents/workspace-create",
      body: { ...baseBody, requestId: randomUUID(), memoryRuntime: { providerId: "codex-app-server", modelName: "mem-a" } },
    });

    // Valid remote create saves main, workspace default, and memory runtime on Host B.
    const created = await call(local, "POST", relay, 200, {
      method: "POST",
      resource: "agents/workspace-create",
      body: { ...baseBody, requestId: randomUUID(), memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" } },
    });
    const remoteAgentId = created.agent.id as string;
    expect(created.agent).toMatchObject({
      providerId: "simulated",
      modelName: "chat-q",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-q", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
    });
    await call(local, "POST", relay, 403, {
      method: "PATCH",
      resource: `agents/${remoteAgentId}/memory-runtime`,
      body: { runtime: null },
    }, deviceToken);

    // Update memory runtime A -> B -> null via relay without modifying main or workspace models.
    const updated = await call(local, "POST", relay, 200, {
      method: "PATCH",
      resource: `agents/${remoteAgentId}/memory-runtime`,
      body: { runtime: { providerId: "simulated", modelName: "mem-b", reasoningEffort: "high" } },
    });
    expect(updated.agent.memoryRuntime).toEqual({ providerId: "simulated", modelName: "mem-b", reasoningEffort: "high" });
    const peerAgentsAfterB = (await call(peer, "GET", "agents")).agents.find((a: { id: string }) => a.id === remoteAgentId);
    expect(peerAgentsAfterB).toMatchObject({
      modelName: "chat-q",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-q", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-b", reasoningEffort: "high" },
    });

    const cleared = await call(local, "POST", relay, 200, {
      method: "PATCH",
      resource: `agents/${remoteAgentId}/memory-runtime`,
      body: { runtime: null },
    });
    expect(cleared.agent.memoryRuntime).toBeNull();
    const peerAgentsAfterClear = (await call(peer, "GET", "agents")).agents.find((a: { id: string }) => a.id === remoteAgentId);
    expect(peerAgentsAfterClear).toMatchObject({
      modelName: "chat-q",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-q", reasoningEffort: "high" },
      memoryRuntime: null,
    });

    // Offline remote host returns 503.
    await peer.close();
    await waitOnline(false);
    await call(local, "POST", relay, 503, { method: "GET", resource: "memory-runtimes" });
  } finally {
    models.mockRestore();
    await Promise.allSettled([local.close(), peer.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
