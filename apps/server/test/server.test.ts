import { legacyFixture } from "./legacy-database.js";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DreamAgent, type DreamChange, type DreamModelContext } from "@entra/cognition";
import {
  A2uiSurfaceSchema, AgentSchema, ApprovalSchema, ConversationSchema, DeviceSchema, DreamRunSchema, MemoryItemSchema,
  MessageSchema, PairingPayloadSchema,
  OutcomeSchema, ProviderProfileSchema, RoutineSchema, SkillSchema, TaskEventSchema, TaskRunSchema, TaskSchema,
  TraceMetricsSchema, TraceStepSchema, WorkspaceInviteSchema, type Task, type TaskEvent,
} from "@entra/contracts";
import { ConversationService, TailscaleService } from "@entra/core";
import { AcpDriver, DockerSandboxExecutor, SimulatedProviderDriver } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import serverPackage from "../package.json" with { type: "json" };
import { createEntraServer, type EntraServerOptions } from "../src/app.js";
import { writeApkDelta } from "../../android/scripts/apk-delta.js";

const cleanups: (() => Promise<void>)[] = [];
const waitFor = <T>(
  callback: () => T | Promise<T>,
  options?: { timeout?: number; interval?: number },
) => vi.waitFor(callback, { timeout: 5_000, ...options });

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

async function createTestAgent(app: FastifyInstance, name = "Fixture assistant") {
  const http = await cognitionHttp(app);
  return AgentSchema.parse((await http(201, {
    method: "POST", url: "/api/agents",
    payload: { name, providerId: "simulated", memoryScopes: ["user.public", "agent.private"] },
  })).agent);
}

