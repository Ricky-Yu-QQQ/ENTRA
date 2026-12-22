import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { RunArtifacts, ServiceError } from "@entra/core";
import { PeerMail, type MailReader, type Letter } from "../src/peer-mail.js";
import type { WorkspaceHosts } from "../src/workspace-hosts.js";

const base = mkdtempSync(join(tmpdir(), "entra-delivery-"));
const path = join(base, "mail.sqlite"),
  host = "a".repeat(64),
  workspace = "f".repeat(64),
  target = randomUUID(),
  scope = "chat:" + randomUUID();
const address = { peer: host, scope, target };
const files = new RunArtifacts(new LocalFileStore(base));
let db: EntraDatabase;
let active = true,
  online = true,
  time = 0;
const directory = () => ({ workspace, peers: active ? [{ id: host, online }] : [] });
const route = vi.fn();
const node = { connectorDirectory: directory, call: route } as unknown as WorkspaceHosts;
const rows = Array.from({ length: 101 }, (_, i) => ({
  position: i + 1,
  body: {
    id: randomUUID(),
    author: "A",
    content: i === 7 ? "Run Linux" : i === 23 ? "Include ARM" : i === 85 ? "Withdraw" : "Context " + i,
    request: i === 7,
    files: [],
  } as Letter,
}));
const prompt = rows[7].body.id;
const packet = (start: number, end: number, bound = 100) => ({
  workspace,
  scope,
  target,
  bound,
  rows: rows.slice(start, end),
});
const reader: MailReader = async ({ previous, messages }) => {
  const summary = previous.summary + " " + messages.map((m) => m.content).join(" ");
  return {
    summary,
    requests: summary.includes("Run Linux")
      ? [
          {
            id: prompt,
            action: summary.includes("Withdraw") ? "withdraw" : "act",
            summary: summary.includes("ARM") ? "Linux and ARM" : "Linux",
          },
        ]
      : [],
  };
};
function open(read = reader) {
  db = new EntraDatabase(path);
  vi.spyOn(db, "getAgent").mockReturnValue({ id: target, status: "idle", providerId: "simulated" } as never);
  return new PeerMail(db, node, files, read, () => time);
}
afterEach(() => {
  db.close();
  rmSync(path, { force: true });
  active = online = true;
  time = 0;
  route.mockReset();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

it.each([true, false])(
  "waits for 30/100 gaps, resumes reading after restart, includes 101, withdrawn=%s",
  async (cancelled) => {
    const windows: number[] = [];
    let fail = true;
    const read: MailReader = async (input) => {
      if (input.messages[0].content === "Context 30" && fail) {
        fail = false;
        throw Error("interrupted");
      }
      windows.push(input.messages.length);
      return reader(input);
    };
    let mail = open(read);
    const reviewAt = (n: number) => vi.waitFor(() => expect(mail.status()[0].reviewed).toBe(n));
    const consume = (bound: number) => mail.consume(address, prompt, bound, "Run Linux");
    expect(mail.receive(host, packet(0, 30)).through).toBe(30);
    await reviewAt(30);
    expect(() => consume(100)).toThrow();
    const late = structuredClone(packet(85, 86));
    if (!cancelled) late.rows[0].body.content = "Continue";
    expect(mail.receive(host, late).through).toBe(30);
    mail.receive(host, packet(30, 62));
    await vi.waitFor(() => expect(mail.status()[0].reason).toBe("unknown"));
    expect(mail.status()[0].reviewed).toBe(30);
    db.close();
    time += 1000;
    mail = open(read);
    expect(mail.receive(host, packet(62, 85)).through).toBe(86);
    await reviewAt(86);
    expect(() => consume(100)).toThrow();
    mail.receive(host, packet(86, 100));
    mail.receive(host, packet(100, 101, 101));
    await reviewAt(101);
    expect(() => consume(100)).toThrow();
    const writes: string[] = [];
    const execute = () => {
      const job = consume(101);
      if (!job.skip) writes.push(job.choice.summary);
    };
    execute();
    if (!cancelled) expect(execute).toThrow("already started");
    expect(writes).toEqual(cancelled ? [] : ["Linux and ARM"]);
    expect(windows.reduce((a, b) => a + b, 0)).toBe(101);
    expect(windows.length).toBeLessThan(7);
    expect(mail.receive(host, packet(0, 30)).through).toBe(101);
    expect(mail.notices()).toEqual([]);
  },
);
it("does not acknowledge missing or corrupt files, rejects a mismatched ID and revoked host", async () => {
  const mail = open();
  const body = {
    ...rows[7].body,
    files: [
      {
        kind: "file",
        name: "a.txt",
        sizeBytes: 2,
        mimeType: "text/plain",
        hash: createHash("sha256").update("ok").digest("hex"),
      },
    ],
  };
  const request = { workspace, scope, target, bound: 1, rows: [{ position: 1, body }] };
  expect(mail.receive(host, request)).toMatchObject({ through: 0, missing: { position: 1, index: 0 } });
  const send = (text: string) =>
    mail.receive(host, {
      ...request,
      rows: [],
      file: { position: 1, index: 0, bytes: Buffer.from(text).toString("base64") },
    });
  expect(() => send("no")).toThrow("checksum");
  expect(mail.status()[0].received).toBe(0);
  expect(send("ok").through).toBe(1);
  await vi.waitFor(() => expect(mail.status()[0].reviewed).toBe(1));
  expect(() => mail.receive(host, { ...request, rows: [{ position: 1, body: { ...body, content: "new" } }] })).toThrow(
    "conflict",
  );
  active = false;
  expect(() => send("ok")).toThrow("revoked");
  expect(() => mail.consume(address, prompt, 1, "Run Linux")).toThrow("revoked");
});
it("keeps ten retries silent, persists one delayed notice and requires durable confirmation for recovery", async () => {
  let mail = open();
  const notify = vi.fn();
  const authorize = () =>
    vi.spyOn(db, "getConversation").mockReturnValue({ id: scope.slice(5), agentId: "A" } as never);
  authorize();
  offline();
  function offline() {
    online = false;
  }
  mail.append(address, rows[7].body);
  for (let i = 0; i < 10; i++) {
    await mail.ready(address, prompt).catch(() => {});
    time += 1000;
  }
  expect(mail.notices()).toEqual([]);
  time = 180000;
  await mail.ready(address, prompt).catch(() => {});
  mail.notifyPending(notify);
  expect(notify).toHaveBeenCalledOnce();
  db.close();
  mail = open();
  authorize();
  online = true;
  route.mockRejectedValueOnce(new ServiceError(504, "ack lost")).mockResolvedValue({ through: 1, read: 1 });
  await mail.ready(address, prompt).catch(() => {});
  expect(mail.notices().map((n) => n.kind)).toEqual(["delayed"]);
  time += 70000;
  await mail.ready(address, prompt);
  expect(mail.notices().map((n) => n.kind)).toEqual(["recovered", "delayed"]);
  time += 3000;
  mail.notifyPending(notify);
  mail.notifyPending(notify);
  expect(notify).toHaveBeenCalledTimes(2);
});
it.each(["bot_note", "bot_reply"] as const)("replays a lost %s acknowledgement with one stable ID", async (action) => {
  let mail = open();
  const accepted = new Set<string>();
  route.mockImplementation(async (_, __, { payload: data }) => {
    if (accepted.has(data.id)) return "duplicate";
    accepted.add(data.id);
    throw new ServiceError(504, "ack lost");
  });
  expect(await mail.queue(host, action, prompt, { id: prompt })).toBe("pending");
  db.sqlite.prepare("INSERT INTO bot_receipts VALUES(?,'internal','owner','thread',?,?,60000,'pending',0)").run("receipt",prompt,host+"~bot");
  db.close();
  mail = open();
  time = 5000;
  mail.tick();
  await vi.waitFor(() => expect(db.sqlite.prepare("SELECT state FROM mail_outbox").get()?.state).toBe("delivered"));
  expect(db.sqlite.prepare("SELECT status FROM bot_receipts WHERE id='receipt'").get()?.status).toBe("delivered");
  expect(accepted.size).toBe(1);
  expect(await mail.queue(host, action, prompt, { id: prompt })).toBe("duplicate");
  expect(route).toHaveBeenCalledTimes(2);
});

it("executes after durable receipt even if the sender drops and the recipient restarts mid-review", async () => {
  const paused = Promise.withResolvers<void>();
  let mail = open(async (input) => {
    await paused.promise;
    return reader(input);
  });
  const data = {
    workspace,
    scope,
    target,
    bound: 1,
    rows: [{ position: 1, body: rows[7].body }],
    intent: { id: prompt, data: {} },
  };
  expect(mail.receive(host, data).through).toBe(1);
  await Promise.resolve();
  online = false;
  db.close();
  paused.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  mail = open();
  let writes = 0;
  mail.onReady = (route, body, bound) => {
    if (!mail.consume(route, body.id, bound, body.content).skip) writes++;
  };
  mail.tick();
  await vi.waitFor(() => expect(writes).toBe(1));
  online = true;
  expect(mail.receive(host, data).activated).toBe(prompt);
  mail.tick();
  expect(writes).toBe(1);
});

it("silently reads public context without waking the target, including after reconnect", async () => {
  const read = vi.fn<MailReader>(async () => ({ requests: [], summary: "read" }));
  const mail = open(read);
  mail.onReady = vi.fn();
  const data = { ...packet(0, 7, 7), scope: "room:" + randomUUID() };
  mail.receive(host, data);
  await vi.waitFor(() => expect(mail.status()[0].reviewed).toBe(7));
  mail.receive(host, data);
  mail.tick();
  expect(read).toHaveBeenCalledOnce();
  expect(mail.onReady).not.toHaveBeenCalled();
});

it("rejects one target independently and wakes its sender once, without reassigning", async () => {
  const mail = open();
  const notify = vi.fn();
  vi.spyOn(db, "getConversation").mockReturnValue({ id: scope.slice(5), agentId: "A" } as never);
  const other = { ...address, target: randomUUID() };
  mail.append(address, rows[7].body);
  mail.append(other, rows[7].body);
  route.mockImplementation(async (_peer, _action, input) => {
    if (input.target === target) throw new ServiceError(403, "denied");
    return { through: 1, read: 1 };
  });
  await Promise.allSettled([mail.ready(address, prompt), mail.ready(other, prompt)]);
  mail.notifyPending(notify);
  mail.tick();
  mail.notifyPending(notify);
  expect(notify).toHaveBeenCalledOnce();
  expect(notify.mock.calls[0][2]).toContain("permissions");
  expect(route).toHaveBeenCalledTimes(2);
  expect(mail.status().find((s) => s.target === other.target)?.received).toBe(1);
  expect(mail.status().find((s) => s.target === target)?.received).toBe(0);
});

it.each([504,409])("persists a result acknowledgement after %i and replays only the acknowledgement", async code => {
  let mail = open();
  route
    .mockRejectedValueOnce(new ServiceError(code, "ack not confirmed"))
    .mockResolvedValue(true);
  db.transaction(() =>
    mail.commitAck(host, "result_ack", prompt, { id: prompt }),
  );
  await vi.waitFor(() => expect(mail.outbox()[0].state).toBe("unknown"));
  db.close();
  expect(() => new EntraDatabase(path, { execution: true })).toThrow(/legacy/);
  mail = open();
  time = 5000;
  mail.tick();
  await vi.waitFor(() => expect(mail.outbox()[0].state).toBe("delivered"));
  expect(route.mock.calls.map((c) => c[2].kind)).toEqual([
    "result_ack",
    "result_ack",
  ]);
  db.close();
  db = new EntraDatabase(path, { execution: true });
  expect(db.sqlite.prepare("PRAGMA user_version").get()?.user_version).toBe(40);
});

it("does not reopen a confirmed channel write when its background retry loses the response", async () => {
  const mail = open();
  const first = Promise.withResolvers<unknown>();
  const retry = Promise.withResolvers<unknown>();
  const relay = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(retry.promise);
  Object.assign(node, { relay });
  const original = mail.forward(host, prompt, {
    method: "POST",
    resource: "channel",
    admin: false,
  });
  time = 6000;
  mail.tick();
  expect(relay).toHaveBeenCalledTimes(2);
  first.resolve(true);
  await original;
  expect(mail.outbox()[0].state).toBe("delivered");
  retry.reject(new Error("lost"));
  await vi.waitFor(() => expect(mail.outbox()[0].attempts).toBe(1));
  expect(mail.outbox()[0].state).toBe("delivered");
});

it.each(["result_ack","channel_ack","bot_note","bot_reply"] as const)("keeps %s pending across revocation before a late reply and restart",async action=>{
  let mail=open();
  const reply=Promise.withResolvers<boolean>();
  route.mockReturnValueOnce(reply.promise).mockResolvedValue(true);
  const delivery=mail.queue(host,action,prompt,{id:prompt});
  active=false;
  reply.resolve(true);
  expect(await delivery).toBe("pending");
  db.close();
  expect(()=>new EntraDatabase(path,{execution:true})).toThrow(/legacy/);
  mail=open();
  time=5000;
  mail.tick();
  expect(route).toHaveBeenCalledTimes(1);
  expect(mail.outbox()[0].state).toBe("unknown");
  await Promise.resolve(); // settle the revoked tick before starting the next timer interval
  active=true;
  time=10000;
  mail.tick();
  await vi.waitFor(()=>expect(mail.outbox()[0].state).toBe("delivered"));
  expect(route.mock.calls[1]).toEqual(route.mock.calls[0]);
});

it("does not confirm an old channel write across lost authorization", async () => {
  const mail = open();
  const reply = Promise.withResolvers<boolean>();
  const relay = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValue(true);
  Object.assign(node, { relay });
  const input = { method: "POST", resource: "channel", admin: false };
  const delivery = mail.forward(host, prompt, input);
  active = false;
  reply.resolve(true);
  await expect(delivery).rejects.toThrow();
  expect(mail.outbox()[0].state).toBe("unknown");
  time = 6000;
  mail.tick();
  await Promise.resolve();
  expect(mail.outbox()[0].state).toBe("unknown");
  expect(relay).toHaveBeenCalledTimes(1);
  active = true;
  time = 12000;
  mail.tick();
  await vi.waitFor(() => expect(mail.outbox()[0].state).toBe("delivered"));
  expect(relay.mock.calls[1]).toEqual(relay.mock.calls[0]);
});

it("makes explicit revocation terminal even if a transport later returns success",async()=>{
  const mail=open();
  const reply=Promise.withResolvers<boolean>();
  route.mockReturnValueOnce(reply.promise);
  const pending=mail.queue(host,"bot_reply",prompt,{id:prompt});
  Object.assign(node,{revokedConnectorHosts:()=>new Set([host])});
  try {
    active=false;
    reply.resolve(true);
    expect(await pending).toBe("rejected");
    expect(mail.outbox()[0].state).toBe("rejected");
    active=true;
    time=10000;
    mail.tick();
    expect(route).toHaveBeenCalledTimes(1);
  } finally { Reflect.deleteProperty(node,"revokedConnectorHosts"); }
});
