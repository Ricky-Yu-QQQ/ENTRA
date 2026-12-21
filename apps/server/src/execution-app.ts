import { executionTools, toolPath } from "./execution-native-tools.js";
import { processQuery, processView } from "./process-view.js";
import {
  botInput,
  sideInput,
  type ExecutionDirectory,
} from "./execution-directory.js";
import serverPackage from "../package.json" with { type: "json" };
import { LocalAuth, loadLocalToken } from "./local-auth.js";
import { PairingService } from "@entra/core";
import serveStatic from "@fastify/static";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  type ExecutionFiles,
  resultFiles,
  sendArtifact,
} from "./execution-files.js";
import { RoutineScheduler } from "@entra/cognition";
import { ExecutionMail, type Packet } from "./execution-mail.js";
import { createHash, randomUUID } from "node:crypto";
import type { EntraDatabase, LocalFileStore } from "@entra/storage";
import websocket from "@fastify/websocket";
import {
  streamJournal,
  journalOptions,
  type JournalQuery,
} from "./journal-stream.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  MessageSchema,
  fieldSchema,
  maxChatRequestBytes,
  inputLimits,
} from "@entra/contracts";
import { EventJournal, type ThreadScope } from "@entra/core";
import { ExecutionRuntime } from "./execution-runtime.js";
import { historyPage, traceVersion } from "./history-page.js";
import type { ReceiptService } from "./wake.js";

declare module "fastify" {
  interface FastifyInstance {
    readonly executionDot?: import("./dot-mcp/bridge.js").DotBridge;
  }
}
export interface ExecutionHost {
  routineId?: string;
  dot?: { bridge: import("./dot-mcp/bridge.js").DotBridge; port: number };
  storage: EntraDatabase;
  copy?: LocalFileStore;
  directory?: ExecutionDirectory;
  files?: ExecutionFiles;
  scope: ThreadScope;
  workspaces?: readonly ThreadScope[];
  peer?: Pick<
    ConstructorParameters<typeof ExecutionMail>[1],
    "transport" | "capabilities" | "allow"
  > & {
    scope: ThreadScope;
    identity: string;
    remote: string;
    localHost: string;
    remoteHost: string;
    workspace: string;
    hosts: Pick<
      import("./workspace-hosts.js").WorkspaceHosts,
      "connectorDirectory"
    >;
    secret: string;
  };
  allowDevice?: (id: string, scope: ThreadScope) => boolean;
  authorize: (scope: ThreadScope) => boolean;
  // These checks must come from host evidence, never from request flags.
  reconcile?: (runId: string) => {
    health: "dead" | "alive" | "unknown";
    safeToRetry: boolean;
  };
  approved?: (runId: string) => boolean;
  due?: (ruleId: string, eventId: string) => boolean;
  classify: ReceiptService["classify"];
  runner: Parameters<ExecutionRuntime["runNext"]>[2];
}

const input = z
  .object({
    runId: z.string().uuid(),
    content: fieldSchema("privateInput"),
    allowFollowUp: z.boolean().optional(),
    followUpMode: z.enum(["queue", "steer"]).optional(),
  })
  .strict();