async function setupWithAgents(web = false, options: EntraServerOptions = {}) {
  const app = await setup(web, options);
  await createTestAgent(app, "Fixture author");
  await createTestAgent(app, "Fixture reviewer");
  return app;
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

async function connect(app: FastifyInstance, lastSeq: number, base?: string, journalGeneration?: string) {
  const params = new URLSearchParams({ lastSeq: String(lastSeq), token: app.authToken });
  if (journalGeneration) params.set("journalGeneration", journalGeneration);
  const path = `/ws?${params}`;
  const events: TaskEvent[] = [];
  const notices: unknown[] = [];
  const errors: unknown[] = [];
  const metadata: { journalGeneration: string; maxSeq: number; lastSeq: number }[] = [];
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
        else if (json.type === "journal") metadata.push(json);
        else {
          expect(json.journalGeneration).toBe(metadata[0]?.journalGeneration);
          events.push(TaskEventSchema.parse(json.event));
        }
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
  const wait = (runId: string, type: TaskEvent["type"]) => waitFor(() => {
    expect(errors).toEqual([]);
    const event = events.find((item) => item.runId === runId && item.type === type);
    expect(event).toBeDefined();
    return event!;
  }, { interval: 5, timeout: 3000 });
  return { events, notices, metadata, wait, close: close! };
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
  await waitFor(async () => {
    const { run } = await http(200, { url: `/api/runs/${runId}/trace` });
    expect(run.status).toBe("COMPLETED");
  }, { interval: 10, timeout: 3000 });
}

describe("Cognition API", () => {
  it("authenticates memory CRUD, searches the FTS index, and enforces scope and edit precedence", async () => {
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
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
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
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

  it("keeps each agent's private records, shared skill installations and historical bookmarks in scope", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-agent-skills-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const app = await setupWithAgents(false, { dataDir, worktrees: false });
    const http = await cognitionHttp(app);
    const { agents: [a, b] } = await http(200, { url: "/api/agents" });
    const aSkills = "/api/agents/" + a.id + "/skills", bSkills = "/api/agents/" + b.id + "/skills";
    const draft = { slug: "proofread", name: "Draft review", description: "Review a draft", scope: "agent.private",
      ownerId: a.id, markdownContent: "# Review\n\n## Instructions\n1. Read the draft carefully." };
    const { skill } = await http(201, { method: "POST", url: aSkills + "?expectedVersion=0", payload: draft });
    const { skill: second } = await http(201, { method: "POST", url: bSkills, payload: { ...draft, ownerId: b.id } });
    expect(second.id).not.toBe(skill.id);
    await http(403, { method: "POST", url: bSkills, payload: draft });
    const { skill: shared } = await http(201, { method: "POST", url: aSkills, payload: { ...draft, scope: "user.global", ownerId: "user" } });
    const { task } = await http(201, { method: "POST", url: "/api/tasks", payload: { agentId: b.id, title: "Review", description: "Review a note" } });
    await http(404, { method: "POST", url: aSkills, payload: { ...draft, scope: "user.global", ownerId: "user", sourceTaskId: task.id } });
    await http(200, { method: "POST", url: aSkills + "/" + shared.id + "/installation" });
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      db.recordSkillUsage({ id: randomUUID(), skillId: shared.id, agentId: a.id, type: "retrieved", createdAt: new Date().toISOString() });
    } finally { db.close(); }
    const list = async (base: string) => SkillSchema.array().parse((await http(200, { url: base })).skills);
    const forA = await list(aSkills), forB = await list(bSkills);
    expect(forA.map((s) => s.id).sort()).toEqual([skill.id, shared.id].sort());
    expect(forB.map((s) => s.id).sort()).toEqual([second.id, shared.id].sort());
    expect(forA.find((s) => s.id === shared.id)).toMatchObject({ installedAgentIds: [a.id], metrics: { retrievedCount: 1 } });
    expect(forB.find((s) => s.id === shared.id)).toMatchObject({ installedAgentIds: [], metrics: { retrievedCount: 0 } });
    const otherPath = bSkills + "/" + skill.id;
    await http(404, { url: otherPath + "/versions" });
    await http(404, { method: "POST", url: otherPath + "/validate" });
    await http(404, { method: "POST", url: otherPath + "/installation" });
    await http(404, { method: "DELETE", url: otherPath + "/installation" });
    await http(200, { method: "POST", url: bSkills + "/" + shared.id + "/installation" });
    await http(200, { method: "DELETE", url: bSkills + "/" + shared.id + "/installation" });
    expect((await list(aSkills)).find((s) => s.id === shared.id)?.installedAgentIds).toEqual([a.id]);
    expect((await list(aSkills)).find((s) => s.id === skill.id)).toMatchObject({ currentVersion: 1, validationStatus: "candidate" });
    expect(await http(200, { url: "/api/agent-links/skills/" + skill.id + "?agentId=" + b.id })).toEqual({ agentId: a.id });
    expect(await http(200, { url: "/api/agent-links/skills/" + shared.id + "?agentId=" + b.id })).toEqual({ agentId: b.id });
    const { memory } = await http(201, { method: "POST", url: "/api/memories",
      payload: { agentId: a.id, ownerId: a.id, scope: "agent.private", type: "note", title: "Private", content: "Private note" } });
    await http(404, { method: "DELETE", url: "/api/memories/" + memory.id + "?expectedVersion=1&agentId=" + b.id });
    expect(await http(200, { url: "/api/agent-links/memory/" + memory.id + "?agentId=" + b.id })).toEqual({ agentId: a.id });
    expect((await app.inject(aSkills)).statusCode).toBe(401);
    expect((await app.inject("/api/agent-links/skills/" + skill.id)).statusCode).toBe(401);
  });

  it("consolidates only the selected agent's transcripts into private memory by default and keeps its audit separate", async () => {
    vi.stubEnv("ENTRA_DREAM_MODEL_URL", "");
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
    const http = await cognitionHttp(app);
    const { agents: [a, b] } = await http(200, { url: "/api/agents" });
    const { conversation: chat } = await http(201, { method: "POST", url: "/api/conversations", payload: { agentId: a.id, title: "Drafts" } });
    await http(404, { method: "POST", url: "/api/memories", payload: { agentId: b.id, ownerId: b.id, scope: "agent.private",
      title: "Review", content: "Note", type: "note", sources: [{ transcriptId: chat.id, quote: "A's note" }] } });
    await promptForDream(http, chat.id, "I prefer short summaries.");
    const aRuns = "/api/agents/" + a.id + "/dream/runs", bRuns = "/api/agents/" + b.id + "/dream/runs";
    await http(403, { method: "POST", url: bRuns, payload: { conversationId: chat.id } });
    await http(400, { method: "POST", url: bRuns, payload: { agentId: a.id } });
    const { run } = await http(200, { method: "POST", url: aRuns, payload: { conversationId: chat.id } });
    expect(run).toMatchObject({ agentId: a.id, scope: "agent.private", appliedCount: 1, proposals: [{ scope: "agent.private", ownerId: a.id }] });
    expect(await http(200, { url: "/api/memories?agentId=" + b.id })).toEqual({ memories: [] });
    expect(await http(200, { url: aRuns })).toEqual({ runs: [run] });
    expect(await http(200, { url: bRuns })).toEqual({ runs: [] });
    expect(await http(200, { url: "/api/agent-links/dream/" + run.id + "?agentId=" + b.id })).toEqual({ agentId: a.id });
    const { run: explicit } = await http(200, { method: "POST", url: aRuns, payload: { scope: "user.public", conversationId: chat.id } });
    expect(explicit.proposals).toMatchObject([{ scope: "user.public", ownerId: "user" }]);
    const { agent: limited } = await http(201, { method: "POST", url: "/api/agents",
      payload: { name: "Private only", providerId: "simulated", memoryScopes: ["agent.private"] } });
    await http(403, { method: "POST", url: "/api/agents/" + limited.id + "/dream/runs", payload: { scope: "user.public" } });
    expect((await app.inject(aRuns)).statusCode).toBe(401);
  });

  it("accepts one background Dream run per active request and audits provider failures", async () => {
    let failProvider: (reason: Error) => void = () => undefined;
    const model = vi.fn(() => new Promise<never>((_, reject) => { failProvider = reject; }));
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, dreamIntervalMs: 0, dreamProvider: { proposeChanges: model } });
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
      await waitFor(async () => {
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
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, dreamIntervalMs: 0 });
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

  it("schedules only the new messages after each idle boundary", async () => {
    const model = vi.fn(async (_input: unknown) => []);
    const app = await setupWithAgents(false, { dreamProvider: { proposeChanges: model }, dreamIntervalMs: 50 });
    const http = await cognitionHttp(app);
    const { agents: [, agent] } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Idle" },
    });
    for (const [i, text] of ["first unique instruction", "second unique instruction"].entries()) {
      await promptForDream(http, conversation.id, text);
      await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(i+1), {timeout:3000});
      expect(JSON.stringify(model.mock.calls[i])).toContain(text);
    }
    expect(JSON.stringify(model.mock.calls[1])).not.toContain("first unique instruction");
  });

  it("never schedules a whole-history Dream without new messages or a configured model", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const app = await setupWithAgents(false, { dreamIntervalMs: 100 });
    const http = await cognitionHttp(app);
    expect(await http(200, { url: "/api/dream/runs" })).toEqual({ runs: [] });
    await vi.advanceTimersByTimeAsync(100);
    const { runs } = await http(200, { url: "/api/dream/runs" });
    expect(DreamRunSchema.array().parse(runs)).toEqual([]);
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("M4 API", () => {
  it("stores one workspace approval for both chats and delivers only the first decision", async () => {
    const app = await setupWithAgents(false, { worktrees: false });
    const resolve = vi.spyOn(SimulatedProviderDriver.prototype, "resolveApproval");
    const http = await cognitionHttp(app);
    const phone = await pairDevice(http);
    const { agents: [agent, other] } = await http(200, { url: "/api/agents" });
    const create = (agentId: string) => http(201, { method: "POST", url: "/api/conversations", payload: { agentId, title: "Main" } });
    const { conversation: main } = await create(agent.id);
    const { conversation: unrelated } = await create(other.id);
    const { conversation: workspace } = await http(201, {
      method: "POST", url: `/api/conversations/${main.id}/side-threads`, payload: { title: "Package inspection" },
    });
    const stream = await connect(app, 0);
    const start = () => http(202, { method: "POST", url: `/api/conversations/${workspace.id}/prompt`, payload: { content: "Ask for approval" } });
    const messages = (id: string, token?: string) => http(200, { url: `/api/conversations/${id}/messages` }, token);
    const { runId } = await start();
    const { payload: { approvalId } } = await stream.wait(runId, "approval_requested");
    const left = await messages(main.id);
    const right = await messages(workspace.id, phone);
    expect(left.approvals).toEqual(right.approvals);
    expect(left.approvals).toMatchObject([{ id: approvalId, runId, conversationId: workspace.id, status: "pending" }]);
    const notice = left.messages.find((row: { assistantInteraction?: { approvalId: unknown } }) => row.assistantInteraction?.approvalId === approvalId);
    expect(notice).toMatchObject({ assistantInteraction: { approvalId, peerAgentId: agent.id, peerConversationId: workspace.id } });
    expect(right.messages).toContainEqual(expect.objectContaining({
      id: notice.assistantInteraction.peerMessageId,
      assistantInteraction: expect.objectContaining({ approvalId, peerMessageId: notice.id }),
    }));
    expect((await messages(unrelated.id)).approvals).toBeUndefined();
    const { conversation: fork } = await http(201, {
      method: "POST", url: `/api/conversations/${workspace.id}/side-threads`, payload: { title: "Fork", branchMessageId: notice.assistantInteraction.peerMessageId },
    });
    expect((await messages(fork.id)).approvals).toBeUndefined();

    const url = `/api/approvals/${approvalId}/resolve`;
    const decisions = await Promise.all([
      http(200, { method: "POST", url, payload: { approved: true } }),
      http(200, { method: "POST", url, payload: { approved: false } }, phone),
    ]);
    expect(decisions[0].approval.status).toBe(decisions[1].approval.status);
    expect(resolve).toHaveBeenCalledTimes(1);
    await stream.wait(runId, "run_finished");
    expect((await messages(main.id)).approvals).toMatchObject([{ id: approvalId, status: decisions[0].approval.status }]);
    expect((await messages(workspace.id, phone)).approvals).toEqual((await messages(main.id)).approvals);

    const next = await start();
    const pending = await stream.wait(next.runId, "approval_requested");
    await http(200, { method: "POST", url: `/api/conversations/${workspace.id}/cancel`, payload: { runId: next.runId } });
    await stream.wait(next.runId, "run_cancelled");
    expect((await messages(main.id)).approvals).toContainEqual(expect.objectContaining({ id: pending.payload.approvalId, status: "rejected" }));
    expect((await messages(workspace.id)).approvals).toEqual((await messages(main.id)).approvals);
  });

  it("requires authentication on all task, skill, outcome, and routine routes", async () => {
    const app = await setup();
    const requests: InjectOptions[] = [
      { method: "GET", url: "/api/tasks" },
      { method: "POST", url: "/api/tasks" },
      { method: "POST", url: "/api/tasks/example/updates" },
      { method: "POST", url: "/api/tasks/example/start" },
      { method: "POST", url: "/api/tasks/example/retry" },
      { method: "POST", url: "/api/tasks/example/cancel" },
      { method: "POST", url: "/api/tasks/example/resume" },
      { method: "GET", url: "/api/tasks/example/events" },
      { method: "GET", url: "/api/skills" },
      { method: "GET", url: "/api/usage?days=7" },
      { method: "DELETE", url: "/api/skills/example/installations/example" },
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
    const app = await setupWithAgents(false, { dreamOnRunFinished: false, worktrees: false });
    const http = await cognitionHttp(app);
    const { agents: [agent, other] } = await http(200, { url: "/api/agents" });
    const url = "/api/tasks";
    const fields = { agentId: agent.id, title: "Report review", description: "Review the report." };
    const create = async (payload = fields) => TaskSchema.parse((await http(201, { method: "POST", url, payload })).task);
    const waitForTask = (id: string, status: Task["status"]) => waitFor(async () => {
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
    const http = await cognitionHttp(await setupWithAgents());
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
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await http(200, { method: "DELETE", url: `${item}/installations/${agent.id}` })).skill)
        .toMatchObject({ id: skill.id, currentVersion: 1, installedAgentIds: [] });
    }
    await http(409, { method: "POST", url: `${url}?expectedVersion=0`, payload: fields });

    const markdownContent = "# Report review";
    expect((await http(201, { method: "POST", url: `${url}?expectedVersion=1`, payload: { ...fields, markdownContent } })).skill)
      .toMatchObject({ id: skill.id, currentVersion: 2, validationStatus: "candidate" });
    await http(409, { method: "POST", url: `${url}?expectedVersion=1`, payload: fields });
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
    const app = await setupWithAgents(false, { dataDir, worktrees: false });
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
    expect((await http(200, { url: "/api/tasks" })).tasks).toMatchObject([{ id: direct.id, source: "task" }]);
    await waitFor(async () => {
      expect((await http(200, { url: `${routineUrl}/runs` })).runs).toMatchObject([{
        task: { id: task.id, status: "COMPLETED", source: "automation" },
        result: { runId: expect.any(String), messageId: expect.any(String), summary: expect.any(String) },
      }]);
    });
    const index = await http(200, { url: "/api/conversations?threads=1" });
    const [{result}] = (await http(200, { url: `${routineUrl}/runs` })).runs;
    expect(result.conversationId).toBeTruthy();
    for (const list of [index.conversations,index.threads])
      expect(list).not.toContainEqual(expect.objectContaining({id:result.conversationId}));
    await app.close();
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      expect(db.getTask(task.id)).toMatchObject({ id: task.id, outcomeId: outcome.id, attemptCount: 1 });
      expect(db.sqlite.prepare("SELECT rule_id,trigger_id,turn_id FROM automation_runs").all())
        .toEqual([{rule_id:routine.id,trigger_id:task.id,turn_id:"turn:"+task.id}]);
      expect(db.sqlite.prepare("SELECT id FROM business_tasks").all()).toEqual([{id:direct.id}]);
      expect(db.getOutcome(outcome.id)?.taskIds).toEqual([task.id, direct.id]);
      expect(db.sqlite.prepare("SELECT actor FROM cognition_outcome_audit ORDER BY rowid").all())
        .toEqual([{ actor: device.id }, { actor: "user" }, { actor: "scheduler" }, { actor: "scheduler" }, { actor: device.id }]);
    } finally {
      db.close();
    }
  });

  it("rejects overlapping routine tasks and keeps disabled routines unscheduled", async () => {
    const prompt = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
    const http = await cognitionHttp(await setupWithAgents(false, { worktrees: false }));
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { routine } = await http(201, {
      method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Review", prompt: "Wait for approval", intervalMinutes: 10, enabled: false },
    });
    const request = { method: "POST" as const, url: `/api/routines/${routine.id}/trigger` };
    const first = await http(200, request);
    expect(first.routine).toMatchObject({ id: routine.id, lastRunAt: expect.any(String), nextRunAt: null });
    await waitFor(async () => {
      const { runs } = await http(200, { url: `/api/routines/${routine.id}/runs` });
      expect(runs).toMatchObject([{ task: { id: first.task.id, status: "WAITING_APPROVAL", conversationId: expect.any(String) }, result: null }]);
    });
    expect(prompt.mock.lastCall?.[1].text).toContain('"status":{"source":"routine"}');
    await http(409, request);
    expect((await http(200, { url: "/api/tasks" })).tasks).toHaveLength(0);
    await http(200, { method: "POST", url: `/api/tasks/${first.task.id}/cancel` });
    const second = await http(200, request);
    expect(second.task.id).not.toBe(first.task.id);
    await http(409, { method: "POST", url: `/api/tasks/${first.task.id}/retry` });
  });

  it("publishes committed skill, outcome and routine updates over WebSocket", async () => {
    const app = await setupWithAgents(false, { worktrees: false });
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
    await waitFor(() => {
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
    const app = await setupWithAgents(false, { routinePollIntervalMs: undefined, dreamIntervalMs: 0, worktrees: false });
    const http = await cognitionHttp(app);
    const { agents: [agent] } = await http(200, { url: "/api/agents" });
    const { routine } = await http(201, {
      method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Poll report", prompt: "Review the report", intervalMinutes: 1 },
    });
    expect(await http(200, { url: "/api/tasks" })).toEqual({ tasks: [] });
    vi.setSystemTime(new Date(routine.nextRunAt));
    await vi.advanceTimersByTimeAsync(100);
    expect((await http(200, { url: `/api/routines/${routine.id}/runs` })).runs)
      .toMatchObject([{ task: { title: routine.title, description: routine.prompt, agentId: agent.id, attemptCount: 1 } }]);
    const { routines: [updated] } = await http(200, { url: "/api/routines" });
    expect(Date.parse(updated.nextRunAt)).toBeGreaterThan(Date.now());
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("M5 API", () => {
  it("registers an external ACP profile and runs a scoped session using its explicit Docker backend", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-acp-"));
    vi.stubEnv("PATH", directory);
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const docker = join(directory, "docker.cjs");
    await writeFile(docker, "#!" + process.execPath + "\n" + String.raw`
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
if (["info", "rm", "ps"].includes(args[0])) process.exit(0);
assert.equal(args[0], "run");
assert.ok(args.includes("--read-only") && args.includes("--network=none") && args.includes("-i"));
assert.deepEqual(args.slice(args.indexOf("--") + 1), ["external-acp:test", "external-agent", "start", "/entra-home"]);
assert.ok(args.includes("HOME=/entra-home"));
assert.ok(args.includes("EXPLICIT=provider"));
assert.ok(!args.some((arg) => arg.includes("M5_HOST_SECRET")));
const workspace = args.find((arg) => arg.endsWith("dst=/workspace"));
const home = args.find((arg) => arg.endsWith("dst=/entra-home")).split(",")[1].slice(4);
let authenticated = false;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  assert.equal(jsonrpc, "2.0");
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      assert.equal(params.protocolVersion, 1);
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true },
        authMethods: [{ id: "external-auth" }] });
      break;
    case "authenticate":
      assert.equal(params.methodId, "external-auth");
      authenticated = true;
      reply({});
      break;
    case "session/new":
      assert.ok(authenticated && workspace.includes("/worktrees/"));
      assert.equal(params.cwd, "/workspace");
      assert.deepEqual(params.mcpServers, []);
      assert.equal(params._meta, undefined);
      reply({ sessionId: "external-session" });
      break;
    case "session/prompt":
      assert.equal(params.sessionId, "external-session");
      assert.match(params.prompt[0].text, /## Workspace rules and Bot profile/);
      assert.match(params.prompt[0].text, /Use the versioned project rules ENTRA supplies/);
      assert.match(params.prompt.at(-1).text, /Review the workspace/);
      const update = (value) => send({ method: "session/update", params: { sessionId: "external-session", update: value } });
      const a2ui = (envelope) => update({ sessionUpdate: "_a2ui", message: { version: "v0.9.1", ...envelope } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: home } });
      a2ui({ createSurface: { surfaceId: "review", catalogId: "https://a2ui.org/catalog" } });
      a2ui({ updateComponents: { surfaceId: "review", components: [
        { id: "root", component: "Column", children: ["title", "confirm"] },
        { id: "title", component: "Text", text: { path: "/title" } },
        { id: "confirm", component: "Button", text: "Confirm",
          action: { event: { name: "confirm", context: { record: { path: "/record" } } } } },
        { id: "unsupported", component: "Video", url: "https://example.test/video" },
      ] } });
      a2ui({ updateDataModel: { surfaceId: "review", value: { title: "Review ready", record: 42 } } });
      a2ui({ createSurface: { surfaceId: "temporary" } });
      a2ui({ updateComponents: { surfaceId: "temporary", components: [{ id: "root", component: "Text", text: "Temporary" }] } });
      a2ui({ deleteSurface: { surfaceId: "temporary" } });
      reply({ stopReason: "end_turn" });
      break;
    default:
      throw Error(method);
  }
});
`, { mode: 0o700 });
    vi.stubEnv("M5_HOST_SECRET", "host-secret");
    expect(typeof AcpDriver).toBe("function");
    expect(await new DockerSandboxExecutor({ dockerCommand: docker }).isAvailable()).toBe(true);
    const dataDir = join(directory, "data");
    const app = createApp({
      dataDir, simulatedProviders: false, worktrees: false, tailscale: unavailableTailscale(), routinePollIntervalMs: 0,
      acpProviders: [{
        id: "external", name: "External Agent", command: "external-agent",
        buildArgs: (home) => ["start", home], authMethodId: "external-auth",
        isolationMode: "l3-docker", docker: { image: "external-acp:test", dockerCommand: docker },
        providerEnv: { EXPLICIT: "provider" },
      }],
    });
    const http = await cognitionHttp(app);
    const { providers } = await http(200, { url: "/api/providers" });
    expect(providers).toContainEqual(expect.objectContaining({
      id: "external", name: "External Agent", kind: "acp-generic", isolationMode: "l3-docker", status: "ready",
    }));
    const { agent } = await http(201, {
      method: "POST", url: "/api/agents", payload: { name: "External QA", providerId: "external" },
    });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "External ACP" },
    });
    const stream = await connect(app, 0);
    const { runId } = await http(202, {
      method: "POST", url: `/api/conversations/${conversation.id}/prompt`, payload: { content: "Review the workspace" },
    });
    const finished = await stream.wait(runId, "run_finished");
    const message = MessageSchema.parse(finished.payload.message);
    expect(message.content).toMatch(/\/homes\/external\/[a-f0-9]{64}$/u);
    expect(message.content).not.toBe(providers.find(({ id }: { id: string }) => id === "external").isolatedHomeDir);
    expect(message.a2uiSurfaces).toEqual([expect.objectContaining({
      surfaceId: "review", instanceKey: expect.any(String),
      components: [
        { id: "root", type: "Card", props: {}, children: ["title", "confirm"] },
        { id: "title", type: "Text", props: { text: "Review ready" } },
        { id: "confirm", type: "Button", props: { label: "Confirm", text: "Confirm", actionName: "confirm", payload: { record: 42 } } },
      ],
    })]);
    expect(stream.events).toContainEqual(expect.objectContaining({ runId, type: "a2ui_surface",
      payload: expect.objectContaining({ surfaceId: "temporary", deleted: true }) }));

    const { run } = await http(200, { url: `/api/runs/${runId}/trace` });
    expect(run).toMatchObject({ providerId: "external", status: "COMPLETED" });
  });

  it("retains removed external ACP profiles for history without launching their stored commands", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-acp-removed-"));
    vi.stubEnv("PATH", directory);
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const command = join(directory, "acp.cjs");
    const starts = join(directory, "starts");
    await writeFile(command, "#!" + process.execPath + "\n" + String.raw`
require("node:fs").appendFileSync(require("node:path").join(__dirname, "starts"), "started\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\n");
});
`, { mode: 0o700 });
    const options = { dataDir: join(directory, "data"), simulatedProviders: false,
      tailscale: unavailableTailscale(), routinePollIntervalMs: 0 };
    vi.stubEnv("ENTRA_ACP_PROVIDERS", JSON.stringify([{ id: "removed", command }]));
    const first = createApp(options);
    const http = await cognitionHttp(first);
    const { agent } = await http(201, { method: "POST", url: "/api/agents", payload: { name: "Retained", providerId: "removed" } });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Retained conversation" },
    });
    await first.close();
    expect(await readFile(starts, "utf8")).toBe("started\n");

    vi.stubEnv("ENTRA_ACP_PROVIDERS", "[]");
    const reopened = await cognitionHttp(createApp(options));
    expect((await reopened(200, { url: "/api/providers" })).providers).toContainEqual(expect.objectContaining({
      id: "removed", status: "unavailable", command,
    }));
    await reopened(503, { method: "POST", url: `/api/conversations/${conversation.id}/prompt`, payload: { content: "Run" } });
    expect(await readFile(starts, "utf8")).toBe("started\n");
  });

  it("persists a completed surface submission, broadcasts it and starts exactly one follow-up run", async () => {
    const app = await setupWithAgents();
    const http = await cognitionHttp(app);
    const stream = await connect(app, 0);
    const { agents } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agents[0].id, title: "Workspace review" },
    });
    const base = `/api/conversations/${conversation.id}`;
    const { runId } = await http(202, { method: "POST", url: `${base}/prompt`, payload: { content: "Show A2UI" } });
    const message = MessageSchema.parse((await stream.wait(runId, "run_finished")).payload.message);
    const [surface] = message.a2uiSurfaces;
    expect(surface.submitted).toBe(false);
    const action = { surfaceId: surface.surfaceId, componentId: "submit", actionName: "submit_review", payload: { notes: "Looks good" } };
    const submit = { method: "POST", url: `${base}/a2ui-action`, payload: action } as const;
    expect((await app.inject(submit)).statusCode).toBe(401);
    await http(400, { ...submit, payload: { surfaceId: surface.surfaceId } });
    await http(404, { ...submit, url: "/api/conversations/missing/a2ui-action" });
    await http(404, { ...submit, payload: { ...action, targetMessageId: "wrong-message" } });
    await http(400, { ...submit, payload: { ...action, componentId: "review-chart" } });
    await http(400, { ...submit, payload: { ...action, actionName: "undeclared" } });
    await http(400, { ...submit, payload: { ...action, payload: { links: [{ nested: { redirectUrl: "file:///tmp" } }] } } });
    vi.spyOn(ConversationService.prototype, "dispatchA2uiAction").mockImplementationOnce(() => {
      throw new Error("Dispatch unavailable");
    });
    await http(503, submit);
    expect((await http(200, { url: `${base}/messages` })).messages).toContainEqual(message);

    const headers = { Authorization: `Bearer ${app.authToken}` };
    const responses = await Promise.all([app.inject({ ...submit, headers }), app.inject({ ...submit, headers })]);
    responses.sort((left, right) => left.statusCode - right.statusCode);
    const [accepted, duplicate] = responses;
    expect(accepted.statusCode).toBe(202);
    const result = accepted.json();
    expect(result).toEqual({ accepted: true, runId: expect.any(String) });
    expect(result.runId).not.toBe(runId);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().message).toBe("A2UI surface already submitted");
    await stream.wait(result.runId, "run_finished");

    const { messages } = await http(200, { url: `${base}/messages` });
    expect(messages.find(({ id }: { id: string }) => id === message.id)).toEqual({
      ...message, a2uiSurfaces: [{ ...surface, submitted: true }],
    });
    const confirmation = stream.events.find(({ type, payload }) =>
      type === "a2ui_surface" && payload.messageId === message.id);
    expect(confirmation).toMatchObject({
      runId, conversationId: conversation.id, payload: { action, surface: { ...surface, submitted: true } },
    });
    expect(messages).toContainEqual(expect.objectContaining({
      runId: result.runId, role: "user", content: expect.stringContaining('"context":{"notes":"Looks good"}'),
    }));
  });

  it("rejects unknown surfaces and delivers a queued live submission after its originating run finishes", async () => {
    const app = await setupWithAgents();
    const http = await cognitionHttp(app);
    const stream = await connect(app, 0);
    const { agents } = await http(200, { url: "/api/agents" });
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agents[0].id, title: "Live review" },
    });
    const base = `/api/conversations/${conversation.id}`;
    const standalone = { surfaceId: "standalone", componentId: "confirm", actionName: "confirm", payload: {} };
    const submit = (payload: typeof standalone, status = 202) =>
      http(status, { method: "POST", url: `${base}/a2ui-action`, payload });
    await submit(standalone, 404);

    const { runId } = await http(202, { method: "POST", url: `${base}/prompt`, payload: { content: "Show A2UI" } });
    const live = await stream.wait(runId, "a2ui_surface");
    const surface = A2uiSurfaceSchema.parse(live.payload.surface);
    const action = { ...standalone, surfaceId: surface.surfaceId, componentId: "submit", actionName: "submit_review" };
    await submit(standalone, 404);
    const queued = await submit({ ...action, payload: { instanceKey: surface.instanceKey } });
    expect(queued).toEqual({ accepted: true, queued: true, taskId: expect.any(String) });
    expect((await submit(action, 409)).message).toBe("A2UI surface already submitted");
    const finished = await stream.wait(runId, "run_finished");
    const message = MessageSchema.parse(finished.payload.message);
    expect(message.a2uiSurfaces).toEqual([{ ...surface, submitted: true }]);
    expect((await http(200, { url: `${base}/messages` })).messages).toContainEqual(message);
    await waitFor(() => {
      expect(stream.events).toContainEqual(expect.objectContaining({
        type: "run_finished", taskId: queued.taskId,
        payload: expect.objectContaining({ message: expect.objectContaining({ role: "assistant" }) }),
      }));
    });
    const delivered = stream.events.find((event) => event.type === "run_started" && event.taskId === queued.taskId)!;
    expect(delivered.seq).toBeGreaterThan(finished.seq);
    expect((await http(200, { url: `${base}/messages` })).messages).toContainEqual(expect.objectContaining({
      runId: delivered.runId, role: "user", content: expect.stringContaining('"name":"submit_review"'),
    }));
  });

  it("binds reused surface IDs to distinct messages and rejects unreachable components", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-a2ui-instances-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const app = createApp({ dataDir: directory, simulatedProviders: true, tailscale: unavailableTailscale() });
    const http = await cognitionHttp(app);
    const stream = await connect(app, 0);
    const agent = await createTestAgent(app);
    const { conversation } = await http(201, {
      method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Reused surface" },
    });
    const db = new EntraDatabase(join(directory, "entra.sqlite"));
    try {
      for (const [id, instanceKey] of [["old-message", "old-key"], ["new-message", "new-key"]]) {
        db.upsertMessage(MessageSchema.parse({
          id, conversationId: conversation.id, role: "assistant", content: "", createdAt: new Date().toISOString(),
          a2uiSurfaces: [{
            surfaceId: "shared", instanceKey, rootId: "root", components: [
              { id: "root", type: "Card", props: {}, children: ["confirm"] },
              { id: "confirm", type: "Button", props: { actionName: "confirm" } },
              { id: "hidden", type: "Button", props: { actionName: "confirm" } },
            ],
          }],
        }));
      }
    } finally {
      db.close();
    }
    const url = `/api/conversations/${conversation.id}/a2ui-action`;
    const action = { surfaceId: "shared", componentId: "confirm", actionName: "confirm", payload: {} };
    await http(400, { method: "POST", url, payload: { ...action, componentId: "hidden" } });
    await http(404, { method: "POST", url, payload: { ...action, targetMessageId: "old-message", instanceKey: "new-key" } });
    const newest = await http(202, { method: "POST", url, payload: action });
    await stream.wait(newest.runId, "run_finished");
    await http(409, { method: "POST", url, payload: action });
    const older = await http(202, { method: "POST", url, payload: { ...action, targetMessageId: "old-message" } });
    await stream.wait(older.runId, "run_finished");
    const { messages } = await http(200, { url: `/api/conversations/${conversation.id}/messages` });
    expect(messages.filter((message: { id: string }) => ["old-message", "new-message"].includes(message.id))).toMatchObject([
      { id: "old-message", a2uiSurfaces: [{ instanceKey: "old-key", submitted: true }] },
      { id: "new-message", a2uiSurfaces: [{ instanceKey: "new-key", submitted: true }] },
    ]);
  });

  it("keeps the authenticated edge-relay status dormant unless both settings are supplied", async () => {
    vi.stubEnv("ENTRA_EDGE_RELAY_URL", "https://relay.example.test");
    vi.stubEnv("ENTRA_EDGE_RELAY_SECRET", undefined);
    const fetchRelay = vi.fn();
    vi.stubGlobal("fetch", fetchRelay);
    const app = await setup();
    const http = await cognitionHttp(app);
    const url = "/api/network/edge-relay";
    expect((await app.inject(url)).statusCode).toBe(401);
    expect(await http(200, { url })).toEqual({ enabled: false, relayUrl: null, lastSyncAt: null, status: "disabled" });
    expect(fetchRelay).not.toHaveBeenCalled();
  });

  it("polls a configured local relay with auth, advances its cursor and stops when the server closes", async () => {
    const calls: { path: string; authorization: string | null }[] = [];
    const event = { id: "event-1", source: "push", payload: { wake: true }, receivedAt: new Date().toISOString() };
    const respond = (path: string, authorization: string | null) => {
      calls.push({ path, authorization });
      if (authorization !== "Bearer local-relay-secret") return Response.json({}, { status: 401 });
      if (calls.length === 1) return Response.json({}, { status: 503 });
      return Response.json({ events: calls.length === 2 ? [event] : [], nextCursor: "cursor-1" });
    };
    const mock = createServer((request, response) => {
      const result = respond(request.url!, request.headers.authorization ?? null);
      response.writeHead(result.status, { "Content-Type": "application/json" });
      void result.text().then((body) => response.end(body));
    });
    const bound = await new Promise<boolean>((resolve, reject) => {
      mock.once("error", (error: NodeJS.ErrnoException) =>
        error.code === "EPERM" || error.code === "EACCES" ? resolve(false) : reject(error));
      mock.listen(0, "127.0.0.1", () => resolve(true));
    });
    const address = mock.address();
    const relayUrl = `http://127.0.0.1:${address && typeof address === "object" ? address.port : 4321}`;
    if (bound) {
      cleanups.push(() => new Promise<void>((resolve, reject) => mock.close((error) => error ? reject(error) : resolve())));
    } else {
      // Managed workspaces may deny loopback binds. Exercise the same HTTP handler through fetch.
      vi.stubGlobal("fetch", async (input: URL, options: RequestInit) =>
        respond(input.pathname + input.search, new Headers(options.headers).get("Authorization")));
    }
    vi.stubEnv("ENTRA_EDGE_RELAY_URL", relayUrl);
    vi.stubEnv("ENTRA_EDGE_RELAY_SECRET", "local-relay-secret");
    const fetchRelay = vi.spyOn(globalThis, "fetch");
    const pollAttempts = () => fetchRelay.mock.calls.filter(([url]) => String(url).startsWith(`${relayUrl}/relay/poll`)).length;
    const onEvents = vi.fn();
    const app = await setup(false, { edgeRelay: { pollIntervalMs: 20, onEvents } });
    const http = await cognitionHttp(app);
    const url = "/api/network/edge-relay";
    await waitFor(async () => {
      expect(await http(200, { url })).toEqual({
        enabled: true, relayUrl, status: "connected", lastSyncAt: expect.any(String),
      });
      expect(calls.slice(0, 3)).toEqual([
        { path: "/relay/poll", authorization: "Bearer local-relay-secret" },
        { path: "/relay/poll", authorization: "Bearer local-relay-secret" },
        { path: "/relay/poll?cursor=cursor-1", authorization: "Bearer local-relay-secret" },
      ]);
    });
    expect(onEvents).toHaveBeenCalledExactlyOnceWith([event], expect.any(AbortSignal));
    await app.close();
    // The mock can receive a request that was already in flight at shutdown.
    const count = pollAttempts();
    expect(count).toBeGreaterThanOrEqual(3);
    await delay(60);
    expect(pollAttempts()).toBe(count);
  });

  it("commits relay dispatch and audit with the cursor, retries a failed commit and resumes after restart", async () => {
    const directory = await mkdtemp(join(import.meta.dirname, ".entra-relay-dispatch-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const appOptions = { dataDir: directory, simulatedProviders: true, tailscale: unavailableTailscale(), routinePollIntervalMs: 0 };
    const seed = createApp(appOptions);
    const seedHttp = await cognitionHttp(seed);
    const agent = await createTestAgent(seed);
    const { task } = await seedHttp(201, { method: "POST", url: "/api/tasks",
      payload: { agentId: agent.id, title: "Relay task", description: "Review the task" } });
    const { routine } = await seedHttp(201, { method: "POST", url: "/api/routines",
      payload: { agentId: agent.id, title: "Relay routine", prompt: "Review the routine", intervalMinutes: 60, schedule: { kind: "event" } } });
    expect(routine).toMatchObject({ schedule: { kind: "event" }, nextRunAt: null });
    await seed.close();

    const key = "https://relay.example.test";
    const created = new Date().toISOString();
    const events = [
      { id: "event-task", source: "github", payload: { repository: "entra" }, receivedAt: created },
      { id: "event-routine", source: "push", payload: null, receivedAt: created },
      { id: "event-audit", source: "unmapped", payload: [1, 2], receivedAt: created },
    ];
    let deliver = false;
    const cursors: (string | null)[] = [];
    vi.stubEnv("ENTRA_EDGE_RELAY_TASK_MAP", JSON.stringify({ github: { taskId: task.id }, push: { routineId: routine.id } }));
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      if (deliver && cursor !== "epoch:3") return Response.json({ events, nextCursor: "epoch:3" });
      return Response.json({ events: [], nextCursor: cursor ?? "epoch:0" });
    }));
    const options = { ...appOptions, edgeRelay: { relayUrl: key, secret: "key", pollIntervalMs: 15 } };
    const app = createApp(options);
    await app.ready();
    const db = new EntraDatabase(join(directory, "entra.sqlite"));
    try {
      const cursor = () => db.sqlite.prepare("SELECT cursor FROM edge_relay_cursor WHERE relay_url = ?").get(key)?.cursor;
      const records = () => db.sqlite.prepare(`
        SELECT relay_event_id, cursor, disposition, task_id, routine_id FROM edge_relay_events ORDER BY cursor
      `).all();
      await waitFor(() => expect(cursor()).toBe("epoch:0"));
      db.sqlite.exec(`
        CREATE TRIGGER fail_relay_commit BEFORE INSERT ON edge_relay_events
        WHEN NEW.relay_event_id = 'event-audit' BEGIN SELECT RAISE(ABORT, 'test write failure'); END
      `);
      const previous = cursors.length;
      deliver = true;
      await waitFor(() => expect(cursors.length).toBeGreaterThan(previous + 1));
      expect(cursor()).toBe("epoch:0");
      expect(records()).toEqual([]);
      expect(db.getTask(task.id)?.status).toBe("CREATED");
      expect(db.listTasks()).toHaveLength(1);

      db.sqlite.exec("DROP TRIGGER fail_relay_commit");
      await waitFor(() => expect(cursor()).toBe("epoch:3"));
      expect(records()).toEqual([
        { relay_event_id: "event-task", cursor: "epoch:1", disposition: "dispatched", task_id: task.id, routine_id: null },
        { relay_event_id: "event-routine", cursor: "epoch:2", disposition: "dispatched", task_id: expect.any(String), routine_id: routine.id },
        { relay_event_id: "event-audit", cursor: "epoch:3", disposition: "audited", task_id: null, routine_id: null },
      ]);
      await waitFor(() => expect(db.listTasks().every(({ status }) => status === "COMPLETED")).toBe(true));
      await app.close();
      cursors.length = 0;
      const restarted = createApp(options);
      await restarted.ready();
      await waitFor(() => expect(cursors[0]).toBe("epoch:3"));
      expect(db.listTasks()).toHaveLength(2);
      expect(records()).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it("reports invalid edge-relay URLs without polling or exposing URL credentials", async () => {
    const fetchRelay = vi.fn();
    vi.stubGlobal("fetch", fetchRelay);
    for (const relayUrl of ["not a URL", "http://example.test", "https://user:password@example.test"]) {
      const app = await setup(false, { edgeRelay: { relayUrl, secret: "relay-key" } });
      const http = await cognitionHttp(app);
      expect(await http(200, { url: "/api/network/edge-relay" })).toEqual({
        enabled: true, relayUrl: null, lastSyncAt: null, status: "error",
      });
    }
    expect(fetchRelay).not.toHaveBeenCalled();
  });
});

