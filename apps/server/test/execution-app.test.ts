import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { MessageSchema } from "@entra/contracts";
import {
  candidate,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createEntraServer } from "../src/app.js";

it("dispatches a private prompt through the application, publishes once and denies other threads", async () => {
  const db = candidate();
  let allowed = true,
    calls = 0;
  const app = createEntraServer({
    execution: {
      db,
      scope,
      authorize: () => allowed,
      classify: () => "work",
      runner: async (ctx) => {
        calls++;
        expect(ctx.inputs[0].body).toBe("check");
        expect(ctx.beforeBusiness).toThrow(/Paused/);
        expect(ctx.acknowledge!("checking")).toBe("accepted");
        ctx.beforeBusiness!();
        return { type: "answer", body: "done" };
      },
    },
  });
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const path = url + "/api/conversations/main/";
    const headers = {
      authorization: "Bearer " + app.authToken,
      "content-type": "application/json",
    };
    const runId = randomUUID();
    const send = (content = "check") =>
      fetch(path + "prompt", {
        method: "POST",
        headers,
        body: JSON.stringify({ content, runId, allowFollowUp: true }),
      });
    expect((await fetch(path + "messages")).status).toBe(401);
    const responses = await Promise.all([send(), send()]);
    expect(responses.map((r) => r.status)).toEqual([202, 202]);
    expect(
      (await fetch(path.replace("/main/", "/side/") + "messages", { headers }))
        .status,
    ).toBe(403);
    const [first, replay] = await Promise.all(responses.map((r) => r.json()));
    expect(first).toEqual(replay);
    expect(first.requestId).toBe(runId);
    expect((await send("different")).status).toBe(409);
    await expect.poll(() => calls).toBe(1);
    const history = await (
      await fetch(path + "messages?replyParts=1", { headers })
    ).json();
    expect(
      MessageSchema.array()
        .parse(history.messages)
        .map((m) => m.content),
    ).toEqual(["check", "checking", "done"]);
    for (const table of ["tasks", "business_tasks", "task_runs"])
      expect(db.prepare("select * from " + table).all()).toHaveLength(0);
    expect(db.prepare("select state from turns").all()).toEqual([
      { state: "COMPLETED" },
    ]);
    allowed = false;
    expect((await send()).status).toBe(403);
    expect((await fetch(path + "messages", { headers })).status).toBe(403);
  } finally {
    await app.close();
    db.close();
  }
});

it("drains only bound workspaces, keeping their result private until parent delivery", async () => {
  const db = candidate();
  let taskId = "";
  const gate = Promise.withResolvers<void>();
  const app = createEntraServer({
    execution: {
      db,
      scope,
      authorize: () => true,
      classify: () => "work",
      workspaces: [{ ...scope, conversationId: "side" }],
      runner: async (ctx) => {
        if (ctx.wake_parent) {
          await gate.promise;
          return { type: "answer", body: "private evidence" };
        }
        if (ctx.results.length) {
          const r = ctx.results[0];
          expect(r.body).toBe("private evidence");
          ctx.updateTask({
            action: "complete",
            results: [{ taskId, revision: 1, messageId: r.messageId }],
            body: "verified",
          });
          return { type: "silent" };
        }
        ctx.acknowledge!("starting");
        const task = {
          key: "one",
          title: "verify",
          description: "verify privately",
        };
        expect(() => ctx.startTask({ ...task, threadId: "other" })).toThrow();
        taskId = ctx.startTask({ ...task, threadId: "side" });
        return { type: "silent" };
      },
    },
  });
  try {
    const headers = { authorization: "Bearer " + app.authToken };
    const path = "/api/conversations/main/";
    const result = await app.inject({
      method: "POST",
      url: path + "prompt",
      headers,
      payload: { runId: randomUUID(), content: "verify" },
    });
    expect(result.statusCode).toBe(202);
    await expect
      .poll(
        () =>
          db.prepare("select count(*) n from runs where state='RUNNING'").get()
            ?.n,
      )
      .toBe(1);
    const during = (
      await app.inject({ url: path + "messages", headers })
    ).json();
    gate.resolve();
    expect(during.executionPending).toBe(true);
    await expect
      .poll(() => db.prepare("select status from business_tasks").get()?.status)
      .toBe("COMPLETED");
    const history = (
      await app.inject({ url: path + "messages", headers })
    ).json();
    expect(history.messages.map((m: { content: string }) => m.content)).toEqual(
      ["verify", "starting", "verified"],
    );
  } finally {
    gate.resolve();
    await app.close();
    db.close();
  }
});

