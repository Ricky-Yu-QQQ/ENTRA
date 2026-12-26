import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ServiceError } from "@entra/core";
import { EntraDatabase, PeerChatCache } from "@entra/storage";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";
import { PeerUsageRelay, type ConversationUsage, type PeerUsageContext } from "../src/peer-usage.js";

function sampleUsage(inputTokens: number, contextUsed: number, contextWindow = 10_000): ConversationUsage {
  return {
    inputTokens,
    outputTokens: 100,
    cachedInputTokens: Math.floor(inputTokens / 2),
    cacheHitUnavailable: false,
    contextUsed,
    contextWindow,
  };
}

function seedUsage(db: EntraDatabase, conversationId: string, usage: ConversationUsage, startedAt = new Date().toISOString()) {
  const conversation = db.getConversation(conversationId);
  if (!conversation) throw new Error("Missing conversation " + conversationId);
  const task = db.upsertTask({
    id: randomUUID(),
    agentId: conversation.agentId,
    conversationId,
    title: "usage task",
    description: "usage task",
    status: "COMPLETED",
    source: "chat",
    priority: 1,
    attemptCount: 1,
    maxAttempts: 1,
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  db.upsertTaskRun({
    id: randomUUID(),
    taskId: task.id,
    conversationId,
    agentId: conversation.agentId,
    providerId: db.getAgent(conversation.agentId)!.providerId,
    attempt: 1,
    status: "COMPLETED",
    startedAt,
    finishedAt: startedAt,
    traceSteps: [],
    traceMetrics: {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      cacheHitUnavailable: usage.cacheHitUnavailable,
      cacheHitRate: usage.inputTokens ? (usage.cachedInputTokens ?? 0) / usage.inputTokens : 0,
      ttftMs: 10,
      durationMs: 100,
      outputTokensPerSec: 10,
      contextUsed: usage.contextUsed ?? null,
      contextWindow: usage.contextWindow ?? null,
    },
  });
}

it("serves batch usage locally, hides private conversations, and validates request shape", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-local-usage-"));
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  const call = (url: string, method: "GET" | "POST" = "GET", payload?: unknown) =>
    app.inject({ method, url: "/api/" + url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
  try {
    await app.ready();
    const { agent } = (await call("agents", "POST", { name: "Bot", providerId: "simulated" })).json();
    const c1 = (await call("conversations", "POST", { agentId: agent.id, title: "one" })).json().conversation;
    const c2 = (await call("conversations", "POST", { agentId: agent.id, title: "two" })).json().conversation;
    const hidden = (await call("conversations/" + c1.id + "/side-threads", "POST", { title: "private" })).json().conversation;

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      seedUsage(db, c1.id, sampleUsage(1000, 300));
      seedUsage(db, c2.id, sampleUsage(2000, 900));
      seedUsage(db, hidden.id, sampleUsage(9999, 999));
      const now = new Date().toISOString();
      const task = db.upsertTask({
        id: "private-task",
        agentId: agent.id,
        conversationId: hidden.id,
        title: "private",
        description: "private",
        status: "COMPLETED",
        source: "chat",
        priority: 1,
        attemptCount: 1,
        maxAttempts: 1,
        createdAt: now,
        updatedAt: now,
      });
      db.sqlite.prepare("INSERT INTO workspace_incoming (host_id, id, task_id, request) VALUES (?, ?, ?, ?)")
        .run("b".repeat(64), "priv-key", task.id, JSON.stringify({ manual: 1 }));
    } finally {
      db.close();
    }

    const single = await call(`conversations/${c1.id}/usage`);
    expect(single.statusCode).toBe(200);
    expect(single.headers["cache-control"]).toBe("no-store");
    expect(single.json()).toMatchObject({ inputTokens: 1000, contextUsed: 300, contextWindow: 10_000 });

    const batch = await call("conversations/usage", "POST", { ids: [c1.id, c2.id, hidden.id, "missing-id", c1.id] });
    expect(batch.statusCode, batch.body).toBe(200);
    expect(batch.headers["cache-control"]).toBe("no-store");
    const body = batch.json();
    expect(Object.keys(body.usages).sort()).toEqual([c1.id, c2.id].sort());
    expect(body.usages[c1.id]).toMatchObject({ inputTokens: 1000, contextUsed: 300 });
    expect(body.usages[c2.id]).toMatchObject({ inputTokens: 2000, contextUsed: 900 });
    expect(body.unavailableConversationIds).toEqual([hidden.id, "missing-id"]);

    expect((await call("conversations/usage", "POST", { ids: [] })).statusCode).toBe(400);
    expect((await call("conversations/usage", "POST", { ids: ["bad/id"] })).statusCode).toBe(400);
    expect((await call("conversations/usage", "POST", { ids: Array.from({ length: 101 }, (_, i) => `c-${i}`) })).statusCode).toBe(400);
    expect((await call("conversations/usage", "POST", { ids: [c1.id], extra: true })).statusCode).toBe(400);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("coalesces single and batch relay reads, isolates scopes, prevents stale writes, and falls back on legacy peers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-peer-usage-unit-"));
  const db = new DatabaseSync(join(dir, "cache.sqlite"));
  try {
    let now = 1_000_000;
    const cache = new PeerChatCache(db);
    const relay = new PeerUsageRelay(cache, { cacheTtlMs: 10_000, cacheMaxAgeMs: 60_000, now: () => now });
    const calls: { method: string; resource: string; body?: Record<string, unknown>; admin: boolean }[] = [];
    let authorized = true;
    let online = true;
    let handler: (req: typeof calls[number]) => Promise<unknown> = async () => ({});
    const ctx = (accessScope: string, admin = accessScope === "admin", hostId = "b".repeat(64)): PeerUsageContext => ({
      workspace: "ws-1",
      hostId,
      accessScope,
      admin,
      isAuthorized: () => authorized,
      isOnline: () => online,
      callWire: async (req) => {
        calls.push(req);
        return handler(req);
      },
    });

    // Single + single + overlapping batch deduplication.
    const gate = Promise.withResolvers<void>();
    handler = async (req) => {
      await gate.promise;
      if (req.method === "GET") return sampleUsage(100, 10);
      return {
        usages: { c2: sampleUsage(200, 20), c2b: sampleUsage(250, 25), "foreign-unrequested": sampleUsage(999, 99) },
        unavailableConversationIds: [],
      };
    };
    const r1 = relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" });
    const r2 = relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" });
    const r3 = relay.handle(ctx("admin"), { method: "POST", resource: "conversations/usage", body: { ids: ["c1", "c2", "c2b"], fresh: false } });
    gate.resolve();
    const [u1, u2, b1] = await Promise.all([r1, r2, r3]) as [ConversationUsage, ConversationUsage, { usages: Record<string, ConversationUsage>; unavailableConversationIds: string[] }];
    expect(u1.inputTokens).toBe(100);
    expect(u2).toEqual(u1);
    expect(Object.keys(b1.usages).sort()).toEqual(["c1", "c2", "c2b"]);
    expect(b1.usages["foreign-unrequested"]).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ method: "POST", resource: "conversations/usage", body: { ids: ["c2", "c2b"] }, admin: true });
    expect(calls[1].body).not.toHaveProperty("fresh");
    expect(calls[1].body).not.toHaveProperty("accessScope");

    // Cache hit within TTL, bypassed by fresh:true / ?fresh=1 (and stripped on wire).
    calls.length = 0;
    const hit = await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" });
    expect(hit).toEqual(u1);
    expect(calls).toHaveLength(0);

    handler = async () => sampleUsage(500, 50);
    const refreshed = await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage?fresh=1" });
    expect((refreshed as ConversationUsage).inputTokens).toBe(500);
    expect(calls).toEqual([{ method: "GET", resource: "conversations/c1/usage", admin: true }]);

    // Access-scope isolation: device:dev-1 does not reuse admin cache.
    calls.length = 0;
    handler = async () => sampleUsage(777, 77);
    const dev1 = await relay.handle(ctx("device:dev-1", false), { method: "GET", resource: "conversations/c1/usage" });
    expect((dev1 as ConversationUsage).inputTokens).toBe(777);
    expect(calls).toHaveLength(1);
    const adminAgain = await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" });
    expect((adminAgain as ConversationUsage).inputTokens).toBe(500);

    // Offline peer must not return cached data as live 200.
    online = false;
    handler = async () => { throw new ServiceError(503, "The target host is offline"); };
    await expect(relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" })).rejects.toThrow("offline");
    await expect(relay.handle(ctx("admin"), { method: "POST", resource: "conversations/usage", body: { ids: ["c1", "c2"] } })).rejects.toThrow("offline");
    online = true;

    // Invalidation prevents a late response from overwriting cache.
    const slow = Promise.withResolvers<void>();
    handler = async () => { await slow.promise; return sampleUsage(1111, 11); };
    const staleInFlight = relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c3/usage" });
    relay.clearHost("b".repeat(64));
    slow.resolve();
    await staleInFlight;
    expect(cache.read("ws-1", "b".repeat(64), "usage", "admin:c3")).toBeUndefined();

    // clearScope clears only that device scope.
    relay.clearScope("device:dev-1");
    expect(cache.read("ws-1", "b".repeat(64), "usage", "device:dev-1:c1")).toBeUndefined();
    expect(cache.read("ws-1", "b".repeat(64), "usage", "admin:c1")).toBeDefined();

    // Revoked authorization blocks cache write-back.
    authorized = false;
    handler = async () => sampleUsage(888, 88);
    await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c4/usage" });
    expect(cache.read("ws-1", "b".repeat(64), "usage", "admin:c4")).toBeUndefined();
    authorized = true;

    // Expired max-age entry is purged on read.
    now += 61_000;
    calls.length = 0;
    handler = async () => sampleUsage(900, 90);
    await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c1/usage" });
    expect(calls).toHaveLength(1);

    // A newer forced read must win even when the older batch finishes last.
    const late = Promise.withResolvers<void>();
    handler = async (req) => {
      if (req.method === "GET") return sampleUsage(707, 70);
      await late.promise;
      return { usages: { c5: sampleUsage(101, 10) } };
    };
    const pending = relay.handle(ctx("admin"), {
      method: "POST", resource: "conversations/usage", body: { ids: ["c5", "gone"] },
    });
    const missing = relay.handle(ctx("admin"), { method: "GET", resource: "conversations/gone/usage" });
    const latest = await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c5/usage?fresh=1" });
    late.resolve();
    await expect(missing).rejects.toMatchObject({ statusCode: 404 });
    await expect(pending).resolves.toMatchObject({ unavailableConversationIds: ["gone"] });
    expect(await relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c5/usage" })).toEqual(latest);
    handler = async () => { throw new ServiceError(403, "Revoked"); };
    await expect(relay.handle(ctx("admin"), { method: "GET", resource: "conversations/c5/usage?fresh=1" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(cache.read("ws-1", "b".repeat(64), "usage", "admin:c5")).toBeUndefined();

    // Legacy peer fallback when POST conversations/usage returns 403 outside workspace connection or 404.
    calls.length = 0;
    relay.clearAll();
    handler = async (req) => {
      if (req.method === "POST") throw new ServiceError(403, "This operation is outside the workspace connection");
      if (req.resource.includes("c-missing")) throw new ServiceError(404, "Conversation unavailable.");
      return sampleUsage(321, 32);
    };
    const fallback = await relay.handle(ctx("admin"), {
      method: "POST",
      resource: "conversations/usage",
      body: { ids: ["c-ok", "c-missing"] },
    }) as { usages: Record<string, ConversationUsage>; unavailableConversationIds: string[] };
    expect(fallback.usages["c-ok"].inputTokens).toBe(321);
    expect(fallback.unavailableConversationIds).toEqual(["c-missing"]);
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET", "GET"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("relays batched usage across paired daemons with host/scope isolation, cache clearing, and offline 503", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-peer-usage-e2e-"));
  const options = { simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };
  const first = createEntraServer({ ...options, dataDir: join(root, "first"), workspaceName: "First" });
  const second = createEntraServer({ ...options, dataDir: join(root, "second"), workspaceName: "Second" });
  const api = async (app: FastifyInstance, url: string, method: "GET" | "POST" | "DELETE" = "GET", payload?: unknown, token = app.authToken, status = 200) => {
    const res = await app.inject({ method, url: "/api/" + url, payload, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode, res.body).toBe(status);
    return res.body && res.statusCode !== 204 && res.headers["content-type"]?.includes("json") ? res.json() : res.body;
  };
  try {
    const [firstUrl] = await Promise.all([
      first.listen({ host: "127.0.0.1", port: 0 }),
      second.listen({ host: "127.0.0.1", port: 0 }),
    ]);
    const [a, b] = await Promise.all([
      api(first, "agents", "POST", { name: "Bot A", providerId: "simulated" }, first.authToken, 201),
      api(second, "agents", "POST", { name: "Bot B", providerId: "simulated" }, second.authToken, 201),
    ]);
    const sharedId = "shared-conv-id";
    const now = new Date().toISOString();
    const firstDb = new EntraDatabase(join(root, "first", "entra.sqlite"));
    const secondDb = new EntraDatabase(join(root, "second", "entra.sqlite"));
    try {
      firstDb.upsertConversation({ id: sharedId, title: "Same Title", agentId: a.agent.id, workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now }, { kind: "side" });
      secondDb.upsertConversation({ id: sharedId, title: "Same Title", agentId: b.agent.id, workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now }, { kind: "side" });
      secondDb.upsertConversation({ id: "second-conv-2", title: "Second", agentId: b.agent.id, workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now }, { kind: "side" });
      seedUsage(firstDb, sharedId, sampleUsage(1111, 111));
      seedUsage(secondDb, sharedId, sampleUsage(2222, 222));
      seedUsage(secondDb, "second-conv-2", sampleUsage(3333, 333));
    } finally {
      firstDb.close();
      secondDb.close();
    }

    const { invite } = await api(first, "workspace/invites", "POST", { endpoint: firstUrl }, first.authToken, 201);
    await api(second, "workspace/join", "POST", invite, second.authToken, 204);
    const secondId = (await api(second, "workspace")).hostId as string;
    await vi.waitFor(async () => {
      expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, online: true }));
    }, { timeout: 6_000, interval: 100 });

    // Pair a device on first daemon to test device accessScope isolation and revocation.
    const { pairing } = await api(first, "pairing/sessions", "POST", { tailnetEndpoint: firstUrl }, first.authToken, 201);
    const { device, deviceToken } = await api(first, "pairing/redeem", "POST", {
      pairCode: pairing.pairCode, name: "Phone", platform: "android",
    }, first.authToken, 200);
    expect((await api(first, "workspace")).accessScope).toBe("admin");
    expect((await api(first, "workspace", "GET", undefined, deviceToken)).accessScope).toBe(`device:${device.id}`);

    // Same raw conversation ID across local and remote stays isolated.
    expect((await api(first, `conversations/${sharedId}/usage`)).inputTokens).toBe(1111);
    const relayed = await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "POST", resource: "conversations/usage", body: { ids: [sharedId, "second-conv-2"] },
    });
    expect(relayed.usages[sharedId].inputTokens).toBe(2222);
    expect(relayed.usages["second-conv-2"].inputTokens).toBe(3333);

    // Device token reads into its own cache scope.
    await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "GET", resource: `conversations/${sharedId}/usage`,
    }, deviceToken);

    const checkCache = () => {
      const db = new DatabaseSync(join(root, "first", "entra.sqlite"));
      try {
        return db.prepare("SELECT key FROM peer_chat_cache WHERE kind='usage' AND host=? ORDER BY key").all(secondId).map((r) => String(r.key));
      } finally { db.close(); }
    };
    expect(checkCache()).toEqual([
      "admin:second-conv-2",
      `admin:${sharedId}`,
      `device:${device.id}:${sharedId}`,
    ]);

    // Revoking device clears only that device's usage cache and rejects further calls.
    await api(first, `devices/${device.id}`, "DELETE");
    expect(checkCache()).toEqual(["admin:second-conv-2", `admin:${sharedId}`]);
    await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "GET", resource: `conversations/${sharedId}/usage`,
    }, deviceToken, 401);

    // Fresh flag bypasses relay cache and picks up new DB usage.
    const secondDb2 = new EntraDatabase(join(root, "second", "entra.sqlite"));
    try { seedUsage(secondDb2, sharedId, sampleUsage(4444, 444)); } finally { secondDb2.close(); }
    expect((await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "GET", resource: `conversations/${sharedId}/usage`,
    })).inputTokens).toBe(2222);
    expect((await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "GET", resource: `conversations/${sharedId}/usage?fresh=1`,
    })).inputTokens).toBe(6666);

    // Stop second daemon -> relay fails with 503 rather than faking live 200.
    await second.close();
    await vi.waitFor(async () => {
      expect((await api(first, "workspace")).hosts).toContainEqual(expect.objectContaining({ id: secondId, online: false }));
    }, { timeout: 6_000, interval: 100 });
    await api(first, `workspace/hosts/${secondId}/relay`, "POST", {
      method: "GET", resource: `conversations/${sharedId}/usage`,
    }, first.authToken, 503);

    // Revoking remote host clears persisted usage cache entries for that host.
    await api(first, `workspace/hosts/${secondId}`, "DELETE", undefined, first.authToken, 204);
    expect(checkCache()).toEqual([]);
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);
