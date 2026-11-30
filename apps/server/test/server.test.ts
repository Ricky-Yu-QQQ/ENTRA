import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentSchema, ApprovalSchema, ConversationSchema, MessageSchema, ProviderProfileSchema,
  TaskEventSchema, TaskRunSchema, TraceMetricsSchema, TraceStepSchema, type TaskEvent,
} from "@entra/contracts";
import { EntraDatabase } from "@entra/storage";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEntraServer, type EntraServerOptions } from "../src/app.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(web = false, options: EntraServerOptions = {}) {
  const directory = await mkdtemp(join(import.meta.dirname, ".entra-server-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const webDir = web ? join(directory, "web") : undefined;
  if (webDir) {
    await mkdir(webDir);
    await writeFile(join(webDir, "index.html"), "<!doctype html><title>ENTRA SPA</title>");
    await writeFile(join(webDir, "main.js"), "console.log('ENTRA');");
    await symlink(join(directory, "data", "local-token"), join(webDir, "local-token"));
    await mkdir(join(webDir, "api"));
    await writeFile(join(webDir, "api", "missing"), "This path belongs to the API.");
  }
  return createApp({ dataDir: join(directory, "data"), simulatedProviders: true, webDir, ...options });
}

function createApp(options: EntraServerOptions) {
  const app = createEntraServer(options);
  app.server.prependListener("upgrade", (request) => {
    // injectWS supplies a number here. A real HTTP upgrade supplies a string.
    const version = request.headers["sec-websocket-version"];
    if (typeof version === "number") request.headers["sec-websocket-version"] = String(version);
  });
  cleanups.push(() => app.close());
  return app;
}

async function startTransport(app: FastifyInstance) {
  const base = await app.listen({ host: "127.0.0.1", port: 0 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    // Some sandboxes deny local binds. injectWS still upgrades and exchanges frames with a ws client.
    return undefined;
  });
  const headers = { Authorization: `Bearer ${app.authToken}` };
  return {
    async http(path: string, status: number, body?: Record<string, unknown>) {
      if (base) {
        const response = await fetch(base + path, body === undefined ? { headers } : {
          method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const json = await response.json();
        expect(response.status, JSON.stringify(json)).toBe(status);
        return json;
      }
      const response = await app.inject(body === undefined ? { url: path, headers }
        : { method: "POST", url: path, headers, payload: body });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    },
    connect: (lastSeq: number) => connect(app, lastSeq, base),
  };
}

async function connect(app: FastifyInstance, lastSeq: number, base?: string) {
  const path = `/ws?lastSeq=${lastSeq}&token=${encodeURIComponent(app.authToken)}`;
  const events: TaskEvent[] = [];
  const notices: unknown[] = [];
  const errors: unknown[] = [];
  const attach = (socket: WebSocket) => {
    const disconnected = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }));
    const close = async () => {
      socket.close();
      await disconnected;
    };
    socket.addEventListener("message", (frame) => {
      try {
        const json = JSON.parse(String(frame.data));
        if (json.type === "sync_required") notices.push(json);
        else events.push(TaskEventSchema.parse(json.event));
      } catch (error) {
        errors.push(error);
      }
    });
    return close;
  };
  let close: (() => Promise<void>) | undefined;
  if (base) {
    const url = new URL(path, base);
    url.protocol = "ws:";
    const socket = new WebSocket(url);
    close = attach(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
    });
  } else {
    await app.injectWS(path, { headers: { host: "127.0.0.1" } },
      { onInit: (socket) => { close = attach(socket); } });
  }
  cleanups.push(close!);
  const wait = (runId: string, type: TaskEvent["type"]) => vi.waitFor(() => {
    expect(errors).toEqual([]);
    const event = events.find((item) => item.runId === runId && item.type === type);
    expect(event).toBeDefined();
    return event!;
  }, { interval: 5, timeout: 3000 });
  return { events, notices, wait, close: close! };
}

