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
import { WorkspaceWire, type WorkspaceCall } from "../src/workspace-wire.js";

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
