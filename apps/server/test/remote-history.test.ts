import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { MessageSchema } from "@entra/contracts";
import { PeerChatCache } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { historyPage } from "../src/history-page.js";
import { cachedTrace, rememberPeerRead } from "../src/peer-history.js";
import { WorkspaceWire, readAcrossReconnect, type WorkspaceCall } from "../src/workspace-wire.js";

const hostId = "b".repeat(64);
const conversationId = randomUUID();
const resource = "conversations/" + conversationId + "/messages?replyParts=1&limit=30&historyVersion=";
const request: WorkspaceCall = { hostId, action: "api", data: { method: "GET", resource: resource + "0" } };
function message(i: number) {
  return MessageSchema.parse({
    id: randomUUID(), conversationId, role: "assistant", content: "Message " + i, seq: i, createdAt: new Date().toISOString(),
    traceSteps: [{ id: randomUUID(), kind: "thinking", label: "Review " + i, status: "completed",
      startedAt: new Date().toISOString(), durationMs: 12, detail: "long detail".repeat(1000) }],
  });
}

it("binds pages to the original history, including trace edits and reply parts", () => {
  const rows = Array.from({ length: 65 }, (_, i) => message(i));
  const parts = { [rows[0].id]: ["First"], [rows[64].id]: ["Last"] };
  const latest = () => historyPage(rows, parts, {}, "0", { limit: 30 });
  const page = latest();
  expect(page.messages).toHaveLength(30);
  expect(page.pageStart).toBe(35);
  expect(page.replyParts).toEqual({ [rows[64].id]: ["Last"] });
  expect(JSON.stringify(page)).not.toContain("long detail");
  expect(page.traceRefs?.[rows[64].id].count).toBe(1);
  expect(historyPage(rows, parts, {}, page.historyVersion, { limit: 30 })).toMatchObject({ from: 65, messages: [] });
  const older = () => historyPage(rows, parts, {}, page.historyVersion, { limit: 30, before: page.messages[0].id });
  expect(older().pageStart).toBe(5);
  rows.push(message(65));
  expect(historyPage(rows, parts, {}, page.historyVersion, { limit: 30 })).toMatchObject({ from: 65, messages: [{ seq: 65 }] });
  expect(older().messages.at(-1)?.id).toBe(rows[34].id);
  rows[2].traceSteps[0].label = "edited";
  expect(older).toThrow(/history changed/u);
  expect(historyPage(rows, parts, {}, page.historyVersion, { limit: 30 })).toMatchObject({ from: 0, pageStart: 36 });
  rows[65].content = "长".repeat(20000);
  expect(latest().messages).toHaveLength(1);
  expect(latest().messages[0].content).toBe(rows[65].content);
  expect(historyPage(rows, parts, {}, undefined).messages).toEqual(rows);
});