describe("Entra server", () => {
  it("streams runs over real WebSockets and replays missed events after reconnect", async () => {
    const app = await setup();
    const { http, connect } = await startTransport(app);
    expect(await http("/health", 200)).toEqual({ ok: true, status: "ok", version: "1.0.0" });
    const providers = ProviderProfileSchema.array().parse((await http("/api/providers", 200)).providers);
    expect(providers.map((profile) => profile.kind)).toEqual(["codex-app-server", "grok-acp", "simulated"]);
    expect(providers.find((profile) => profile.id === "simulated")?.status).toBe("ready");
    const agents = AgentSchema.array().parse((await http("/api/agents", 200)).agents);
    expect(agents.map((agent) => agent.providerId)).toEqual(["simulated", "simulated"]);
    const agent = AgentSchema.parse((await http("/api/agents", 201, {
      name: "Reviewer", providerId: "simulated", role: "Engineer", description: "Reviews changes",
    })).agent);
    expect(agent).toMatchObject({ name: "Reviewer", role: "Engineer", description: "Reviews changes" });
    expect((await http("/api/agents", 200)).agents).toContainEqual(agent);

    const first = await connect(0);
    expect(await http("/api/conversations", 200)).toEqual({ conversations: [] });
    const conversation = ConversationSchema.parse((await http("/api/conversations", 201, {
      agentId: agent.id, title: "Workspace review",
    })).conversation);
    expect(await http("/api/conversations", 200)).toEqual({ conversations: [conversation] });
    const path = `/api/conversations/${conversation.id}`;
    expect(await http(`${path}/messages`, 200)).toEqual({ messages: [] });

    const content = "Review the workspace and show a diff and form";
    const run = await http(`${path}/prompt`, 202, { content });
    expect(run).toEqual({ runId: expect.any(String), taskId: expect.any(String), conversationId: conversation.id });
    expect((await first.wait(run.runId, "message_delta")).payload.delta).toEqual(expect.any(String));
    const tool = await first.wait(run.runId, "tool_call");
    expect(TraceStepSchema.parse(tool.payload.step)).toMatchObject({ kind: "tool", label: "inspect_workspace" });
    expect(TraceStepSchema.parse((await first.wait(run.runId, "tool_update")).payload.step).id)
      .toBe(TraceStepSchema.parse(tool.payload.step).id);
    expect(TraceMetricsSchema.parse((await first.wait(run.runId, "trace_metrics")).payload.metrics)).toBeDefined();
    const finished = await first.wait(run.runId, "run_finished");
    const assistant = MessageSchema.parse(finished.payload.message);
    const deltas = first.events.filter((event) => event.runId === run.runId && event.type === "message_delta");
    expect(assistant).toMatchObject({
      content: deltas.map((event) => event.payload.delta).join(""),
      seq: 2, artifacts: [{ kind: "diff", preview: null }], a2uiSurfaces: [{ version: "0.9.1" }],
    });
    const diff = await app.inject({
      url: `/api/artifacts/${assistant.artifacts[0].id}`, headers: { authorization: `Bearer ${app.authToken}` },
    });
    expect(diff.statusCode).toBe(200);
    expect(diff.headers["content-type"]).toContain("text/x-diff");
    expect(diff.body).toContain("diff --git a/notes.md b/notes.md");
    const stored = MessageSchema.array().parse((await http(`${path}/messages`, 200)).messages);
    expect(stored).toEqual([expect.objectContaining({ role: "user", content, runId: run.runId, seq: 1 }), assistant]);
    const trace = await http(`/api/runs/${run.runId}/trace`, 200);
    expect(TaskRunSchema.parse(trace.run)).toMatchObject({ status: "COMPLETED", taskId: run.taskId });
    expect(trace.traceMetrics).toEqual(assistant.traceMetrics);
    expect(trace.traceSteps).toEqual(assistant.traceSteps);
    await first.close();

    const approvalRun = await http(`${path}/prompt`, 202, { content: "Ask for approval before reviewing" });
    await vi.waitFor(async () => {
      const waiting = await http(`/api/runs/${approvalRun.runId}/trace`, 200);
      expect(waiting.run.status).toBe("WAITING_APPROVAL");
    }, { interval: 10, timeout: 3000 });
    const resumed = await connect(finished.seq);
    const request = await resumed.wait(approvalRun.runId, "approval_requested");
    expect(resumed.events[0]).toMatchObject({ seq: finished.seq + 1, type: "run_started", runId: approvalRun.runId });
    const approval = ApprovalSchema.parse(request.payload.approval);
    expect(approval).toMatchObject({ id: request.payload.approvalId, status: "pending", runId: approvalRun.runId });
    const approvalPath = `/api/approvals/${approval.id}/resolve`;
    const resolution = await http(approvalPath, 200,
      { approved: true, note: "Approved", parameters: { workspace: "demo" } });
    expect(ApprovalSchema.parse(resolution.approval)).toMatchObject({ status: "approved", resolutionNote: "Approved" });
    const resolved = await resumed.wait(approvalRun.runId, "approval_resolved");
    expect(resolved.payload).toMatchObject({ ...resolution, approvalId: approval.id, parameters: { workspace: "demo" } });
    expect(await http(approvalPath, 200, { approved: false })).toEqual(resolution);
    await resumed.wait(approvalRun.runId, "run_finished");
    expect(resumed.events.filter((event) => event.type === "approval_resolved")).toHaveLength(1);

    const cancelRun = await http(`${path}/prompt`, 202, { content: "Wait for approval again" });
    await resumed.wait(cancelRun.runId, "approval_requested");
    expect(await http(`${path}/cancel`, 200, {})).toEqual({ cancelled: true });
    const cancelled = await resumed.wait(cancelRun.runId, "run_cancelled");
    expect(await http(`${path}/cancel`, 200, {})).toEqual({ cancelled: false });
    expect((await http(`/api/runs/${cancelRun.runId}/trace`, 200)).run.status).toBe("CANCELLED");
    expect((await http(`${path}/messages`, 200)).messages.at(-1)).toEqual(cancelled.payload.message);

    const all = await connect(0);
    await all.wait(cancelRun.runId, "run_cancelled");
    const joined = [...first.events, ...resumed.events];
    expect(joined).toEqual(all.events);
    expect(joined.map((event) => event.seq)).toEqual(joined.map((_, index) => index + 1));
    expect(new Set(joined.map(({ id }) => id)).size).toBe(joined.length);
  });

  it("serves SPA routes and assets alongside JSON API errors", async () => {
    const app = await setup(true);
    for (const url of ["/", "/workspaces/conversation", "/workspaces/conversation?open=1"]) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.body).toContain("ENTRA SPA");
    }
    const session = (await app.inject("/")).headers["set-cookie"] as string;
    expect(session).toContain("entra_session=");
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Strict");
    const headers = { cookie: session.split(";", 1)[0] };
    expect((await app.inject({ url: "/api/providers", headers })).statusCode).toBe(200);
    const socket = await app.injectWS("/ws", { headers: { ...headers, host: "localhost", origin: "http://localhost" } });
    socket.terminate();
    expect((await app.inject("/main.js")).body).toBe("console.log('ENTRA');");
    expect((await app.inject("/local-token")).body).not.toContain(app.authToken);
    for (const url of ["/api", "/api/missing", "/api/runs/missing/trace", "/api/conversations/missing/messages",
      "/api/artifacts/missing"]) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(404);
      expect(response.json().message).toEqual(expect.any(String));
    }
    const malformed = await app.inject({
      method: "POST", url: "/api/conversations/example/prompt", headers, payload: { content: "  " },
    });
    expect(malformed.statusCode).toBe(400);
    const cors = await app.inject({ url: "/health", headers: { host: "localhost:8080", origin: "http://localhost:8080" } });
    expect(cors.headers["access-control-allow-origin"]).toBe("http://localhost:8080");
    await expect(app.injectWS("/ws?lastSeq=-1", { headers: { ...headers, host: "127.0.0.1" } })).rejects.toThrow("400");
  });

  it("requires credentials and matches browser origins to the allowed request authority", async () => {
    const app = await setup(false, { authToken: "server-test-token", allowedHosts: ["entra.example:3192"] });
    await app.ready();
    expect(app.authToken).toBe("server-test-token");
    expect((await app.inject("/health")).statusCode).toBe(200);
    for (const url of ["/api/providers", "/%61pi/providers", "/api/missing", "/api/artifacts/missing", "/ws"]) {
      expect((await app.inject(url)).statusCode).toBe(401);
    }
    expect((await app.inject(`/api/providers?token=${app.authToken}`)).statusCode).toBe(401);
    const headers = { authorization: `Bearer ${app.authToken}` };
    expect((await app.inject({ url: "/api/providers", headers: { authorization: "Bearer invalid" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/providers", headers })).statusCode).toBe(200);
    for (const host of ["example.test", "localhost.evil.test", "localhost:65536", "localhost@127.0.0.1"]) {
      expect((await app.inject({ url: "/health", headers: { host } })).statusCode).toBe(403);
    }
    const host = "entra.example:3192";
    const origin = `http://${host}`;
    const sameOrigin = await app.inject({ url: "/api/providers", headers: { ...headers, host, origin } });
    expect(sameOrigin.statusCode).toBe(200);
    expect(sameOrigin.headers["access-control-allow-origin"]).toBe(origin);
    const crossOrigin = await app.inject({ url: "/api/providers", headers: { ...headers, host, origin: "http://localhost:3192" } });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.headers["access-control-allow-origin"]).toBeUndefined();
    await expect(app.injectWS("/ws", { headers: { host } })).rejects.toThrow("401");
    await expect(app.injectWS("/ws?token=invalid", { headers: { host } })).rejects.toThrow("401");
    await expect(app.injectWS(`/ws?token=${app.authToken}`, {
      headers: { host, origin: "http://localhost:3192" },
    })).rejects.toThrow("403");
    const socket = await app.injectWS("/ws", { headers: { ...headers, host, origin } });
    socket.terminate();
  });

  it("persists the token, excludes another daemon, and reconciles interrupted work", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const options = { dataDir, simulatedProviders: true };
    const first = createApp(options);
    await first.ready();
    const token = first.authToken;
    expect((await readFile(join(dataDir, "local-token"), "utf8")).trim()).toBe(token);
    expect((await stat(join(dataDir, "local-token"))).mode & 0o777).toBe(0o600);
    const second = createApp(options);
    await expect(second.ready()).rejects.toThrow("Daemon lock");
    await first.close();

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const agent = db.listAgents()[0];
    const now = new Date().toISOString();
    const conversationId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const conversation = db.upsertConversation({
      id: conversationId, agentId: agent.id, title: "Interrupted", workspacePath: agent.workspacePath,
      compactionEpoch: 0, createdAt: now, updatedAt: now,
    });
    db.upsertTask({
      id: taskId, conversationId, agentId: agent.id, title: "Interrupted", description: "Review", status: "RUNNING",
      attemptCount: 1, createdAt: now, updatedAt: now,
    });
    db.upsertTaskRun({
      id: runId, taskId, conversationId, agentId: agent.id, providerId: agent.providerId,
      attempt: 1, status: "RUNNING", startedAt: now,
    });
    db.upsertConversation({ ...conversation, activeRunId: runId });
    db.close();
    const restarted = createApp(options);
    await restarted.ready();
    expect(restarted.authToken).toBe(token);
    const headers = { authorization: `Bearer ${token}` };
    expect((await restarted.inject({ url: `/api/runs/${runId}/trace`, headers })).json().run)
      .toMatchObject({ status: "FAILED", finishedAt: expect.any(String) });
    expect((await restarted.inject({ url: "/api/conversations", headers })).json().conversations)
      .toMatchObject([{ id: conversationId, activeRunId: null }]);
  });

  it("resets an ahead cursor and replays more than one batch in order", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-replay-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const createdAt = new Date().toISOString();
    db.transaction(() => {
      for (let index = 0; index < 225; index++) {
        db.appendEvent({ id: randomUUID(), type: "task_updated", payload: { index }, createdAt });
      }
    });
    db.close();
    const app = createApp({ dataDir, simulatedProviders: true });
    const { http, connect } = await startTransport(app);
    const stream = await connect(500);
    const agent = (await http("/api/agents", 200)).agents[0];
    const conversation = (await http("/api/conversations", 201, { agentId: agent.id, title: "Replay" })).conversation;
    const run = await http(`/api/conversations/${conversation.id}/prompt`, 202, { content: "Review" });
    const finished = await stream.wait(run.runId, "run_finished");
    expect(stream.notices).toEqual([{ type: "sync_required", reason: "cursor_ahead", lastSeq: 0, maxSeq: 225 }]);
    expect(stream.events.map(({ seq }) => seq)).toEqual(Array.from({ length: finished.seq }, (_, index) => index + 1));
  });
});
