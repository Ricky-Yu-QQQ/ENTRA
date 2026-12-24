import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { botDeliveryTimeoutMs, delivery } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { BotReceipts, type Receipt } from "../src/bot-receipts.js";

it("returns a scoped receipt for a slow send and notifies once after restart without replaying a payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-receipt-"));
  const file = join(dir, "entra.sqlite");
  let db = new EntraDatabase(file);
  const events: Receipt[] = [];
  const notify = vi.fn(async (_scope: unknown, data: Receipt) => {
    events.push(data);
    return true;
  });
  const scope = { owner: randomUUID(), thread: randomUUID() };
  const request = randomUUID(),
    bot = randomUUID();
  let receipts = new BotReceipts(db, "internal", notify);
  vi.useFakeTimers();
  try {
    const deadline = Date.now() + botDeliveryTimeoutMs;
    const fast = await receipts.wait(scope, request, bot, deadline, Promise.resolve(delivery("offline")));
    expect(fast.status).toBe("offline");
    const work = Promise.withResolvers<ReturnType<typeof delivery>>();
    const pending = receipts.wait(scope, request, bot, deadline, work.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;
    expect(result).toMatchObject({ status: "pending", retryable: false, delivered: false, requestId: request });
    if (!("deliveryId" in result)) throw Error("Missing receipt");
    const id = result.deliveryId;
    expect(() => receipts.get({ ...scope, thread: randomUUID() }, id)).toThrow("Unknown delivery");
    receipts.stop();
    db.close();
    db = new EntraDatabase(file);
    receipts = new BotReceipts(db, "internal", notify);
    await vi.advanceTimersByTimeAsync(298999);
    receipts.tick();
    expect(receipts.get(scope, id).status).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    receipts.tick();
    work.resolve(delivery("delivered"));
    await vi.advanceTimersByTimeAsync(12000);
    receipts.tick();
    expect(events).toEqual([expect.objectContaining({ deliveryId: id, status: "timeout", retryable: true })]);
    expect(receipts.get(scope, id).status).toBe("timeout");
    const retry = receipts.open(scope, request, bot, Date.now() + botDeliveryTimeoutMs);
    receipts.finish(retry.deliveryId, "delivered");
    receipts.finish(retry.deliveryId, "timeout");
    receipts.tick();
    expect(events[1]).toMatchObject({ deliveryId: retry.deliveryId, status: "delivered", requestId: request });
    expect(receipts.get(scope, id).status).toBe("timeout");
  } finally {
    vi.useRealTimers();
    receipts.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("only exposes confirmed Dot reservations and silently expires abandoned ones", async () => {
  const db = new EntraDatabase(":memory:");
  const notify = vi.fn(async () => true);
  const receipts = new BotReceipts(db, "dot", notify);
  const scope = { owner: randomUUID(), thread: randomUUID() };
  const reserve = () => receipts.open(scope, randomUUID(), randomUUID(), Date.now() + 300000, randomUUID(), true).deliveryId;
  vi.useFakeTimers();
  try {
    const fast = reserve(),
      slow = reserve(),
      lost = reserve();
    expect(receipts.has(slow)).toBe(false);
    expect(() => receipts.get(scope, slow)).toThrow("Unknown delivery");
    receipts.confirmReservation(fast, false);
    receipts.confirmReservation(slow, true);
    expect(receipts.has(slow)).toBe(true);
    await vi.advanceTimersByTimeAsync(300000);
    receipts.tick();
    expect(receipts.has(lost)).toBe(false);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ deliveryId: slow, status: "timeout" }),
    );
  } finally {
    vi.useRealTimers();
    receipts.stop();
    db.sqlite.close();
  }
});

it("exposes one stable scoped ID when the transport itself immediately returns pending",async()=>{
  const db=new EntraDatabase();
  try {
    const receipts=new BotReceipts(db,"internal",async()=>true);
    const scope={owner:randomUUID(),thread:randomUUID()};
    const request=randomUUID(),bot=randomUUID(),deadline=Date.now()+botDeliveryTimeoutMs;
    const send=()=>receipts.wait(scope,request,bot,deadline,Promise.resolve(delivery("pending")));
    const result=await send();
    expect(result).toHaveProperty("deliveryId");
    expect(await send()).toMatchObject(result);
    expect(receipts.get(scope,(result as Receipt).deliveryId).status).toBe("pending");
  }finally{db.close()}
});

