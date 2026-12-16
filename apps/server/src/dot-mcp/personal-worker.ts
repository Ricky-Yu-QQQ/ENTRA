import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "undici";
import { z } from "zod";
import { ServiceError } from "@entra/core";
import { terminalDelivery } from "../bot-receipts.js";
import type { DotBridge } from "./bridge.js";
import { workerSource } from "./worker-source.js";

export const deployment = z
  .object({
    account: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{32}$/i),
    token: z
      .string()
      .trim()
      .min(20)
      .max(4096)
      .regex(/^[!-~]+$/),
  })
  .strict();
export const mesh = z
  .object({
    workspace: z.string().regex(/^[a-f0-9]{64}$/),
    agentId: z.string().uuid(),
    authKey: z.string().regex(/^[\w-]{43}$/),
    stamp: z.string().regex(/^\d{16}-[a-f0-9]{64}$/),
  })
  .strict();
export const config = z.object({
  mesh: mesh.optional(),
  issuer: z.string().regex(/^https:\/\/entra-dot-[a-f0-9]{16}\.[a-z0-9-]{1,63}\.workers\.dev$/),
  key: z.string().regex(/^[\w-]{43}$/),
  enabled: z.boolean(),
});
export type PersonalWorker = z.infer<typeof config>;

export function loadWorker(dir: string) {
  const file = join(dir, "dot-mcp", "worker.json");
  return existsSync(file) ? config.parse(JSON.parse(readFileSync(file, "utf8"))) : undefined;
}

export function saveWorker(dir: string, value: PersonalWorker) {
  const folder = join(dir, "dot-mcp");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, "worker.json");
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(config.parse(value)), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

export async function deployWorker(input: z.infer<typeof deployment>, send = fetch): Promise<PersonalWorker> {
  const { account, token } = deployment.parse(input);
  const name = "entra-dot-" + randomBytes(8).toString("hex");
  const key = randomBytes(32).toString("base64url");
  const url = "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers";
  const api = async (path: string, method: string, body?: FormData | string) => {
    const response = await send(url + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(18000),
      headers: { authorization: "Bearer " + token, ...(typeof body === "string" && { "content-type": "application/json" }) },
      body,
    });
    const data = (await response.json()) as { success: boolean; result?: { subdomain?: string }; errors?: { code: number }[] };
    if (!response.ok || !data.success)
      throw new ServiceError(
        502,
        "Cloudflare " + method + " " + path + " (" + response.status + ", " + Number(data.errors?.[0]?.code ?? 0) + ")",
      );
    return data.result;
  };
  const domain = (await api("/subdomain", "GET"))?.subdomain;
  if (!domain || !/^[a-z0-9-]{1,63}$/.test(domain)) throw new ServiceError(409, "请先在 Cloudflare 设置 workers.dev 子域名");
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({
      main_module: "worker.mjs",
      compatibility_date: "2025-11-01",
      bindings: [
        { type: "durable_object_namespace", name: "LINK", class_name: "PersonalLink" },
        { type: "secret_text", name: "LINK_KEY", text: key },
      ],
      migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["PersonalLink"] }] },
      observability: { enabled: false },
    }),
  );
  form.set("worker.mjs", new Blob([workerSource], { type: "application/javascript+module" }), "worker.mjs");
  const script = "/scripts/" + name;
  await api(script, "PUT", form);
  try {
    await api(script + "/subdomain", "POST", JSON.stringify({ enabled: true, previews_enabled: false }));
  } catch {
    throw new ServiceError(502, "Worker " + name + " 已创建但入口启用失败，请在 Cloudflare 清理后重试");
  }
  return { issuer: "https://" + name + "." + domain + ".workers.dev", key, enabled: true };
}

