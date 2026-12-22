import { dropFirstReceipt } from "./drop-first-receipt.js";
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createFixtureServer } from "./v40-app.js";
import type { Packet } from "../src/execution-mail.js";

it("routes authenticated paired requests through two application schedulers without leaking internal output", async () => {
  const urls: string[] = [],
    secrets = [randomUUID(), randomUUID()];
  const stores = [candidateStorage(), candidateStorage()];
  const dbs = stores.map((s) => s.sqlite);
  const names = ["A", "B"];
  let connected = true,
    workspace = "pair",
    self = "host1";
  const statuses: string[] = [];
  const requestId = randomUUID();
  let reply = "",
    executions = 0,
    reviewed = false;
  const apps = dbs.map((db, i) =>
    createFixtureServer({
      execution: {
        storage: stores[i],
        scope,
        authorize: () => true,
        classify: () => "question",
        workspaces: [{ ...scope, conversationId: "side" }],
        peer: {
          scope: { ...scope, conversationId: "other", scopeId: "pair" },
          localHost: "host" + i,
          remoteHost: "host" + (1 - i),
          workspace: "pair",
          hosts: {
            connectorDirectory: () => ({
              workspace,
              self: i === 1 ? self : "host0",
              peers: connected
                ? [{ id: "host" + (1 - i), name: "fixture", online: true }]
                : [],
            }),
          },
          remote: names[1 - i],
          secret: secrets[i],
          identity: names[i],
          capabilities: () => ({
            version: 2,
            turns: true,
            completeResults: true,
            messageUnits: 8000,
          }),
          allow: () => true,
          transport: async (packet: Packet) => {
            const deliver = () =>
              fetch(urls[1 - i] + "/api/execution/mail", {
                method: "POST",
                headers: {
                  authorization: "Bearer " + secrets[1 - i],
                  "content-type": "application/json",
                },
                body: JSON.stringify(packet),
              });
            const result = await deliver();
            expect(result.status).toBe(200);
            if (i === 0) expect((await deliver()).status).toBe(200);
            return (await result.json()).status;
          },
        },
        runner: async (c) => {
          if (i === 0) {
            if (c.peerMessages.length) reply = c.peerMessages[0].message;
            else {
              const send = () =>
                c.send_to_agent!({
                  requestId,
                  target: { type: "agent", id: "B" },
                  message: "中".repeat(5620) + "😀",
                  priority: true,
                });
              statuses.push((await send()).status);
              if (statuses[0] === "unknown")
                statuses.push((await send()).status);
            }
          } else if (c.wake_parent) {
            executions++;
            return { type: "answer", body: "internal only" };
          } else if (c.results.length) {
            const r = c.results[0];
            const receipt = await c.send_to_agent!({
              target: { type: "agent", id: "A" },
              replyTo: r.origin!.requestId,
              message: "verified",
              priority: true,
            });
            c.updateTask({
              action: "complete",
              results: [
                {
                  taskId: r.taskId,
                  revision: r.revision,
                  messageId: r.messageId,
                },
              ],
              body: "verified",
              receipt: receipt.requestId,
            });
            reviewed = true;
          } else
            c.startTask({
              threadId: "side",
              key: "check",
              title: "check",
              description: "verify",
            });
          return { type: "silent" };
        },
      },
    }),
  );
  const dropped = dropFirstReceipt(apps[1], dbs[1], requestId);
  try {
    for (const app of apps)
      urls.push(await app.listen({ host: "127.0.0.1", port: 0 }));
    const headers = { authorization: "Bearer " + apps[0].authToken };
    const revoked = () =>
      apps[1].inject({
        method: "POST",
        url: "/api/execution/mail",
        headers: { authorization: "Bearer " + secrets[1] },
        payload: {
          from: "A",
          target: { type: "agent", id: "B" },
          requestId: randomUUID(),
          message: "test",
          priority: true,
        },
      });
    connected = false;
    expect((await revoked()).statusCode).toBe(403);
    connected = true;
    workspace = "replacement";
    expect((await revoked()).statusCode).toBe(403);
    workspace = "pair";
    self = "replacement";
    expect((await revoked()).statusCode).toBe(403);
    self = "host1";
    const long = await apps[1].inject({
      method: "POST",
      url: "/api/execution/mail",
      headers: { authorization: "Bearer " + secrets[1] },
      payload: {
        from: "A",
        target: { type: "agent", id: "B" },
        requestId: randomUUID(),
        message: "x".repeat(8001),
        priority: true,
      },
    });
    expect(long.statusCode).toBe(400);
    expect(long.json()).toMatchObject({
      code: "INPUT_TOO_LONG",
      limit: 8000,
      actual: 8001,
      field: "message",
      accepted: false,
    });
    expect(dbs[1].prepare("SELECT * FROM peer_in").all()).toHaveLength(0);
    expect(
      (
        await apps[0].inject({
          method: "POST",
          url: "/api/conversations/main/prompt",
          headers,
          payload: { content: "check", runId: randomUUID() },
        })
      ).statusCode,
    ).toBe(202);
    await expect
      .poll(() => [reviewed, reply, executions])
      .toEqual([true, "verified", 1]);
    expect(dropped()).toBe(true);
    expect(statuses).toEqual(["unknown", "accepted"]);
    expect(dbs[1].prepare("SELECT id FROM peer_in").all()).toEqual([
      { id: requestId },
    ]);
    expect(
      dbs[1]
        .prepare("SELECT * FROM messages WHERE conversation_id='main'")
        .all(),
    ).toHaveLength(0);
    expect(dbs[0].prepare("SELECT * FROM business_tasks").all()).toHaveLength(
      0,
    );
    expect(
      (
        await apps[0].inject({
          method: "POST",
          url: "/api/execution/mail",
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await Promise.all(apps.map((app) => app.close()));
    dbs.forEach((db) => db.close());
  }
});