it("reconciles only the exact follow-up after restart, independently of parent success",()=>{
  const db = new EntraDatabase();
  try {
    const scope={owner:randomUUID(),thread:randomUUID()}, parent=randomUUID(), actionId=randomUUID();
    const host="a".repeat(64),target=host+"~bot";
    db.sqlite.exec("PRAGMA foreign_keys=OFF");
    const entry={targetHostId:host,targetAgentId:"bot",targetTaskId:"already-accepted",status:"COMPLETED",followUps:[{actionId,delivered:false}]};
    db.sqlite.prepare("INSERT INTO workspace_outgoing VALUES(?,?,?,?,?)").run(parent,scope.thread,scope.owner,parent,JSON.stringify(entry));
    const receipts=new BotReceipts(db,"internal",async()=>true);
    const pending=receipts.pending(scope,actionId,target,Date.now()+60000);
    receipts.tick();
    expect(receipts.get(scope,pending.deliveryId).status).toBe("pending");
    entry.followUps[0].delivered=true;
    db.sqlite.prepare("UPDATE workspace_outgoing SET state=?").run(JSON.stringify(entry));
    receipts.tick();
    expect(receipts.get(scope,pending.deliveryId).status).toBe("delivered");
  } finally { db.close(); }
});

it("reconciles pending cross-host reply receipts against workspace_reply_log", () => {
  const cases = [
    ["delivered", "delivered"],
    ["offline", "offline"],
    ["rejected", "rejected"],
    ["cancelled", "cancelled"],
    ["unknown", "timeout"],
  ] as const;
  for (const [logStatus, expected] of cases) {
    const db = new EntraDatabase();
    try {
      const owner = randomUUID(), thread = randomUUID(), task = randomUUID(), request = randomUUID();
      const host = "a".repeat(64), target = host + "~peer";
      db.sqlite.exec("PRAGMA foreign_keys=OFF");
      db.sqlite.prepare(
        "INSERT INTO tasks(id,conversation_id,agent_id,title,description,status,attempt_count,created_at,updated_at) VALUES (?,?,?,?,?,'COMPLETED',1,'now','now')",
      ).run(task, thread, owner, "t", "d");
      db.sqlite.prepare("INSERT INTO workspace_incoming VALUES (?,?,?,?)").run(
        host,
        request,
        task,
        JSON.stringify({ hostId: host, id: request, manual: true, expectsReply: true, sourceAgentId: "peer" }),
      );
      db.sqlite.prepare("INSERT INTO workspace_reply_log VALUES (?,?,?,?,?,?)").run(
        task,
        task,
        "reply text",
        logStatus,
        "now",
        Date.now() + 60_000,
      );
      const receipts = new BotReceipts(db, "internal", async () => true);
      const pending = receipts.open({ owner, thread }, request, target, Date.now() + 60_000);
      receipts.tick();
      expect(receipts.get({ owner, thread }, pending.deliveryId).status, logStatus).toBe(expected);
      receipts.stop();
    } finally {
      db.close();
    }
  }
});

it("manages latest, exposeExisting, exposePending, and waitReserved lifecycle without fabricating receipts", async () => {
  const db = new EntraDatabase();
  const receipts = new BotReceipts(db, "internal", async () => true);
  const scope = { owner: randomUUID(), thread: randomUUID() };
  const request = randomUUID(), target = "b".repeat(64) + "~peer";
  vi.useFakeTimers();
  try {
    expect(receipts.latest(scope, request, target)).toBeUndefined();
    expect(receipts.exposeExisting(scope, request, target)).toBeUndefined();

    const deadline = Date.now() + botDeliveryTimeoutMs;
    const provisional = receipts.open(scope, request, target, deadline, randomUUID(), true);
    expect(receipts.latest(scope, request, target)).toBeUndefined();
    const exposed = receipts.exposeExisting(scope, request, target, -1);
    expect(exposed).toMatchObject({ deliveryId: provisional.deliveryId, status: "pending" });
    expect(receipts.latest(scope, request, target)?.deliveryId).toBe(provisional.deliveryId);

    const pendingSame = receipts.exposePending(scope, request, target, deadline, 0);
    expect(pendingSame.deliveryId).toBe(provisional.deliveryId);

    const work = Promise.withResolvers<ReturnType<typeof delivery>>();
    const slow = receipts.open(scope, randomUUID(), target, deadline, randomUUID(), true);
    let notified = false;
    const waiting = receipts.waitReserved(slow, work.promise, () => {
      notified = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    const res = await waiting;
    expect(notified).toBe(true);
    expect(res).toMatchObject({ deliveryId: slow.deliveryId, status: "pending" });
    expect(receipts.has(slow.deliveryId)).toBe(true);
    work.resolve(delivery("delivered"));
    await Promise.resolve();
    expect(receipts.get(scope, slow.deliveryId).status).toBe("delivered");
  } finally {
    vi.useRealTimers();
    receipts.stop();
    db.close();
  }
});
