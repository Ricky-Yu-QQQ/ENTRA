import {
  type ExecutionFiles,
  resultFiles,
  sendArtifact,
} from "./execution-files.js";
import { RoutineScheduler } from "@entra/cognition";
import { ExecutionMail, type Packet } from "./execution-mail.js";
import { randomUUID } from "node:crypto";
import type { EntraDatabase } from "@entra/storage";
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
import { historyPage } from "./history-page.js";
import type { ReceiptService } from "./wake.js";

export interface ExecutionHost {
  storage: EntraDatabase;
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
    secret: string;
  };
  authorize: (scope: ThreadScope) => boolean;
  // These checks must come from host evidence, never from request flags.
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
      .some((row) => row.file) ||
    scope.scopeId !== "private" ||
    !authorize(scope)
  )
    throw Error("Requires isolated private execution");
  const peer = host.peer;
  const peerScope = peer && Object.freeze({ ...peer.scope });
  const mailPath = "/api/execution/mail";
  if (
    peer &&
    (!z.string().uuid().safeParse(peer.secret).success ||
      !peer.remote ||
      !peer.identity ||
      peer.remote === peer.identity)
  )
    throw Error("Invalid isolated pairing");
  const token = randomUUID();
  app.decorate("authToken", token);
  app.setErrorHandler((_error, _req, reply) =>
    reply.code(500).send({ message: "Execution unavailable" }),
  );
  app.addHook("onRequest", async (req, reply) => {
    const ws = req.routeOptions.url === "/ws";
    if (
      req.ip !== "127.0.0.1" ||
      (!(ws && (req.query as JournalQuery).token === token) &&
        req.headers.authorization !==
          "Bearer " +
            (peer && req.routeOptions.url === mailPath ? peer.secret : token))
    )
      return reply.code(401).send();
    if (
      (!ws &&
        req.routeOptions.url !== mailPath &&
        req.routeOptions.url !== "/api/artifacts/:id" &&
        (req.params as { id?: string }).id !== scope.conversationId) ||
      !authorize(scope)
    )
      return reply.code(403).send();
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
  const visibleSql = `SELECT m.id,m.conversation_id conversationId,m.seq,m.role,m.content,m.created_at createdAt,x.run_id runId
      FROM messages m LEFT JOIN execution_messages x ON x.message_id=m.id LEFT JOIN runs r ON r.id=x.run_id
      WHERE m.conversation_id=? AND EXISTS(SELECT 1 FROM turn_inputs i WHERE i.conversation_id=m.conversation_id
        AND i.scope_id=? AND i.generation=? AND i.agent_id=? AND (i.source_kind='chat' OR
          (i.source_kind='resume' AND EXISTS(SELECT 1 FROM deliveries d WHERE d.id=m.id AND d.state='closed')))
        AND (i.turn_id=r.turn_id OR (m.role='user' AND i.source_id=m.id)))`;
  const history = db.prepare(visibleSql + " ORDER BY m.seq");
  const one = db.prepare(visibleSql + " AND m.id=?");
  const lookup = (key: string) =>
    one.get(id, scope.scopeId, scope.generation, scope.agentId, key);
  const message = (key: string) => {
    const row = lookup(key);
    if (!row) return;
    const message = MessageSchema.parse(row);
    journal.append({
      id: randomUUID(),
      type: "message_added",
      conversationId: id,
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
            return authorize(scope);
          },
          (event) => {
            if (event.type !== "message_added" || event.conversationId !== id)
              return false;
            const parsed = MessageSchema.safeParse(event.payload.message);
            if (!parsed.success) return false;
            const row = lookup(parsed.data.id);
            return (
              !!row &&
              JSON.stringify(event.payload) ===
                JSON.stringify({ message: MessageSchema.parse(row) })
            );
          },
        );
      },
    );
  });
  const receipts: ReceiptService = {
    classify: host.classify,
    lookup: ({ key }) =>
      db
        .prepare(
          `SELECT 1 FROM messages m JOIN first_receipts f ON m.id=f.id
      WHERE m.id=? AND conversation_id=? AND role='assistant' AND content=f.body`,
        )
        .get(key, id)
        ? "accepted"
        : "unknown",
    publish: ({ key, eventId }, body) =>
      storage.transaction(() => {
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
  const runtime = new ExecutionRuntime(
    db,
    authorize,
    (origin, thread) => {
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
    { transaction: (fn) => storage.transaction(fn), message },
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
  const threads = [scope, ...(peerScope ? [peerScope] : []), ...workspaces];
  runtime.queue.check(scope);
  let pending = Promise.resolve();
  let failed = false;
  let draining = false;
  const drain = (approvedRun?: string) => {
    if (draining) return;
    draining = true;
    pending = pending
      .then(async () => {
        if (failed) return;
        if (approvedRun) {
          if (!host.approved?.(approvedRun)) throw Error("Approval revoked");
          await runtime.resumeApproved(scope, approvedRun, host.runner);
        }
        let progressed;
        do {
          progressed = false;
          for (const thread of threads) {
            if (!authorize(scope)) throw Error("Access revoked");
            if (
              await runtime.runNext(
                thread,
                String(provider.provider_id),
                host.runner,
              )
            )
              progressed = true;
          }
        } while (progressed);
      })
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        draining = false;
      });
  };
  const schedule = (ruleId: string, eventId: string, body: string) => {
    if (failed || !authorize(scope)) throw Error("Routine unavailable");
    const turnId = runtime.queue.enqueue({
      ...scope,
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
        if (
          rule.agentId !== scope.agentId ||
          rule.outcomeId ||
          db
            .prepare(
              `SELECT 1 FROM turn_inputs i JOIN turns t ON i.turn_id=t.id
          WHERE i.source_kind='automation' AND i.source_id=? AND t.state NOT IN ('COMPLETED','CANCELLED','FAILED')`,
            )
            .get(rule.id)
        )
          throw Error("Invalid or busy routine");
        schedule(rule.id, JSON.stringify([rule.id, slot]), rule.prompt);
      },
    });
    app.addHook("onReady", async () => {
      routines.start(pollMs);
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
  app.addHook("onClose", async () => {
    await pending;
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
      draining ||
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
  app.post("/api/conversations/:id/cancel", async (req, reply) => {
    const parsed = z
      .object({ runId: z.string().uuid() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    return { cancelled: runtime.cancelChat(scope, parsed.data.runId) };
  });
  app.post(
    "/api/conversations/:id/prompt",
    { bodyLimit: maxChatRequestBytes },
    async (req, reply) => {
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
      const parsed = input.safeParse(req.body);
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
          const turn = runtime.queue.enqueue({
            ...scope,
            source: "chat",
            sourceId: runId,
            eventId: runId,
            body: content,
          });
          if (!previous)
            insert.run(
              runId,
              id,
              "user",
              content,
              new Date().toISOString(),
              id,
            );
          if (!previous) message(runId);
          return turn;
        });
        drain();
        return reply.code(202).send({ requestId: runId, turnId });
      } catch (error) {
        if (error instanceof Error && error.message === "Conflicting delivery")
          return reply.code(409).send();
        throw error;
      }
    },
  );
  app.get("/api/conversations/:id/messages", async (req) => {
    runtime.queue.check(scope);
    const messages = history.all(
      id,
      scope.scopeId,
      scope.generation,
      scope.agentId,
    );
    const query = req.query as { historyVersion?: string };
    return {
      ...historyPage(
        MessageSchema.array().parse(
          messages.map((m) =>
            files ? { ...m, artifacts: files.refs(String(m.id)) } : m,
          ),
        ),
        {},
        {},
        query.historyVersion,
      ),
      executionPending: draining,
      executionPaused: failed,
    };
  });
  return app;
}
