import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceItemId, type WorkspaceInvite } from "@entra/contracts";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";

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
    await api(second, "workspace/join", "POST", { ...invite, endpoint: `[${endpoint}](${endpoint})` }, 204);
    const secondId = (await api(second, "workspace")).hostId;
    const secondHost = `workspace/hosts/${secondId}`;
    await linked(first, secondId);
    await linked(second, firstId);
    await api(second, firstHost, "PATCH", { name: "Forbidden" }, 403);
    await api(first, secondHost, "PATCH", { name: "Linux 测试机" }, 204);
    expect((await api(second, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 测试机" }));
    await api(second, secondHost, "PATCH", { name: "Linux 回归机" }, 204);
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 回归机" }));
    expect((await api(first, "workspace")).hosts.flatMap((host: { agents: { id: string }[] }) => host.agents.map(({ id }) => id)))
      .toEqual(expect.arrayContaining([a.agent.id, b.agent.id]));
    const relay = `workspace/hosts/${secondId}/relay`;
    expect(await api(first, relay, "POST", { method: "GET", resource: "conversations" })).toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({ id: b.conversation.id, agentId: b.agent.id })]),
    });
    await api(first, relay, "POST", { method: "POST", resource: "network/tailscale/serve" }, 403);
    await api(first, "workspace/selection", "POST", { hostId: secondId, conversationId: b.conversation.id }, 204);
    expect((await api(second, "workspace")).selection).toEqual({ hostId: secondId, conversationId: b.conversation.id });

    const requestId = randomUUID();
    const target = workspaceItemId(secondId, b.agent.id);
    const draft = { requestId, target, conversationId: original, message: "Run release regression with approval and diff" };
    await api(first, "workspace/delegations", "POST", draft, 202);
    await api(first, "workspace/delegations", "POST", draft, 202);
    await vi.waitFor(async () => expect((await api(first, receiptUrl)).delegations[0].status).toBe("WAITING_APPROVAL"), { timeout: 6_000 });
    const [task] = (await api(second, "tasks")).tasks;
    expect(task.agentId).toBe(b.agent.id);
    expect((await api(second, "tasks")).tasks).toHaveLength(1);
    const { events } = await api(second, `tasks/${task.id}/events`);
    const approval = events.find(({ type }: { type: string }) => type === "approval_requested").payload.approval;
    await api(first, relay, "POST", { method: "POST", resource: `approvals/${approval.id}/resolve`, body: { approved: true } });
    await vi.waitFor(async () => expect((await api(first, receiptUrl)).delegations[0].status).toBe("COMPLETED"), { timeout: 7_000 });
    const replies = (await api(first, `conversations/${original}/messages`)).messages.filter(({ assistantInteraction }: any) =>
      assistantInteraction?.requestId === requestId && assistantInteraction.kind === "reply");
    expect(replies).toHaveLength(1);
    const assetId = replies[0].artifacts[0].id.split("~")[1];
    expect(await api(first, `workspace/hosts/${secondId}/artifacts/${assetId}`)).toContain("diff --git");
    expect((await api(first, "tasks")).tasks).toHaveLength(0);
    const followUp = { requestId: randomUUID(), message: "Check the regression summary again" };
    await api(first, `workspace/delegations/${requestId}/follow-up`, "POST", followUp);
    await api(first, `workspace/delegations/${requestId}/follow-up`, "POST", followUp);
    await vi.waitFor(async () => expect((await api(first, `conversations/${original}/messages`)).messages
      .filter(({ assistantInteraction }: any) => assistantInteraction?.requestId === requestId && assistantInteraction.kind === "reply"))
      .toHaveLength(2), { timeout: 6_000 });
    expect((await api(second, "tasks")).tasks).toHaveLength(2);

    await api(second, "workspace/delegations", "POST", {
      requestId: randomUUID(), target: workspaceItemId(firstId, a.agent.id), conversationId: b.conversation.id, message: "Run the Mac checks",
    }, 202);
    await vi.waitFor(async () => expect((await api(second, "workspace/delegations?conversationId=" + b.conversation.id)).delegations[0].status)
      .toBe("COMPLETED"), { timeout: 7_000 });

    await second.close();
    await api(first, secondHost, "PATCH", { name: "Linux 测试台" }, 204);
    expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, name: "Linux 测试台", online: false }));
    const cancellationId = randomUUID();
    await api(first, "workspace/delegations", "POST", { ...draft, requestId: cancellationId, message: "Do not run after cancellation" }, 202);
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
    await api(first, secondHost, "DELETE", undefined, 204);
    await vi.waitFor(async () => expect((await api(second, "workspace")).hosts)
      .toEqual([expect.objectContaining({ id: secondId, name: "Linux 回归机" })]), { timeout: 6_000 });
    await api(first, relay, "POST", { method: "GET", resource: "conversations" }, 404);
    await api(first, secondHost, "PATCH", { name: "Revoked" }, 404);
    await api(second, "workspace/join", "POST", invite, 400);
    expect((await api(second, "agents")).agents[0].id).toBe(b.agent.id);
  } finally {
    await Promise.allSettled([second.close(), first.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
