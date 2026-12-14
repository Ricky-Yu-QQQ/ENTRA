import { createHash, createHmac, sign, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { GitHubEventPayloadSchema } from "@entra/contracts";
import type { EdgeRelayEnv } from "./index.js";

export interface GitHubEnv {
  GITHUB_OWNER_ID?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
}

type Socket = {
  send(data: string): void;
  close(code: number): void;
  serializeAttachment(value: number): void;
  deserializeAttachment(): number;
};
declare const WebSocketPair: new () => { 0: Socket; 1: Socket };
interface SocketState {
  getWebSockets(): Socket[];
  acceptWebSocket(socket: Socket): void;
}
const reply = (status: number, data: unknown = null) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const topic = (installation: number, repository: number) => "github:" + installation + ":" + repository;
const channelPrefix = "https://internal.invalid/github/";
const maxSize = 2 * 1024 * 1024;
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;

async function body(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) throw Error();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) { await reader.cancel(); throw Error(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// Only the outer Worker can address this binding. No OAuth credentials or
// webhook secrets enter the Durable Object, and events are not persisted.
export async function channel(request: Request, ctx: SocketState) {
  const now = Date.now();
  if (request.url === channelPrefix + "subscribe") {
    const pair = new WebSocketPair();
    ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(now + 10 * 60_000);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }
  const message = await request.text();
  for (const socket of ctx.getWebSockets()) {
    try {
      if (socket.deserializeAttachment() > now) socket.send(message);
      else socket.close(1000);
    } catch { /* Disconnected while broadcasting. */ }
  }
  return new Response(null, { status: 204 });
}

function appJwt(client: string, pem: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iss: client, iat: now - 60, exp: now + 480 });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), pem).toString("base64url");
}