describe("Entra server", () => {
  it("publishes Android deltas atomically and serves them only to authenticated devices", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-ota-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const app = await setup(false, { dataDir });
    const http = await cognitionHttp(app);
    const phone = await pairDevice(http);
    const stream = await connect(app, 0);
    const applicationId = "dev.entra.entra_client.nativepreview";
    const endpoint = `/api/android-updates/${applicationId}`;
    const directory = join(dataDir, "android-updates", applicationId);
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const original = randomBytes(80 * 1024);
    const next = Buffer.concat([Buffer.from("Modified prefix"), original, Buffer.from("New tail")]);
    const certificateSha256 = "a".repeat(64);
    const makeRelease = async (code: number, apk: Buffer, sha256 = digest(apk), cert = certificateSha256) => {
      const stagingId = randomUUID();
      const stage = join(directory, `.staging-${stagingId}`);
      await mkdir(stage, { recursive: true });
      await writeFile(join(stage, "update.apk"), apk);
      const patch = code > 3 ? await (async () => {
        const path = join(stage, "from-3.patch");
        await writeApkDelta(original, apk, path);
        return readFile(path);
      })() : null;
      const update = {
        applicationId, versionCode: code, versionName: `1.2.${code - 3}`, minSdk: 24,
        size: apk.length, sha256, certificateSha256: cert,
        patches: patch ? [{ baseVersionCode: 3, baseSha256: digest(original), size: patch.length, sha256: digest(patch) }] : [],
      };
      await writeFile(join(stage, "manifest.json"), JSON.stringify(update));
      return { update, patch, request: { method: "POST" as const, url: endpoint, payload: { stagingId } } };
    };
    expect(await http(200, { url: `${endpoint}/latest` }, phone)).toEqual({ update: null });
    const base = await makeRelease(3, original);
    await http(403, base.request, phone);
    expect((await app.inject({ url: `${endpoint}/latest` })).statusCode).toBe(401);
    expect((await http(201, base.request)).update).toEqual(base.update);
    const tampered = await makeRelease(4, next, "b".repeat(64));
    await http(422, tampered.request);
    expect((await http(200, { url: `${endpoint}/latest` }, phone)).update).toEqual(base.update);
    const release = await makeRelease(4, next);
    expect(release.patch!.length).toBeLessThan(next.length / 10);
    expect((await http(201, release.request)).update).toEqual(release.update);
    await waitFor(() => expect(stream.events.find(({ type, payload }) =>
      type === "android_update_published" && payload.versionCode === 4)?.payload).toEqual({ applicationId, versionCode: 4 }));
    const headers = { authorization: `Bearer ${phone}` };
    const path = `${endpoint}/4/patch/3`;
    const download = await app.inject({ url: path, headers });
    expect(download.statusCode).toBe(200);
    expect(download.headers["cache-control"]).toBe("no-store");
    expect(download.rawPayload).toEqual(release.patch);
    expect((await app.inject({ url: `${endpoint}/4/apk`, headers })).rawPayload).toEqual(next);
    expect((await app.inject({ url: path })).statusCode).toBe(401);
    expect((await app.inject({ url: `${endpoint}/4/patch/2`, headers })).statusCode).toBe(404);
    await http(409, (await makeRelease(3, original)).request);
    await http(422, (await makeRelease(5, next, digest(next), "c".repeat(64))).request);
  });
  it.each([false, true])("continues a migrated choice once in the same thread, already queued: %s", async (wasQueued) => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-history-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const options = { dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
      tailscale: unavailableTailscale(), dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 };
    const app = createApp(options);
    const agent = await createTestAgent(app);
    const before = await cognitionHttp(app);
    const createChat = async () => (await before(201, { method: "POST", url: "/api/conversations",
      payload: { agentId: agent.id, title: "Choose output" } })).conversation;
    const target = await createChat();
    const other = await createChat();
    await app.close();
    const path = join(dataDir, "entra.sqlite");
    legacyFixture(path);
    const old = new EntraDatabase(path);
    const choice = randomUUID(), queued = randomUUID();
    try {
      for (const [conversationId, id, content] of [
        [target.id, choice, "Use the second option, a diff."],
        [other.id, randomUUID(), "Use a2ui instead."],
      ]) {
        old.upsertMessage({ id, conversationId, role:"user",content,createdAt:new Date().toISOString() });
      }
      const now = new Date().toISOString();
      if (wasQueued) old.upsertTask({id:queued,source:"chat",title:"Continue",description:"Continue with my selection.",
        conversationId:target.id,agentId:agent.id,status:"QUEUED",attemptCount:0,createdAt:now,updatedAt:now,
        checkpointJson:JSON.stringify({type:"chat-prompt",artifacts:[]})});
    } finally { old.close(); }
    const upgraded = createApp(options);
    const http = await cognitionHttp(upgraded);
    const url = "/api/conversations/" + target.id;
    let status = async () => (await http(200, {url:"/api/tasks/"+queued})).task.status;
    if (!wasQueued) {
      const { runId } = await http(202, {method:"POST",url:url+"/prompt",payload:{content:"Continue with my selection."}});
      status = async () => (await http(200, {url:"/api/runs/"+runId+"/trace"})).run.status;
    }
    await waitFor(async () => expect(await status())
      .toBe("COMPLETED"), {timeout:6000});
    await upgraded.close();
    const reopened = await cognitionHttp(createApp(options));
    const { messages } = await reopened(200, {url:url+"/messages"});
    expect(messages[0].id).toBe(choice);
    if (wasQueued) expect(messages.filter((m:{id:string})=>m.id===queued)).toHaveLength(1);
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)).toMatchObject({role:"assistant",runId:messages[1].runId,artifacts:[{kind:"diff"}]});
    expect(messages.at(-1).a2uiSurfaces ?? []).toEqual([]);
  });

  it("quotes the selected part of a reply stored by an older daemon", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-legacy-reply-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const options = { dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
      tailscale: unavailableTailscale(), dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 };
    const app = createApp(options);
    const agent = await createTestAgent(app);
    const before = await cognitionHttp(app);
    const createChat = () => before(201, { method: "POST", url: "/api/conversations", payload: { agentId: agent.id, title: "Review" } });
    const { conversation } = await createChat();
    const { conversation: other } = await createChat();
    await app.close();

    legacyFixture(join(dataDir, "entra.sqlite"));
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const taskId = randomUUID(), legacyRun = randomUUID(), legacyId = randomUUID();
    const createdAt = new Date().toISOString();
    const parts = ["Plan the review.", "**Check the signature.**", "Report the result."];
    try {
      db.transaction(() => {
        db.upsertTask({ id: taskId, conversationId: conversation.id, agentId: agent.id, title: "Review",
          description: "Review the package", status: "COMPLETED", priority: "medium", attemptCount: 1, maxAttempts: 3,
          createdAt, updatedAt: createdAt });
        db.upsertTaskRun({ id: legacyRun, taskId, conversationId: conversation.id, agentId: agent.id, providerId: agent.providerId,
          attempt: 1, status: "COMPLETED", traceMetrics: null, traceSteps: [], artifacts: [], startedAt: createdAt, finishedAt: createdAt });
        db.upsertMessage({ id: legacyId, conversationId: conversation.id, runId: legacyRun, role: "assistant",
          content: parts.join(""), createdAt });
        for (const [index, delta] of parts.entries()) {
          db.appendEvent({ id: randomUUID(), taskId, runId: legacyRun, conversationId: conversation.id, type: "message_delta",
            payload: { itemId: `item-${index}`, delta }, createdAt });
        }
        db.sqlite.exec(`
          DROP TABLE workspace_mesh_records;
          DROP TABLE workspace_mesh;
          DROP TABLE workspace_host_profile;
          DROP TABLE workspace_follow_ups;
          DROP TABLE workspace_incoming;
          DROP TABLE workspace_outgoing;
          DROP TABLE workspace_selection;
          DROP TABLE workspace_membership;
          DROP TABLE workspace_invites;
          DROP TABLE workspace_hosts;
          ALTER TABLE messages DROP COLUMN reply_to_part;
          DROP TABLE workspace_agent_creations;
          ALTER TABLE approvals DROP COLUMN interaction;
          ALTER TABLE conversation_threads DROP COLUMN workspace_origin;
          ALTER TABLE conversation_threads DROP COLUMN auto_archive;
          ALTER TABLE outcomes DROP COLUMN agent_id;
          ALTER TABLE tasks DROP COLUMN source;
          ALTER TABLE routines DROP COLUMN schedule;
          ALTER TABLE conversations DROP COLUMN runtime_override;
          DROP TABLE task_plans;
          DROP TABLE channel_copy_ack; DROP TABLE channel_copy_log; DROP TABLE channel_send_routes; DROP TABLE channel_copies;
          DROP TABLE IF EXISTS channel_review_wakes; DROP TABLE IF EXISTS channel_rounds;
          DROP TABLE channel_wakes; DROP TABLE channel_progress; ALTER TABLE channel_messages DROP COLUMN artifacts;
          ALTER TABLE assistant_messages DROP COLUMN prompt_message_id;
          PRAGMA user_version = 12;
        `);
      });
    } finally { db.close(); }

    const prompts = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
    const http = await cognitionHttp(createApp(options));
    const base = `/api/conversations/${conversation.id}`;
    const readHistory = () => http(200, { url: `${base}/messages?replyParts=1` });
    expect(await readHistory()).toMatchObject({ canReplyToParts: true, replyParts: { [legacyId]: parts },
      messages: [expect.objectContaining({ id: legacyId, content: parts.join(""), replyToPart: null })] });
    const payload = { content: "How do I verify it?", replyToMessageId: legacyId, replyToPartIndex: 1 };
    await http(404, { method: "POST", url: `${base}/prompt`, payload: { ...payload, replyToPartIndex: 3 } });
    await http(404, { method: "POST", url: `/api/conversations/${other.id}/prompt`, payload });
    const { runId } = await http(202, { method: "POST", url: `${base}/prompt`, payload });
    await waitFor(async () => expect((await http(200, { url: `/api/runs/${runId}/trace` })).run.status).toBe("COMPLETED"), {
      timeout: 6000,
    });
    const quote = prompts.mock.lastCall?.[1].text.match(/<reply_context>\n([^\n]+)\n<\/reply_context>/u)?.[1];
    expect(JSON.parse(quote!)).toEqual({ messageId: legacyId, role: "assistant", partIndex: 1, content: parts[1] });
    expect((await readHistory()).messages).toMatchObject([
      { id: legacyId, content: parts.join("") },
      { role: "user", replyToMessageId: legacyId, replyToPart: { index: 1, content: parts[1] } },
      { role: "assistant", runId },
    ]);
  });

  it("streams runs over real WebSockets and replays missed events after reconnect", async () => {
    const app = await setup();
    const { http, connect } = await startTransport(app);
    expect(await http("/health", 200)).toEqual({ ok: true, status: "ok", version: serverPackage.version });
    const providers = ProviderProfileSchema.array().parse((await http("/api/providers", 200)).providers);
    expect(providers.map((profile) => profile.kind)).toEqual(["antigravity-acp", "codex-app-server", "grok-acp", "opencode-acp", "simulated"]);
    expect(providers.find((profile) => profile.id === "simulated")?.status).toBe("ready");
    const agents = AgentSchema.array().parse((await http("/api/agents", 200)).agents);
    expect(agents).toEqual([]);
    const agent = AgentSchema.parse((await http("/api/agents", 201, {
      name: "Reviewer", providerId: "simulated", role: "Engineer",
    })).agent);
    expect(agent).toMatchObject({ name: "Reviewer", role: "Engineer" });
    expect((await http("/api/agents", 200)).agents).toContainEqual(agent);

    const first = await connect(0);
    expect(await http("/api/conversations", 200)).toEqual({ conversations: [] });
    const conversation = ConversationSchema.parse((await http("/api/conversations", 201, {
      agentId: agent.id, title: "Workspace review",
    })).conversation);
    expect(await http("/api/conversations", 200)).toEqual({ conversations: [conversation] });
    const path = `/api/conversations/${conversation.id}`;
    expect(await http(`${path}/messages`, 200)).toEqual({ messages: [], journalGeneration: expect.any(String), maxSeq: 1 });
    await waitFor(() => expect(first.events[0]).toMatchObject({
      seq: 1, type: "thread_updated", conversationId: conversation.id,
      payload: { thread: { id: conversation.id, kind: "main" } },
    }));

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
    const { previews } = await http("/api/conversations?previews=1", 200);
    expect(previews).toEqual({ [conversation.id]: { seq: 2, content: [...assistant.content.trimStart()].slice(0, 240).join(""), attachmentCount: 1 } });
    const asset = assistant.artifacts[0];
    const listing = `/api/agents/${agent.id}/artifacts`;
    expect(await http(listing, 200)).toEqual({
      artifacts: [{ id: asset.id, name: asset.name, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, conversationTitle: conversation.title }],
    });
    const { agent: other } = await http("/api/agents", 201, { name: "Another reviewer", providerId: "simulated" });
    expect(await http(`/api/agents/${other.id}/artifacts`, 200)).toEqual({ artifacts: [] });
    expect((await app.inject({ url: listing })).statusCode).toBe(401);
    const encoded = await http(`/api/artifacts/${asset.id}?encoding=base64`, 200);
    expect(Buffer.from(encoded.content, "base64")).toEqual(diff.rawPayload);
    const trace = await http(`/api/runs/${run.runId}/trace`, 200);
    expect(TaskRunSchema.parse(trace.run)).toMatchObject({ status: "COMPLETED", taskId: run.taskId });
    expect(trace.traceMetrics).toEqual(assistant.traceMetrics);
    expect(trace.traceSteps).toEqual(assistant.traceSteps);
    await first.close();

    const approvalRun = await http(`${path}/prompt`, 202, { content: "Ask for approval before reviewing" });
    await waitFor(async () => {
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

  it("releases rejected WebSocket upgrades before desktop shutdown and restart", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const app = await setup(false, { dataDir });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    for (const [path, host, status] of [
      ["/api/workspace/socket", "invalid.example", 403],
      ["/ws", "127.0.0.1", 401],
    ] as const) {
      const accepted = new Promise<import("node:net").Socket>((resolve) => app.server.once("connection", resolve));
      const response = new Promise<number | undefined>((resolve, reject) => {
        get(origin + path, {
          agent: false,
          headers: {
            Host: host, Connection: "Upgrade", Upgrade: "websocket",
            "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
          },
        }, (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode));
        }).once("error", reject);
      });
      const socket = await accepted;
      try {
        expect(await response).toBe(status);
        await vi.waitFor(() => expect(socket.destroyed).toBe(true));
      } finally {
        socket.destroy();
      }
    }
    expect(app.beginDesktopShutdown()).toBe(true);
    await app.close();
    const restarted = await setup(false, { dataDir });
    expect((await restarted.inject("/health")).statusCode).toBe(200);
  });

  it("closes the desktop daemon with a paused event client", async () => {
    const app = await setup();
    await app.ready();
    const socket = await app.injectWS("/ws", {
      headers: { authorization: `Bearer ${app.authToken}`, host: "127.0.0.1" },
    });
    try {
      socket.pause();
      expect(app.websocketServer.clients.size).toBe(1);
      expect(app.beginDesktopShutdown()).toBe(true);
      await app.close();
      expect(app.websocketServer.clients.size).toBe(0);
    } finally {
      socket.terminate();
    }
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

  it("opens local debug over HTTP and WebSocket without minting a local token", async (test) => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-local-debug-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    let forwardedPort = 0;
    const tailscale = new TailscaleService({ platform: "linux", exec: async (_file, args) => {
      if (args[0] === "status") return { stdout: '{"BackendState":"Running"}' };
      return { stdout: JSON.stringify(forwardedPort
        ? { TCP: { 9443: { TCPForward: `127.0.0.1:${forwardedPort}` } } }
        : {}) };
    } });
    const app = createApp({ dataDir, localDebug: true, simulatedProviders: true, tailscale });
    const base = await app.listen({ port: 0, host: "127.0.0.1" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") test.skip();
      throw error;
    });
    const url = new URL(base);
    const get = (path: string, headers?: Record<string, string>) => fetch(base + path, { headers });
    expect(app.authToken).toBe("");
    await expect(stat(join(dataDir, "local-token"))).rejects.toMatchObject({ code: "ENOENT" });
    const agents = await get("/api/agents");
    expect(agents.status).toBe(200);
    expect(agents.headers.get("set-cookie")).toBeNull();
    expect(await agents.json()).toEqual({ agents: [] });
    expect((await get("/api/agents", { origin: "http://other.test" })).status).toBe(403);
    expect((await get("/api/agents", { authorization: "Bearer invalid-device-token" })).status).toBe(401);
    expect((await app.inject({ url: "/api/agents", remoteAddress: "192.0.2.7", headers: { host: url.host } })).statusCode)
      .toBe(403);

    const ws = new WebSocket(`ws://${url.host}/ws`);
    try {
      const frame = await new Promise<string>((resolve, reject) => {
        ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
        ws.addEventListener("error", reject, { once: true });
      });
      expect(JSON.parse(frame)).toMatchObject({ type: "journal" });
    } finally {
      ws.close();
    }
    expect((await fetch(base + "/api/network/tailscale/serve", { method: "POST" })).status).toBe(409);
    forwardedPort = Number(url.port);
    expect((await get("/api/agents")).status).toBe(403);
  });

  it("pairs without local credentials and revokes HTTP and WebSocket access immediately", async () => {
    const dataDir=await mkdtemp(join(import.meta.dirname,".entra-wake-device-"));
    cleanups.push(()=>rm(dataDir,{recursive:true,force:true}));
    const app = await setupWithAgents(false,{dataDir});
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
    const wakePath="/api/automatic-wakes";
    expect((await app.inject({url:wakePath,headers:deviceHeaders,method:"POST",payload:{limit:7}})).statusCode).toBe(200);
    expect((await app.inject({url:wakePath,headers})).json().limit).toBe(7);

    const {DispatchChain}=await import("@entra/core");
    const reopened=new EntraDatabase(join(dataDir,"entra.sqlite"));
    try {
      const chain=new DispatchChain(reopened.sqlite);
      for(let n=0;n<8;n++){
        chain.link("wake"+n,"root","normal");
        expect(chain.claim("wake"+n)).toBe(n<7);
      }
      const cards=(await app.inject({url:wakePath,headers:deviceHeaders})).json();
      expect(cards.paused).toMatchObject([{chain:"root",used:7,cap:7,cycle:1,pending:1}]);
      const controls=[headers,deviceHeaders].map(headers=>({headers,url:wakePath+"/control",method:"POST" as const,
        payload:{chain:"root",cycle:1,action:"continue",requestId:randomUUID()}}));
      const responses=await Promise.all(controls.map(input=>app.inject(input)));
      expect(responses.map(r=>r.statusCode).sort()).toEqual([200,409]);
      expect((await app.inject(controls[responses.findIndex(r=>r.statusCode===200)])).json()).toEqual({cycle:2});
      expect(chain.cycle("wake7")).toBe(2);
      chain.link("late","wake0","normal");
      expect(chain.claim("late")).toBe(false);
      expect((await app.inject({url:wakePath,headers:deviceHeaders})).json().late).toEqual([{cycle:1,event:"late",parent:"wake0"}]);
      expect((await app.inject({url:wakePath,headers})).json().paused).toEqual([]);
    } finally { reopened.close(); }
    for (const method of ["GET", "POST", "DELETE"] as const) {
      expect((await app.inject({ method, url: "/api/providers/codex-app-server/login", headers: deviceHeaders })).statusCode)
        .toBe(403);
    }
    expect((await app.inject({ method: "POST", url: "/api/providers/grok-acp/check", headers: deviceHeaders })).statusCode)
      .toBe(403);
    expect((await app.inject({ method: "PATCH", url: "/api/providers/opencode-acp/executable", headers: deviceHeaders,
      payload: { command: "/usr/bin/fixture" } })).statusCode).toBe(403);
    const quotaResponse = await app.inject({ url: "/api/providers/codex-app-server/quota", headers: deviceHeaders });
    expect(quotaResponse.statusCode).toBe(200);
    expect(quotaResponse.headers["cache-control"]).toBe("no-store");
    expect((await app.inject({ url: "/api/connectors/mobile", headers: deviceHeaders })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/connectors", headers: deviceHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: "/api/connectors/grants", headers: deviceHeaders, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: "/api/connectors/runtimes/codex-app-server", headers: deviceHeaders, payload: { disabled: true } })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/providers/local-auth", headers: deviceHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/providers/grok-acp/import", headers: deviceHeaders })).statusCode)
      .toBe(403);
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
          const frame = JSON.parse(data.toString());
          if (frame.event) events.push(TaskEventSchema.parse(frame.event));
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
    await waitFor(() => {
      for (const { events } of sockets) {
        expect(events).toContainEqual(expect.objectContaining({ type: "run_finished", runId: before.json().runId }));
      }
    }, { timeout: 5000 });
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
    expect((await app.inject({url:wakePath,headers:deviceHeaders})).statusCode).toBe(401);
    await expect(app.injectWS(wsUrl, { headers: wsHeaders })).rejects.toThrow("401");
    await expect(app.injectWS("/ws", { headers: deviceHeaders })).rejects.toThrow("401");
    expect((await app.inject({ url: "/api/devices", headers })).json()).toEqual({ devices: [revoked.json().device] });
  });

  it("lets a phone revoke its own grant and reports changes to the workspace while reusing its row", async () => {
    const app = await setup();
    await app.ready();
    const admin = { authorization: `Bearer ${app.authToken}` };
    const watch = await connect(app, 0);
    const pair = async () => {
      const created = await app.inject({ method: "POST", url: "/api/pairing/sessions", headers: admin,
        payload: { tailnetEndpoint: "100.64.0.1:3192" } });
      expect(created.statusCode).toBe(201);
      const response = await app.inject({ method: "POST", url: "/api/pairing/redeem", payload: {
        pairCode: created.json().pairing.pairCode, name: "Test phone", platform: "android", pairingKey: "A".repeat(43),
      } });
      expect(response.statusCode).toBe(200);
      return response.json() as { device: { id: string; revoked: boolean }; deviceToken: string };
    };
    const original = await pair();
    const phone = { authorization: `Bearer ${original.deviceToken}` };
    const currentUrl = "/api/devices/current";
    expect((await app.inject({ method: "DELETE", url: currentUrl, headers: admin })).statusCode).toBe(403);
    const self = await app.inject({ method: "DELETE", url: currentUrl, headers: phone });
    expect(self.statusCode).toBe(200);
    expect(self.json().device).toMatchObject({ id: original.device.id, revoked: true });
    expect((await app.inject({ url: "/api/devices", headers: phone })).statusCode).toBe(401);
    const replacement = await pair();
    expect(replacement.device).toMatchObject({ id: original.device.id, revoked: false });
    const current = { authorization: `Bearer ${replacement.deviceToken}` };
    const rotated = await pair();
    expect(rotated.device.id).toBe(original.device.id);
    expect((await app.inject({ url: "/api/devices", headers: current })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/devices", headers: admin })).json()).toEqual({ devices: [rotated.device] });
    await waitFor(() => {
      const changes = watch.events.filter(({ type }) => type === "device_updated");
      expect(changes.map(({ payload }) => payload)).toEqual(Array(4).fill({ deviceId: original.device.id }));
    });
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
    let magicDnsEnabled = true;
    let dnsName = "desktop.example.ts.net.";
    const port = 4321;
    const args = ["serve", `--tcp=${port}`, `tcp://127.0.0.1:${port}`];
    const command = ["tailscale", ...args].join(" ");
    const exec = vi.fn(async (_file: string, cliArgs: string[]) => {
      if (cliArgs[0] === "status") return { stdout: JSON.stringify({
        BackendState: "Running", TailscaleIPs: ["100.64.0.1"], Self: { DNSName: dnsName },
        CurrentTailnet: { MagicDNSEnabled: magicDnsEnabled },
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
    const inviteHost = (payload?: { endpoint: string }) =>
      app.inject({ method: "POST", url: "/api/workspace/invites", headers, payload });
    expect((await createSession()).statusCode).toBe(409);
    expect((await createSession({ tailnetEndpoint: `100.64.0.1:${port}` })).statusCode).toBe(201);
    expect((await inviteHost()).statusCode).toBe(409);
    const manual = await inviteHost({ endpoint: "https://workspace.example.test" });
    expect(manual.statusCode).toBe(201);
    expect(WorkspaceInviteSchema.parse(manual.json().invite).endpoint).toBe("https://workspace.example.test");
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
    const invitation = await inviteHost();
    expect(invitation.statusCode).toBe(201);
    const { endpoint } = WorkspaceInviteSchema.parse(invitation.json().invite);
    expect(endpoint).toBe(`http://desktop.example.ts.net:${port}`);
    expect((await app.inject({ url: "/api/pairing/identity?nonce=workspace-verify:dns-fixture", headers: { host: new URL(endpoint).host } })).statusCode).toBe(200);
    magicDnsEnabled = false;
    expect(WorkspaceInviteSchema.parse((await inviteHost()).json().invite).endpoint).toBe(`http://100.64.0.1:${port}`);
    magicDnsEnabled = true;
    dnsName = "desktop.example.test.";
    expect(WorkspaceInviteSchema.parse((await inviteHost()).json().invite).endpoint).toBe(`http://100.64.0.1:${port}`);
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
    await createTestAgent(first);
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

  it("requeues an interrupted leased task and replays its cancelled approval over WebSocket", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-leased-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const options = { dataDir, simulatedProviders: true, worktrees: false, tailscale: unavailableTailscale(), routinePollIntervalMs: 0 };
    const first = createApp(options);
    await createTestAgent(first);
    await first.close();

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const agent = db.listAgents().find(({ providerId }) => providerId === "simulated")!;
    const now = new Date().toISOString();
    const conversationId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const approvalId = randomUUID();
    let cursor: number;
    try {
      const conversation = db.upsertConversation({
        id: conversationId, agentId: agent.id, title: "Interrupted", workspacePath: agent.workspacePath,
        compactionEpoch: 0, createdAt: now, updatedAt: now,
      });
      db.upsertTask({
        id: taskId, conversationId, agentId: agent.id, title: "Interrupted", description: "Review totals",
        status: "WAITING_APPROVAL", attemptCount: 1, maxAttempts: 2, leaseOwner: "previous-daemon",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now, updatedAt: now,
      });
      db.upsertTaskRun({
        id: runId, taskId, conversationId, agentId: agent.id, providerId: agent.providerId,
        attempt: 1, status: "WAITING_APPROVAL", startedAt: now,
      });
      db.upsertConversation({ ...conversation, activeRunId: runId });
      const approval = db.createApproval({ id: approvalId, taskId, runId, conversationId, toolName: "fixture",
        summary: "Check totals?", commandOrArgs: "", riskLevel: "low", idempotencyKey: `${runId}:fixture`, createdAt: now });
      cursor = db.appendEvent({ id: randomUUID(), taskId, runId, conversationId,
        type: "approval_requested", payload: { approvalId, approval }, createdAt: now }).seq;
    } finally {
      db.close();
    }

    const restarted = createApp(options);
    const http = await cognitionHttp(restarted);
    const stream = await connect(restarted, cursor);
    const closedApproval = await stream.wait(runId, "approval_resolved");
    expect(closedApproval.payload).toMatchObject({ approvalId, approval: { status: "rejected" } });
    const failure = await stream.wait(runId, "run_failed");
    expect(failure).toMatchObject({ taskId, payload: { error: "Daemon restarted while the task was active" } });
    const recovered = await stream.wait(runId, "task_updated");
    const queued = TaskSchema.parse(recovered.payload.task);
    expect(queued).toMatchObject({ id: taskId, status: "QUEUED", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null });
    expect(JSON.parse(queued.checkpointJson!)).toMatchObject({ attempt: 1, runId });
    await waitFor(async () => {
      expect((await http(200, { url: "/api/tasks?status=COMPLETED" })).tasks)
        .toMatchObject([{ id: taskId, attemptCount: 2, leaseOwner: null, leaseExpiresAt: null }]);
    });
    const { run } = await http(200, { url: `/api/runs/${runId}/trace` });
    expect(run).toMatchObject({ status: "FAILED", finishedAt: expect.any(String) });
    expect(closedApproval.seq).toBe(cursor + 1);
    expect(failure.seq).toBe(closedApproval.seq + 1);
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
    const agent = await createTestAgent(app);
    const conversation = (await http("/api/conversations", 201, { agentId: agent.id, title: "Replay" })).conversation;
    const run = await http(`/api/conversations/${conversation.id}/prompt`, 202, { content: "Review" });
    const finished = await stream.wait(run.runId, "run_finished");
    expect(stream.notices).toEqual([{
      type: "sync_required", reason: "cursor_ahead", lastSeq: 0, maxSeq: 225,
      journalGeneration: stream.metadata[0].journalGeneration,
    }]);
    expect(stream.metadata[0]).toMatchObject({ journalGeneration: expect.any(String), lastSeq: 0, maxSeq: 225 });
    expect(stream.events.map(({ seq }) => seq)).toEqual(Array.from({ length: finished.seq }, (_, index) => index + 1));
  });

  it("keeps the journal generation across a restart and rotates it when an observed sequence is restored", async () => {
    const dataDir = await mkdtemp(join(import.meta.dirname, ".entra-generation-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const path = join(dataDir, "entra.sqlite");
    const options = { dataDir, simulatedProviders: true, tailscale: unavailableTailscale(), routinePollIntervalMs: 0 };
    const first = createApp(options);
    await first.ready();
    const db = new EntraDatabase(path);
    const observed = db.appendEvent({ id: randomUUID(), type: "task_updated", payload: {}, createdAt: new Date().toISOString() });
    db.close();
    const initial = await connect(first, 0);
    await waitFor(() => expect(initial.events).toContainEqual(observed));
    const generation = initial.metadata[0].journalGeneration;
    await initial.close();
    await first.close();

    const second = createApp(options);
    await second.ready();
    const resumed = await connect(second, observed.seq, undefined, generation);
    await waitFor(() => expect(resumed.metadata[0]).toMatchObject({ journalGeneration: generation, lastSeq: observed.seq }));
    expect(resumed.notices).toEqual([]);
    await resumed.close();
    await second.close();

    const restored = new EntraDatabase(path);
    restored.sqlite.prepare("UPDATE task_events SET id = ? WHERE seq = ?").run(randomUUID(), observed.seq);
    restored.close();
    const third = createApp(options);
    await third.ready();
    const reset = await connect(third, observed.seq, undefined, generation);
    await waitFor(() => expect(reset.notices).toEqual([expect.objectContaining({
      type: "sync_required", reason: "journal_changed", maxSeq: observed.seq, journalGeneration: expect.any(String),
    })]));
    await waitFor(() => expect(reset.metadata[0]).toMatchObject({
      journalGeneration: expect.any(String), lastSeq: 0, maxSeq: observed.seq,
    }));
    expect(reset.metadata[0].journalGeneration).not.toBe(generation);
  });

});

it("protects automatic wake settings and rejects stale controls", async () => {
  const app = await setup();
  const { http } = await startTransport(app);
  const path = "/api/automatic-wakes";
  expect((await app.inject({url:path})).statusCode).toBe(401);
  expect(await http(path,200)).toEqual({limit:128,paused:[]});
  for (const limit of [0,1.5,1025]) await http(path,400,{limit});
  expect(await http(path,200,{limit:4})).toEqual({limit:4,paused:[]});
  expect(await http(path,200)).toEqual({limit:4,paused:[]});
  await http(path+"/control",409,{chain:"unknown",cycle:1,requestId:randomUUID(),action:"continue"});
});
