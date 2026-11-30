import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { DeviceSchema } from "@entra/contracts";
import {
  AgentService, containsPath, ConversationService, EventJournal, ExecutionCoordinator, InvalidPairingCodeError,
  isPairCode, maxPairingTtlSeconds, PairingService, RunArtifacts, ServiceError, TailscaleService,
} from "@entra/core";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { formatAuthority, loadLocalToken, LocalAuth, type AuthPrincipal } from "./local-auth.js";

export interface EntraServerOptions {
  dataDir?: string;
  webDir?: string;
  simulatedProviders?: boolean;
  logger?: boolean;
  authToken?: string;
  allowedHosts?: readonly string[];
  trustedWorkspaces?: readonly string[];
  worktrees?: boolean;
  port?: number;
  tailscale?: TailscaleService;
}

declare module "fastify" {
  interface FastifyInstance {
    readonly authToken: string;
  }
  interface FastifyRequest {
    authPrincipal: AuthPrincipal | null;
  }
}

const createAgentBody = z.object({
  name: z.string().trim().min(1),
  providerId: z.string().min(1),
  role: z.string().optional(),
  description: z.string().optional(),
  workspacePath: z.string().trim().min(1).optional(),
});
const createConversationBody = z.object({ agentId: z.string().min(1), title: z.string() });
const promptBody = z.object({ content: z.string().refine((content) => content.trim().length > 0, "Content is required") });
const resolveApprovalBody = z.object({
  approved: z.boolean(),
  parameters: z.record(z.unknown()).optional(),
  note: z.string().optional(),
});
const createPairingBody = z.object({
  tailnetEndpoint: z.string().trim().min(1).max(4096).optional(),
  tailscaleAuthKey: z.string().min(1).max(4096).optional(),
  ttlSeconds: z.number().int().min(1).max(maxPairingTtlSeconds).optional(),
});
const redeemPairingBody = DeviceSchema.pick({ platform: true }).extend({
  pairCode: z.string().refine(isPairCode),
  name: z.string().trim().min(1).max(256),
  tailnetNodeName: z.string().trim().min(1).max(253).nullish(),
});
const establishSessionBody = z.object({ token: z.string().min(1).max(4096) });
const identityQuery = z.object({ nonce: z.string().min(1).max(256) });

const reservedPath = /^\/(?:api|health|ws)(?:\/|$)/u;
const authenticatedPath = /^\/(?:api|ws)(?:\/|$)/u;
const redeemPairingPath = "/api/pairing/redeem";
const pairingIdentityPath = "/api/pairing/identity";
const authSessionPath = "/api/auth/session";
const pairingRateWindowMs = 60_000;
const deviceRevokedCloseCode = 4003;
const deviceCloseTimeoutMs = 250;

