import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalFileStore } from "@entra/storage";
import { ConnectorOAuth } from "../src/connector-auth.js";
import { ConnectorService } from "../src/connectors.js";
import { GitHubStreams } from "../src/github-stream.js";
import { dispatchGitHubEvent } from "../src/github-events.js";

const config = { githubClientId: "app", githubAppSlug: "entra-demo", githubRelayUrl: "https://relay.example.test" };
it("keeps direct GitHub tools available when the relay is down, never forwarding personal tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-direct-"));
  const sent: string[] = [];
  const oauth = new ConnectorOAuth({ ...config, fetch: async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    if (url.hostname !== "api.github.com") {
      sent.push(auth ?? "");
      return new Response(null, { status: 503 });
    }
    if (url.pathname === "/user") return Response.json({ id: auth === "Bearer pat" ? 1 : 2, login: "member" });
    return Response.json({ ok: true });
  } });
  const service = new ConnectorService(new LocalFileStore(root), oauth);
  try {
    const signal = AbortSignal.timeout(5000);
    const agentId = randomUUID();
    for (const token of ["pat", "ghu_user"]) {
      const account = await service.connect("github", { access: token }, true, signal, token === "pat" ? undefined : {});
      const grant = { connectionId: account.id, agentId, access: "write" as const, repositories: ["team/demo"] };
      service.setGrant(grant);
      const call = (write: boolean) => service.request(agentId, account.id, "github", write, "team/demo",
        "/repos/team/demo/issues", write ? { title: "approved" } : undefined, signal, () => true);
      expect(await call(false)).toEqual({ ok: true });
      expect(await call(true)).toEqual({ ok: true });
      expect(sent).toEqual([]);
      const bot = () => service.setGrant({ ...grant, githubIdentity: "bot" });
      if (token === "pat") expect(bot).toThrow();
      else {
        bot();
        await expect(call(true)).rejects.toMatchObject({ statusCode: 403 });
        expect(sent).toEqual(["Bearer ghu_user"]);
      }
    }
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

it("refreshes through the configured relay, receives only subscribed events and disconnects on revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-stream-"));
  const sent: string[] = [];
  const oauth = new ConnectorOAuth({ ...config, fetch: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/user") return Response.json({ id: 1, login: "owner" });
    if (url.pathname === "/github/refresh") {
      expect(String(init?.body)).not.toContain("client_secret");
      return Response.json({ access_token: "ghu_fresh", expires_in: 3600 });
    }
    if (url.pathname === "/github/token") return Response.json({ token: "ghs_scoped" });
    sent.push(new Headers(init?.headers).get("authorization")!);
    return Response.json([]);
  } });
  const service = new ConnectorService(new LocalFileStore(root), oauth);
  try {
    const signal = AbortSignal.timeout(5000);
    const agentId = randomUUID();
    const { id: connectionId } = await service.connect("github",
      { access: "ghu_old", refresh: "ghr_fixture", expiresAt: 1 }, true, signal, {});
    const base = { connectionId, agentId, repositories: ["team/demo"] };
    service.setGrant({ ...base, access: "read", githubIdentity: "bot" });
    const socket = { close: vi.fn(), onmessage: null, onerror: null, onopen: null, onclose: null };
    const open = vi.fn(() => socket);
    const dispatched = vi.fn(() => true);
    service.startGitHubStreams((id, data, digest) => dispatchGitHubEvent(service, dispatched, data, digest, id), open);
    service.addRule({ ...base, events: ["mention"], instruction: "Review", ignoreBots: true, firstTime: false });
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("wss://relay.example.test/github/stream?repository=team%2Fdemo", "ghu_fresh"));
    const deliver = (repo: string, body: string) => (socket.onmessage as unknown as (event: { data: string }) => void)({
      data: JSON.stringify({ digest: "a".repeat(64), data: { action: "created", sender: { login: "owner" },
        issue: { number: 12 }, repository: { full_name: repo }, comment: { body } } }),
    });
    deliver("team/other", "@entra-demo");
    deliver("team/demo", "mail@entra-demo");
    expect(dispatched).not.toHaveBeenCalled();
    deliver("team/demo", "@entra-demo review");
    expect(dispatched).toHaveBeenCalledTimes(1);
    await service.request(agentId, connectionId, "github", false, "team/demo", "/repos/team/demo/issues", undefined, signal, () => true);
    expect(sent).toEqual(["Bearer ghs_scoped"]);
    service.removeGrant(connectionId, agentId);
    expect(socket.close).toHaveBeenCalledOnce();
    deliver("team/demo", "@entra-demo review");
    expect(dispatched).toHaveBeenCalledTimes(1);
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});

it("reconnects after network loss and cancels a pending retry when a rule is removed", async () => {
  vi.useFakeTimers();
  const sockets: { close: () => void; onclose: (() => void) | null }[] = [];
  const streams = new GitHubStreams(config.githubRelayUrl, async () => "ghu_fixture", vi.fn(), () => {
    const socket = { onopen: null, onmessage: null, onclose: null, onerror: null, close: vi.fn() };
    sockets.push(socket);
    return socket;
  });
  try {
    streams.sync([{ connectionId: "fixture", repositories: ["team/demo"] }]);
    await vi.advanceTimersByTimeAsync(1);
    sockets[0].onclose!();
    await vi.advanceTimersByTimeAsync(3100);
    expect(sockets).toHaveLength(2);
    sockets[1].onclose!();
    streams.sync([]);
    await vi.advanceTimersByTimeAsync(130000);
    expect(sockets).toHaveLength(2);
  } finally { streams.sync([]); vi.useRealTimers(); }
});
