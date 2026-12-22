import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { MessageSchema } from "@entra/contracts";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createFixtureServer } from "./v40-app.js";

it("dispatches a private prompt through the application, publishes once and denies other threads", async () => {
  const storage = candidateStorage();
  const db = storage.sqlite;
  let allowed = true,
    calls = 0;
  const app = createFixtureServer({
    execution: {
      storage,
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
  const storage = candidateStorage();
  const db = storage.sqlite;
  let taskId = "";
  const gate = Promise.withResolvers<void>();
  const app = createFixtureServer({
    execution: {
      storage,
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
  const storage = candidateStorage();
  const db = storage.sqlite;
  const gate = Promise.withResolvers<void>();
  let stopped = false;
  const app = createFixtureServer({
    execution: {
      storage,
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
    expect(
      (
        await post("prompt", {
          runId,
          content: "hold",
          allowFollowUp: true,
          followUpMode: "steer",
        })
      ).statusCode,
    ).toBe(202);
    expect((await post("cancel", { runId: randomUUID() })).json()).toEqual({
      cancelled: false,
    });
    expect(stopped).toBe(false);
    const requestId = randomUUID();
    const queued = {
      runId: requestId,
      content: "withdraw",
      allowFollowUp: true,
      followUpMode: "queue",
    };
    expect((await post("prompt", queued)).statusCode).toBe(202);
    expect(storage.listMessages("main").map((m) => m.content)).toEqual([
      "hold",
    ]);
    for (let retry = 0; retry < 2; retry++)
      expect((await post("withdraw-queued", { requestId })).json()).toEqual({
        withdrawn: true,
      });
    expect(
      (await post("withdraw-queued", { requestId: runId })).statusCode,
    ).toBe(409);
    expect(
      (
        await post("prompt", {
          ...queued,
          runId: randomUUID(),
          followUpMode: "steer",
        })
      ).statusCode,
    ).toBe(409);
    const next = { ...queued, runId: randomUUID(), content: "next" };
    expect((await post("prompt", next)).statusCode).toBe(202);
    expect((await post("cancel", { runId })).json()).toEqual({
      cancelled: true,
    });
    expect(stopped).toBe(true);
    expect((await post("cancel", { runId })).json()).toEqual({
      cancelled: false,
    });

    await expect
      .poll(() =>
        db.prepare("SELECT content FROM messages WHERE role='assistant'").all(),
      )
      .toEqual([{ content: "new" }]);
    expect(storage.listMessages("main").map((m) => m.content)).toEqual([
      "hold",
      "next",
      "new",
    ]);
  } finally {
    gate.resolve();
    await app.close();
    db.close();
  }
});

it("resumes only a verified approval after app restart and deduplicates no-change routine ticks", async () => {
  const storage = candidateStorage();
  const db = storage.sqlite;
  let allowed = false,
    attempts = 0,
    checks = 0,
    original = "";
  const tick = randomUUID();
  const options: import("./v40-app.js").ExecutionHost = {
    storage,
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
  const app = createFixtureServer({ execution: options });
  await app.inject({
    method: "POST",
    url: "/api/conversations/main/prompt",
    headers: { authorization: "Bearer " + app.authToken },
    payload: { content: "wait", runId: randomUUID() },
  });
  await app.close();
  const second = createFixtureServer({ execution: options });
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
  const storage = candidateStorage();
  const db = storage.sqlite;
  const app = createFixtureServer({
    execution: {
      storage,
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

it("journals only committed private messages, streams them once and replays the cursor", async () => {
  const storage = candidateStorage();
  const db = storage.sqlite;
  let allowed = true;
  const app = createFixtureServer({
    execution: {
      storage,
      scope,
      authorize: () => allowed,
      classify: () => "work",
      runner: async (c) => {
        c.acknowledge!("receipt");
        return { type: "answer", body: "complete" };
      },
    },
  });
  const sockets: WebSocket[] = [];
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const runId = randomUUID();
    const post = () =>
      app.inject({
        method: "POST",
        url: "/api/conversations/main/prompt",
        headers: { authorization: "Bearer " + app.authToken },
        payload: { runId, content: "check" },
      });
    db.exec(
      "CREATE TRIGGER fail_log BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT,'offline'); END;",
    );
    expect((await post()).statusCode).toBe(500);
    expect(db.prepare("SELECT id FROM messages").all()).toEqual([]);
    db.exec("DROP TRIGGER fail_log");
    const connect = async (lastSeq: number) => {
      const frames: any[] = [];
      const socket = new WebSocket(
        url.replace("http", "ws") +
          "/ws?compact=1&lastSeq=" +
          lastSeq +
          "&token=" +
          app.authToken,
      );
      sockets.push(socket);
      socket.onmessage = (e) => frames.push(JSON.parse(e.data));
      await expect.poll(() => frames[0]?.type).toBe("journal");
      return frames;
    };
    const live = await connect(0);
    for (let i = 0; i < 2; i++) expect((await post()).statusCode).toBe(202);
    const contents = (frames: any[]) =>
      frames.slice(1).map((f) => f.event.payload.message.content);
    await expect
      .poll(() => contents(live))
      .toEqual(["check", "receipt", "complete"]);
    const replay = await connect(live[1].event.seq);
    await expect.poll(() => contents(replay)).toEqual(["receipt", "complete"]);
    expect(db.prepare("SELECT id FROM task_events").all()).toHaveLength(3);
    allowed = false;
    expect((await post()).statusCode).toBe(403);
  } finally {
    for (const s of sockets) s.close();
    await app.close();
    db.close();
  }
});

it("dispatches the scheduled slot from the application poller without creating a legacy task", async () => {
  const storage = candidateStorage();
  const db = storage.sqlite;
  const slot = "2026-01-01T00:00:00.000Z";
  db.prepare("UPDATE routines SET next_run_at=?").run(slot);
  let attempts = 0;
  db.function("observe_slot", () => ++attempts);
  db.exec(
    "CREATE TRIGGER offline BEFORE UPDATE ON routines BEGIN SELECT observe_slot(); SELECT RAISE(ABORT,'rollback'); END",
  );
  const calls: string[] = [];
  const app = createFixtureServer({
    routinePollIntervalMs: 10,
    execution: {
      storage,
      scope,
      authorize: () => true,
      classify: () => "question",
      runner: async (c) => {
        calls.push(c.inputs[0].source);
        return { type: "silent" };
      },
    },
  });
  try {
    await app.ready();
    await expect.poll(() => attempts).toBeGreaterThan(0);
    expect(storage.getRoutine("rule")?.nextRunAt).toBe(slot);
    expect(db.prepare("SELECT * FROM turns").all()).toEqual([]);
    expect(calls).toEqual([]);
    db.exec("DROP TRIGGER offline");
    await expect.poll(() => calls).toEqual(["automation"]);
    expect(storage.getRoutine("rule")?.nextRunAt).not.toBe(slot);
    for (const table of [
      "tasks",
      "task_runs",
      "business_tasks",
      "messages",
      "task_events",
    ])
      expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
  } finally {
    await app.close();
    db.close();
  }
});

it("starts independent workspaces and accepts another chat before either result", async () => {
  const storage = candidateStorage();
  const gate = Promise.withResolvers<void>();
  let children = 0;
  let answered = false;
  const app = createFixtureServer({
    execution: {
      storage,
      scope,
      authorize: () => true,
      classify: () => "question",
      workspaces: ["side", "other"].map((conversationId) => ({
        ...scope,
        conversationId,
      })),
      runner: async (c) => {
        if (c.wake_parent) {
          children++;
          await gate.promise;
          return { type: "answer", body: "private" };
        }
        if (c.results.length) {
          c.updateTask({
            action: "complete",
            results: c.results.map(({ taskId, revision, messageId }) => ({
              taskId,
              revision,
              messageId,
            })),
            body: "verified",
          });
          return { type: "silent" };
        }
        if (c.inputs[0].body === "new") {
          answered = true;
          return { type: "answer", body: "immediate" };
        }
        for (const threadId of ["side", "other"])
          c.startTask({
            key: threadId,
            threadId,
            title: "inspect",
            description: "verify",
          });
        return { type: "silent" };
      },
    },
  });
  const headers = { authorization: "Bearer " + app.authToken };
  const send = (content: string) =>
    app.inject({
      method: "POST",
      url: "/api/conversations/main/prompt",
      headers,
      payload: { content, runId: randomUUID() },
    });
  try {
    await send("start");
    await expect.poll(() => children).toBe(2);
    await send("new");
    await expect.poll(() => answered).toBe(true);
    expect(storage.listMessages("main").map((m) => m.content)).toEqual([
      "start",
      "new",
      "immediate",
    ]);
    gate.resolve();
    await expect
      .poll(
        () =>
          storage.sqlite
            .prepare(
              "SELECT count(*) n FROM business_tasks WHERE status='COMPLETED'",
            )
            .get()?.n,
      )
      .toBe(2);
    expect(storage.listMessages("main").map((m) => m.content)).toEqual([
      "start",
      "new",
      "immediate",
      "verified",
    ]);
  } finally {
    gate.resolve();
    await app.close();
    storage.close();
  }
});

it("pauses unknown side effects across restart and retries only a proven dead expired attempt", async () => {
  const storage = candidateStorage();
  const db = storage.sqlite;
  let calls = 0;
  const base = {
    storage,
    scope,
    authorize: () => true,
    classify: () => "question" as const,
    runner: async () => {
      if (++calls === 1) throw Error("worker lost");
      return { type: "answer" as const, body: "safe retry" };
    },
  };
  const first = createFixtureServer({ execution: base });
  await first.inject({
    method: "POST",
    url: "/api/conversations/main/prompt",
    headers: { authorization: "Bearer " + first.authToken },
    payload: { runId: randomUUID(), content: "work" },
  });
  await first.close();
  const old = db.prepare("SELECT id FROM runs").get()!.id;
  db.exec("UPDATE turns SET lease_expires_at='2001-01-01T00:00:00.000Z'");
  try {
    for (const health of ["unknown", "alive", "dead"] as const) {
      const app = createFixtureServer({
        execution: {
          ...base,
          reconcile: (id: string) => ({ health, safeToRetry: id === old }),
        },
      });
      try {
        await app.ready();
        if (health === "dead") {
          await expect.poll(() => calls).toBe(2);
          expect(storage.listMessages("main").map((m) => m.content)).toEqual([
            "work",
            "safe retry",
          ]);
        } else {
          const history = (
            await app.inject({
              url: "/api/conversations/main/messages",
              headers: { authorization: "Bearer " + app.authToken },
            })
          ).json();
          expect(history.executionPaused).toBe(true);
          expect(calls).toBe(1);
        }
      } finally {
        await app.close();
      }
    }
  } finally {
    storage.close();
  }
});

it("rejects a wrong schema or disabled FK enforcement before creating the event journal", () => {
  for (const pragma of ["user_version=39", "foreign_keys=OFF"]) {
    const storage = candidateStorage();
    storage.sqlite.exec("PRAGMA " + pragma);
    try {
      expect(() =>
        createFixtureServer({
          execution: {
            storage,
            scope,
            authorize: () => true,
            classify: () => "silent",
            runner: async () => ({ type: "silent" }),
          },
        }),
      ).toThrow(/isolated/);
      expect(
        storage.sqlite
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE name='event_journal_generation'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      storage.close();
    }
  }
});
