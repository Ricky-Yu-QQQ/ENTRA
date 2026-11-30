import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  AgentService, containsPath, ConversationService, EventJournal, ExecutionCoordinator, RunArtifacts, ServiceError,
} from "@entra/core";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { loadLocalToken, LocalAuth } from "./local-auth.js";

export interface EntraServerOptions {
  dataDir?: string;
  webDir?: string;
  simulatedProviders?: boolean;
  logger?: boolean;
  authToken?: string;
  allowedHosts?: readonly string[];
  trustedWorkspaces?: readonly string[];
  worktrees?: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    readonly authToken: string;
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

const reservedPath = /^\/(?:api|health|ws)(?:\/|$)/u;
const authenticatedPath = /^\/(?:api|ws)(?:\/|$)/u;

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
  let database: EntraDatabase | undefined;
  let execution: ExecutionCoordinator | undefined;
  let journal: EventJournal;
  let agents: AgentService;
  let conversations: ConversationService;
  let auth: LocalAuth;
  app.decorate("authToken", { getter: () => auth?.token ?? "" });

  app.addHook("onReady", async () => {
    files.acquireDaemonLock();
    try {
      const token = options.authToken ?? process.env.ENTRA_LOCAL_TOKEN ?? loadLocalToken(files.dataDir);
      const allowedHosts = options.allowedHosts ?? (process.env.ENTRA_ALLOWED_HOSTS ?? "")
        .split(",").map((host) => host.trim()).filter(Boolean);
      auth = new LocalAuth(token, allowedHosts);
      database = new EntraDatabase(join(files.dataDir, "entra.sqlite"));
      database.reconcileInterruptedRuns("Daemon restarted while run was active");
      journal = new EventJournal(database);
      agents = new AgentService(database, files, {
        simulatedProviders: options.simulatedProviders, trustedWorkspaces: options.trustedWorkspaces,
      });
      execution = new ExecutionCoordinator(database, agents, journal, { worktrees: options.worktrees });
      conversations = new ConversationService(database, agents, execution);
      await agents.initialize();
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
      await execution?.shutdown();
    } finally {
      try {
        database?.close();
      } finally {
        files.releaseDaemonLock();
      }
    }
  });

  app.addHook("onRequest", async (request) => {
    auth.guard(request);
    if (!request.url.startsWith("/") && request.url !== "*") throw new ServiceError(400, "Invalid request path");
    const path = requestPath(request.url);
    const route = request.routeOptions.url ?? "";
    if (authenticatedPath.test(path) || authenticatedPath.test(route)
      || (path === "/health" && request.method !== "GET")) {
      const token = path === "/ws" ? (request.query as { token?: unknown }).token : undefined;
      if (!auth.authenticate(request, token)) throw new ServiceError(401, "Local access token required");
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
        const cookie = auth.session(request);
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
          request.log.warn({ err: error }, "WebSocket stream failed");
          socket.terminate();
        } finally {
          streaming = false;
        }
      };
      // Live writes wake the same cursor-driven pump as replay, including writes during a send.
      const unsubscribe = journal.subscribe(() => void pump());
      socket.once("close", unsubscribe);
      socket.once("error", unsubscribe);
      void pump();
    });
  });

  return app;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => [...issue.path, issue.message].join(" ")).join(", ");
    throw new ServiceError(400, message);
  }
  return parsed.data;
}