const duration = z.number().finite().nonnegative().max(3600000);
const deliveryTiming = z.object({
  dispatchMs: duration,
  registrationMs: duration.optional(),
  registrationHostMs: duration.optional(),
  cutoffMs: duration.optional(),
  pendingMs: duration.optional(),
  finalMs: duration.optional(),
  deliveryHostMs: duration.optional(),
});
const frame = z
  .object({
    id: z.string().uuid(),
    method: z.enum(["POST", "GET"]),
    path: z
      .string()
      .max(8300)
      .regex(
        /^\/(?:mcp|authorize|token|register|\.well-known\/(?:oauth-authorization-server|oauth-protected-resource(?:\/mcp)?))(?:\?[^#\r\n]*)?$/,
      ),
    headers: z.record(z.enum(["authorization", "content-type", "origin", "accept", "mcp-protocol-version"]), z.string().max(8192)),
    body: z.string().max(65536),
    deadline: z.number().int().positive().optional(),
  })
  .strict();

export async function forward(bridge: DotBridge, message: string) {
  const started = performance.now();
  const { id, method, path, headers, body, deadline } = frame.parse(JSON.parse(message));
  if (deadline && Date.now() >= deadline) return JSON.stringify({ id, status: 504, body: "" });
  // Dispatch into the MCP-only Fastify instance. Never proxy arbitrary local HTTP requests.
  const response = await bridge.mcp.inject({ method, url: path, headers, payload: body || undefined });
  const outgoing = Object.fromEntries(
    ["location", "content-type", "www-authenticate", "content-security-policy", "referrer-policy", "allow"]
      .filter((key) => response.headers[key])
      .map((key) => [key, response.headers[key]]),
  );
  return JSON.stringify({
    id,
    ...(deadline && { deliveryHostMs: Math.round(performance.now() - started) }),
    status: response.statusCode,
    headers: outgoing,
    body: response.body,
  });
}

export function linkWorker(bridge: DotBridge, worker: PersonalWorker, node = "") {
  const secret = worker.mesh && Buffer.from(worker.mesh.authKey, "base64url");
  let ready = !secret;
  let version = 0;
  let queued = false;
  function publish() {
    if (!secret || !ready || live?.readyState !== 1) return;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", secret, iv);
    const data = Buffer.concat([cipher.update(bridge.connection(), "utf8"), cipher.final()]);
    const box = Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
    live.send(JSON.stringify({ box, version: version++ }));
  }
  function changed() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      if (!queued) return;
      queued = false;
      publish();
    });
  }
  if (secret) bridge.onConnectionChange = changed;
  let live: WebSocket | undefined;
  if (secret)
    bridge.onBotRoute = (messageId, botId) => {
      if (ready && live?.readyState === 1) live.send(JSON.stringify({ messageId, botId }));
    };
  let timer: NodeJS.Timeout;
  let failures = 0;
  let stopped = false;
  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(worker.issuer.replace(/^https:/, "wss:") + "/_entra/connect", {
      headers: {
        Authorization: "Bearer " + worker.key,
        "x-entra-reserve": "1",
        "x-entra-node": node,
        "x-entra-epoch": worker.mesh?.stamp ?? "",
      },
    });
    live = ws;
    const end = () => {
      if (ws !== live) return;
      live = undefined;
      ready = !secret;
      clearTimeout(timer);
      ws.close();
      if (!stopped) timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** failures++) + Math.random() * 500).unref();
    };
    const heartbeat = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (ws.readyState !== 1) return end();
        ws.send("ping");
        timer = setTimeout(end, 15000).unref();
      }, 45000).unref();
    };
    timer = setTimeout(end, 20000).unref();
    ws.onopen = () => {
      failures = 0;
      heartbeat();
    };
    ws.onmessage = ({ data }) => {
      if (live !== ws || typeof data !== "string" || data.length > 450000) return;
      if (data === "pong") return heartbeat();
      if (secret) {
        try {
          const packet = JSON.parse(data);
          if (packet.state) {
            const state = z
              .object({ version: z.number().int().nonnegative(), box: z.string().max(32768).nullable() })
              .parse(packet.state);
            version = state.version;
            if (state.box) {
              const bytes = Buffer.from(state.box, "base64url");
              const cipher = createDecipheriv("aes-256-gcm", secret, bytes.subarray(0, 12));
              cipher.setAuthTag(bytes.subarray(12, 28));
              bridge.restoreConnection(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
            } else bridge.restoreConnection(JSON.stringify({ session: null, sub: null }));
            const initial = !ready;
            ready = true;
            if (initial) bridge.resumeDeliveries();
            return;
          }
          if (!ready) return end();
          if (packet.registerDelivery) {
            const input = z
              .object({
                id: z.string().uuid(),
                authorization: z.string().max(8192),
                requestId: z.string().uuid(),
                botId: z.string(),
                deadline: z.number().int().positive(),
              })
              .parse(packet);
            try {
              const start = performance.now();
              const receipt = bridge.registerDelivery(
                input.id,
                input.authorization,
                input.requestId,
                input.botId,
                input.deadline,
                packet.provisional === true,
              );
              ws.send(JSON.stringify({ id: input.id, receipt, registrationHostMs: Math.round(performance.now() - start) }));
            } catch {
              ws.send(JSON.stringify({ id: input.id, receipt: null }));
            }
            return;
          }
          if (typeof packet.expose === "boolean" || packet.settle) {
            const id = z.string().uuid().parse(packet.id);
            if (typeof packet.expose === "boolean") bridge.receipts.confirmReservation(id, packet.expose);
            const timing = deliveryTiming.safeParse(packet.timing);
            if (timing.success) console.info("dot.delivery.timing", id.slice(0, 8), JSON.stringify(timing.data));
            if (!packet.settle) return;
            bridge.receipts.finish(z.string().uuid().parse(packet.id), terminalDelivery.parse(packet.settle));
            return;
          }
          if (packet.probe) {
            const probe = z.object({ id: z.string().uuid(), probe: z.string().uuid() }).parse(packet);
            const backup = !packet.receiptProbe && bridge.isReplica(probe.probe);
            const respond = () => {
              if (live === ws && ws.readyState === 1)
                ws.send(
                  JSON.stringify({
                    id: probe.id,
                    owns: packet.receiptProbe ? bridge.receipts.has(probe.probe) : bridge.ownsMessage(probe.probe),
                    backup,
                  }),
                );
            };
            // Give an online origin priority even with older first-response Workers.
            if (backup && !packet.replicas) setTimeout(respond, 150).unref();
            else respond();
            return;
          }
        } catch {
          return end();
        }
      }
      void forward(bridge, data)
        .then((result) => {
          if (ws === live && ws.readyState === 1) ws.send(result);
        })
        .catch(end);
    };
    ws.onerror = end;
    ws.onclose = end;
  };
  connect();
  return {
    online: () => ready && live?.readyState === 1,
    stop() {
      if (queued) publish();
      queued = false;
      bridge.onConnectionChange = undefined;
      bridge.onBotRoute = undefined;
      stopped = true;
      clearTimeout(timer);
      const ws = live;
      live = undefined;
      ws?.close();
    },
  };
}
