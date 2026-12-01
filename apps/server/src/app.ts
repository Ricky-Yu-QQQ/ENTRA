import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  DreamAgent, MemoryAccessError, MemoryService, MemoryVersionConflictError, OpenAICompatibleDreamProvider, OutcomeManager,
  RoutineScheduler, RuleAssistedDreamProvider, SkillEngine, type AuditedDreamRun, type DreamModelProvider, type DreamRunInput,
  type MemoryLocation,
} from "@entra/cognition";
import {
  A2uiActionSchema, AgentSchema, DeviceSchema, DreamRunSchema, MemoryItemSchema, MemorySourceSchema, OutcomeSchema, RoutineSchema, SkillSchema,
  TaskSchema, type TaskEvent,
} from "@entra/contracts";
import {
  type AgentService, containsPath, ConversationService, ExecutionCoordinator, InvalidPairingCodeError,
  isPairCode, localUserId, maxPairingTtlSeconds, PairingService, RunArtifacts, ServiceError, TailscaleService, TaskEngine,
} from "@entra/core";
import { DockerSandboxExecutor } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { A2uiActionJournal } from "./a2ui-actions.js";
import { EdgeRelayAdapter, EdgeRelayDispatcher, readEdgeRelayTaskMap, type EdgeRelayAdapterOptions, type EdgeRelayTaskMap } from "./edge-relay-adapter.js";
import { createAgentService, readExternalAcpProviders, type ExternalAcpProvider } from "./external-acp-providers.js";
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
  dreamProvider?: DreamModelProvider;
  dreamOnRunFinished?: boolean;
  dreamIntervalMs?: number;
  routinePollIntervalMs?: number;
  acpProviders?: readonly ExternalAcpProvider[];
  edgeRelay?: EdgeRelayAdapterOptions;
  edgeRelayTaskMap?: EdgeRelayTaskMap;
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
  projectId: z.string().trim().min(1).nullish(),
  memoryScopes: AgentSchema.shape.memoryScopes.optional(),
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
const agentIdField = z.string().min(1).optional();
const memoryLocation = MemoryItemSchema.pick({ scope: true, ownerId: true }).extend({ ownerId: z.string().min(1) });
const memoryFields = MemoryItemSchema.pick({ type: true, title: true, content: true }).extend({
  title: z.string().min(1), content: z.string().min(1),
});
const memoryQuery = memoryLocation.partial().extend({ q: z.string().trim().optional(), agentId: agentIdField });
const humanMemoryEditor = z.literal("user").default("user");
const createMemoryBody = memoryLocation.merge(memoryFields).extend({
  agentId: agentIdField,
  editedBy: humanMemoryEditor,
  confidence: MemoryItemSchema.shape.confidence.optional(),
  sources: MemorySourceSchema.pick({ transcriptId: true, messageId: true, quote: true }).array().optional(),
});
const memoryVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const updateMemoryBody = memoryFields.partial().extend({
  expectedVersion: memoryVersion, agentId: agentIdField, editedBy: humanMemoryEditor,
});
const deleteMemoryQuery = z.object({
  expectedVersion: z.string().regex(/^\d+$/u).refine((value) => memoryVersion.safeParse(Number(value)).success),
  agentId: agentIdField,
});
const triggerDreamBody = z.object({
  trigger: DreamRunSchema.shape.trigger.optional(), conversationId: z.string().min(1).optional(), agentId: agentIdField,
  background: z.boolean().default(false),
});
const requiredText = z.string().refine((value) => value.trim().length > 0, "Required");
const idParams = z.object({ id: requiredText }).strict();
const emptyBody = z.object({}).strict().optional();
const taskQuery = TaskSchema.pick({ status: true }).partial().extend({ agentId: requiredText.optional() }).strict();
const createTaskBody = z.object({
  agentId: requiredText,
  title: requiredText,
  description: TaskSchema.shape.description,
  priority: TaskSchema.shape.priority.optional(),
  maxAttempts: TaskSchema.shape.maxAttempts.removeDefault().max(Number.MAX_SAFE_INTEGER).optional(),
  outcomeId: requiredText.nullish(),
  conversationId: requiredText.nullish(),
  autoStart: z.boolean().optional(),
}).strict();
const skillQuery = SkillSchema.pick({ scope: true }).partial().extend({ ownerId: requiredText.optional() }).strict();
const createSkillBody = SkillSchema.pick({ slug: true, name: true, description: true, scope: true, markdownContent: true })
  .extend({ slug: requiredText, name: requiredText, ownerId: requiredText, sourceTaskId: requiredText.nullish() }).strict();
