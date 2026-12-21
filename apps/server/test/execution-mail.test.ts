import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  candidate,
  input,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { ExecutionRuntime } from "../src/execution-runtime.js";
import { ExecutionMail, type Packet } from "../src/execution-mail.js";

const peer = { ...scope, conversationId: "other", scopeId: "peer-A" };
const side = { ...scope, conversationId: "side" };
const caps = {
  version: 2,
  turns: true,
  completeResults: true,
  messageUnits: 8000,
};
function pair() {
  const a = candidate(),
    b = candidate();
  let permitted = true,
    lost = true,
    groups = 0;
  const make = (name: string, db: typeof a) =>
    new ExecutionMail(db, {
      identity: () => name,
      capabilities: () => caps,
      allow: (_s, _direction, _from, _target, files) =>
        permitted && !files.length,
      incoming: () => peer,
      transport: async (packet: Packet) => {
        if (packet.target.type === "channel") {
          groups++;
          return "accepted";
        }
        const status = (name === "A" ? B : A).receive(name, packet);
        if (name === "A" && lost) {
          lost = false;
          throw Error("lost ack");
        }
        return status;
      },
    });
  const A = make("A", a),
    B = make("B", b);
  const host = (mail: ExecutionMail) =>
    new ExecutionRuntime(
      mail === A ? a : b,
      () => true,
      () => side,
      mail,
    );
  return {
    a,
    b,
    A,
    B,
    host,
    groups: () => groups,
    allow: (value: boolean) => {
      permitted = value;
    },
  };
}
it("routes 5622 units once across lost ACK, private workspace review and explicit accepted reply", async () => {
  const { a, b, A, B, host, allow } = pair();
  const x = host(A),
    y = host(B);
  x.queue.enqueue(input);
  const requestId = randomUUID(),
    target = { type: "agent", id: "B" },
    message = "中".repeat(5620) + "😀";
  await x.runNext(scope, "p", async (c) => {
    const send = c.send_to_agent!;
    const arg = { requestId, target, priority: true, message };
    await expect(send({ ...arg, response: "result" })).rejects.toThrow();
    await expect(
      send({ ...arg, message: "x".repeat(8001) }),
    ).rejects.toMatchObject({ actual: 8001, limit: 8000 });
    await expect(
      send({ ...arg, artifactIds: [randomUUID()] }),
    ).rejects.toThrow();
    expect(a.prepare("SELECT * FROM peer_out").all()).toHaveLength(0);
    expect(await send(arg)).toMatchObject({ status: "unknown", requestId });
    return { type: "silent" };
  });
  allow(false);
  await expect(A.retry(requestId)).rejects.toThrow();
  await expect(
    y.runNext(peer, "p", async () => ({ type: "silent" })),
  ).rejects.toThrow();
  allow(true);
  expect(await A.retry(requestId)).toMatchObject({ status: "accepted" });
  expect(b.prepare("SELECT * FROM turns").all()).toHaveLength(1);
  expect(a.prepare("SELECT * FROM business_tasks").all()).toHaveLength(0);
  let id = "";
  await y.runNext(peer, "p", async (c) => {
    expect(c.peerMessages[0].message).toEqual(message);
    id = c.startTask({
      key: "inspect",
      title: "inspect",
      description: "private",
      threadId: "side",
    });
    return { type: "silent" };
  });
  await y.runNext(side, "p", async (c) => {
    expect(c.send_to_agent).toBeUndefined();
    return { type: "answer", body: "internal only" };
  });
  allow(false);
  await expect(
    host(B).runNext(peer, "p", async () => ({ type: "silent" })),
  ).rejects.toThrow();
  allow(true);
  await host(B).runNext(peer, "p", async (c) => {
    expect(c.results[0].body).toEqual("internal only");
    expect(c.results[0].origin).toEqual({ requestId, from: "A" });
    const done = {
      action: "complete",
      results: [{ taskId: id, revision: 1, messageId: c.results[0].messageId }],
      body: "verified",
    };
    expect(() => c.updateTask(done)).toThrow();
    const reply = {
      target: { type: "agent", id: "A" },
      replyTo: requestId,
      message: "verified",
      priority: true,
    };
    await expect(
      c.send_to_agent!({ ...reply, target: { type: "agent", id: "C" } }),
    ).rejects.toThrow();
    const receipt = await c.send_to_agent!(reply);
    expect(receipt.status).toBe("accepted");
    c.updateTask({ ...done, receipt: receipt.requestId });
    return { type: "silent" };
  });
  expect(b.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
    "COMPLETED",
  );
  expect(
    b.prepare("SELECT * FROM messages WHERE conversation_id='main'").all(),
  ).toHaveLength(0);
  await x.runNext(scope, "p", async (c) => {
    expect(c.peerMessages[0]).toMatchObject({
      message: "verified",
      replyTo: requestId,
    });
    return { type: "silent" };
  });
  expect(a.prepare("SELECT * FROM peer_in").all()).toHaveLength(1);
  a.close();
  b.close();
});
it("keeps quiet mail for the next authorized turn and passes named groups immediately", async () => {
  const { a, b, A, B, host, groups } = pair();
  const x = host(A),
    y = host(B);
  x.queue.enqueue(input);
  await x.runNext(scope, "p", async (c) => {
    for (const type of ["agent", "channel"])
      await c.send_to_agent!({
        target: { type, id: "B" },
        message: "note",
        priority: false,
      });
    return { type: "silent" };
  });
  expect(groups()).toBe(1);
  expect(b.prepare("SELECT * FROM turns").all()).toHaveLength(0);
  y.queue.enqueue({ ...input, ...peer });
  await y.runNext(peer, "p", async (c) => {
    expect(c.peerMessages[0].message).toBe("note");
    return { type: "silent" };
  });
  a.close();
  b.close();
});

it("rejects forged and conflicting replays and binds simultaneous requests separately", async () => {
  const { a, b, B, host } = pair();
  const target = { type: "agent" as const, id: "B" };
  const first = {
    target,
    from: "A",
    requestId: randomUUID(),
    message: "one",
    priority: true,
  };
  const next = { ...first, requestId: randomUUID(), message: "two" };
  expect(() => B.receive("C", first)).toThrow();
  expect(B.receive("A", first)).toBe("accepted");
  expect(() => B.receive("A", { ...first, message: "overwrite" })).toThrow();
  expect(B.receive("A", next)).toBe("accepted");
  const y = host(B);
  for (const m of [first, next])
    await y.runNext(peer, "p", async (c) => {
      expect(c.peerMessages).toHaveLength(1);
      expect(c.peerMessages[0]).toMatchObject(m);
      return { type: "silent" };
    });
  a.close();
  b.close();
});

it("retains delivery evidence but withholds an in-flight receipt after revocation", async () => {
  const { a, b, A, host, allow } = pair();
  try {
    const x = host(A);
    x.queue.enqueue(input);
    const requestId = randomUUID();
    await x.runNext(scope, "p", async (c) => {
      await c.send_to_agent!({
        requestId,
        target: { type: "agent", id: "B" },
        message: "probe",
        priority: true,
      });
      return { type: "silent" };
    });
    const receipt = A.retry(requestId);
    allow(false);
    await expect(receipt).rejects.toThrow(/Unauthorized/);
    expect(a.prepare("SELECT status FROM peer_out").get()?.status).toBe(
      "accepted",
    );
    allow(true);
    expect(await A.retry(requestId)).toMatchObject({ status: "accepted" });
    expect(b.prepare("SELECT * FROM turns").all()).toHaveLength(1);
  } finally {
    a.close();
    b.close();
  }
});