it("persists compact pages and versioned traces separately and clears them on removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-history-"));
  const file = join(dir, "cache.db");
  let db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE existing (id INTEGER); INSERT INTO existing VALUES (1)");
    let cache = new PeerChatCache(db);
    const rows = Array.from({ length: 31 }, (_, i) => message(i));
    const page = historyPage(rows, {}, {}, "0", { limit: 30 });
    rememberPeerRead(cache, "first", hostId, resource + "0", { ...page, promptFailures: {} });
    const ref = page.traceRefs![rows[2].id];
    const trace = "conversations/" + conversationId + "/messages/" + rows[2].id + "/trace?version=" + ref.version;
    rememberPeerRead(cache, "first", hostId, trace, rows[1]);
    expect(cachedTrace(cache, "first", hostId, trace)).toBeUndefined();
    rememberPeerRead(cache, "first", hostId, trace, rows[2]);
    const summary = { steps: [{ ...rows[2].traceSteps[0], detail: undefined, hasDetail: true }], total: 1 };
    const chunk = { detail: "excerpt", next: null };
    rememberPeerRead(cache, "first", hostId, trace + "&page=0", summary);
    rememberPeerRead(cache, "first", hostId, trace + "&step=0&offset=0", chunk);
    rows.push(message(31));
    const delta = historyPage(rows, {}, {}, page.historyVersion, { limit: 30 });
    rememberPeerRead(cache, "first", hostId, resource + page.historyVersion, { ...delta, promptFailures: {} });
    // A stale HTTP 200 full snapshot with a lower max seq must not overwrite the newer cached entry.
    const stale = historyPage(rows.slice(0, 31), {}, {}, "0", { limit: 30 });
    rememberPeerRead(cache, "first", hostId, resource + "0", { ...stale, promptFailures: {} });
    db.close();
    db = new DatabaseSync(file);
    cache = new PeerChatCache(db);
    expect(cache.read("first", hostId, "history", conversationId)).toMatchObject({ pageStart: 2, historyVersion: delta.historyVersion });
    expect(cache.read("second", hostId, "history", conversationId)).toBeUndefined();
    expect(cachedTrace(cache, "first", hostId, trace)).toEqual({ traceSteps: rows[2].traceSteps });
    expect(cachedTrace(cache, "first", hostId, trace + "&page=0")).toEqual(summary);
    expect(cachedTrace(cache, "first", hostId, trace + "&step=0&offset=0")).toEqual(chunk);
    expect(cachedTrace(cache, "first", hostId, trace + "&step=0&offset=8192")).toBeUndefined();
    cache.clear(hostId);
    expect(cachedTrace(cache, "first", hostId, trace)).toBeUndefined();
    expect(db.prepare("SELECT * FROM existing").get()?.id).toBe(1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("compresses negotiated reads, allows heartbeats between blocks and keeps legacy responses readable", async () => {
  for (const chunks of [false, true]) {
    const data = randomBytes(170000).toString("hex").repeat(2);
    const types: string[] = [];
    const first = Promise.withResolvers<void>();
    let next: unknown;
    const client = new WorkspaceWire(text => {
      const frame = JSON.parse(text);
      if (frame.type === "next" && !next) { next = frame; first.resolve(); }
      else server.receive(frame);
    }, () => null, chunks);
    const server = new WorkspaceWire(text => {
      const frame = JSON.parse(text);
      types.push(frame.type);
      client.receive(frame);
    }, call => call.action === "ping" ? "ready" : data, chunks);
    const read = client.call(request);
    if (chunks) {
      await first.promise;
      await expect(client.call({ hostId, action: "ping", data: null })).resolves.toBe("ready");
      expect(types).toEqual(["chunk", "response"]);
      server.receive(next);
    }
    await expect(read).resolves.toBe(data);
    if (!chunks) expect(types).toEqual(["response"]);
    client.close(); server.close();
  }
});

it("stops a stalled transfer on timeout and ignores late requests for blocks", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = Promise.withResolvers<void>();
    let held: unknown;
    let sent = 0, cancelled = false;
    const client = new WorkspaceWire(text => {
      const frame = JSON.parse(text);
      if (frame.type === "next") { held = frame; first.resolve(); return; }
      if (frame.type === "cancel") cancelled = true;
      server.receive(frame);
    }, () => null, true);
    const server = new WorkspaceWire(text => { sent++; client.receive(JSON.parse(text)); }, () => randomBytes(100000).toString("hex"), true);
    const read = expect(client.call(request)).rejects.toThrow("did not respond");
    await first.promise;
    vi.advanceTimersByTime(8001);
    await read;
    expect(cancelled).toBe(true);
    server.receive(held);
    await yieldTurn();
    expect(sent).toBe(1);
    client.close(); server.close();
  } finally { vi.useRealTimers(); }
});

it("keeps a history read available when background transfers are stalled", async () => {
  const held: unknown[] = [];
  const ready = Promise.withResolvers<void>();
  const payload = randomBytes(120000).toString("hex");
  const client = new WorkspaceWire(text => {
    const frame = JSON.parse(text);
    if (frame.type === "next") {
      held.push(frame);
      if (held.length === 4) ready.resolve();
    } else server.receive(frame);
  }, () => null, true);
  const server = new WorkspaceWire(text => client.receive(JSON.parse(text)),
    call => call.action === "events" ? payload : "history".repeat(2000), true);
  const background = Array.from({ length: 4 }, () => client.call({ hostId, action: "events", data: {} }));
  await ready.promise;
  await expect(client.call(request)).resolves.toEqual("history".repeat(2000));
  while (held.length) server.receive(held.shift());
  await Promise.all(background);
  client.close(); server.close();
});