// Explicit embedding only. Never open the daemon data directory or run both
// schedulers. This ingress supports a single authenticated private thread.
export function executionApp(
  app: FastifyInstance,
  host: ExecutionHost,
  pollMs = 0,
  webDir?: string,
) {
  const { storage } = host;
  const db = storage.sqlite;
  const scope = Object.freeze({ ...host.scope });
  const authorize = (thread: ThreadScope) =>
    host.authorize(scope) && host.authorize(thread);
  if (
    db
      .prepare("PRAGMA database_list")
      .all()
      .some(
        (row) =>
          row.file &&
          (!host.copy ||
            row.file !== join(host.copy.dataDir, "execution.sqlite")),
      ) ||
    db.prepare("PRAGMA user_version").get()?.user_version !== 40 ||
    db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
    scope.scopeId !== "private" ||
    !authorize(scope)
  )
    throw Error("Requires isolated private execution");
  const peer = host.peer && Object.freeze({ ...host.peer });
  const paired = () => {
    if (!peer) return false;
    const directory = peer.hosts.connectorDirectory();
    return (
      directory.workspace === peer.workspace &&
      directory.self === peer.localHost &&
      directory.peers.some((p) => p.id === peer.remoteHost)
    );
  };
  const peerScope = peer && Object.freeze({ ...peer.scope });
  const mailPath = "/api/execution/mail";
  if (
    peer &&
    (!z.string().uuid().safeParse(peer.secret).success ||
      !peer.workspace ||
      !peer.localHost ||
      !peer.remoteHost ||
      peer.localHost === peer.remoteHost ||
      !paired() ||
      !peer.remote ||
      !peer.identity ||
      peer.remote === peer.identity)
  )
    throw Error("Invalid isolated pairing");
  const token = host.copy ? loadLocalToken(host.copy.dataDir) : randomUUID();
  app.decorate("authToken", token);
  app.setErrorHandler((_error, _req, reply) =>
    reply.code(500).send({ message: "Execution unavailable" }),
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS execution_device_inputs(turn_id TEXT PRIMARY KEY REFERENCES turns(id), device_id TEXT NOT NULL REFERENCES devices(id))",
  );
  const deviceRequest =
    db.prepare(`SELECT i.event_id requestId FROM execution_device_inputs d
    JOIN turns t ON t.id=d.turn_id JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
    WHERE d.device_id=? AND t.conversation_id=? AND t.agent_id=? AND i.scope_id=? AND i.generation=?
    AND t.legacy_id IS NULL AND t.source='chat' AND i.source_kind='chat' AND t.state=? AND (? IS NULL OR i.event_id=?)`);
  function owned(
    device: string,
    s: ThreadScope,
    state: string,
    key: string | null = null,
  ) {
    return deviceRequest.get(
      device,
      s.conversationId,
      s.agentId,
      s.scopeId,
      s.generation,
      state,
      key,
      key,
    )?.requestId;
  }
  const deviceAllowed = (id: string) =>
    host.allowDevice?.(id, scope) === true &&
    storage.getDevice(id)?.revoked === false;
  const auth = new LocalAuth(token, [], (value) => {
    if (!host.allowDevice) return;
    const device = storage.getDeviceByTokenHash(
      createHash("sha256").update(value).digest("hex"),
    );
    return device && deviceAllowed(device.id) ? device.id : undefined;
  });
  const caps = "/api/execution/capabilities";
  const unlink = "/api/devices/current";
  app.delete(unlink, async (req, reply) => {
    const principal = req.authPrincipal;
    if (principal?.kind !== "device") return reply.code(403).send();
    storage.revokeDevice(principal.deviceId);
    return { device: { id: principal.deviceId, revoked: true } };
  });
  app.get(caps, async () => ({
    version: 2,
    turns: true,
    completeResults: true,
    messageUnits: 8000,
  }));

  const directory = host.directory;
  if (directory && (!host.copy || host.files || host.peer || host.workspaces))
    throw Error("Private copy required");
  const privateChats = new Map(
    [scope, ...(directory?.scopes() ?? [])].map((s) => [s.conversationId, s]),
  );
  const current = (req: import("fastify").FastifyRequest) =>
    privateChats.get((req.params as { id: string }).id)!;
  const visible = () => [...privateChats.values()].filter(authorize);
  const chatRoutes = new Set(
    ["messages", "prompt", "cancel", "withdraw-queued", "side-threads"].map(
      (endpoint) => "/api/conversations/:id/" + endpoint,
    ),
  );
  const approvalRoute = "/api/approvals/:id/resolve";
  const traceRoute = "/api/runs/:id/trace";
  if (directory) {
    app.post<{ Params: { id: string } }>(approvalRoute, async (req, reply) => {
      const body = z
        .object({ approved: z.boolean() })
        .strict()
        .safeParse(req.body);
      if (!body.success) return reply.code(400).send();
      const approval = await directory.decide(
        req.params.id,
        body.data.approved,
      );
      if (!approval) return reply.code(409).send();
      return { approval };
    });
    directory.changed = (s) => {
      if (directory.allows(s))
        journal.append({
          id: randomUUID(),
          type: "thread_updated",
          conversationId: s.conversationId,
          payload: { thread: storage.getThread(s.conversationId) },
          createdAt: new Date().toISOString(),
        });
    };
    const promote = "/api/conversations/:id/steer-queued";
    chatRoutes.add(promote);
    app.post(promote, async (req, reply) => {
      const parsed = z
        .object({ requestId: z.string().uuid(), runId: z.string().uuid() })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send();
      const { requestId, runId } = parsed.data;
      const s = current(req),
        id = s.conversationId;
      const live = directory.steerable(s);
      const attempt = runtime.activeAttempt(s, runId);
      if (!live || live.runId !== runId || !attempt)
        return reply.code(409).send();
      // Retire the queued execution before crossing the process boundary.
      // On a lost acknowledgement keep the original text for reconciliation.
      const pending = storage.transaction(() => {
        const row = db
          .prepare(
            `SELECT t.id,p.body FROM turns t JOIN turn_inputs i ON t.id=i.turn_id
          JOIN turn_payloads p USING(turn_id,ordinal) WHERE t.state='QUEUED' AND t.attempt_count=0
          AND t.legacy_id IS NULL AND i.ordinal=0 AND i.source_kind='chat' AND i.event_id=?
          AND i.scope_id=? AND i.generation=? AND i.agent_id=? AND i.conversation_id=?
          AND NOT EXISTS(SELECT 1 FROM messages WHERE id=i.event_id)`,
          )
          .get(requestId, s.scopeId, s.generation, s.agentId, id);
        if (!row) return;
        runtime.queue.withdraw(s, String(row.id));
        db.prepare("INSERT INTO execution_pending_steers VALUES(?,?)").run(
          row.id,
          runId,
        );
        return row;
      });
      if (!pending) return reply.code(409).send();
      try {
        const body = String(pending.body);
        await live.send(body);
        storage.transaction(() => {
          runtime.queue.append(attempt, {
            ...s,
            eventId: "steer:" + requestId,
            source: "chat",
            sourceId: requestId,
            body,
          });
          insert.run(requestId, id, "user", body, new Date().toISOString(), id);
          message(requestId);
          db.prepare(
            "DELETE FROM execution_pending_steers WHERE turn_id=? AND run_id=?",
          ).run(pending.id, runId);
        });
        return { requestId, runId };
      } catch {
        return reply.code(409).send({ deliveryUnknown: true });
      }
    });
    const savedTrace = "/api/conversations/:id/messages/:messageId/trace";
    chatRoutes.add(savedTrace);
    app.get<{ Params: { id: string; messageId: string } }>(
      savedTrace,
      async (req, reply) => {
        const { id, messageId } = req.params;
        if (
          req.authPrincipal?.kind !== "admin" ||
          !directory.allows(current(req)) ||
          lookup(messageId)?.conversationId !== id
        )
          return reply.code(404).send();
        const steps = storage.getMessage(messageId)!.traceSteps;
        const query = processQuery.safeParse(req.query);
        if (!query.success) return reply.code(400).send();
        if ((req.query as { version?: string }).version !== traceVersion(steps))
          return reply.code(409).send();
        return processView(steps, query.data);
      },
    );
    app.get<{ Params: { id: string } }>(traceRoute, async (req, reply) => {
      const row = db
        .prepare(
          `SELECT r.id,r.state status,r.turn_id turnId,t.conversation_id conversationId,t.agent_id agentId,
      r.started_at startedAt,r.finished_at finishedAt FROM runs r JOIN turns t ON r.turn_id=t.id
      JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0 WHERE r.id=? AND t.legacy_id IS NULL
      AND i.generation=1 AND i.scope_id='private' AND i.source_kind='chat'`,
        )
        .get(req.params.id);
      const target = privateChats.get(String(row?.conversationId));
      if (
        !row ||
        !target ||
        target.agentId !== row.agentId ||
        !directory.allows(target)
      )
        return reply.code(404).send();
      const query = processQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send();
      if (query.data.page !== undefined || query.data.step !== undefined) {
        const saved = db
          .prepare("SELECT message_id FROM execution_messages WHERE run_id=?")
          .get(row.id);
        if (
          !saved ||
          lookup(String(saved.message_id))?.conversationId !==
            target.conversationId
        )
          return reply.code(404).send();
        return processView(
          storage.getMessage(String(saved.message_id))!.traceSteps,
          query.data,
        );
      }
      return { run: row };
    });
    const register = (c: { id: string; agentId: string }) => {
      const s = {
        conversationId: c.id,
        agentId: c.agentId,
        scopeId: "private",
        generation: 1,
      };
      runtime.queue.check(s);
      privateChats.set(c.id, s);
      threads.push(s);
      journal.append({
        id: randomUUID(),
        type: "thread_updated",
        conversationId: c.id,
        payload: { thread: storage.getThread(c.id) },
        createdAt: new Date().toISOString(),
      });
    };
    app.post("/api/agents", async (req, reply) => {
      if (req.authPrincipal?.kind !== "admin") return reply.code(403).send();
      const body = botInput.safeParse(req.body);
      if (!body.success) return reply.code(400).send();
      const result = directory.create(body.data);
      register(result.conversation);
      return reply.code(201).send(result);
    });
    app.post("/api/conversations/:id/side-threads", async (req, reply) => {
      const parent = current(req);
      if (
        req.authPrincipal?.kind !== "admin" ||
        !parent ||
        !directory.allows(parent) ||
        storage.getThread(parent.conversationId)?.kind !== "main"
      )
        return reply.code(403).send();
      const body = sideInput.safeParse(req.body);
      if (!body.success) return reply.code(400).send();
      const result = directory.conversation(
        parent.agentId,
        body.data.title,
        parent.conversationId,
      );
      register(result.conversation);
      return reply.code(201).send(result);
    });
  }
  const indexRoutes = new Set([
    "/api/pairing/identity",
    "/api/agents",
    "/api/providers",
    "/api/conversations",
  ]);
  app.addHook("onRequest", async (req, reply) => {
    if (req.ip !== "127.0.0.1") return reply.code(401).send();
    const route = req.routeOptions.url ?? "";
    try {
      auth.guard(req, req.raw.socket.localPort ?? 0);
    } catch {
      return reply.code(403).send();
    }
    if (host.copy && (route === "/health" || route === "/api/pairing/identity"))
      return;
    if (webDir && route === "/api/auth/session") return;
    if (directory && route === toolPath) return;
    const ws = route === "/ws";
    const mail = peer && route === mailPath;
    if (mail) {
      if (req.headers.authorization !== "Bearer " + peer.secret)
        return reply.code(401).send();
      if (!paired()) return reply.code(403).send();
    } else {
      const principal = auth.authenticate(
        req,
        ws ? (req.query as JournalQuery).token : undefined,
      );
      if (!principal) return reply.code(401).send();
      req.authPrincipal = principal;
      if (principal.kind === "device" && req.method !== "GET") {
        if (
          ![
            "/api/conversations/:id/prompt",
            "/api/conversations/:id/cancel",
            "/api/conversations/:id/withdraw-queued",
            unlink,
          ].includes(route)
        )
          return reply.code(403).send();
        if (req.headers["x-entra-execution"] !== "2")
          return reply
            .code(426)
            .send({ code: "EXECUTION_UPGRADE_REQUIRED", accepted: false });
      }
    }
    if (!authorize(scope)) return reply.code(403).send();
    if (directory && (route === traceRoute || route === approvalRoute)) {
      if (req.authPrincipal?.kind !== "admin") return reply.code(403).send();
      return;
    }
    if (route === caps || route === unlink) return;
    if ((host.copy || webDir) && (route === "/*" || indexRoutes.has(route))) {
      runtime.queue.check(scope);
      return;
    }
    if (chatRoutes.has(route) && req.authPrincipal?.kind === "admin") {
      const selected = current(req);
      if (!selected || !authorize(selected)) return reply.code(403).send();
      runtime.queue.check(selected);
      return;
    }
    if (
      !ws &&
      !mail &&
      route !== "/api/artifacts/:id" &&
      (req.params as { id?: string }).id !== scope.conversationId
    )
      return reply.code(403).send();
  });
  const currentDevice = (request: import("fastify").FastifyRequest) => {
    const p = request.authPrincipal;
    if (p?.kind !== "device") return true;
    const current = auth.authenticate(
      request,
      request.routeOptions.url === "/ws"
        ? (request.query as JournalQuery).token
        : undefined,
    );
    return current?.kind === "device" && current.deviceId === p.deviceId;
  };
  app.addHook("preHandler", async (req, reply) => {
    if (!currentDevice(req)) return reply.code(401).send();
  });
  const id = scope.conversationId;
  const provider = db
    .prepare("SELECT provider_id FROM agents WHERE id=?")
    .get(scope.agentId);
  if (!provider) throw Error("Missing agent");
  const insert =
    db.prepare(`INSERT INTO messages(id,conversation_id,seq,role,content,created_at)
    SELECT ?,?,coalesce(max(seq),0)+1,?,?,? FROM messages WHERE conversation_id=?`);
  const journal = new EventJournal(storage);
  // task_events.run_id points to legacy task_runs. Project a verified execution
  // Run only at the socket boundary, without fabricating a legacy task.
  const runEvent = (
    s: ThreadScope,
    executionRunId: string,
    type:
      | "run_started"
      | "run_finished"
      | "run_failed"
      | "run_cancelled"
      | "message_delta",
    payload: Record<string, unknown> = {},
  ) => {
    if (s.scopeId !== "private" || !directory?.allows(s)) return;
    journal.append({
      id: randomUUID(),
      conversationId: s.conversationId,
      type,
      payload: { executionRunId, ...payload },
      createdAt: new Date().toISOString(),
    });
  };
  if (directory)
    directory.delta = (s, run, delta, itemId) =>
      runEvent(s, run, "message_delta", { delta, itemId });
  if (host.copy)
    app.get("/health", async () => ({
      ok: true,
      status: "ok",
      version: serverPackage.version,
      execution: 2,
      executionPaused: failed,
    }));
  if (webDir || host.copy) {
    // Temporary identity for this single browser session. Never load daemon keys.
    const temp =
      host.copy?.dataDir ?? mkdtempSync(join(tmpdir(), "entra-identity-"));
    let identity: PairingService;
    try {
      identity = new PairingService(storage, temp);
    } finally {
      if (!host.copy) rmSync(temp, { recursive: true, force: true });
    }
    app.post("/api/auth/session", (req, reply) => {
      const body = z.object({ token: z.string() }).strict().safeParse(req.body);
      if (!body.success || body.data.token !== token)
        return reply.code(401).send();
      return reply
        .header("Cache-Control", "no-store")
        .header("Set-Cookie", auth.establishSession(req, body.data.token))
        .code(204)
        .send();
    });
    app.get("/api/pairing/identity", (req) =>
      identity.signChallenge(
        z.object({ nonce: z.string().min(1).max(256) }).parse(req.query).nonce,
      ),
    );
    // A device grant covers the chat, not the host's runner configuration.
    app.get("/api/agents", async (req) => ({
      agents:
        req.authPrincipal?.kind === "device"
          ? db
              .prepare(
                "SELECT id,name,role,provider_id providerId,status FROM agents WHERE id=?",
              )
              .all(scope.agentId)
          : [...new Set(visible().map((s) => s.agentId))].map((key) =>
              storage.getAgent(key),
            ),
    }));
    app.get("/api/providers", async (req) => ({
      providers:
        req.authPrincipal?.kind === "device"
          ? db
              .prepare("SELECT id,name,kind,status FROM providers WHERE id=?")
              .all(String(provider.provider_id))
          : [
              ...new Set(
                visible().map((s) => storage.getAgent(s.agentId)!.providerId),
              ),
            ].map((key) => storage.getProvider(key)),
    }));
    app.get("/api/conversations", async (req) => ({
      conversations:
        req.authPrincipal?.kind === "device"
          ? db
              .prepare(
                "SELECT id,title,agent_id agentId,created_at createdAt,updated_at updatedAt FROM conversations WHERE id=?",
              )
              .all(id)
          : visible().map((s) => storage.getConversation(s.conversationId)),
      threads:
        req.authPrincipal?.kind === "device"
          ? []
          : visible()
              .map((s) => storage.getThread(s.conversationId))
              .filter(Boolean),
      ...journal.snapshot(),
    }));
  }
  if (webDir) {
    const root = realpathSync(webDir);
    app.register(serveStatic, {
      root,
      allowedPath: (path) => {
        if (
          !/^\/?(?:index\.html|(?:assets|fonts)\/[a-zA-Z0-9_.-]+\.(?:js|css|woff2?|png|jpe?g|svg))?$/.test(
            path,
          )
        )
          return false;
        try {
          return realpathSync(
            join(root, path === "/" ? "index.html" : path || "index.html"),
          ).startsWith(root + sep);
        } catch {
          return false;
        }
      },
    });
  }
  const visibleSql = (
    run = "x.run_id",
  ) => `SELECT m.id,m.conversation_id conversationId,m.seq,m.role,m.content,m.created_at createdAt,${run} runId
      FROM messages m LEFT JOIN execution_messages x ON x.message_id=m.id LEFT JOIN runs r ON r.id=x.run_id
      WHERE m.conversation_id=? AND EXISTS(SELECT 1 FROM turn_inputs i WHERE i.conversation_id=m.conversation_id
        AND i.scope_id=? AND i.generation=? AND i.agent_id=? AND (i.source_kind='chat' OR
          (i.source_kind='automation' AND m.role='assistant' AND i.turn_id=r.turn_id AND EXISTS(
            SELECT 1 FROM automation_runs a WHERE a.turn_id=i.turn_id AND a.rule_id=i.source_id AND a.trigger_id=i.event_id)) OR
          (i.source_kind='resume' AND EXISTS(SELECT 1 FROM deliveries d WHERE d.id=m.id AND d.state='closed')))
        AND (i.turn_id=r.turn_id OR (m.role='user' AND i.source_id=m.id)))`;
  // A user message can be published before claim. Associate it with the
  // actual attempt only on history reads, leaving journal replay immutable.
  const history = db.prepare(
    visibleSql(`coalesce(x.run_id,
    CASE WHEN m.role='user' THEN (SELECT a.id FROM turn_inputs src JOIN runs a ON a.turn_id=src.turn_id
      WHERE src.conversation_id=m.conversation_id AND src.source_kind='chat' AND src.source_id=m.id
        AND src.scope_id=? AND src.generation=? AND src.agent_id=?
      ORDER BY a.attempt DESC LIMIT 1) END)`) + " ORDER BY m.seq",
  );
  const one = db.prepare(visibleSql() + " AND m.id=?");
  const lookup = (key: string) => {
    const row = db
      .prepare("SELECT conversation_id FROM messages WHERE id=?")
      .get(key);
    const target = privateChats.get(String(row?.conversation_id));
    if (target && authorize(target))
      return one.get(
        target.conversationId,
        target.scopeId,
        target.generation,
        target.agentId,
        key,
      );
  };
  const message = (key: string) => {
    const row = lookup(key);
    if (!row) return;
    const message = MessageSchema.parse(row);
    journal.append({
      id: randomUUID(),
      type: "message_added",
      conversationId: message.conversationId,
      payload: { message },
      createdAt: message.createdAt,
    });
  };
  app.register(websocket, {
    options: { maxPayload: 1024 },
    preClose(done) {
      for (const client of this.websocketServer.clients) client.terminate();
      this.websocketServer.close(done);
    },
  });
  app.register(async (routes) => {
    routes.get<{ Querystring: JournalQuery }>(
      "/ws",
      journalOptions,
      (socket, request) => {
        streamJournal(
          socket,
          request,
          journal,
          () => {},
          () => {
            runtime.queue.check(scope);
            return authorize(scope) && currentDevice(request);
          },
          (event) => {
            if (
              directory &&
              event.conversationId &&
              request.authPrincipal?.kind === "admin" &&
              event.type !== "message_added"
            ) {
              const target = privateChats.get(event.conversationId);
              if (!target || !directory.allows(target)) return false;
              if (event.type === "thread_updated")
                return (
                  JSON.stringify(event.payload) ===
                  JSON.stringify({
                    thread: storage.getThread(target.conversationId),
                  })
                );
              const key = event.payload.executionRunId;
              return (
                typeof key === "string" &&
                [
                  "run_started",
                  "run_finished",
                  "run_failed",
                  "run_cancelled",
                  "message_delta",
                ].includes(event.type) &&
                !!db
                  .prepare(
                    "SELECT 1 FROM runs r JOIN turns t ON t.id=r.turn_id WHERE r.id=? AND t.conversation_id=? AND t.agent_id=? AND t.legacy_id IS NULL AND t.source='chat'",
                  )
                  .get(key, target.conversationId, target.agentId)
              );
            }
            if (
              event.type !== "message_added" ||
              !event.conversationId ||
              !privateChats.has(event.conversationId) ||
              (request.authPrincipal?.kind === "device" &&
                event.conversationId !== id)
            )
              return false;
            const parsed = MessageSchema.safeParse(event.payload.message);
            if (!parsed.success) return false;
            if (parsed.data.conversationId !== event.conversationId)
              return false;
            const row = lookup(parsed.data.id);
            return (
              !!row &&
              JSON.stringify(event.payload) ===
                JSON.stringify({ message: MessageSchema.parse(row) })
            );
          },
          (event) => {
            const { executionRunId, ...payload } = event.payload;
            return typeof executionRunId === "string"
              ? { ...event, runId: executionRunId, payload }
              : event;
          },
        );
      },
    );
  });
  const receipts: ReceiptService = {
    classify: host.classify,
    lookup: ({ key, conversationId: id }) =>
      db
        .prepare(
          `SELECT 1 FROM messages m JOIN first_receipts f ON m.id=f.id
      WHERE m.id=? AND conversation_id=? AND role='assistant' AND content=f.body`,
        )
        .get(key, id)
        ? "accepted"
        : "unknown",
    publish: ({ key, eventId, conversationId: id }, body) =>
      storage.transaction(() => {
        const scope = privateChats.get(id);
        if (!scope) return "rejected" as const;
        const run = db
          .prepare(
            `SELECT r.id FROM runs r JOIN turn_inputs i ON i.turn_id=r.turn_id
        WHERE i.conversation_id=? AND i.agent_id=? AND i.generation=? AND i.scope_id=? AND i.event_id=? AND r.state='RUNNING'`,
          )
          .get(id, scope.agentId, scope.generation, scope.scopeId, eventId);
        if (!run || !authorize(scope)) return "rejected" as const;
        insert.run(key, id, "assistant", body, new Date().toISOString(), id);
        db.prepare("INSERT INTO execution_messages VALUES(?,?)").run(
          key,
          run.id,
        );
        message(key);
        return "accepted" as const;
      }),
  };
  const workspaces = (host.workspaces ?? []).map((s) =>
    Object.freeze({ ...s }),
  );
  const mail =
    peer && peerScope
      ? new ExecutionMail(db, {
          ...peer,
          identity: () => peer.identity,
          incoming: () => peerScope,
          allow: (s, d, from, target, files) =>
            paired() &&
            authorize(s) &&
            target.type === "agent" &&
            !files.length &&
            (d === "in"
              ? from === peer.remote && target.id === peer.identity
              : from === peer.identity && target.id === peer.remote) &&
            peer.allow(s, d, from, target, files),
        })
      : undefined;
  const files = host.files && resultFiles(db, host.files, scope, authorize);
  if (files)
    app.get<{ Params: { id: string }; Querystring: { encoding?: string } }>(
      "/api/artifacts/:id",
      ({ params, query }, reply) => {
        runtime.queue.check(scope);
        const value = files.download(params.id, lookup);
        if (!value) return reply.code(404).send();
        return sendArtifact(reply, value, query.encoding);
      },
    );
  const isAutomation = (id: string) =>
    !!db
      .prepare("SELECT 1 FROM turns WHERE id=? AND source='automation'")
      .get(id);
  const runtime = new ExecutionRuntime(
    db,
    authorize,
    (origin, thread) => {
      if (directory && directory.allows(origin)) {
        const target = taskScopes.get(thread);
        if (
          !target ||
          !directory.allows(target) ||
          storage.getThread(thread)?.parentThreadId !== origin.conversationId
        )
          throw Error("Workspace unavailable");
        return target;
      }
      const target = workspaces.find((s) => s.conversationId === thread);
      if (
        (origin.conversationId !== id &&
          origin.conversationId !== peerScope?.conversationId) ||
        !target ||
        !authorize(target)
      )
        throw Error("No workspace binding");
      return target;
    },
    mail,
    files,
    receipts,
    {
      transaction: (fn) => storage.transaction(fn),
      message,
      terminal: (a, type) => {
        if (!isAutomation(a.run.turnId)) runEvent(a.scope, a.run.id, type);
        if (directory && a.scope.scopeId === "workspace") {
          const parentId = storage.getThread(
            a.scope.conversationId,
          )?.parentThreadId;
          const parent = parentId && privateChats.get(parentId);
          if (parent && parent.agentId === a.scope.agentId && authorize(parent))
            directory.changed?.(parent);
        }
      },
      claimed: (a) => {
        if (directory?.allows(a.scope)) directory.beforeDispatch(a.run.id);
        if (
          isAutomation(a.run.turnId) ||
          privateChats.get(a.scope.conversationId) !== a.scope
        )
          return;
        const id = a.scope.conversationId;
        const row = db
          .prepare(
            `SELECT i.source_id request,p.body FROM turn_inputs i
          JOIN turn_payloads p USING(turn_id,ordinal) WHERE i.turn_id=? AND i.ordinal=0
          AND i.source_kind='chat' AND NOT EXISTS(SELECT 1 FROM messages WHERE id=i.source_id)`,
          )
          .get(a.run.turnId);
        if (row) {
          insert.run(
            String(row.request),
            id,
            "user",
            String(row.body),
            new Date().toISOString(),
            id,
          );
          message(String(row.request));
        }
        runEvent(a.scope, a.run.id, "run_started");
      },
    },
  );
  for (const target of workspaces) {
    if (target.conversationId === id || target.agentId !== scope.agentId)
      throw Error("Invalid binding");
    runtime.queue.check(target);
  }
  if (peerScope) {
    if (
      peerScope.agentId !== scope.agentId ||
      peerScope.conversationId === id ||
      workspaces.some((w) => w.conversationId === peerScope.conversationId)
    )
      throw Error("Invalid peer binding");
    runtime.queue.check(peerScope);
  }
  const taskScopes = new Map(
    (directory?.scopes("workspace") ?? []).map((s) => [s.conversationId, s]),
  );
  const threads = [
    ...taskScopes.values(),
    ...privateChats.values(),
    ...(peerScope ? [peerScope] : []),
    ...workspaces,
  ];
  runtime.queue.check(scope);
  if (new Set(threads.map((t) => t.conversationId)).size !== threads.length)
    throw Error("Duplicate thread binding");
  // Only serialize attempts for the same conversation. A newly committed
  // input can arrive between an empty claim and its promise settling.
  const active = new Map<ThreadScope, Promise<void>>();
  app.decorate("beginDesktopShutdown", () => active.size === 0);
  const revisit = new Set<ThreadScope>();
  let failed = false;
  const drain = (approvedRun?: string, only?: ThreadScope) => {
    // Recovered turns may mount native tools. onReady precedes the bind.
    if (failed || host.dot || (directory && !app.server.listening)) return;
    for (const thread of threads) {
      if (only && thread !== only) continue;
      if (active.has(thread)) {
        revisit.add(thread);
        continue;
      }
      const work = Promise.resolve()
        .then(async () => {
          if (failed || (thread === peerScope && !paired())) return;
          // Review closure archives settled Bot workspaces in the same transaction.
          if (
            taskScopes.get(thread.conversationId) === thread &&
            storage.getThread(thread.conversationId)?.archivedAt
          ) {
            taskScopes.delete(thread.conversationId);
            threads.splice(threads.indexOf(thread), 1);
            return;
          }
          if (!authorize(thread)) throw Error("Access revoked");
          if (thread === scope && approvedRun) {
            if (!host.approved?.(approvedRun)) throw Error("Approval revoked");
            await runtime.resumeApproved(scope, approvedRun, host.runner);
            return true;
          }
          return !!(await runtime.runNext(
            thread,
            storage.getAgent(thread.agentId)!.providerId,
            host.runner,
          ));
        })
        .catch(() => {
          failed = true;
        })
        .then((progress) => {
          active.delete(thread);
          const again = revisit.delete(thread);
          if (progress) drain();
          else if (again && !failed) drain(undefined, thread);
        });
      active.set(thread, work);
    }
  };
  if (host.dot) {
    const { bridge } = host.dot;
    app.decorate("executionDot", bridge);
    bridge.bindPrivateExecution(storage, id, (messageId, text) => {
      if (failed || !authorize(scope)) throw Error("Unavailable");
      if (messageId && text) return runtime.dotReply(scope, messageId, text);
      return (
        db
          .prepare(
            `SELECT i.source_id messageId,p.body text FROM turn_inputs i JOIN turns t ON t.id=i.turn_id
        JOIN turn_payloads p USING(turn_id,ordinal) WHERE t.state='QUEUED' AND t.legacy_id IS NULL AND i.ordinal=0
        AND i.source_kind='chat' AND i.conversation_id=? AND i.agent_id=? AND i.scope_id=? AND i.generation=? ORDER BY t.rowid LIMIT 1`,
          )
          .get(id, scope.agentId, scope.scopeId, scope.generation) ?? {}
      );
    });

    app.addHook("preClose", async () => {
      await bridge.close();
    });
  }
  if (directory)
    executionTools(app, directory, (ctx, input) => {
      const origin = ctx.wakes[0];
      if (storage.getThread(origin.conversationId)?.kind !== "main")
        throw Error("Main chat required");
      const key = createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex");
      return storage.transaction(() => {
        const prior = db
          .prepare(
            "SELECT b.workspace_id id FROM business_tasks b JOIN work_origins o ON b.id=o.task_id JOIN runs r ON r.turn_id=o.creator WHERE r.id=? AND o.request_key=?",
          )
          .get(ctx.runId, key);
        if (prior)
          return ctx.startTask({
            key,
            title: input.title,
            description: input.description,
            threadId: prior.id,
          });
        const { conversation } = directory.conversation(
          origin.agentId,
          input.newWorkspace,
          origin.conversationId,
          true,
        );
        const child = {
          conversationId: conversation.id,
          agentId: origin.agentId,
          generation: 1,
          scopeId: "workspace",
        };
        taskScopes.set(child.conversationId, child);
        try {
          const task = ctx.startTask({
            key,
            title: input.title,
            description: input.description,
            threadId: child.conversationId,
          });
          storage.afterCommit(() => {
            threads.push(child);
            drain(undefined, child);
          });
          return task;
        } catch (error) {
          taskScopes.delete(child.conversationId);
          throw error;
        }
      });
    });
  app.addHook("onReady", async () => {
    for (const thread of threads) {
      const interrupted = directory && runtime.queue.runningAttempt(thread);
      if (
        directory &&
        interrupted &&
        directory.hasReceipt(interrupted.run.id)
      ) {
        try {
          await runtime.finishRecorded(interrupted, (ctx) =>
            directory.run(ctx, host.routineId, true),
          );
        } catch {
          failed = true;
          return;
        }
      }
      if (!runtime.queue.reconcileRunning(thread, host.reconcile)) {
        failed = true;
        return;
      }
    }
    if (host.dot)
      await host.dot.bridge.mcp.listen({
        host: "127.0.0.1",
        port: host.dot.port,
      });
    host.dot?.bridge.startNotifications();
    drain();
  });
  if (directory) app.addHook("onListen", async () => drain());
  const schedule = (
    ruleId: string,
    eventId: string,
    body: string,
    target: ThreadScope = scope,
  ) => {
    if (failed || !authorize(target)) throw Error("Routine unavailable");
    const turnId = runtime.queue.enqueue({
      ...target,
      source: "automation",
      sourceId: ruleId,
      eventId: "routine:" + eventId,
      body,
    });
    storage.afterCommit(() => drain());
    return turnId;
  };
  if (pollMs) {
    const routines = new RoutineScheduler(storage, {
      enqueueDue: (rule, slot) => {
        const targets = directory
          ? visible().filter(
              (s) =>
                (host.routineId === undefined || rule.id === host.routineId) &&
                s.agentId === rule.agentId &&
                directory.canDispatch(s),
            )
          : [scope];
        if (
          targets.length !== 1 ||
          rule.agentId !== targets[0].agentId ||
          (directory ? !directory.acceptsTarget(rule) : rule.outcomeId) ||
          db
            .prepare(
              `SELECT 1 FROM turn_inputs i JOIN turns t ON i.turn_id=t.id
          WHERE i.source_kind='automation' AND i.source_id=? AND t.state NOT IN ('COMPLETED','CANCELLED','FAILED')`,
            )
            .get(rule.id)
        )
          throw Error("Invalid or busy routine");
        const turnId = schedule(
          rule.id,
          JSON.stringify([rule.id, slot]),
          rule.prompt,
          targets[0],
        );
        if (directory)
          db.prepare("INSERT INTO execution_rule_targets VALUES(?,?)").run(
            turnId,
            rule.outcomeId ?? null,
          );
      },
    });
    app.addHook("onReady", async () => {
      routines.start(pollMs);
      if (directory && !failed) await routines.tick();
    });
    app.addHook("preClose", async () => {
      await routines.stop();
    });
  }
  if (peer && mail)
    app.post(mailPath, async (req, reply) => {
      if (failed) return reply.code(503).send();
      try {
        const status = mail.receive(peer.remote, req.body as Packet);
        drain();
        return { status };
      } catch (error) {
        if (
          error instanceof RangeError &&
          "code" in error &&
          error.code === "INPUT_TOO_LONG" &&
          "actual" in error &&
          typeof error.actual === "number"
        ) {
          const [field, limit] = inputLimits.agentMessage;
          return reply.code(400).send({
            code: error.code,
            field,
            limit,
            actual: error.actual,
            accepted: false,
          });
        }
        return reply.code(403).send();
      }
    });
  app.addHook("preClose", async () => {
    if (directory) {
      failed = true;
      directory.stop();
    }
    while (active.size) await Promise.all([...active.values()]);
  });
  app.post("/api/conversations/:id/resume", async (req, reply) => {
    const parsed = z
      .object({ runId: z.string().uuid() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const { runId } = parsed.data;
    if (!host.approved?.(runId)) return reply.code(403).send();
    if (
      failed ||
      active.has(scope) ||
      !db
        .prepare(
          `SELECT 1 FROM runs r JOIN turn_inputs i ON i.turn_id=r.turn_id
      WHERE r.id=? AND r.state='WAITING_APPROVAL' AND i.source_kind='chat' AND i.conversation_id=?
      AND i.scope_id=? AND i.generation=? AND i.agent_id=?`,
        )
        .get(runId, id, scope.scopeId, scope.generation, scope.agentId)
    )
      return reply.code(409).send();
    drain(runId);
    return reply.code(202).send({ runId });
  });
  app.post("/api/conversations/:id/routine", async (req, reply) => {
    const parsed = z
      .object({
        ruleId: z.string().min(1).max(193),
        eventId: z.string().uuid(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const { ruleId, eventId } = parsed.data;
    if (failed) return reply.code(503).send();
    const rule = db
      .prepare(
        "SELECT prompt FROM routines WHERE id=? AND agent_id=? AND enabled=1",
      )
      .get(ruleId, scope.agentId);
    if (!rule || !host.due?.(ruleId, eventId)) return reply.code(403).send();
    const turnId = schedule(ruleId, eventId, String(rule.prompt));
    return reply.code(202).send({ turnId });
  });
  app.post("/api/conversations/:id/withdraw-queued", async (req, reply) => {
    const parsed = z
      .object({ requestId: z.string().uuid() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const scope = current(req),
      id = scope.conversationId;
    if (
      req.authPrincipal?.kind === "device" &&
      !owned(
        req.authPrincipal.deviceId,
        scope,
        "QUEUED",
        parsed.data.requestId,
      ) &&
      !owned(
        req.authPrincipal.deviceId,
        scope,
        "CANCELLED",
        parsed.data.requestId,
      )
    )
      return reply.code(403).send();
    const status = storage.transaction(() => {
      runtime.queue.check(scope);
      const row = db
        .prepare(
          `SELECT t.id,t.state,t.attempt_count,m.id published FROM turns t
        JOIN turn_inputs i ON i.turn_id=t.id LEFT JOIN messages m ON m.id=i.source_id
        WHERE i.conversation_id=? AND i.agent_id=? AND i.scope_id=? AND i.generation=?
        AND i.ordinal=0 AND i.source_kind='chat' AND i.event_id=? AND t.legacy_id IS NULL`,
        )
        .get(
          id,
          scope.agentId,
          scope.scopeId,
          scope.generation,
          parsed.data.requestId,
        );
      if (!row) return 404;
      if (row.published || row.attempt_count !== 0) return 409;
      if (
        directory &&
        db
          .prepare("SELECT 1 FROM execution_pending_steers WHERE turn_id=?")
          .get(row.id)
      )
        return 409;
      if (row.state === "CANCELLED") return 200;
      if (row.state !== "QUEUED") return 409;
      runtime.queue.withdraw(scope, String(row.id));
      return 200;
    });
    return reply.code(status).send({ withdrawn: status === 200 });
  });
  app.post("/api/conversations/:id/cancel", async (req, reply) => {
    const parsed = z
      .object({ runId: z.string().uuid() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const scope = current(req),
      id = scope.conversationId;
    if (
      req.authPrincipal?.kind === "device" &&
      !owned(req.authPrincipal.deviceId, scope, "RUNNING", parsed.data.runId)
    )
      return reply.code(403).send();
    return { cancelled: runtime.cancelChat(scope, parsed.data.runId) };
  });
  app.post(
    "/api/conversations/:id/prompt",
    { bodyLimit: maxChatRequestBytes },
    async (req, reply) => {
      const scope = current(req),
        id = scope.conversationId;
      const [field, limit] = inputLimits.privateInput;
      if (
        req.body &&
        typeof req.body === "object" &&
        "content" in req.body &&
        typeof req.body.content === "string" &&
        req.body.content.length > limit
      )
        return reply.code(400).send({
          code: "INPUT_TOO_LONG",
          field,
          limit,
          actual: req.body.content.length,
          accepted: false,
        });
      const native =
        directory &&
        req.authPrincipal?.kind === "admin" &&
        directory.allows(current(req));
      const parsed = input.safeParse(
        native &&
          req.body &&
          typeof req.body === "object" &&
          !Array.isArray(req.body) &&
          !("runId" in req.body)
          ? { ...req.body, runId: randomUUID() }
          : req.body,
      );
      if (!parsed.success)
        return reply
          .code(400)
          .send({ message: parsed.error.issues[0].message });
      if (failed) return reply.code(503).send();
      const { runId, content } = parsed.data;
      try {
        const turnId = storage.transaction(() => {
          runtime.queue.check(scope);
          const previous = db
            .prepare(
              "SELECT turn_id FROM turn_inputs WHERE conversation_id=? AND generation=? AND event_id=?",
            )
            .get(id, scope.generation, runId);
          const deferred = db
            .prepare(
              "SELECT 1 FROM turns WHERE conversation_id=? AND state IN ('RUNNING','WAITING','QUEUED','RETRYING')",
            )
            .get(id);
          const mainFollowUp =
            native && parsed.data.allowFollowUp && directory.canDispatch(scope);
          const reviewing =
            mainFollowUp &&
            deferred &&
            db
              .prepare(
                `SELECT 1 FROM turns t JOIN turn_inputs i ON i.turn_id=t.id
            WHERE t.state='RUNNING' AND i.source_kind='resume' AND i.ordinal=0 AND i.conversation_id=? AND i.agent_id=? AND i.scope_id=? AND i.generation=?`,
              )
              .get(id, scope.agentId, scope.scopeId, scope.generation);
          if (
            !previous &&
            deferred &&
            !mainFollowUp &&
            parsed.data.followUpMode === "steer"
          )
            return null;
          const turn = runtime.queue.enqueue({
            ...scope,
            source: "chat",
            sourceId: runId,
            eventId: runId,
            body: content,
          });
          if (req.authPrincipal?.kind === "device") {
            if (!previous)
              db.prepare("INSERT INTO execution_device_inputs VALUES(?,?)").run(
                turn,
                req.authPrincipal.deviceId,
              );
            else if (
              !db
                .prepare(
                  "SELECT 1 FROM execution_device_inputs WHERE turn_id=? AND device_id=?",
                )
                .get(turn, req.authPrincipal.deviceId)
            )
              throw Error("Conflicting delivery");
          }
          if (!previous && (!deferred || reviewing))
            insert.run(
              runId,
              id,
              "user",
              content,
              new Date().toISOString(),
              id,
            );
          if (!previous && (!deferred || reviewing)) message(runId);
          return turn;
        });
        if (turnId === null)
          return reply.code(409).send({
            accepted: false,
            message:
              "Active runner cannot confirm steering. Queue the message instead.",
          });
        drain();
        if (native) {
          // Claim happens in the scheduler microtask. A queued prompt has no Run yet.
          await Promise.resolve();
          const run = db
            .prepare(
              "SELECT id FROM runs WHERE turn_id=? ORDER BY attempt DESC LIMIT 1",
            )
            .get(turnId);
          return reply
            .code(202)
            .send({ requestId: runId, turnId, runId: run?.id });
        }
        return reply.code(202).send({ requestId: runId, turnId });
      } catch (error) {
        if (error instanceof Error && error.message === "Conflicting delivery")
          return reply.code(409).send();
        throw error;
      }
    },
  );
  app.get("/api/conversations/:id/messages", async (req) => {
    const scope = current(req),
      id = scope.conversationId;
    runtime.queue.check(scope);
    const device =
      req.authPrincipal?.kind === "device"
        ? req.authPrincipal.deviceId
        : undefined;
    const messages = history.all(
      scope.scopeId,
      scope.generation,
      scope.agentId,
      id,
      scope.scopeId,
      scope.generation,
      scope.agentId,
    );
    const query = req.query as { historyVersion?: string; compact?: string };
    return {
      ...historyPage(
        MessageSchema.array().parse(
          messages.map((m) =>
            files
              ? { ...m, artifacts: files.refs(String(m.id)) }
              : !device && directory?.allows(scope) && m.role === "assistant"
                ? {
                    ...m,
                    traceSteps: storage.getMessage(String(m.id))?.traceSteps,
                  }
                : m,
          ),
        ),
        {},
        {},
        query.historyVersion,
        undefined,
        query.compact === "1",
      ),
      ...(device && !failed
        ? { cancelRequestId: owned(device, scope, "RUNNING") }
        : {}),
      ...(!device && directory?.allows(scope)
        ? {
            executionVersion: 2,
            taskRows: db
              .prepare(
                `SELECT i.source_id messageId,b.title taskTitle,
              CASE WHEN b.status='COMPLETED' THEN 'delivered' WHEN r.state='COMPLETED' THEN 'received' ELSE 'failed' END stage
              FROM business_tasks b JOIN work_origins o ON b.id=o.task_id
              JOIN turn_inputs i ON i.turn_id=o.creator AND i.ordinal=0 AND i.source_kind='chat'
              JOIN work_results w ON w.task_id=b.id AND w.revision=b.revision JOIN runs r ON r.id=w.run_id
              WHERE b.origin_conversation_id=? AND b.owner_agent_id=? AND o.scope_id=? AND o.generation=?
              AND i.conversation_id=b.origin_conversation_id AND i.agent_id=b.owner_agent_id
              AND i.scope_id=o.scope_id AND i.generation=o.generation ORDER BY b.title,b.id`,
              )
              .all(id, scope.agentId, scope.scopeId, scope.generation),
            interruptedRuns: failed ? directory.interruptedRuns(scope) : [],
            interruptedApprovals: failed
              ? directory.interruptedApprovals(scope)
              : [],
            approvals: directory.approvals(scope),
            queuedPrompts: db
              .prepare(
                `SELECT i.event_id id,p.body content,t.state FROM turns t JOIN turn_inputs i ON i.turn_id=t.id JOIN turn_payloads p USING(turn_id,ordinal)
          WHERE (t.state='QUEUED' OR EXISTS(SELECT 1 FROM execution_pending_steers WHERE turn_id=t.id)) AND t.legacy_id IS NULL AND i.ordinal=0 AND i.source_kind='chat' AND i.scope_id=? AND i.generation=? AND i.agent_id=? AND i.conversation_id=?
          AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=i.event_id) ORDER BY t.rowid`,
              )
              .all(scope.scopeId, scope.generation, scope.agentId, id)
              .map((row) => ({
                id: row.id,
                content: row.content,
                artifacts: [],
                ...(row.state === "QUEUED"
                  ? {
                      status: "queued",
                      steerRunId: directory.steerable(scope)?.runId,
                    }
                  : { status: "failed", deliveryUnknown: true }),
              })),
          }
        : {}),
      executionPending: directory ? active.has(scope) : active.size > 0,
      executionPaused: failed,
    };
  });
  return app;
}