const validateSkillBody = z.object({ samplePrompt: z.string().optional(), expectedKeyword: z.string().optional() })
  .strict().optional();
const installSkillBody = z.object({ agentId: requiredText }).strict();
const createOutcomeBody = OutcomeSchema.pick({ needs: true, results: true }).partial()
  .extend({ ownerId: requiredText.optional(), title: requiredText, aim: requiredText }).strict();
const updateOutcomeBody = OutcomeSchema.pick({ status: true, needs: true, results: true, routineIds: true, taskIds: true })
  .extend({ title: requiredText, aim: requiredText }).partial().strict();
const routineFields = RoutineSchema.pick({ enabled: true, intervalMinutes: true }).extend({
  title: requiredText, prompt: requiredText, intervalMinutes: RoutineSchema.shape.intervalMinutes.max(Number.MAX_SAFE_INTEGER),
});
const createRoutineBody = routineFields.extend({
  agentId: requiredText, outcomeId: requiredText.nullish(), enabled: routineFields.shape.enabled.optional(),
}).strict();
const updateRoutineBody = routineFields.partial().strict();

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
  const edgeRelay = new EdgeRelayAdapter(options.edgeRelay);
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
  let journal: A2uiActionJournal;
  let agents: AgentService;
  let conversations: ConversationService;
  let tasks: TaskEngine;
  let skills: SkillEngine;
  let outcomes: OutcomeManager;
  let routines: RoutineScheduler;
  const publishResource = (type: TaskEvent["type"], payload: TaskEvent["payload"]) => {
    journal.append({ id: randomUUID(), type, payload, createdAt: new Date().toISOString() });
  };
  let memories: MemoryService;
  let dream: DreamAgent;
  let dreamTimer: NodeJS.Timeout | undefined;
  const dreamJobs = new Map<string, Promise<AuditedDreamRun>>();
  const dreamRequests = new Map<string, { run: AuditedDreamRun; completion: Promise<AuditedDreamRun> }>();
  let pairing: PairingService;
  let auth: LocalAuth;
  app.decorate("authToken", { getter: () => auth?.token ?? "" });
  app.decorateRequest("authPrincipal", null);
  app.setErrorHandler((error, _request, reply) => {
    // Service errors, including CognitionServiceError subclasses, expose an HTTP statusCode.
    if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number"
      && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599) {
      reply.code(error.statusCode);
    }
    return reply.send(error);
  });

  // For each agent, recall after the previous run's changes and audit have committed.
  const queueDream = (input: DreamRunInput) => {
    const key = JSON.stringify([input.userId, input.agentId, agents.getAgent(input.agentId).projectId,
      input.conversationId, input.trigger, input.since]);
    const existing = dreamRequests.get(key);
    if (existing) return existing;
    const run = dream.startRun(input);
    const previous = dreamJobs.get(input.agentId);
    const completion = Promise.resolve(previous).catch(() => undefined).then(() => dream.run(input, run));
    const job = { run, completion };
    dreamRequests.set(key, job);
    dreamJobs.set(input.agentId, completion);
    const remove = () => {
      dreamRequests.delete(key);
      if (dreamJobs.get(input.agentId) === completion) dreamJobs.delete(input.agentId);
    };
    void completion.then(remove, remove);
    return job;
  };
  const runDream = async (input: DreamRunInput) => queueDream(input).completion;
  const logDreamError = (err: unknown) => { app.log.warn({ err }, "Background Dream run failed"); };

  // Admin and paired devices are credentials for the same local workspace user.
  const memoryContexts = (agentId?: string) => agentId === undefined
    ? [{ userId: localUserId }, ...agents.listAgents().map(({ id }) => ({ userId: localUserId, agentId: id }))]
    : [{ userId: localUserId, agentId }];
  const memoryContextFor = ({ scope, ownerId }: MemoryLocation, agentId?: string) =>
    memoryContexts(agentId).find((context) => memories.authorizedOwners(context)
      .some((owner) => owner.scope === scope && owner.ownerId === ownerId));
  const writableMemoryContext = (id: string, agentId?: string) => {
    const memory = database?.getMemory(id);
    const context = memory && memoryContextFor(memory, agentId);
    if (!context) throw new ServiceError(404, `Memory ${id} was not found`);
    return context;
  };

  app.addHook("onReady", async () => {
    files.acquireDaemonLock();
    try {
      const token = options.authToken ?? process.env.ENTRA_LOCAL_TOKEN ?? loadLocalToken(files.dataDir);
      const allowedHosts = options.allowedHosts ?? (process.env.ENTRA_ALLOWED_HOSTS ?? "")
        .split(",").map((host) => host.trim()).filter(Boolean);
      database = new EntraDatabase(join(files.dataDir, "entra.sqlite"));
      pairing = new PairingService(database, files.dataDir);
      auth = new LocalAuth(token, allowedHosts, (deviceToken) => pairing.verifyDeviceToken(deviceToken)?.id);
      database.reconcileInterruptedRuns("Daemon restarted while run was active", undefined, { reconcileTasks: false });
      journal = new A2uiActionJournal(database, files);
      const acpProviders = options.acpProviders ?? readExternalAcpProviders();
      agents = createAgentService(database, files, { ...options, acpProviders });
      memories = new MemoryService(database, files);
      const baseURL = process.env.ENTRA_DREAM_MODEL_URL;
      const provider = options.dreamProvider ?? (baseURL ? new OpenAICompatibleDreamProvider({
        baseURL, model: process.env.ENTRA_DREAM_MODEL ?? "gpt-4o-mini", apiKey: process.env.ENTRA_DREAM_API_KEY,
      }) : new RuleAssistedDreamProvider());
      dream = new DreamAgent({ database, files, provider });
      dream.reconcileInterruptedRuns();
      const dreamOnRunFinished = options.dreamOnRunFinished ?? process.env.ENTRA_DREAM_ON_RUN_FINISHED === "1";
      skills = new SkillEngine(database, files, (skill) => publishResource("skill_updated", { skill }));
      outcomes = new OutcomeManager(database, (outcome) => publishResource("outcome_updated", { outcome }));
      execution = new ExecutionCoordinator(database, agents, journal, {
        worktrees: options.worktrees, memoryService: memories, skills,
        dreamAgent: dreamOnRunFinished ? { run: runDream } : undefined, onDreamError: logDreamError,
        onConversationReleased: (conversationId) => tasks.drainQueued(conversationId),
      });
      conversations = new ConversationService(database, agents, execution);
      tasks = new TaskEngine(database, journal, conversations, outcomes);
      tasks.reconcileStartup();
      routines = new RoutineScheduler(database, ({ agentId, outcomeId, title, prompt }) =>
        tasks.createTask({ agentId, outcomeId, title, description: prompt, autoStart: true },
          { deferStart: true, outcomeActor: "scheduler" }), {
        outcomes,
        startTask: (id) => { tasks.startTask(id); },
        onUpdated: (routine) => publishResource("routine_updated", { routine }),
        onDispatchError: (error) => app.log.error({ err: error }, "Could not start a committed routine task"),
      });
      const dockerCommands = new Set(["docker", ...acpProviders.flatMap(({ docker }) =>
        docker?.dockerCommand ? [docker.dockerCommand] : [])]);
      await Promise.all([...dockerCommands].map((dockerCommand) =>
        new DockerSandboxExecutor({ dockerCommand }).reconcileContainers().catch((error: unknown) =>
          app.log.warn({ err: error, dockerCommand }, "Could not reconcile Docker sandbox containers"))));
      await Promise.all([agents.initialize(), refreshTailscale()]);
      tasks.drainQueued();
      tasks.startLeaseRecovery();
      const dreamIntervalMs = options.dreamIntervalMs ?? Number(process.env.ENTRA_DREAM_INTERVAL_MS);
      if (Number.isSafeInteger(dreamIntervalMs) && dreamIntervalMs > 0 && dreamIntervalMs <= 2_147_483_647) {
        dreamTimer = setInterval(() => {
          for (const { id: agentId } of agents.listAgents()) {
            if (dreamJobs.has(agentId)) continue;
            void runDream({ userId: localUserId, agentId, trigger: "schedule" }).catch(logDreamError);
          }
        }, dreamIntervalMs).unref();
      }
      const routinePollIntervalMs = options.routinePollIntervalMs ?? Number(process.env.ENTRA_ROUTINE_INTERVAL_MS ?? 60_000);
      if (Number.isSafeInteger(routinePollIntervalMs) && routinePollIntervalMs > 0 && routinePollIntervalMs <= 2_147_483_647) {
        routines.start(routinePollIntervalMs);
      }
      if (edgeRelay.getStatus().enabled) {
        edgeRelay.start(new EdgeRelayDispatcher(database, tasks, routines, options.edgeRelayTaskMap ?? readEdgeRelayTaskMap()));
      }
    } catch (error) {
      tasks?.stop();
      skills?.stop();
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
    await edgeRelay.stop();
    clearInterval(dreamTimer);
    try {
      await routines?.stop();
      tasks?.stop();
      const shutdown = await Promise.allSettled([execution?.shutdown(), tailscale.close()]);
      await Promise.allSettled(dreamJobs.values());
      try {
        if (database) skills?.flushMirrors();
      } catch (error) {
        app.log.error({ err: error }, "Could not flush skill mirrors at shutdown");
      }
      const failure = shutdown.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally {
      skills?.stop();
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
    routes.get("/api/network/edge-relay", () => edgeRelay.getStatus());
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

    routes.patch("/api/agents/:id/provider", (request) => {
      const { id } = parseBody(idParams, request.params);
      const { providerId } = parseBody(createAgentBody.pick({ providerId: true }).strict(), request.body);
      return { agent: execution!.switchAgentProvider(id, providerId) };
    });

    routes.get("/api/tasks", (request) => ({ tasks: tasks.listTasks(parseBody(taskQuery, request.query)) }));
    routes.post("/api/tasks", (request, reply) => {
      const outcomeActor = request.authPrincipal?.kind === "device" ? request.authPrincipal.deviceId : "user";
      const task = tasks.createTask(parseBody(createTaskBody, request.body), { outcomeActor });
      return reply.code(201).send({ task });
    });
    routes.post("/api/tasks/:id/start", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { task: tasks.startTask(id) };
    });
    routes.post("/api/tasks/:id/retry", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { task: tasks.retryTask(id) };
    });
    routes.post("/api/tasks/:id/cancel", async (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { task: await tasks.cancelTask(id) };
    });
    routes.post("/api/tasks/:id/resume", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { task: tasks.resumeTask(id) };
    });
    routes.get("/api/tasks/:id/events", (request) => {
      const { id } = parseBody(idParams, request.params);
      return { events: tasks.getTaskEvents(id) };
    });

    routes.get("/api/skills", (request) => ({ skills: skills.listSkills(parseBody(skillQuery, request.query)) }));
    routes.post("/api/skills", (request, reply) => {
      const skill = skills.createOrUpdateSkill(parseBody(createSkillBody, request.body));
      return reply.code(201).send({ skill });
    });
    routes.post("/api/skills/:id/validate", (request) => {
      const { id } = parseBody(idParams, request.params);
      const result = skills.validateSkill(id, parseBody(validateSkillBody, request.body));
      return { ...result, details: result.details.join("; ") || (result.passed ? "Validated" : "Validation failed") };
    });
    routes.post("/api/skills/:id/install", (request) => {
      const { id } = parseBody(idParams, request.params);
      const { agentId } = parseBody(installSkillBody, request.body);
      return { skill: skills.installSkill(id, agentId) };
    });
    routes.get("/api/skills/:id/versions", (request) => {
      const { id } = parseBody(idParams, request.params);
      return { versions: skills.listVersions(id) };
    });

    routes.get("/api/outcomes", () => ({ outcomes: outcomes.listOutcomes() }));
    routes.post("/api/outcomes", (request, reply) => {
      const outcome = outcomes.createOutcome(parseBody(createOutcomeBody, request.body));
      return reply.code(201).send({ outcome });
    });
    routes.patch("/api/outcomes/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      const input = parseBody(updateOutcomeBody, request.body);
      const actor = request.authPrincipal?.kind === "device" ? request.authPrincipal.deviceId : "user";
      return { outcome: outcomes.updateOutcome(id, { ...input, actor }) };
    });
    routes.get("/api/routines", () => ({ routines: routines.listRoutines() }));
    routes.post("/api/routines", (request, reply) => {
      const routine = routines.createRoutine(parseBody(createRoutineBody, request.body));
      return reply.code(201).send({ routine });
    });
    routes.patch("/api/routines/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      return { routine: routines.updateRoutine(id, parseBody(updateRoutineBody, request.body)) };
    });
    routes.post("/api/routines/:id/trigger", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return routines.triggerRoutine(id);
    });

    routes.get("/api/memories", (request) => {
      const { agentId, q, ...filter } = parseBody(memoryQuery, request.query);
      const matches = memoryContexts(agentId).flatMap((context) => q
        ? memories.searchMemories(context, q, filter)
        : memories.listMemories(context, filter));
      const unique = [...new Map(matches.map((memory) => [memory.id, memory])).values()];
      if (!q) unique.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
      return { memories: unique };
    });
    routes.post("/api/memories", (request, reply) => {
      const { agentId, ...input } = parseBody(createMemoryBody, request.body);
      const context = memoryContextFor(input, agentId);
      if (!context) throw new MemoryAccessError("Memory scope or owner is outside the caller's access");
      for (const { messageId } of input.sources ?? []) {
        if (messageId != null && !database?.getMessage(messageId)) {
          throw new ServiceError(400, `Memory source message ${messageId} was not found`);
        }
      }
      const memory = mutateMemory(() => memories.createMemory(context, input));
      return reply.code(201).send({ memory });
    });
    routes.patch<{ Params: { id: string } }>("/api/memories/:id", (request) => {
      const { id } = request.params;
      const { expectedVersion, agentId, ...input } = parseBody(updateMemoryBody, request.body);
      const context = writableMemoryContext(id, agentId);
      return { memory: mutateMemory(() => memories.updateMemory(context, id, expectedVersion, input)) };
    });
    routes.delete<{ Params: { id: string } }>("/api/memories/:id", (request) => {
      const { id } = request.params;
      const { expectedVersion, agentId } = parseBody(deleteMemoryQuery, request.query);
      const context = writableMemoryContext(id, agentId);
      mutateMemory(() => memories.deleteMemory(context, id, Number(expectedVersion)));
      return { deleted: true };
    });
    routes.get("/api/dream/runs", () => ({
      runs: agents.listAgents().flatMap(({ id: agentId }) => dream.listRuns({ userId: localUserId, agentId }))
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
    }));
    routes.post("/api/dream/trigger", async (request, reply) => {
      const { agentId, conversationId, trigger = "manual", background } = parseBody(
        triggerDreamBody, request.body === undefined ? {} : request.body,
      );
      const conversation = conversationId === undefined ? undefined : database?.getConversation(conversationId);
      if (conversationId !== undefined && !conversation) throw new ServiceError(404, "Conversation was not found");
      const targetAgentId = agentId ?? conversation?.agentId ?? conversations.listConversations()[0]?.agentId
        ?? agents.listAgents()[0]?.id;
      if (!targetAgentId) throw new ServiceError(404, "No agent is registered");
      const agent = agents.getAgent(targetAgentId);
      if (conversation && (conversation.agentId !== agent.id || (conversation.projectId ?? null) !== (agent.projectId ?? null))) {
        throw new ServiceError(403, "The agent does not have access to this conversation");
      }
      const { run, completion } = queueDream({ userId: localUserId, agentId: agent.id, conversationId, trigger });
      if (background) {
        void completion.catch(logDreamError);
        return reply.code(202).send({ run });
      }
      try {
        return { run: await completion };
      } catch (error) {
        request.log.warn({ err: error, runId: run.id }, "Dream run failed");
        throw new ServiceError(502, `Dream run ${run.id} failed`);
      }
    });

    routes.get<{ Querystring: { cursor?: string } }>("/api/conversations", (request) => ({
      conversations: conversations.listConversations(),
      ...(request.query.cursor === "1" ? journal.snapshot() : {}),
    }));
    routes.post("/api/conversations", (request, reply) => {
      const { agentId, title } = parseBody(createConversationBody, request.body);
      return reply.code(201).send({ conversation: conversations.createConversation(agentId, title) });
    });
    routes.get<{ Params: { id: string } }>("/api/conversations/:id/messages", ({ params }) =>
      ({ messages: conversations.listMessages(params.id), ...journal.snapshot() }));
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/prompt", (request, reply) => {
      const { content } = parseBody(promptBody, request.body);
      return reply.code(202).send(conversations.startPromptRun(request.params.id, content));
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/a2ui-action", (request, reply) => {
      const action = parseBody(A2uiActionSchema, request.body);
      const conversationId = request.params.id;
      const result = journal.submit(conversationId, action, (content) =>
        conversations.dispatchA2uiAction(conversationId, content, (conversation) => tasks.createTask({
          agentId: conversation.agentId, conversationId, title: conversation.title, description: content, autoStart: true,
        }, { deferStart: true })));
      return reply.code(202).send({ accepted: true, ...(result.runId
        ? { runId: result.runId } : { taskId: result.taskId, queued: result.queued }) });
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

    routes.get<{ Querystring: { lastSeq?: number; token?: string; journalGeneration?: string; lastEventId?: string } }>("/ws", {
      websocket: true,
      schema: {
        querystring: {
          type: "object",
          properties: {
            lastSeq: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            journalGeneration: { type: "string", maxLength: 128 },
            lastEventId: { type: "string", maxLength: 128 },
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
      let initial = true;
      const send = (frame: object) => new Promise<void>((resolve, reject) => {
        socket.send(JSON.stringify(frame), (error?: Error) => error ? reject(error) : resolve());
      });
      const pump = async () => {
        if (streaming || socket.readyState !== socket.OPEN) return;
        streaming = true;
        try {
          if (initial) {
            const { journalGeneration, maxSeq } = journal.snapshot();
            const { journalGeneration: previous, lastEventId } = request.query;
            const reason = previous && previous !== journalGeneration ? "journal_changed"
              : cursor > maxSeq ? "cursor_ahead"
              : cursor && lastEventId && journal.eventIdAt(cursor) !== lastEventId ? "cursor_mismatch" : undefined;
            if (reason) {
              cursor = 0;
              await send({ type: "sync_required", reason, lastSeq: cursor, maxSeq, journalGeneration });
            }
            await send({ type: "journal", lastSeq: cursor, maxSeq, journalGeneration });
            initial = false;
          }
          while (socket.readyState === socket.OPEN) {
            const events = journal.listEventsSince(cursor, { limit: 100 });
            const last = events.at(-1);
            if (!last) break;
            journal.checkpoint(last.seq, last.id);
            for (const event of events) {
              if (socket.readyState !== socket.OPEN) return;
              await send({ event, journalGeneration: journal.generation });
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

function mutateMemory<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof z.ZodError) throw invalidBody(error);
    if (error instanceof MemoryVersionConflictError && error.actualVersion === undefined) {
      throw new ServiceError(404, `Memory ${error.memoryId} was not found`);
    }
    throw error;
  }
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
