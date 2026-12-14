import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { channel, github } from "../src/github.js";
import { manifest, registration } from "../register-github.mjs";

const base = "https://relay.example.test/github/";
const headers = { authorization: "Bearer ghu_fixture" };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
function fixture() {
  const pushed: Request[] = [];
  const routes: string[] = [];
  const env = {
    GITHUB_OWNER_ID: "27", GITHUB_CLIENT_ID: "fixture", GITHUB_CLIENT_SECRET: "only-on-worker",
    GITHUB_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: "fixture-hook", RELAY_STORE: {
      idFromName(name: string) { routes.push(name); return name; },
      get: () => ({ fetch: async (request: Request) => { pushed.push(request); return new Response(null, { status: 204 }); } }),
    },
  };
  return { env, routes, pushed };
}

it("authenticates subscriptions and issues only a single-repository token after checking user permissions", async () => {
  const { env, routes, pushed } = fixture();
  const issued: unknown[] = [];
  let push = false;
  const api: typeof fetch = async (input, init) => {
    expect(init?.redirect).toBe("manual");
    switch (new URL(String(input)).pathname) {
      case "/applications/fixture/token": return Response.json({ user: { id: 27 } });
      case "/repos/team/demo": return Response.json({ full_name: "Team/Demo", owner: { id: 27 }, id: 14, permissions: { pull: true, push } });
      case "/repos/team/demo/installation": return Response.json({ id: 8, permissions: { contents: "write", administration: "write" } });
      case "/app/installations/8/access_tokens":
        issued.push(JSON.parse(String(init?.body)));
        return Response.json({ token: "scoped" });
      default: throw Error();
    }
  };
  const token = (write: number) => new Request(base + "token?repository=team/demo&write=" + write, { method: "POST", headers });
  expect((await github(token(1), env, api)).status).toBe(403);
  expect(issued).toHaveLength(0);
  expect((await github(token(0), env, async () => new Response(null, { status: 404 }))).status).toBe(401);
  expect((await github(token(0), env, async () => Response.json({ user: { id: 28 } }))).status).toBe(401);
  expect(await (await github(token(0), env, api)).json()).toEqual({ token: "scoped" });
  push = true;
  await github(token(1), env, api);
  expect(issued).toEqual(["read", "write"].map(contents => ({ repository_ids: [14], permissions: { contents } })));
  await github(new Request(base + "stream?repository=team/demo", { headers: { ...headers, Upgrade: "websocket" } }), env, api);
  expect(routes).toEqual(["github:8:14"]);
  expect(pushed[0].headers.has("authorization")).toBe(false);
});

it("delivers signed events only to the matching installation and excludes expired sockets", async () => {
  const { env, pushed, routes } = fixture();
  const body = JSON.stringify({ installation: { id: 8 }, repository: { id: 14, owner: { id: 27 }, full_name: "team/demo" }, action: "opened", sender: { login: "user", email: "never-forward" } });
  const deliver = (secret: string) => github(new Request(base + "events", { method: "POST", body,
    headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"), "x-github-event": "issues" } }), env);
  expect((await deliver("wrong")).status).toBe(401);
  expect(routes).toHaveLength(0);
  env.GITHUB_OWNER_ID = "99";
  expect((await deliver(env.GITHUB_WEBHOOK_SECRET)).status).toBe(204);
  expect(routes).toHaveLength(0);
  env.GITHUB_OWNER_ID = "27";
  expect((await deliver(env.GITHUB_WEBHOOK_SECRET)).status).toBe(204);
  expect(routes).toEqual(["github:8:14"]);
  const socket = (expires: number) => ({ deserializeAttachment: () => expires, serializeAttachment: vi.fn(), send: vi.fn(), close: vi.fn() });
  const live = socket(Date.now() + 60000), expired = socket(0);
  await channel(pushed[0], { getWebSockets: () => [live, expired], acceptWebSocket: vi.fn() });
  expect(JSON.parse(live.send.mock.calls[0][0]).data).toEqual({
    repository: { full_name: "team/demo" }, sender: { login: "user" }, action: "opened",
  });
  expect(expired.send).not.toHaveBeenCalled();
  expect(expired.close).toHaveBeenCalled();
});

it("exchanges refresh tokens without returning secrets", async () => {
  const { env } = fixture();
  const response = await github(new Request(base + "refresh", { method: "POST", body: "client_id=fixture&refresh_token=refresh" }),
    env, async (url, init) => {
      if (String(url).includes("/applications/")) return Response.json({ user: { id: 27 } });
      expect(init?.redirect).toBe("manual");
      expect((init?.body as URLSearchParams).get("client_secret")).toBe(env.GITHUB_CLIENT_SECRET);
      return Response.json({ access_token: "new", client_secret: "never-return" });
    });
  expect(await response.json()).toEqual({ access_token: "new" });
});

it("checks registration state and stores only public values in the release file", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-register-"));
  const relay = "https://entra-github.personal.workers.dev";
  expect(manifest("http://127.0.0.1:1234", relay, "alice")).toMatchObject({
    public: false, hook_attributes: { url: relay + "/github/events" }, url: "https://github.com/alice",
  });
  expect(() => manifest("http://127.0.0.1", "https://other.invalid", "alice")).toThrow();
  const { server, url } = await registration(root, relay, "alice", async () => Response.json({ owner: { login: "alice", id: 27 }, client_id: "fixture", client_secret: "private",
    pem: "private", webhook_secret: "private", slug: "app" }));
  try {
    const page = await (await fetch(url)).text();
    const state = page.match(/new\?state=([a-f0-9]+)/)?.[1];
    const callback = new URL("/complete?code=test&state=", url);
    expect((await fetch(callback + "wrong")).status).toBe(403);
    const response = await fetch(callback + state);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("private");
    const dir = join(root, (await readdir(root))[0]);
    expect((await stat(join(dir, "worker.json"))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(dir, "worker.json"), "utf8")).GITHUB_OWNER_ID).toBe("27");
    expect(JSON.parse(await readFile(join(dir, "client.json"), "utf8"))).toEqual({
      ENTRA_GITHUB_CLIENT_ID: "fixture", ENTRA_GITHUB_APP_SLUG: "app", ENTRA_GITHUB_RELAY_URL: relay,
    });
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});