it("moves only safe reads to an authenticated replacement once and keeps the original deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const sent: WorkspaceCall[] = [];
    const old = new WorkspaceWire(() => {}, () => null);
    const replacement = new WorkspaceWire(text => {
      const frame = JSON.parse(text);
      if (frame.type !== "request") return;
      sent.push(frame.call);
      if (frame.call.action !== "directory")
        replacement.receive({ type: "response", id: frame.id, result: "ready" });
    }, () => null);
    const reads = [request, ...["agents", "events", "status"].map(action => ({ hostId, action, data: null } as WorkspaceCall))];
    const running = reads.map(call => old.call(call));
    const pending = expect(old.call({ hostId, action: "directory", data: null })).rejects.toThrow("did not respond");
    const writes = [
      { ...request, data: { method: "POST", resource: "conversations/" + conversationId + "/prompt" } },
      { hostId, action: "mail" as const, data: null },
    ].map(call => expect(old.call(call)).rejects.toThrow("connection closed"));
    vi.advanceTimersByTime(7500);
    old.close(replacement);
    await Promise.all(writes);
    expect(await Promise.all(running)).toEqual(reads.map(() => "ready"));
    expect(sent.map(item => item.action)).toEqual(["api", "agents", "events", "status", "directory"]);
    vi.advanceTimersByTime(501);
    await pending;
    const first = new WorkspaceWire(() => {}, () => null);
    const second = new WorkspaceWire(() => {}, () => null);
    const once = expect(first.call(request)).rejects.toThrow("connection closed");
    first.close(second);
    second.close(replacement);
    await once;
    expect(sent).toHaveLength(5);
    replacement.close();
  } finally { vi.useRealTimers(); }
});

it("serves simultaneous 5/9 request bursts after reconnect without rejecting queued large replies", async () => {
  const payload = randomBytes(128000).toString("hex");
  const stats: {phase: string; rpc: string; outcome: string; durationMs: number}[] = [];
  const observe = (entry: typeof stats[number]) => { stats.push(entry); };
  const handle = (call: WorkspaceCall) => call.action === "api" ? payload : "ready";
  function connect() {
    const left: WorkspaceWire = new WorkspaceWire(text => queueMicrotask(() => right.receive(JSON.parse(text))), handle, true, observe);
    const right: WorkspaceWire = new WorkspaceWire(text => queueMicrotask(() => left.receive(JSON.parse(text))), handle, true, observe);
    return { left, right };
  }
  const burst = (wire: WorkspaceWire, count: number) => Promise.all([
    ...Array.from({ length: count }, () => wire.call(request)),
    wire.call({ hostId, action: "events", data: {} }),
    wire.call({ hostId, action: "directory", data: null }),
  ]);
  for (const [label, pair] of [["stable", connect()], ["reconnected", connect()]] as const) {
    const { left, right } = pair;
    if (label === "stable") await burst(left, 1);
    for (let i = 0; i < 2; i++) {
      stats.length = 0;
      const [a, b] = await Promise.all([burst(left, 5), burst(right, 9)]);
      expect(a).toEqual([...Array(5).fill(payload), "ready", "ready"]);
      expect(b).toEqual([...Array(9).fill(payload), "ready", "ready"]);
      await yieldTurn();
      const timings = stats.filter(e => e.phase === "client").map(e => e.durationMs).sort((a,b) => a-b);
      expect(timings).toHaveLength(18);
      expect(stats.every(e => e.outcome === "ok")).toBe(true);
      expect(new Set(stats.map(e => e.rpc)).size).toBe(18);
      expect(JSON.stringify(stats)).not.toContain(conversationId);
      console.info(label, i, { count: timings.length, median: timings[8], max: timings.at(-1) });
    }
    left.close(); right.close();
  }
});

it("keeps ping responsive with 64 delayed reads and records the timeout phase", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const delayed = Promise.withResolvers<string>();
    const metrics = vi.fn();
    const client = new WorkspaceWire(body => peer.receive(JSON.parse(body)), () => null, true, metrics);
    const peer = new WorkspaceWire(body => client.receive(JSON.parse(body)), call => call.action === "ping" || delayed.promise, true);
    const reads = Promise.allSettled(Array.from({ length: 64 }, () => client.call(request)));
    await expect(client.call({ hostId, action: "ping", data: null })).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(8001);
    expect((await reads).filter(r => r.status === "rejected")).toHaveLength(64);
    expect(metrics).toHaveBeenCalledWith(expect.objectContaining({ outcome: "timeout", stageAtTimeout: "response" }));
    delayed.resolve("done");
    await yieldTurn();
    await expect(client.call(request)).resolves.toBe("done");
    client.close(); peer.close();
  } finally { vi.useRealTimers(); }
});

it("bridges a delayed handshake for reads but never repeats a write or waits indefinitely", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const old = new WorkspaceWire(() => {}, () => null);
    let current: WorkspaceWire | undefined = old;
    const calls: WorkspaceCall[] = [];
    const read = (call: WorkspaceCall) => readAcrossReconnect(call, () => current, () => true);
    const reads = Array.from({ length: 12 }, (_, i) => read(i % 2 ? request : { hostId, action: "events", data: {} }));
    const write = expect(read({ hostId, action: "api", data: { method: "POST", resource: "agents" } })).rejects.toThrow("closed");
    await vi.advanceTimersByTimeAsync(7000);
    current = undefined;
    old.close();
    await write;
    await vi.advanceTimersByTimeAsync(2000);
    current = new WorkspaceWire(text => {
      const frame = JSON.parse(text);
      calls.push(frame.call);
      current!.receive({ type: "response", id: frame.id, result: "restored" });
    }, () => null);
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.all(reads)).toEqual(Array(12).fill("restored"));
    expect(calls).toHaveLength(12);
    current.close();
    current = undefined;
    const timeout = expect(read(request)).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(3100);
    await timeout;
  } finally { vi.useRealTimers(); }
});