function requestPath(url: string): string {
  try {
    return decodeURI(url.split(/[?#]/u, 1)[0]);
  } catch {
    throw new ServiceError(400, "Invalid request path");
  }
}

function isWebPath(url: string): boolean {
  return !reservedPath.test(requestPath(url));
}

export function createEntraServer(options: EntraServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ? {
      serializers: { req: (request) => ({ method: request.method, url: request.url?.split("?", 1)[0] }) },
    } : false,
  });
  const files = new LocalFileStore(resolve(options.dataDir ?? process.env.ENTRA_DATA_DIR ?? ".entra-data"));
  const artifacts = new RunArtifacts(files);
  const tailscale = options.tailscale ?? new TailscaleService();
  const getPort = () => {
    const address = app.server.address();
    return address && typeof address === "object" ? address.port : options.port || 3192;
  };
  const refreshTailscale = async () => {
    const status = await tailscale.getStatus(getPort());
    auth.updateTailnetHosts(status.tailnetIp, status.magicDns);
    return status;
  };
  const pairingAttempts = createPairingLimiter(30, 300, "Too many pairing attempts");
  const pairingFailures = createPairingLimiter(10, 100, "Too many invalid pairing codes");
  const deviceSockets = new Map<string, Set<websocket.WebSocket>>();
  let database: EntraDatabase | undefined;
  let execution: ExecutionCoordinator | undefined;
  let journal: EventJournal;
  let agents: AgentService;
  let conversations: ConversationService;
  let pairing: PairingService;
  let auth: LocalAuth;
  app.decorate("authToken", { getter: () => auth?.token ?? "" });
  app.decorateRequest("authPrincipal", null);

  app.addHook("onReady", async () => {
    files.acquireDaemonLock();
    try {
      const token = options.authToken ?? process.env.ENTRA_LOCAL_TOKEN ?? loadLocalToken(files.dataDir);
      const allowedHosts = options.allowedHosts ?? (process.env.ENTRA_ALLOWED_HOSTS ?? "")
        .split(",").map((host) => host.trim()).filter(Boolean);
      database = new EntraDatabase(join(files.dataDir, "entra.sqlite"));
      pairing = new PairingService(database, files.dataDir);
      auth = new LocalAuth(token, allowedHosts, (deviceToken) => pairing.verifyDeviceToken(deviceToken)?.id);
      database.reconcileInterruptedRuns("Daemon restarted while run was active");
      journal = new EventJournal(database);
      agents = new AgentService(database, files, {
        simulatedProviders: options.simulatedProviders, trustedWorkspaces: options.trustedWorkspaces,
      });
      execution = new ExecutionCoordinator(database, agents, journal, { worktrees: options.worktrees });
      conversations = new ConversationService(database, agents, execution);
      await Promise.all([agents.initialize(), refreshTailscale()]);
    } catch (error) {
      try {
        database?.close();
        database = undefined;
      } finally {
        files.releaseDaemonLock();
      }
      throw error;
    }
  });
  app.addHook("onClose", async () => {
    try {
      await Promise.all([execution?.shutdown(), tailscale.close()]);
    } finally {
      try {
        database?.close();
      } finally {
        files.releaseDaemonLock();
      }
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    auth.guard(request, getPort());
    if (!request.url.startsWith("/") && request.url !== "*") throw new ServiceError(400, "Invalid request path");
    const path = requestPath(request.url);
    const route = request.routeOptions.url ?? "";
    if (route === redeemPairingPath && request.method === "POST") {
      reply.header("Cache-Control", "no-store");
      pairingAttempts.check(request.ip, reply);
      pairingAttempts.record(request.ip);
      return;
    }
    if ((route === authSessionPath && request.method === "POST")
      || (route === pairingIdentityPath && request.method === "GET")) return;
    if (authenticatedPath.test(path) || authenticatedPath.test(route)
      || (path === "/health" && request.method !== "GET")) {
      const token = route === "/ws" ? (request.query as { token?: unknown }).token : undefined;
      const principal = auth.authenticate(request, token);
      if (!principal) throw new ServiceError(401, "Local access or device token required");
      request.authPrincipal = principal;
    }
  });

  app.register(websocket);
  app.register(cors, { origin: true, credentials: true });
  const webDir = options.webDir ?? process.env.ENTRA_WEB_DIR;
  if (webDir) {
    const root = resolve(webDir);
    const canServe = (path: string) => {
      try {
        const webRoot = realpathSync.native(root);
        let target = realpathSync.native(join(webRoot, path));
        if (statSync(target).isDirectory()) target = realpathSync.native(join(target, "index.html"));
        return containsPath(webRoot, target) && !containsPath(files.dataDir, target);
      } catch {
        return false;
      }
    };
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.method === "GET" && requestPath(request.url) === "/" && reply.statusCode < 400) {
        const cookie = await auth.bootstrapSession(request, () => tailscale.canBootstrapLocalSession(getPort()));
        if (cookie) reply.header("Set-Cookie", cookie).header("Cache-Control", "no-store");
      }
      return payload;
    });
    app.register(serveStatic, { root, allowedPath: (path, _root, request) => isWebPath(request.url) && canServe(path) });
    app.setNotFoundHandler((request, reply) => {
      const isPage = (request.method === "GET" || request.method === "HEAD")
        && isWebPath(request.url);
      if (isPage && canServe("index.html")) return reply.sendFile("index.html");
      return reply.code(404).send({ message: `Route ${request.method} ${requestPath(request.url)} not found` });
    });
  }

  app.register(async (routes) => {
    routes.get("/health", () => ({ ok: true, status: "ok", version: "1.0.0" }));
    routes.post(authSessionPath, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { token } = parseBody(establishSessionBody, request.body);
      return reply.header("Set-Cookie", auth.establishSession(request, token)).code(204).send();
    });
    routes.get(pairingIdentityPath, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { nonce } = parseBody(identityQuery, request.query);
      return pairing.signChallenge(nonce);
    });
    routes.post("/api/pairing/sessions", async (request, reply) => {
      requireAdmin(request);
      const input = parseBody(createPairingBody, request.body === undefined ? {} : request.body);
      let { tailnetEndpoint } = input;
      if (tailnetEndpoint === undefined) {
        const { tailnetIp, magicDns, port, serveTcpActive } = await refreshTailscale();
        if (serveTcpActive !== true) {
          throw new ServiceError(409, "Tailscale TCP Serve must be active or a tailnetEndpoint must be provided");
        }
        const host = tailnetIp ?? magicDns;
        if (!host) throw new ServiceError(503, "Tailscale endpoint unavailable. Provide a tailnetEndpoint to pair.");
        tailnetEndpoint = formatAuthority(host, port);
      }
      return reply.header("Cache-Control", "no-store").code(201).send(pairing.createSession({ ...input, tailnetEndpoint }));
    });
    routes.post(redeemPairingPath, { bodyLimit: 4096 }, (request, reply) => {
      pairingFailures.check(request.ip, reply);
      const parsed = redeemPairingBody.safeParse(request.body);
      if (!parsed.success) {
        if (parsed.error.issues.some(({ path }) => path[0] === "pairCode")) {
          pairingFailures.record(request.ip);
          throw new InvalidPairingCodeError();
        }
        throw invalidBody(parsed.error);
      }
      try {
        return pairing.redeemSession(parsed.data);
      } catch (error) {
        if (error instanceof InvalidPairingCodeError) pairingFailures.record(request.ip);
        throw error;
      }
    });
    routes.get("/api/devices", () => ({ devices: pairing.listDevices() }));
    routes.delete<{ Params: { id: string } }>("/api/devices/:id", async (request) => {
      requireAdmin(request);
      const device = pairing.revokeDevice(request.params.id);
      const sockets = deviceSockets.get(device.id);
      if (sockets) await Promise.all([...sockets].map(disconnectRevokedDevice));
      return { device };
    });
    routes.get("/api/network/tailscale", refreshTailscale);
    routes.post("/api/network/tailscale/serve", async (request, reply) => {
      requireAdmin(request);
      const result = await tailscale.enableTcpServe(getPort());
      if (result.active) await refreshTailscale();
      return reply.code(result.active ? 200 : 502).send(result);
    });

    routes.get("/api/providers", () => ({ providers: agents.listProviders() }));
    routes.get("/api/agents", () => ({ agents: agents.listAgents() }));
    routes.post("/api/agents", (request, reply) =>
      reply.code(201).send({ agent: agents.createAgent(parseBody(createAgentBody, request.body)) }));

    routes.get("/api/conversations", () => ({ conversations: conversations.listConversations() }));
    routes.post("/api/conversations", (request, reply) => {
      const { agentId, title } = parseBody(createConversationBody, request.body);
      return reply.code(201).send({ conversation: conversations.createConversation(agentId, title) });
    });
    routes.get<{ Params: { id: string } }>("/api/conversations/:id/messages", ({ params }) =>
      ({ messages: conversations.listMessages(params.id) }));
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/prompt", (request, reply) => {
      const { content } = parseBody(promptBody, request.body);
      return reply.code(202).send(conversations.startPromptRun(request.params.id, content));
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/cancel", async ({ params }) =>
      ({ cancelled: await conversations.cancelRun(params.id) }));
    routes.get<{ Params: { id: string } }>("/api/runs/:id/trace", ({ params }) =>
      conversations.getRunTrace(params.id));
    routes.get<{ Params: { id: string } }>("/api/artifacts/:id", ({ params }, reply) => {
      const { artifact, content } = artifacts.read(params.id);
      return reply.type(artifact.mimeType).header("Content-Disposition", "attachment")
        .header("X-Content-Type-Options", "nosniff").header("Cache-Control", "no-store").send(content);
    });
    routes.post<{ Params: { id: string } }>("/api/approvals/:id/resolve", async (request) =>
      ({ approval: await conversations.resolveApproval(request.params.id, parseBody(resolveApprovalBody, request.body)) }));

    routes.get<{ Querystring: { lastSeq?: number; token?: string } }>("/ws", {
      websocket: true,
      schema: {
        querystring: {
          type: "object",
          properties: {
            lastSeq: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            token: { type: "string", maxLength: 4096 },
          },
        },
      },
    }, (socket, request) => {
      const principal = request.authPrincipal;
      let sockets: Set<websocket.WebSocket> | undefined;
      if (principal?.kind === "device") {
        // A DELETE can run between authentication and the WebSocket handshake.
        if (!pairing.isDeviceActive(principal.deviceId)) return disconnectRevokedDevice(socket);
        sockets = deviceSockets.get(principal.deviceId) ?? new Set();
        sockets.add(socket);
        deviceSockets.set(principal.deviceId, sockets);
      }
      let cursor = request.query.lastSeq ?? 0;
      let streaming = false;
      const send = (frame: object) => new Promise<void>((resolve, reject) => {
        socket.send(JSON.stringify(frame), (error?: Error) => error ? reject(error) : resolve());
      });
      const pump = async () => {
        if (streaming || socket.readyState !== socket.OPEN) return;
        streaming = true;
        try {
          const maxSeq = journal.maxSeq();
          if (cursor > maxSeq) {
            cursor = 0;
            await send({ type: "sync_required", reason: "cursor_ahead", lastSeq: cursor, maxSeq });
          }
          while (socket.readyState === socket.OPEN) {
            const events = journal.listEventsSince(cursor, { limit: 100 });
            if (!events.length) break;
            for (const event of events) {
              if (socket.readyState !== socket.OPEN) return;
              await send({ event });
              cursor = event.seq;
            }
            await yieldTurn();
          }
        } catch (error) {
          if (socket.readyState === socket.OPEN) {
            request.log.warn({ err: error }, "WebSocket stream failed");
            socket.terminate();
          }
        } finally {
          streaming = false;
        }
      };
      // Live writes wake the same cursor-driven pump as replay, including writes during a send.
      const unsubscribe = journal.subscribe(() => void pump());
      socket.once("close", () => {
        unsubscribe();
        if (principal?.kind === "device" && sockets) {
          sockets.delete(socket);
          if (sockets.size === 0) deviceSockets.delete(principal.deviceId);
        }
      });
      socket.once("error", unsubscribe);
      void pump();
    });
  });

  return app;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidBody(parsed.error);
  return parsed.data;
}