it("stops only the matching chat attempt and ignores late output without blocking the next prompt", async () => {
  const db = candidate();
  const gate = Promise.withResolvers<void>();
  let stopped = false;
  const app = createEntraServer({
    execution: {
      db,
      scope,
      authorize: () => true,
      classify: () => "question",
      runner: async (ctx) => {
        if (ctx.inputs[0].body === "hold") {
          ctx.signal.addEventListener("abort", () => {
            stopped = true;
            gate.resolve();
          });
          await gate.promise;
          return { type: "answer", body: "stale" };
        }
        return { type: "answer", body: "new" };
      },
    },
  });
  try {
    const headers = { authorization: "Bearer " + app.authToken };
    const post = (action: string, payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/conversations/main/" + action,
        headers,
        payload,
      });
    const runId = randomUUID();
    await post("prompt", { runId, content: "hold" });
    expect((await post("cancel", { runId: randomUUID() })).json()).toEqual({
      cancelled: false,
    });
    expect(stopped).toBe(false);
    expect((await post("cancel", { runId })).json()).toEqual({
      cancelled: true,
    });
    expect(stopped).toBe(true);
    expect((await post("cancel", { runId })).json()).toEqual({
      cancelled: false,
    });
    await post("prompt", { runId: randomUUID(), content: "next" });
    await expect
      .poll(() =>
        db.prepare("SELECT content FROM messages WHERE role='assistant'").all(),
      )
      .toEqual([{ content: "new" }]);
  } finally {
    gate.resolve();
    await app.close();
    db.close();
  }
});

it("resumes only a verified approval after app restart and deduplicates no-change routine ticks", async () => {
  const db = candidate();
  let allowed = false,
    attempts = 0,
    checks = 0,
    original = "";
  const tick = randomUUID();
  const options: import("../src/execution-app.js").ExecutionHost = {
    db,
    scope,
    authorize: () => true,
    classify: () => "question",
    due: (id, event) => id === "rule" && event === tick,
    approved: (run) => allowed && run === original,
    runner: async (c) => {
      if (c.inputs[0].source === "automation") {
        checks++;
        return { type: "silent" };
      }
      if (++attempts === 1) {
        original = c.runId;
        return { type: "requestApproval" };
      }
      expect(c.runId).toBe(original);
      return { type: "answer", body: "resumed" };
    },
  };
  const app = createEntraServer({ execution: options });
  await app.inject({
    method: "POST",
    url: "/api/conversations/main/prompt",
    headers: { authorization: "Bearer " + app.authToken },
    payload: { content: "wait", runId: randomUUID() },
  });
  await app.close();
  const second = createEntraServer({ execution: options });
  try {
    const headers = { authorization: "Bearer " + second.authToken };
    const post = (action: string, payload: object) =>
      second.inject({
        method: "POST",
        url: "/api/conversations/main/" + action,
        headers,
        payload,
      });
    expect((await post("resume", { runId: original })).statusCode).toBe(403);
    allowed = true;
    expect((await post("resume", { runId: original })).statusCode).toBe(202);
    expect((await post("resume", { runId: original })).statusCode).toBe(409);
    expect(
      (await post("routine", { ruleId: "rule", eventId: randomUUID() }))
        .statusCode,
    ).toBe(403);
    const event = { ruleId: "rule", eventId: tick };
    for (let i = 0; i < 2; i++)
      expect((await post("routine", event)).statusCode).toBe(202);
    await expect.poll(() => checks).toBe(1);
    expect(attempts).toBe(2);
    expect(
      db.prepare("SELECT content FROM messages ORDER BY seq").all(),
    ).toEqual([{ content: "wait" }, { content: "resumed" }]);
    expect(db.prepare("SELECT * FROM business_tasks").all()).toHaveLength(0);
  } finally {
    await second.close();
    db.close();
  }
});

it("rejects over-limit JSON before dedupe, then accepts a corrected UTF-16 prompt with the same request ID", async () => {
  const db = candidate();
  const app = createEntraServer({
    execution: {
      db,
      scope,
      authorize: () => true,
      classify: () => "question",
      runner: async () => ({ type: "answer", body: "ok" }),
    },
  });
  try {
    const runId = randomUUID();
    const submit = (content: string) =>
      app.inject({
        url: "/api/conversations/main/prompt",
        method: "POST",
        headers: { authorization: "Bearer " + app.authToken },
        payload: { runId, content },
      });
    const body = "😀".repeat(524288);
    const rejected = await submit(body + "x");
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({
      code: "INPUT_TOO_LONG",
      field: "content",
      actual: 1048577,
      limit: 1048576,
      accepted: false,
    });
    expect(db.prepare("SELECT id FROM turns").all()).toHaveLength(0);
    expect((await submit(body)).statusCode).toBe(202);
    expect(
      db.prepare("SELECT content FROM messages WHERE role='user'").get()
        ?.content === body,
    ).toBe(true);
  } finally {
    await app.close();
    db.close();
  }
});