it("retries a slow read once on the same live link and ignores a late original reply", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    let latency = 0;
    let calls = 0;
    const link = new WorkspaceWire(text => {
      const { id } = JSON.parse(text);
      const result = ++calls;
      setTimeout(() => link.receive({ type: "response", id, result }), latency);
    }, () => null);
    const read = () => readAcrossReconnect(request, () => link, () => false);
    for (const delay of [10, 2400, 5500]) {
      latency = delay;
      const response = read();
      await vi.advanceTimersByTimeAsync(delay);
      await expect(response).resolves.toBe(calls);
    }
    latency = 8500;
    const slow = read();
    await vi.advanceTimersByTimeAsync(7900);
    latency = 100;
    await vi.advanceTimersByTimeAsync(600);
    await expect(slow).resolves.toBe(5);
    latency = 15000;
    const expired = expect(read()).rejects.toThrow("did not respond");
    await vi.advanceTimersByTimeAsync(11001);
    await expired;
    expect(calls).toBe(7);
    link.close();
  } finally { vi.useRealTimers(); }
});

it("includes compact replyTargets for out-of-window quotes on pages, deltas and peer cache eviction", () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-reply-targets-"));
  const file = join(dir, "cache.db");
  const db = new DatabaseSync(file);
  try {
    const cache = new PeerChatCache(db);
    const longBody = "引".repeat(300);
    const rows = Array.from({ length: 35 }, (_, i) => message(i));
    rows[0] = MessageSchema.parse({
      ...rows[0],
      role: "user",
      content: longBody,
      artifacts: [{ id: randomUUID(), name: "spec.md", path: "spec.md", kind: "file", mimeType: "text/markdown", sizeBytes: 12, createdAt: new Date().toISOString() }],
    });
    rows[1] = MessageSchema.parse({
      ...rows[1],
      role: "system",
      content: "← Builder\n",
      assistantInteraction: {
        requestId: randomUUID(),
        kind: "reply",
        peerAgentId: "agent-1",
        peerName: "Builder",
        peerConversationId: randomUUID(),
        workspaceTitle: "Release notes",
        workspaceActivity: "completed",
      },
    });
    rows[33] = MessageSchema.parse({ ...rows[33], replyToMessageId: rows[0].id });
    rows[34] = MessageSchema.parse({ ...rows[34], replyToMessageId: rows[1].id });

    const page = historyPage(rows, {}, {}, "0", { limit: 30 });
    expect(page.replyTargets).toEqual({
      [rows[0].id]: {
        role: "user",
        content: "引".repeat(240),
        attachmentCount: 1,
        firstAttachmentName: "spec.md",
      },
      [rows[1].id]: {
        role: "system",
        content: "",
        assistantInteraction: rows[1].assistantInteraction,
      },
    });

    rememberPeerRead(cache, "ws", hostId, resource + "0", { ...page, promptFailures: {} });
    // Append a new message that quotes rows[5], which gets evicted by .slice(-30).
    const newest = MessageSchema.parse({ ...message(35), replyToMessageId: rows[5].id });
    rows.push(newest);
    const delta = historyPage(rows, {}, {}, page.historyVersion, { limit: 30 });
    expect(delta.from).toBe(35);
    expect(delta.replyTargets).toEqual({
      [rows[5].id]: { role: "assistant", content: "Message 5" },
    });
    // Non-paged incremental delta also returns replyTargets for out-of-window quotes.
    const unpagedDelta = historyPage(rows, {}, {}, page.historyVersion, undefined, true);
    expect(unpagedDelta.replyTargets).toEqual({
      [rows[5].id]: { role: "assistant", content: "Message 5" },
    });

    rememberPeerRead(cache, "ws", hostId, resource + page.historyVersion, { ...delta, promptFailures: {} });
    const cached = cache.read("ws", hostId, "history", conversationId) as { replyTargets?: Record<string, unknown> };
    expect(cached.replyTargets).toMatchObject({
      [rows[0].id]: { role: "user", content: "引".repeat(240) },
      [rows[1].id]: { role: "system", content: "" },
      [rows[5].id]: { role: "assistant", content: "Message 5" },
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