const events = new Set(["issues", "issue_comment", "pull_request", "pull_request_review", "check_suite"]);
export async function github(request: Request, env: GitHubEnv & EdgeRelayEnv, api = globalThis.fetch) {
  const { GITHUB_CLIENT_ID: client, GITHUB_CLIENT_SECRET: secret, GITHUB_PRIVATE_KEY: key,
    GITHUB_WEBHOOK_SECRET: hook, RELAY_STORE: store } = env;
  const url = new URL(request.url);
  const owner = Number(env.GITHUB_OWNER_ID);
  if (!validId(owner) || !store || !client || !secret || !key || !hook) return reply(503);
  const connect = (install: number, repo: number) => store.get(store.idFromName(topic(install, repo)));
  if (url.pathname === "/github/events" && request.method === "POST") {
    const signature = request.headers.get("x-hub-signature-256") ?? "";
    if (!/^sha256=[0-9a-f]{64}$/u.test(signature)) return reply(401);
    const raw = await body(request, maxSize).catch(() => null);
    if (!raw) return reply(413);
    const digest = createHmac("sha256", hook).update(raw).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), "hex"))) return reply(401);
    if (!events.has(request.headers.get("x-github-event") ?? "")) return new Response(null, { status: 204 });
    const data = JSON.parse(raw.toString("utf8"));
    if (!validId(data.installation?.id) || !validId(data.repository?.id)) return reply(400);
    if (data.repository.owner?.id !== owner) return new Response(null, { status: 204 });
    const payload = GitHubEventPayloadSchema.safeParse(data);
    if (!payload.success) return new Response(null, { status: 204 });
    return connect(data.installation.id, data.repository.id).fetch(new Request(channelPrefix + "deliver", {
      method: "POST", body: JSON.stringify({ digest: createHash("sha256").update(raw).digest("hex"), data: payload.data }),
    }));
  }
  // Workers supports manual redirects. Keep credentials on the original GitHub host
  // and treat any redirect as a failed request.
  const send = (endpoint: string, authorization: string, payload?: object) => api("https://api.github.com" + endpoint, {
    method: payload ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: { Authorization: authorization, "User-Agent": "ENTRA", "Content-Type": "application/json", Accept: "application/vnd.github+json" },
    body: payload && JSON.stringify(payload),
  });
  const checkOwner = async (token: string) => {
    const checked = await send("/applications/" + client + "/token",
      "Basic " + Buffer.from(client + ":" + secret).toString("base64"), { access_token: token });
    if (!checked.ok) return false;
    const identity = await checked.json() as { user?: { id: number } };
    return identity.user?.id === owner;
  };
  if (url.pathname === "/github/refresh" && request.method === "POST") {
    const params = new URLSearchParams((await body(request, 32_768)).toString("utf8"));
    const refresh = params.get("refresh_token");
    if (params.get("client_id") !== client || !refresh) return reply(400);
    const response = await api("https://github.com/login/oauth/access_token", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000), headers: { Accept: "application/json" },
      body: new URLSearchParams({ client_id: client, client_secret: secret, grant_type: "refresh_token", refresh_token: refresh }),
    });
    const { access_token, refresh_token, expires_in, error } = await response.json() as Record<string, unknown>;
    if (error || typeof access_token !== "string") {
      return reply(response.status >= 500 ? 502 : 400, { error: error === "bad_refresh_token" ? "invalid_grant" : "unavailable" });
    }
    if (!await checkOwner(access_token)) return reply(403, { error: "invalid_grant" });
    return reply(200, { access_token, refresh_token, expires_in });
  }
  const stream = url.pathname === "/github/stream" && request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (!stream && !(url.pathname === "/github/token" && request.method === "POST")) return reply(404);
  const repo = url.searchParams.get("repository") ?? "";
  if (repo.length > 200 || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/u.test(repo) || /^\.{1,2}$/u.test(repo.split("/")[1])) return reply(400);
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer ghu_[a-zA-Z0-9_]+$/u.test(authorization)) return reply(401);
  if (!await checkOwner(authorization.slice(7))) return reply(401);
  const path = "/repos/" + repo;
  const user = await send(path, authorization);
  if (!user.ok) return reply(403);
  const info = await user.json() as { id: number; owner: { id: number }; full_name: string; permissions?: { pull: boolean; push: boolean } };
  const write = !stream && url.searchParams.get("write") === "1";
  if (!validId(info.id) || info.owner?.id !== owner || info.full_name.toLowerCase() !== repo || !info.permissions?.pull || (write && !info.permissions.push)) return reply(403);
  const jwt = "Bearer " + appJwt(client, key);
  const lookup = await send(path + "/installation", jwt);
  if (!lookup.ok) return reply(403);
  const install = await lookup.json() as { id: number; permissions: Record<string, string>; suspended_at?: string };
  if (!validId(install.id) || install.suspended_at) return reply(403);
  if (stream) return connect(install.id, info.id).fetch(new Request(channelPrefix + "subscribe", { headers: { Upgrade: "websocket" } }));
  const permissions: Record<string, string> = {};
  for (const name of ["contents", "issues", "pull_requests", "checks", "statuses", "actions"]) {
    const level = install.permissions[name];
    if (level === "read" || level === "write") permissions[name] =
      write && ["contents", "issues", "pull_requests"].includes(name) ? level : "read";
  }
  if (!Object.keys(permissions).length) return reply(403);
  const issued = await send("/app/installations/" + install.id + "/access_tokens", jwt,
    { repository_ids: [info.id], permissions });
  if (!issued.ok) return reply(403);
  const { token } = await issued.json() as { token: string };
  return reply(200, { token });
}

export class GitHubChannel {
  constructor(private readonly ctx: SocketState) {}
  webSocketMessage(socket: Socket) { socket.close(1008); }
  webSocketClose(socket: Socket) { socket.close(1000); }
  webSocketError(socket: Socket) { socket.close(1011); }
  fetch(request: Request) { return channel(request, this.ctx); }
}

export default {
  fetch(request: Request, env: GitHubEnv & EdgeRelayEnv) {
    return github(request, env).catch(() => new Response(null, { status: 502 }));
  },
};