function invalidBody(error: z.ZodError): ServiceError {
  const message = error.issues.map((issue) => [...issue.path, issue.message].join(" ")).join(", ");
  return new ServiceError(400, message);
}

function requireAdmin(request: FastifyRequest): void {
  if (request.authPrincipal?.kind !== "admin") throw new ServiceError(403, "Admin credentials required");
}

function createPairingLimiter(perIp: number, global: number, message: string) {
  const counts = new Map<string, number>();
  let ends = 0;
  let total = 0;
  return {
    check(ip: string, reply: FastifyReply) {
      const now = Date.now();
      if (now >= ends) {
        counts.clear();
        total = 0;
        ends = now + pairingRateWindowMs;
      }
      if ((counts.get(ip) ?? 0) >= perIp || total >= global) {
        reply.header("Retry-After", Math.ceil((ends - now) / 1000));
        throw new ServiceError(429, message);
      }
    },
    record(ip: string) {
      counts.set(ip, (counts.get(ip) ?? 0) + 1);
      total++;
    },
  };
}

function disconnectRevokedDevice(socket: websocket.WebSocket): Promise<void> {
  if (socket.readyState === socket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      socket.terminate();
      resolve();
    }, deviceCloseTimeoutMs);
    socket.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.close(deviceRevokedCloseCode, "Device revoked");
  });
}
