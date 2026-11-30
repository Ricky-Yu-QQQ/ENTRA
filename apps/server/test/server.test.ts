import { createPublicKey, randomUUID, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DreamAgent, type DreamChange, type DreamModelContext } from "@entra/cognition";
import {
  AgentSchema, ApprovalSchema, ConversationSchema, DeviceSchema, DreamRunSchema, MemoryItemSchema, MessageSchema, PairingPayloadSchema,
  OutcomeSchema, ProviderProfileSchema, RoutineSchema, SkillSchema, TaskEventSchema, TaskRunSchema, TaskSchema,
  TraceMetricsSchema, TraceStepSchema, type Task, type TaskEvent,
} from "@entra/contracts";
import { TailscaleService } from "@entra/core";
import { SimulatedProviderDriver } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEntraServer, type EntraServerOptions } from "../src/app.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

function unavailableTailscale() {
  return new TailscaleService({ platform: "linux", exec: async () => {
    throw Object.assign(new Error("Tailscale is not installed"), { code: "ENOENT" });
  } });
}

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
  return createApp({
    dataDir: join(directory, "data"), simulatedProviders: true, webDir, tailscale: unavailableTailscale(),
    routinePollIntervalMs: 0, ...options,
  });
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

async function cognitionHttp(app: FastifyInstance) {
  await app.ready();
  return async (status: number, request: InjectOptions, token = app.authToken) => {
    const response = await app.inject({ ...request, headers: { authorization: `Bearer ${token}`, ...request.headers } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
}

async function pairDevice(http: Awaited<ReturnType<typeof cognitionHttp>>): Promise<string> {
  const { pairing } = await http(201, {
    method: "POST", url: "/api/pairing/sessions", payload: { tailnetEndpoint: "100.64.0.2:3192" },
  });
  const { pairCode } = PairingPayloadSchema.parse(pairing);
  const { deviceToken } = await http(200, {
    method: "POST", url: "/api/pairing/redeem", payload: { pairCode, name: "Phone", platform: "android" },
  });
  return deviceToken;
}

async function promptForDream(http: Awaited<ReturnType<typeof cognitionHttp>>, conversationId: string, content: string) {
  const { runId } = await http(202, {
    method: "POST", url: `/api/conversations/${conversationId}/prompt`, payload: { content },
  });
  await vi.waitFor(async () => {
    const { run } = await http(200, { url: `/api/runs/${runId}/trace` });
    expect(run.status).toBe("COMPLETED");
  }, { interval: 10, timeout: 3000 });
}

describe("Cognition API", () => {
  it("authenticates memory CRUD, searches the FTS index, and enforces scope and edit precedence", async () => {
    const app = await setup(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
    const http = await cognitionHttp(app);
    const phone = await pairDevice(http);
    const { agents: [agent, otherAgent] } = await http(200, { url: "/api/agents" });
    const url = "/api/memories";
    const fields = { type: "note", title: "Café preferences", content: "Choose toasted cardamom." };
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Memory source" },
    });
    await promptForDream(http, conversation.id, fields.content);
    const { messages: [source] } = await http(200, { url: `/api/conversations/${conversation.id}/messages` });
    const payload = {
      scope: "user.public", ownerId: "user", ...fields, confidence: 0.75,
      sources: [{ transcriptId: conversation.id, messageId: source.id, quote: fields.content }],
    };
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    await http(403, { method: "POST", url, payload: { ...payload, ownerId: "another-user" } }, phone);
    await http(403, { method: "POST", url, payload: { ...payload, scope: "project.shared", ownerId: "unknown-project" } });
    await http(400, { method: "POST", url, payload: { ...payload, confidence: 2 } });
    await http(400, { method: "POST", url, payload: { ...payload, editedBy: "dream" } });
    await http(400, { method: "POST", url, payload: { ...payload, sources: [{ transcriptId: "missing-quote" }] } });
    await http(400, { method: "POST", url, payload: { ...payload, sources: [{ ...payload.sources[0], messageId: "missing" }] } });
    await http(400, { url: `${url}?scope=invalid` });

    const created = MemoryItemSchema.parse((await http(201, { method: "POST", url, payload }, phone)).memory);
    expect(created).toMatchObject({ ...fields, ownerId: "user", version: 1, editedBy: "user", confidence: 0.75 });
    expect(created.sources).toMatchObject([{ ...payload.sources[0], memoryId: created.id }]);
    expect(await http(200, { url }, phone)).toEqual({ memories: [created] });
    expect(await http(200, { url: `${url}?scope=user.public&ownerId=user&q=cafe%20cardamom&agentId=${agent.id}` }))
      .toEqual({ memories: [created] });
    expect(await http(200, { url: `${url}?scope=user.public&ownerId=another-user&q=cardamom` })).toEqual({ memories: [] });
    expect(await http(200, { url: `${url}?q=%20%20` })).toEqual({ memories: [created] });
    expect(await http(200, { url: `${url}?q=card` })).toEqual({ memories: [] });

    const privateFields = { ...fields, scope: "agent.private", ownerId: agent.id, title: "Private cardamom" };
    await http(403, { method: "POST", url, payload: { ...privateFields, agentId: otherAgent.id } }, phone);
    const privateMemory = MemoryItemSchema.parse((await http(201, { method: "POST", url, payload: privateFields })).memory);
    expect(await http(200, { url: `${url}?scope=agent.private&ownerId=${agent.id}&q=cardamom` }, phone))
      .toEqual({ memories: [privateMemory] });
    expect(await http(200, { url: `${url}?scope=agent.private&ownerId=${agent.id}&q=cardamom&agentId=${otherAgent.id}` }))
      .toEqual({ memories: [] });
    await http(404, {
      method: "PATCH", url: `${url}/${privateMemory.id}`, payload: { expectedVersion: 1, agentId: otherAgent.id, title: "Hidden" },
    });

    const item = `${url}/${created.id}`;
    const patch = (expectedVersion: number, content: string, editedBy?: string) => ({
      method: "PATCH" as const, url: item, payload: { expectedVersion, content, ...(editedBy ? { editedBy } : {}) },
    });
    await http(400, patch(0, "Invalid version"));
    await http(400, patch(1, "Automatic edit", "dream"));
    const updated = MemoryItemSchema.parse((await http(200, patch(1, "Choose fresh ginger."), phone)).memory);
    expect(updated).toMatchObject({ id: created.id, title: created.title, content: "Choose fresh ginger.", version: 2, sources: created.sources });
    await http(409, patch(1, "Stale edit"));
    await http(409, { method: "DELETE", url: `${item}?expectedVersion=1` });
    await http(400, { method: "DELETE", url: `${item}?expectedVersion=2.1` });
    expect(await http(200, { url: `${url}?q=ginger` })).toEqual({ memories: [updated] });
    expect(await http(200, { url: `${url}?q=cardamom` })).toEqual({ memories: [privateMemory] });
    expect(await http(200, { method: "DELETE", url: `${item}?expectedVersion=2` }, phone)).toEqual({ deleted: true });
    expect(await http(200, { url: `${url}?q=ginger` })).toEqual({ memories: [] });
    await http(404, { method: "DELETE", url: `${item}?expectedVersion=2` });
    await http(404, patch(2, "Missing item"));
  });

  it("lets a paired device trigger the default Dream provider and records verified transcript citations", async () => {
    vi.stubEnv("ENTRA_DREAM_MODEL_URL", "");
    const app = await setup(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
    const http = await cognitionHttp(app);
    const phone = await pairDevice(http);
    const { agents: [agent, otherAgent] } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Writing preferences" },
    });
    const stable = "I prefer concise release notes.";
    const temporary = "I prefer long release notes for this turn only.";
    const payload = { conversationId: conversation.id };
    const trigger = { method: "POST" as const, url: "/api/dream/trigger", payload };
    expect((await app.inject(trigger)).statusCode).toBe(401);
    expect((await app.inject("/api/dream/runs")).statusCode).toBe(401);
    expect(await http(200, { url: "/api/dream/runs" }, phone)).toEqual({ runs: [] });
    await http(400, { ...trigger, payload: { trigger: "unknown" } });
    await http(404, { ...trigger, payload: { conversationId: "missing" } });
    await http(403, { ...trigger, payload: { ...payload, agentId: otherAgent.id } });
    await promptForDream(http, conversation.id, stable);
    await promptForDream(http, conversation.id, temporary);

    const { messages: [source] } = await http(200, { url: `/api/conversations/${conversation.id}/messages` });
    const { run: record } = await http(200, trigger, phone);
    const run = DreamRunSchema.parse(record);
    expect(run).toMatchObject({ trigger: "manual", status: "completed", transcriptCount: 1, appliedCount: 2, rejectedCount: 0 });
    expect(run.proposals).toHaveLength(2);
    for (const proposal of run.proposals) {
      expect(proposal).toMatchObject({ content: stable, evidenceQuote: stable, evidenceTranscriptId: conversation.id, verified: true, applied: true });
    }
    expect(record).toMatchObject({
      agentId: agent.id,
      proposals: run.proposals.map(() => ({ createdMemoryId: expect.any(String), evidenceMessageId: source.id })),
    });
    expect(await http(200, { url: "/api/dream/runs" })).toEqual({ runs: [record] });
    const { memories } = await http(200, { url: "/api/memories?scope=user.public&q=concise" }, phone);
    expect(MemoryItemSchema.array().parse(memories)).toMatchObject([{
      content: stable, editedBy: "dream", version: 1, sources: [{ transcriptId: conversation.id, messageId: source.id, quote: stable }],
    }]);
    expect(await http(200, { url: "/api/memories?q=long" })).toEqual({ memories: [] });
    const repeated = DreamRunSchema.parse((await http(200, { method: "POST", url: trigger.url, payload: {} })).run);
    expect(repeated).toMatchObject({ trigger: "manual", transcriptCount: 1, appliedCount: 0, proposals: [] });
  });

  it("shares project-scoped memories between agents registered on the same workspace", async () => {
    const workspace = await mkdtemp(join(import.meta.dirname, ".entra-m3-project-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const primary = join(workspace, "primary");
    const outsider = join(workspace, "outsider");
    await Promise.all([mkdir(primary), mkdir(outsider)]);
    const http = await cognitionHttp(await setup());
    const create = async (name: string, workspacePath: string, projectId?: string) =>
      AgentSchema.parse((await http(201, {
        method: "POST", url: "/api/agents", payload: { name, providerId: "simulated", workspacePath, projectId },
      })).agent);
    const a = await create("First", primary);
    const b = await create("Second", primary);
    const c = await create("Third", outsider, "separate-project");
    expect(a.projectId).toBeTruthy();
    expect(b.projectId).toBe(a.projectId);
    expect(c.projectId).toBe("separate-project");
    const { memory } = await http(201, {
      method: "POST", url: "/api/memories",
      payload: { agentId: a.id, scope: "project.shared", ownerId: a.projectId, type: "note", title: "Project", content: "Project fact" },
    });
    expect(await http(200, { url: `/api/memories?agentId=${b.id}` })).toEqual({ memories: [memory] });
    expect(await http(200, { url: `/api/memories?agentId=${c.id}` })).toEqual({ memories: [] });
  });

  it("accepts one background Dream run per active request and audits provider failures", async () => {
    let failProvider: (reason: Error) => void = () => undefined;
    const model = vi.fn(() => new Promise<never>((_, reject) => { failProvider = reject; }));
    const app = await setup(false, { dreamOnRunFinished: false, dreamIntervalMs: 0, dreamProvider: { proposeChanges: model } });
    const http = await cognitionHttp(app);
    const { agents: [, agent] } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Background" },
    });
    await promptForDream(http, conversation.id, "I prefer short summaries.");
    const request = {
      method: "POST" as const, url: "/api/dream/trigger", payload: { agentId: agent.id, background: true },
    };
    try {
      const { run } = await http(202, request);
      expect(run).toMatchObject({ agentId: agent.id, status: "running" });
      expect((await http(202, request)).run.id).toBe(run.id);
      expect(model).toHaveBeenCalledTimes(1);
      failProvider(new Error("Internal provider failure"));
      await vi.waitFor(async () => {
        expect((await http(200, { url: "/api/dream/runs" })).runs).toMatchObject([
          { id: run.id, status: "failed", failureReason: "run_failed" },
        ]);
      });
      model.mockRejectedValueOnce(new Error("Private provider diagnostic"));
      const response = await http(502, { ...request, payload: { agentId: agent.id, background: false } });
      expect(response.message).toMatch(/^Dream run .+ failed$/u);
    } finally {
      failProvider(new Error("Test done"));
    }
  });

  it("audits unsupported and one-off model proposals without writing them to memory", async () => {
    vi.stubEnv("ENTRA_DREAM_MODEL_URL", "https://dream.example.test/v1/");
    vi.stubEnv("ENTRA_DREAM_MODEL", "test-dream-model");
    const modelFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const { model, messages } = JSON.parse(String(init?.body));
      expect(model).toBe("test-dream-model");
      const { destination, transcripts: [transcript] } = JSON.parse(messages[1].content) as DreamModelContext;
      const [stable, temporary] = transcript.messages.filter(({ role }) => role === "user");
      const base = { ...destination, action: "create", type: "profile", evidenceTranscriptId: transcript.id } as const;
      const proposals: DreamChange[] = [
        { ...base, id: "verified", title: stable.content, content: stable.content, evidenceMessageId: stable.id, evidenceQuote: stable.content },
        { ...base, id: "invented", title: "Invented preference", content: "Invented preference", evidenceMessageId: stable.id, evidenceQuote: "Invented quote" },
        { ...base, id: "one-off", title: "Long summaries", content: "Always use long summaries.", evidenceMessageId: temporary.id, evidenceQuote: temporary.content },
      ];
      return Response.json({ choices: [{ message: { content: JSON.stringify({ proposals }) } }] });
    });
    vi.stubGlobal("fetch", modelFetch);
    const app = await setup(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
    const http = await cognitionHttp(app);
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Evidence review" },
    });
    await promptForDream(http, conversation.id, "I prefer short summaries.");
    await promptForDream(http, conversation.id, "I prefer long summaries just this once.");
    const { run: record } = await http(200, {
      method: "POST", url: "/api/dream/trigger", payload: { agentId: agent.id, conversationId: conversation.id, trigger: "event" },
    });
    const run = DreamRunSchema.parse(record);
    expect(modelFetch).toHaveBeenCalledTimes(2);
    expect(modelFetch).toHaveBeenCalledWith("https://dream.example.test/v1/chat/completions", expect.objectContaining({ method: "POST" }));
    expect(run).toMatchObject({ trigger: "event", transcriptCount: 1, appliedCount: 2, rejectedCount: 4 });
    expect(run.proposals.filter(({ applied }) => !applied).map(({ rejectionReason }) => rejectionReason).sort())
      .toEqual(["temporary_request", "temporary_request", "unverified_evidence", "unverified_evidence"]);
    expect(run.proposals.filter(({ applied }) => !applied).every(({ verified }) => !verified)).toBe(true);
    expect(await http(200, { url: "/api/dream/runs" })).toEqual({ runs: [record] });
    const { memories } = await http(200, { url: "/api/memories" });
    expect(MemoryItemSchema.array().parse(memories).map(({ content }) => content))
      .toEqual(["I prefer short summaries.", "I prefer short summaries."]);
  });

  it("schedules Dream runs and clears its interval when the app closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const app = await setup(false, { dreamIntervalMs: 100 });
    const http = await cognitionHttp(app);
    expect(await http(200, { url: "/api/dream/runs" })).toEqual({ runs: [] });
    await vi.advanceTimersByTimeAsync(100);
    const { runs } = await http(200, { url: "/api/dream/runs" });
    expect(DreamRunSchema.array().parse(runs)).toMatchObject([
      { trigger: "schedule", status: "completed" }, { trigger: "schedule", status: "completed" },
    ]);
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("M4 API", () => {
  it("requires authentication on all task, skill, outcome, and routine routes", async () => {
    const app = await setup();
    const requests: InjectOptions[] = [
      { method: "GET", url: "/api/tasks" },
      { method: "POST", url: "/api/tasks" },
      { method: "POST", url: "/api/tasks/example/start" },
      { method: "POST", url: "/api/tasks/example/retry" },
      { method: "POST", url: "/api/tasks/example/cancel" },
      { method: "POST", url: "/api/tasks/example/resume" },
      { method: "GET", url: "/api/tasks/example/events" },
      { method: "GET", url: "/api/skills" },
      { method: "POST", url: "/api/skills" },
      { method: "POST", url: "/api/skills/example/validate" },
      { method: "POST", url: "/api/skills/example/install" },
      { method: "GET", url: "/api/skills/example/versions" },
      { method: "GET", url: "/api/outcomes" },
      { method: "POST", url: "/api/outcomes" },
      { method: "PATCH", url: "/api/outcomes/example" },
      { method: "GET", url: "/api/routines" },
      { method: "POST", url: "/api/routines" },
      { method: "PATCH", url: "/api/routines/example" },
      { method: "POST", url: "/api/routines/example/trigger" },
    ];
    for (const request of requests) {
      const response = await app.inject(request);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(401);
    }
  });

  it("creates, filters, retries, cancels, and resumes tasks with durable run events", async () => {
    const app = await setup(false, { dreamOnRunFinished: false, worktrees: false });
    const http = await cognitionHttp(app);
    const { agents: [agent, other] } = await http(200, { url: "/api/agents" });
    const url = "/api/tasks";
    const fields = { agentId: agent.id, title: "Report review", description: "Review the report." };
    const create = async (payload = fields) => TaskSchema.parse((await http(201, { method: "POST", url, payload })).task);
    const waitForTask = (id: string, status: Task["status"]) => vi.waitFor(async () => {
      const { tasks } = await http(200, { url: `${url}?status=${status}&agentId=${agent.id}` });
      const task = TaskSchema.array().parse(tasks).find((item) => item.id === id);
      expect(task).toBeDefined();
      return task!;
    }, { interval: 10, timeout: 3000 });

    await http(400, { url: `${url}?status=done` });
    await http(400, { url: `${url}?ownerId=user` });
    await http(400, { method: "POST", url, payload: { ...fields, autoStart: "true" } });
    await http(400, { method: "POST", url, payload: { ...fields, maxAttempts: 0 } });
    await http(400, { method: "POST", url, payload: { ...fields, status: "COMPLETED" } });
    await http(404, { method: "POST", url, payload: { ...fields, agentId: "missing" } });
    const draft = await create();
    expect(draft).toMatchObject({ ...fields, priority: "medium", status: "CREATED", attemptCount: 0, maxAttempts: 3 });
    const otherDraft = await create({ ...fields, agentId: other.id });
    expect(await http(200, { url: `${url}?agentId=${other.id}` })).toEqual({ tasks: [otherDraft] });
    expect(await http(200, { url: `${url}?status=CREATED&agentId=${agent.id}` })).toEqual({ tasks: [draft] });
    await http(404, { method: "POST", url: `${url}/missing/start` });
    expect((await http(200, { method: "POST", url: `${url}/${draft.id}/start` })).task)
      .toMatchObject({ id: draft.id, status: "RUNNING", attemptCount: 1 });
    await waitForTask(draft.id, "COMPLETED");
    await http(409, { method: "POST", url: `${url}/${draft.id}/start` });

    vi.spyOn(SimulatedProviderDriver.prototype, "prompt").mockRejectedValueOnce(new Error("Simulated provider failed"));
    const failed = TaskSchema.parse((await http(201, {
      method: "POST", url, payload: { ...fields, autoStart: true, priority: "high", maxAttempts: 2 },
    })).task);
    expect(failed).toMatchObject({ ...fields, status: "QUEUED", priority: "high", maxAttempts: 2 });
    expect(await waitForTask(failed.id, "FAILED")).toMatchObject({ attemptCount: 1, errorMessage: "Simulated provider failed" });
    expect((await http(200, { method: "POST", url: `${url}/${failed.id}/retry`, payload: {} })).task)
      .toMatchObject({ id: failed.id, status: "QUEUED", errorMessage: null });
    expect(await waitForTask(failed.id, "COMPLETED")).toMatchObject({ attemptCount: 2, errorMessage: null });
    await http(409, { method: "POST", url: `${url}/${failed.id}/retry` });

    const { events } = await http(200, { url: `${url}/${failed.id}/events` });
    const history = TaskEventSchema.array().parse(events);
    expect(history.map(({ seq }) => seq)).toEqual(history.map(({ seq }) => seq).sort((a, b) => a - b));
    expect(new Set(history.map(({ taskId }) => taskId))).toEqual(new Set([failed.id]));
    expect(history.filter(({ type }) => type === "task_updated").map(({ payload }) => TaskSchema.parse(payload.task).status))
      .toEqual(["QUEUED", "RUNNING", "FAILED", "RETRYING", "QUEUED", "RUNNING", "COMPLETED"]);
    expect(history.filter(({ type }) => type === "run_failed" || type === "run_finished").map(({ type }) => type))
      .toEqual(["run_failed", "run_finished"]);
    await http(404, { url: `${url}/missing/events` });

    const { task: approvalTask } = await http(201, {
      method: "POST", url, payload: { ...fields, description: "Wait for approval", autoStart: true },
    });
    const { conversationId } = await waitForTask(approvalTask.id, "WAITING_APPROVAL");
    const { task: queued } = await http(201, {
      method: "POST", url, payload: { ...fields, conversationId, autoStart: true },
    });
    expect(await waitForTask(queued.id, "QUEUED")).toMatchObject({ conversationId, attemptCount: 0 });
    await http(409, { method: "POST", url: `${url}/${queued.id}/resume` });
    await http(400, { method: "POST", url: `${url}/${approvalTask.id}/cancel`, payload: { force: true } });
    expect((await http(200, { method: "POST", url: `${url}/${approvalTask.id}/cancel` })).task)
      .toMatchObject({ id: approvalTask.id, status: "CANCELLED" });
    expect((await http(200, { url: `${url}/${approvalTask.id}/events` })).events)
      .toContainEqual(expect.objectContaining({ type: "run_cancelled", taskId: approvalTask.id }));
    expect(await waitForTask(queued.id, "COMPLETED")).toMatchObject({ conversationId, attemptCount: 1 });
  });

  it("validates skills, enforces install scope, and preserves validation status in version history", async () => {
    const http = await cognitionHttp(await setup());
    const { agents: [agent, other] } = await http(200, { url: "/api/agents" });
    const url = "/api/skills";
    const fields = {
      slug: "report-review", name: "Report review", description: "Review reports", scope: "agent.private", ownerId: agent.id,
      markdownContent: "# Report review\n\n## Instructions\n\n1. Verify the quarter totals.",
    };
    await http(400, { url: `${url}?scope=public` });
    await http(400, { url: `${url}?agentId=${agent.id}` });
    await http(400, { method: "POST", url, payload: { ...fields, installedAgentIds: [other.id] } });
    const skill = SkillSchema.parse((await http(201, { method: "POST", url, payload: fields })).skill);
    const global = SkillSchema.parse((await http(201, {
      method: "POST", url, payload: { ...fields, scope: "user.global", ownerId: "user" },
    })).skill);
    expect(skill).toMatchObject({ ...fields, validationStatus: "candidate", currentVersion: 1, installedAgentIds: [] });
    expect(await http(200, { url: `${url}?scope=user.global` })).toEqual({ skills: [{ ...global, mirrorStatus: "synced" }] });
    expect(await http(200, { url: `${url}?ownerId=${agent.id}` })).toEqual({ skills: [{ ...skill, mirrorStatus: "synced" }] });
    expect(await http(200, { url: `${url}?scope=agent.private&ownerId=${agent.id}` })).toEqual({ skills: [{ ...skill, mirrorStatus: "synced" }] });
    expect(await http(200, { url: `${url}?scope=user.global&ownerId=${agent.id}` })).toEqual({ skills: [] });

    const item = `${url}/${skill.id}`;
    await http(400, { method: "POST", url: `${item}/validate`, payload: { expectedKeyword: true } });
    expect(await http(200, {
      method: "POST", url: `${item}/validate`, payload: { samplePrompt: "Review quarter totals", expectedKeyword: "totals" },
    })).toMatchObject({ skill: { id: skill.id, validationStatus: "verified" }, passed: true, details: expect.any(String) });
    expect(await http(403, { method: "POST", url: `${item}/install`, payload: { agentId: other.id } }))
      .toMatchObject({ message: "The skill is outside this agent's scope" });
    expect((await http(200, { method: "POST", url: `${item}/install`, payload: { agentId: agent.id } })).skill)
      .toMatchObject({ id: skill.id, installedAgentIds: [agent.id] });

    const markdownContent = "# Report review";
    expect((await http(201, { method: "POST", url, payload: { ...fields, markdownContent } })).skill)
      .toMatchObject({ id: skill.id, currentVersion: 2, validationStatus: "candidate" });
    expect(await http(200, { method: "POST", url: `${item}/validate` })).toMatchObject({
      skill: { id: skill.id, validationStatus: "rejected" }, passed: false,
      details: "SKILL.md needs a heading and non-empty instructions; Add frontmatter, an instructions section, or a list of steps",
    });
    expect((await http(200, { url: `${item}/versions` })).versions).toEqual(expect.arrayContaining([
      expect.objectContaining({ skillId: skill.id, version: 1, markdownContent: fields.markdownContent, validationStatus: "verified" }),
      expect.objectContaining({ skillId: skill.id, version: 2, markdownContent, validationStatus: "rejected" }),
    ]));
    await http(404, { url: `${url}/missing/versions` });
  });

  it("patches outcomes with the authenticated actor and links routine tasks durably", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-outcomes-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const app = await setup(false, { dataDir, worktrees: false });
    const http = await cognitionHttp(app);
    const phone = await pairDevice(http);
    const { devices: [device] } = await http(200, { url: "/api/devices" });
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const fields = { title: "Weekly report", aim: "Publish accurate figures", needs: ["Quarter totals"] };
    const outcomes = "/api/outcomes";
    const routines = "/api/routines";
    expect(await http(200, { url: outcomes })).toEqual({ outcomes: [] });
    await http(400, { method: "POST", url: outcomes, payload: { ...fields, results: 1 } });
    const outcome = OutcomeSchema.parse((await http(201, { method: "POST", url: outcomes, payload: fields })).outcome);
    expect(outcome).toMatchObject({ ...fields, ownerId: "user", status: "active", results: [], routineIds: [], taskIds: [] });
    const item = `${outcomes}/${outcome.id}`;
    await http(400, { method: "PATCH", url: item, payload: { actor: "spoofed" } }, phone);
    await http(400, { method: "PATCH", url: item, payload: { status: "done" } });
    await http(404, { method: "PATCH", url: item, payload: { taskIds: ["missing"] } });
    await http(404, { method: "PATCH", url: item, payload: { routineIds: ["missing"] } });
    const { outcome: patched } = await http(200, {
      method: "PATCH", url: item, payload: { status: "blocked", results: ["Draft published"] },
    }, phone);
    expect(patched).toMatchObject({ id: outcome.id, ...fields, status: "blocked", results: ["Draft published"] });
    await http(200, { method: "PATCH", url: item, payload: { status: "active" } });

    const input = { agentId: agent.id, outcomeId: outcome.id, title: "Check totals", prompt: "Review totals.", intervalMinutes: 15 };
    expect(await http(200, { url: routines })).toEqual({ routines: [] });
    await http(400, { method: "POST", url: routines, payload: { ...input, intervalMinutes: 1.5 } });
    await http(404, { method: "POST", url: routines, payload: { ...input, outcomeId: "missing" } });
    const routine = RoutineSchema.parse((await http(201, { method: "POST", url: routines, payload: input })).routine);
    expect(routine).toMatchObject({ ...input, enabled: true, nextRunAt: expect.any(String), lastRunAt: null });
    const routineUrl = `${routines}/${routine.id}`;
    await http(400, { method: "PATCH", url: routineUrl, payload: { outcomeId: "missing" } });
    expect((await http(200, { method: "PATCH", url: routineUrl, payload: { enabled: false } })).routine)
      .toMatchObject({ id: routine.id, enabled: false, nextRunAt: null });
    expect((await http(200, { method: "PATCH", url: routineUrl, payload: { enabled: true, intervalMinutes: 30 } })).routine)
      .toMatchObject({ id: routine.id, intervalMinutes: 30, enabled: true, nextRunAt: expect.any(String) });
    const triggered = await http(200, { method: "POST", url: `${routineUrl}/trigger`, payload: {} });
    const task = TaskSchema.parse(triggered.task);
    const updated = RoutineSchema.parse(triggered.routine);
    expect(task).toMatchObject({ agentId: agent.id, outcomeId: outcome.id, title: input.title, description: input.prompt, status: "QUEUED" });
    expect(updated).toMatchObject({ id: routine.id, lastRunAt: expect.any(String), nextRunAt: expect.any(String) });
    expect(Date.parse(updated.nextRunAt!) - Date.parse(updated.lastRunAt!)).toBe(30 * 60_000);
    expect(await http(200, { url: routines })).toEqual({ routines: [updated] });
    expect((await http(200, { url: outcomes })).outcomes)
      .toMatchObject([{ id: outcome.id, routineIds: [routine.id], taskIds: [task.id] }]);

    const direct = TaskSchema.parse((await http(201, {
      method: "POST", url: "/api/tasks",
      payload: { agentId: agent.id, title: "Follow up", description: "Check the draft", outcomeId: outcome.id },
    }, phone)).task);
    await app.close();
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      expect(db.getTask(task.id)).toMatchObject({ id: task.id, outcomeId: outcome.id, attemptCount: 1 });
      expect(db.getOutcome(outcome.id)?.taskIds).toEqual([task.id, direct.id]);
      expect(db.sqlite.prepare("SELECT actor FROM cognition_outcome_audit ORDER BY rowid").all())
        .toEqual([{ actor: device.id }, { actor: "user" }, { actor: "scheduler" }, { actor: "scheduler" }, { actor: device.id }]);
    } finally {
      db.close();
    }
  });

  it("rejects overlapping routine tasks and keeps disabled routines unscheduled", async () => {
    const http = await cognitionHttp(await setup(false, { worktrees: false }));
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { routine } = await http(201, {
      method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Review", prompt: "Wait for approval", intervalMinutes: 10, enabled: false },
    });
    const request = { method: "POST" as const, url: `/api/routines/${routine.id}/trigger` };
    const first = await http(200, request);
    expect(first.routine).toMatchObject({ id: routine.id, lastRunAt: expect.any(String), nextRunAt: null });
    await vi.waitFor(async () => {
      const { tasks } = await http(200, { url: "/api/tasks?status=WAITING_APPROVAL" });
      expect(tasks).toMatchObject([{ id: first.task.id }]);
    });
    await http(409, request);
    expect((await http(200, { url: "/api/tasks" })).tasks).toHaveLength(1);
    await http(200, { method: "POST", url: `/api/tasks/${first.task.id}/cancel` });
    const second = await http(200, request);
    expect(second.task.id).not.toBe(first.task.id);
    await http(409, { method: "POST", url: `/api/tasks/${first.task.id}/retry` });
  });

  it("publishes committed skill, outcome and routine updates over WebSocket", async () => {
    const app = await setup(false, { worktrees: false });
    const http = await cognitionHttp(app);
    const stream = await connect(app, 0);
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { outcome } = await http(201, {
      method: "POST", url: "/api/outcomes", payload: { title: "Reports", aim: "Publish accurate figures" },
    });
    const { routine } = await http(201, {
      method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Review", prompt: "Wait for approval", intervalMinutes: 10 },
    });
    const { skill } = await http(201, {
      method: "POST", url: "/api/skills", payload: {
        slug: "reports", name: "Reports", description: "Reporting", scope: "user.global", ownerId: "user",
        markdownContent: "# Reports\n\n1. Review totals.",
      },
    });
    await http(200, { method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { status: "paused" } });
    await http(200, { method: "POST", url: `/api/skills/${skill.id}/validate` });
    await http(200, { method: "POST", url: `/api/routines/${routine.id}/trigger` });
    await vi.waitFor(() => {
      expect(stream.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "skill_updated", payload: { skill: expect.objectContaining({ id: skill.id, validationStatus: "verified" }) } }),
        expect.objectContaining({ type: "outcome_updated", payload: { outcome: expect.objectContaining({ id: outcome.id, status: "paused" }) } }),
        expect.objectContaining({ type: "routine_updated", payload: { routine: expect.objectContaining({ id: routine.id, lastRunAt: expect.any(String) }) } }),
      ]));
    });
  });

  it("polls due routines from the environment interval and clears the timer at shutdown", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.stubEnv("ENTRA_ROUTINE_INTERVAL_MS", "100");
    const app = await setup(false, { routinePollIntervalMs: undefined, dreamIntervalMs: 0, worktrees: false });
    const http = await cognitionHttp(app);
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { routine } = await http(201, {
      method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Poll report", prompt: "Review the report", intervalMinutes: 1 },
    });
    expect(await http(200, { url: "/api/tasks" })).toEqual({ tasks: [] });
    vi.setSystemTime(new Date(routine.nextRunAt));
    await vi.advanceTimersByTimeAsync(100);
    expect((await http(200, { url: "/api/tasks" })).tasks)
      .toMatchObject([{ title: routine.title, description: routine.prompt, agentId: agent.id, attemptCount: 1 }]);
    const { routines: [updated] } = await http(200, { url: "/api/routines" });
    expect(Date.parse(updated.nextRunAt)).toBeGreaterThan(Date.now());
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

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
    expect(first.events.filter((event) => event.runId === run.runId && event.type === "task_updated")
      .map((event) => TaskSchema.parse(event.payload.task).status)).toEqual(["RUNNING", "COMPLETED"]);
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
    const app = await setup(true, {
      tailscale: new TailscaleService({ exec: async () => ({ stdout: "{}" }) }),
    });
    for (const url of ["/", "/workspaces/conversation", "/workspaces/conversation?open=1"]) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.body).toContain("ENTRA SPA");
    }
    expect((await app.inject("/")).headers["set-cookie"]).toBeUndefined();
    const session = (await app.inject({
      method: "POST", url: "/api/auth/session", payload: { token: app.authToken },
    })).headers["set-cookie"] as string;
    expect(session).toContain("entra_session=");
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Strict");
    expect((await app.inject({ url: "/", remoteAddress: "192.0.2.1" })).headers["set-cookie"]).toBeUndefined();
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

  it("requires explicit admin authentication when Serve status is unknown", async () => {
    const app = await setup(true);
    await app.ready();
    for (const headers of [{}, { authorization: `Bearer ${app.authToken}` }]) {
      expect((await app.inject({ url: "/", headers })).headers["set-cookie"]).toBeUndefined();
    }
    const login = (token: string, origin?: string) => app.inject({
      method: "POST", url: "/api/auth/session", headers: { host: "localhost", ...(origin && { origin }) }, payload: { token },
    });
    const invalid = await login("wrong-token");
    expect(invalid.statusCode).toBe(401);
    expect(invalid.headers["set-cookie"]).toBeUndefined();
    expect((await login(app.authToken, "http://untrusted.example")).statusCode).toBe(403);
    const session = await login(app.authToken);
    expect(session.statusCode).toBe(204);
    expect(session.headers["cache-control"]).toBe("no-store");
    const cookie = (session.headers["set-cookie"] as string).split(";", 1)[0];
    expect(cookie).toBe(`entra_session=${app.authToken}`);
    expect((await app.inject({ url: "/api/devices", headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/", headers: { cookie } })).headers["set-cookie"]).toBeUndefined();
  });

  it("pairs without local credentials and revokes HTTP and WebSocket access immediately", async () => {
    const app = await setup();
    await app.ready();
    const headers = { authorization: `Bearer ${app.authToken}` };
    const endpoint = "100.64.0.1:3192";
    const input = { tailnetEndpoint: endpoint, tailscaleAuthKey: "tskey-auth-test" };
    expect((await app.inject({ method: "POST", url: "/api/pairing/sessions", payload: input })).statusCode).toBe(401);
    const session = await app.inject({ method: "POST", url: "/api/pairing/sessions", headers, payload: input });
    expect(session.statusCode, session.body).toBe(201);
    expect(session.headers["cache-control"]).toBe("no-store");
    expect(session.json().sessionId).toEqual(expect.any(String));
    const pairing = PairingPayloadSchema.parse(session.json().pairing);
    expect(pairing).toMatchObject({ version: 1, tailnetEndpoint: endpoint, tailscaleAuthKey: "tskey-auth-test" });

    const identityUrl = "/api/pairing/identity";
    expect((await app.inject(identityUrl)).statusCode).toBe(400);
    const nonce = "phone + challenge";
    const identity = await app.inject(`${identityUrl}?nonce=${encodeURIComponent(nonce)}`);
    expect(identity.statusCode).toBe(200);
    expect(identity.headers["cache-control"]).toBe("no-store");
    const challenge = identity.json();
    expect(challenge).toMatchObject({ serverPubKey: pairing.serverPubKey, nonce });
    expect(Buffer.from(challenge.publicKeyRaw, "base64url")).toHaveLength(32);
    const key = createPublicKey({ key: Buffer.from(pairing.serverPubKey, "base64url"), format: "der", type: "spki" });
    expect(key.export({ format: "jwk" }).x).toBe(challenge.publicKeyRaw);
    expect(verify(null, Buffer.from(`entra-pair-v1:${nonce}`), key, Buffer.from(challenge.signature, "base64url"))).toBe(true);

    const payload = { pairCode: pairing.pairCode, name: "Phone", platform: "android", tailnetNodeName: "phone" };
    const redeem = () => app.inject({ method: "POST", url: "/api/pairing/redeem", payload });
    const results = await Promise.all([redeem(), redeem()]);
    expect(results.map((response) => response.statusCode).sort()).toEqual([200, 400]);
    const redeemed = results.find((response) => response.statusCode === 200)!;
    expect(redeemed.headers["cache-control"]).toBe("no-store");
    const { device: rawDevice, deviceToken, serverPubKey } = redeemed.json();
    const device = DeviceSchema.parse(rawDevice);
    expect(rawDevice).toEqual(device);
    expect(device).toMatchObject({ name: "Phone", platform: "android", tailnetNodeName: "phone", revoked: false });
    expect(serverPubKey).toBe(pairing.serverPubKey);
    expect(deviceToken).toEqual(expect.any(String));

    const deviceHeaders = { authorization: `Bearer ${deviceToken}`, host: "localhost" };
    expect((await app.inject({ url: "/api/providers", headers: deviceHeaders })).statusCode).toBe(200);
    expect((await app.inject(`/api/providers?token=${deviceToken}`)).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/providers", headers: { cookie: `entra_session=${deviceToken}` } })).statusCode)
      .toBe(401);
    const listed = await app.inject({ url: "/api/devices", headers: deviceHeaders });
    expect(listed.json()).toEqual({ devices: [{ ...device, lastSeenAt: expect.any(String) }] });
    expect((await app.inject({ method: "DELETE", url: "/api/devices/missing", headers })).statusCode).toBe(404);
    const deviceWithAdminCookie = { ...deviceHeaders, cookie: `entra_session=${app.authToken}` };
    const deviceUrl = `/api/devices/${device.id}`;
    for (const route of [
      { method: "POST", url: "/api/pairing/sessions", payload: input },
      { method: "POST", url: "/api/network/tailscale/serve" },
      { method: "DELETE", url: deviceUrl },
    ] as const) {
      expect((await app.inject({ ...route, headers: deviceWithAdminCookie })).statusCode).toBe(403);
    }
    expect((await app.inject({
      method: "POST", url: "/api/auth/session", payload: { token: deviceToken },
    })).statusCode).toBe(401);

    const wsUrl = `/ws?token=${deviceToken}`;
    const wsHeaders = { host: "localhost" };
    const connectDevice = async (path: string, headers: Record<string, string>) => {
      const events: TaskEvent[] = [];
      const socket = await app.injectWS(path, { headers }, {
        onInit: (client) => client.on("message", (data) => {
          events.push(TaskEventSchema.parse(JSON.parse(data.toString()).event));
        }),
      });
      cleanups.push(async () => { socket.terminate(); });
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      return { events, closed };
    };
    const sockets = [await connectDevice(wsUrl, wsHeaders), await connectDevice("/ws", deviceHeaders)];
    const admin = await connect(app, 0);
    const agentId = (await app.inject({ url: "/api/agents", headers })).json().agents[0].id;
    const conversation = await app.inject({
      method: "POST", url: "/api/conversations", headers: deviceHeaders, payload: { agentId, title: "Device session" },
    });
    expect(conversation.statusCode).toBe(201);
    const url = `/api/conversations/${conversation.json().conversation.id}/prompt`;
    const prompt = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url, headers, payload: { content: "Review the workspace" } });
    const before = await prompt(deviceHeaders);
    expect(before.statusCode).toBe(202);
    await vi.waitFor(() => {
      for (const { events } of sockets) {
        expect(events.at(-1)).toMatchObject({ type: "run_finished", runId: before.json().runId });
      }
    });
    const counts = sockets.map(({ events }) => events.length);

    const revoked = await app.inject({ method: "DELETE", url: deviceUrl, headers });
    expect(revoked.statusCode).toBe(200);
    expect(app.websocketServer.clients.size).toBe(1);
    expect(await Promise.all(sockets.map(({ closed }) => closed))).toEqual([4003, 4003]);
    const after = await prompt(headers);
    expect(after.statusCode).toBe(202);
    await admin.wait(after.json().runId, "run_finished");
    expect(sockets.map(({ events }) => events.length)).toEqual(counts);
    expect(revoked.json()).toEqual({ device: { ...device, revoked: true, lastSeenAt: expect.any(String) } });
    expect((await app.inject({ url: "/api/providers", headers: deviceHeaders })).statusCode).toBe(401);
    await expect(app.injectWS(wsUrl, { headers: wsHeaders })).rejects.toThrow("401");
    await expect(app.injectWS("/ws", { headers: deviceHeaders })).rejects.toThrow("401");
    expect((await app.inject({ url: "/api/devices", headers })).json()).toEqual({ devices: [revoked.json().device] });
  });

  it("limits redeem bodies to 4096 bytes and throttles malformed pairing codes", async () => {
    const app = await setup();
    const redeem = (pairCode: string) => app.inject({
      method: "POST", url: "/api/pairing/redeem", payload: { pairCode, name: "Phone", platform: "android" },
    });
    expect((await redeem("A".repeat(4096))).statusCode).toBe(413);
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await redeem("A".repeat(42) + "B")).statusCode).toBe(400);
    }
    const limited = await redeem("A".repeat(43));
    expect(limited.statusCode).toBe(429);
    expect(limited.json().message).toBe("Too many invalid pairing codes");
  });

  it("rejects expired pairing codes and rate-limits anonymous redemption", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T10:00:00Z"));
    const app = await setup();
    await app.ready();
    const headers = { authorization: `Bearer ${app.authToken}` };
    const response = await app.inject({
      method: "POST", url: "/api/pairing/sessions", headers,
      payload: { tailnetEndpoint: "100.64.0.1:3192", ttlSeconds: 1 },
    });
    expect(response.statusCode).toBe(201);
    const { pairCode, expiresAt } = PairingPayloadSchema.parse(response.json().pairing);
    const valid = await app.inject({
      method: "POST", url: "/api/pairing/sessions", headers, payload: { tailnetEndpoint: "100.64.0.1:3192" },
    });
    vi.setSystemTime(new Date(expiresAt));
    const redeem = (remoteAddress = "192.0.2.1") => app.inject({
      method: "POST", url: "/api/pairing/redeem", remoteAddress, payload: { pairCode, name: "Phone", platform: "android" },
    });
    const expired = await redeem();
    expect(expired.statusCode).toBe(400);
    expect(expired.json().message).toMatch(/expired/u);
    for (let attempt = 1; attempt < 9; attempt++) expect((await redeem()).statusCode).toBe(400);
    const success = await app.inject({
      method: "POST", url: "/api/pairing/redeem", remoteAddress: "192.0.2.1",
      payload: { pairCode: valid.json().pairing.pairCode, name: "Phone", platform: "android" },
    });
    expect(success.statusCode).toBe(200);
    expect((await redeem()).statusCode).toBe(400);
    const limited = await redeem();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect((await redeem("192.0.2.2")).statusCode).toBe(400);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await redeem()).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/devices", headers })).json()).toEqual({ devices: [success.json().device] });
  });

  it("registers discovered Tailnet hosts and exposes only raw TCP Serve", async () => {
    let active = false;
    const port = 4321;
    const args = ["serve", `--tcp=${port}`, `tcp://127.0.0.1:${port}`];
    const command = ["tailscale", ...args].join(" ");
    const exec = vi.fn(async (_file: string, cliArgs: string[]) => {
      if (cliArgs[0] === "status") return { stdout: JSON.stringify({
        BackendState: "Running", TailscaleIPs: ["100.64.0.1"], Self: { DNSName: "desktop.example.ts.net." },
      }) };
      if (cliArgs[1] === "status") return { stdout: JSON.stringify(
        active ? { TCP: { [port]: { TCPForward: `127.0.0.1:${port}` } } } : {},
      ) };
      expect(cliArgs).toEqual(args);
      active = true;
      return { stdout: "TCP available\n" };
    });
    const app = await setup(true, { port, tailscale: new TailscaleService({ platform: "linux", exec }) });
    await app.ready();
    const headers = { authorization: `Bearer ${app.authToken}` };
    for (const host of [`100.64.0.1:${port}`, `desktop.example.ts.net:${port}`]) {
      expect((await app.inject({ url: "/api/providers", headers: { ...headers, host } })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: "/health", headers: { host: "100.64.0.1:9999" } })).statusCode).toBe(403);
    const status = () => app.inject({ url: "/api/network/tailscale", headers });
    expect((await status()).json()).toEqual({
      installed: true, running: true, tailnetIp: "100.64.0.1", magicDns: "desktop.example.ts.net",
      serveTcpActive: false, port, commandHint: command,
    });
    const createSession = (payload?: { tailnetEndpoint: string }) =>
      app.inject({ method: "POST", url: "/api/pairing/sessions", headers, payload });
    expect((await createSession()).statusCode).toBe(409);
    expect((await createSession({ tailnetEndpoint: `100.64.0.1:${port}` })).statusCode).toBe(201);
    const url = "/api/network/tailscale/serve";
    expect((await app.inject({ method: "POST", url })).statusCode).toBe(401);
    expect((await app.inject("/")).headers["set-cookie"]).toBeUndefined();
    const serve = await app.inject({ method: "POST", url, headers });
    expect(serve.statusCode).toBe(200);
    expect(serve.json()).toEqual({ active: true, command, output: "TCP available" });
    expect(exec).toHaveBeenCalledWith("tailscale", args);
    expect((await status()).json().serveTcpActive).toBe(true);
    const session = await createSession();
    expect(session.statusCode).toBe(201);
    expect(PairingPayloadSchema.parse(session.json().pairing).tailnetEndpoint).toBe(`100.64.0.1:${port}`);
    expect((await app.inject("/")).headers["set-cookie"]).toBeUndefined();
    expect((await app.inject({ url: "/", headers })).headers["set-cookie"]).toBeUndefined();
    expect((await app.inject({
      method: "POST", url: "/api/auth/session", payload: { token: app.authToken },
    })).headers["set-cookie"]).toContain("entra_session=");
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
    const queuedTask = db.upsertTask({
      id: randomUUID(), agentId: agent.id, title: "Expired claim", description: "Review", status: "QUEUED",
      attemptCount: 0, leaseOwner: randomUUID(), leaseExpiresAt: new Date(0).toISOString(), createdAt: now, updatedAt: now,
    });
    db.upsertTaskRun({
      id: runId, taskId, conversationId, agentId: agent.id, providerId: agent.providerId,
      attempt: 1, status: "RUNNING", startedAt: now,
    });
    db.upsertConversation({ ...conversation, activeRunId: runId });
    const interruptedDream = new DreamAgent({ database: db, files: new LocalFileStore(dataDir) })
      .startRun({ agentId: agent.id, userId: "user", trigger: "manual" });
    db.close();
    const restarted = createApp(options);
    await restarted.ready();
    expect(restarted.authToken).toBe(token);
    const headers = { authorization: `Bearer ${token}` };
    expect((await restarted.inject({ url: `/api/runs/${runId}/trace`, headers })).json().run)
      .toMatchObject({ status: "FAILED", finishedAt: expect.any(String) });
    expect((await restarted.inject({ url: "/api/conversations", headers })).json().conversations)
      .toContainEqual(expect.objectContaining({ id: conversationId, activeRunId: null }));
    expect((await restarted.inject({ url: `/api/tasks/${queuedTask.id}/events`, headers })).json().events)
      .toContainEqual(expect.objectContaining({ type: "task_updated", taskId: queuedTask.id,
        payload: { task: expect.objectContaining({ status: "QUEUED", leaseOwner: null, leaseExpiresAt: null }) } }));
    expect((await restarted.inject({ url: "/api/dream/runs", headers })).json().runs)
      .toMatchObject([{ id: interruptedDream.id, status: "failed", failureReason: "daemon_restarted", finishedAt: expect.any(String) }]);
  });

  it("requeues an interrupted leased task before dispatch and replays recovery over WebSocket", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-leased-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const options = { dataDir, simulatedProviders: true, worktrees: false, tailscale: unavailableTailscale(), routinePollIntervalMs: 0 };
    const first = createApp(options);
    await first.ready();
    await first.close();

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const agent = db.listAgents().find(({ providerId }) => providerId === "simulated")!;
    const now = new Date().toISOString();
    const conversationId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    let cursor: number;
    try {
      const conversation = db.upsertConversation({
        id: conversationId, agentId: agent.id, title: "Interrupted", workspacePath: agent.workspacePath,
        compactionEpoch: 0, createdAt: now, updatedAt: now,
      });
      db.upsertTask({
        id: taskId, conversationId, agentId: agent.id, title: "Interrupted", description: "Review totals",
        status: "RUNNING", attemptCount: 1, maxAttempts: 2, leaseOwner: "previous-daemon",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now, updatedAt: now,
      });
      db.upsertTaskRun({
        id: runId, taskId, conversationId, agentId: agent.id, providerId: agent.providerId,
        attempt: 1, status: "RUNNING", startedAt: now,
      });
      db.upsertConversation({ ...conversation, activeRunId: runId });
      cursor = db.appendEvent({ id: randomUUID(), taskId, runId, conversationId, type: "run_started", payload: {}, createdAt: now }).seq;
    } finally {
      db.close();
    }

    const restarted = createApp(options);
    const http = await cognitionHttp(restarted);
    const stream = await connect(restarted, cursor);
    const failure = await stream.wait(runId, "run_failed");
    expect(failure).toMatchObject({ taskId, payload: { error: "Daemon restarted while the task was active" } });
    const recovered = await stream.wait(runId, "task_updated");
    const queued = TaskSchema.parse(recovered.payload.task);
    expect(queued).toMatchObject({ id: taskId, status: "QUEUED", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null });
    expect(JSON.parse(queued.checkpointJson!)).toMatchObject({ attempt: 1, runId });
    await vi.waitFor(async () => {
      expect((await http(200, { url: "/api/tasks?status=COMPLETED" })).tasks)
        .toMatchObject([{ id: taskId, attemptCount: 2, leaseOwner: null, leaseExpiresAt: null }]);
    });
    const { run } = await http(200, { url: `/api/runs/${runId}/trace` });
    expect(run).toMatchObject({ status: "FAILED", finishedAt: expect.any(String) });
    expect(failure.seq).toBe(cursor + 1);
    expect(recovered.seq).toBe(failure.seq + 1);
    const { events } = await http(200, { url: `/api/tasks/${taskId}/events` });
    const claimed = TaskEventSchema.array().parse(events).find((event) =>
      event.type === "task_updated" && TaskSchema.parse(event.payload.task).attemptCount === 2);
    expect(claimed?.seq).toBeGreaterThan(recovered.seq);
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
