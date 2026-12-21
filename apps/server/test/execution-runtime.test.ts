import { expect, it } from "vitest";
import {
  candidate,
  input,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { ExecutionRuntime } from "../src/execution-runtime.js";

const side = { ...scope, conversationId: "side" };
it("persists one local delivery for the reviewed revision and refuses replay after revocation", async () => {
  const db = candidate();
  let authorized = true;
  const host = new ExecutionRuntime(
    db,
    () => authorized,
    () => side,
  );
  host.queue.enqueue({ ...input, source: "resume" });
  let id = "";
  await host.runNext(scope, "p", async (ctx) => {
    id = ctx.startTask({
      threadId: "side",
      key: "start",
      title: "check",
      description: "check current version",
    });
    expect(ctx.status(id).status).toBe("IN_PROGRESS");
    return { type: "silent" };
  });
  await host.runNext(side, "p", async (ctx) => {
    expect(ctx.inputs[0].body).toBe("check current version");
    expect(() => ctx.status(id)).toThrow();
    return { type: "answer", body: "full\nanswer\n" };
  });
  expect(db.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
    "IN_PROGRESS",
  );
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results[0].body).toBe("full\nanswer\n");
    const args = {
      action: "complete",
      results: [
        { taskId: id, revision: 1, messageId: ctx.results[0].messageId },
      ],
      body: "done",
    };
    db.exec(
      "CREATE TRIGGER inject BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'offline'); END",
    );
    expect(() => ctx.updateTask(args)).toThrow(/offline/);
    expect(ctx.status(id).status).toBe("IN_PROGRESS");
    db.exec("DROP TRIGGER inject");
    const receipt = ctx.updateTask(args);
    expect(ctx.updateTask(args)).toEqual(receipt);
    expect(ctx.status(id).status).toBe("COMPLETED");
    authorized = false;
    expect(() => ctx.updateTask(args)).toThrow();
    authorized = true;
    return { type: "silent" };
  });
  expect(
    db
      .prepare("SELECT content FROM messages WHERE conversation_id='main'")
      .all(),
  ).toEqual([{ content: "done" }]);
  expect(db.prepare("SELECT * FROM runs").all()).toHaveLength(3);
  expect(db.prepare("SELECT * FROM tasks").all()).toEqual([]);
  db.close();
});
it("prioritizes user input, keeps a concurrent result for the next batch and does not replay a completed wake", async () => {
  const db = candidate();
  const host = new ExecutionRuntime(
    db,
    () => true,
    (_, threadId) => ({ ...scope, conversationId: threadId }),
  );
  host.queue.enqueue(input);
  await host.runNext(scope, "p", async (ctx) => {
    for (const key of ["side", "other"])
      ctx.startTask({ threadId: key, key, title: key, description: "verify" });
    return { type: "silent" };
  });
  await host.runNext(side, "p", async () => ({ type: "answer", body: "one" }));
  host.queue.enqueue({ ...input, eventId: "user2" });
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.inputs[0].eventId).toBe("user2");
    expect(ctx.results).toEqual([]);
    return { type: "answer", body: "received" };
  });
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results.map((r) => r.body)).toEqual(["one"]);
    await host.runNext(
      { ...scope, conversationId: "other" },
      "p",
      async () => ({ type: "answer", body: "two" }),
    );
    expect(ctx.results.map((r) => r.body)).toEqual(["one"]);
    return { type: "silent" };
  });
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results.map((r) => r.body)).toContain("two");
    return { type: "silent" };
  });
  expect(
    await host.runNext(scope, "p", async () => {
      throw Error("loop");
    }),
  ).toBeUndefined();
  db.close();
});

it("resumes a persisted approval on its original run once and streams simulated output without a task", async () => {
  const { SimulatedProviderDriver } = await import("@entra/providers");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "test-provider-"));
  const driver = new SimulatedProviderDriver({
    id: "p",
    isolatedHomeDir: home,
    tokenDelayMs: 1,
  });
  const db = candidate();
  try {
    const host = new ExecutionRuntime(
      db,
      () => true,
      () => side,
    );
    host.queue.enqueue(input);
    let runId = "";
    await host.runNext(scope, "p", async (ctx) => {
      runId = ctx.runId;
      return { type: "requestApproval" };
    });
    const next = new ExecutionRuntime(
      db,
      () => true,
      () => side,
    );
    const resume = () =>
      next.resumeApproved(scope, runId, async (ctx) => {
        expect(ctx.runId).toBe(runId);
        const session = await driver.createSession({
          agentId: scope.agentId,
          workspacePath: home,
        });
        const done = Promise.withResolvers<string>();
        let body = "";
        await driver.subscribe(session.id, (event) => {
          if (event.type === "message_delta") body += event.delta;
          if (event.type === "run_finished") done.resolve(body);
          if (event.type === "run_failed")
            done.reject(Error("simulator failed"));
        });
        await driver.prompt(session.id, {
          runId: ctx.runId,
          text: String(ctx.inputs[0].body),
        });
        return { type: "answer", body: await done.promise };
      });
    await resume();
    await expect(resume()).rejects.toThrow();
    expect(db.prepare("SELECT content FROM messages").get()?.content).toContain(
      "simulated review is complete",
    );
    expect(db.prepare("SELECT * FROM runs").all()).toHaveLength(1);
    expect(db.prepare("SELECT * FROM business_tasks").all()).toEqual([]);
  } finally {
    await driver.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("keeps failed evidence for review, blocks a success claim and reuses the workspace for a new revision", async () => {
  const db = candidate();
  const host = new ExecutionRuntime(
    db,
    () => true,
    () => side,
  );
  host.queue.enqueue(input);
  let id = "";
  await host.runNext(scope, "p", async (ctx) => {
    id = ctx.startTask({
      threadId: "side",
      key: "k",
      title: "build",
      description: "verify",
    });
    return { type: "silent" };
  });
  await host.runNext(side, "p", async () => ({
    type: "failed",
    body: "dependency missing",
  }));
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results[0]).toMatchObject({
      state: "FAILED",
      body: "dependency missing",
    });
    const result = {
      taskId: id,
      revision: 1,
      messageId: ctx.results[0].messageId,
    };
    expect(() =>
      ctx.updateTask({ action: "complete", results: [result], body: "ok" }),
    ).toThrow();
    expect(
      ctx.updateTask({
        action: "revise",
        taskId: id,
        revision: 1,
        message: "retry after install",
      }),
    ).toBe(2);
    return { type: "silent" };
  });
  await host.runNext(side, "p", async (ctx) => {
    expect(ctx.inputs[0].body).toBe("retry after install");
    return { type: "answer", body: "done" };
  });
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results.map((r) => r.revision)).toEqual([2]);
    return { type: "silent" };
  });
  db.close();
});

it("returns exhausted workspace attempts to review instead of stranding an open task", async () => {
  const db = candidate();
  const host = new ExecutionRuntime(
    db,
    () => true,
    () => side,
  );
  host.queue.enqueue(input);
  await host.runNext(scope, "p", async (ctx) => {
    ctx.startTask({
      threadId: "side",
      key: "k",
      title: "check",
      description: "test",
    });
    return { type: "silent" };
  });
  for (let i = 0; i < 3; i++)
    await host.runNext(side, "p", async () => ({ type: "retry" }));
  const review = await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.results).toMatchObject([{ state: "FAILED" }]);
    return { type: "silent" };
  });
  expect(review).toBeTruthy();
  expect(db.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
    "FOR_REVIEW",
  );
  db.close();
});

it.each(["resume", "cancel"])(
  "commits one terminal wake_parent and fences late output: %s",
  async (action) => {
    const db = candidate();
    let allow = true;
    const runtime = () =>
      new ExecutionRuntime(
        db,
        (s) => s.conversationId !== "main" || allow,
        () => side,
      );
    const host = runtime();
    host.queue.enqueue(input);
    let taskId = "";
    await host.runNext(scope, "p", async (c) => {
      expect(c.wake_parent).toBeUndefined();
      taskId = c.startTask({
        threadId: "side",
        key: "k",
        title: "check",
        description: "work",
      });
      return { type: "silent" };
    });
    let replay!: () => void;
    await host.runNext(side, "p", async (c) => {
      expect(c.wake_parent).toBeTypeOf("function");
      const wake = c.wake_parent!;
      const args = { reason: "blocked", message: "Need credentials" };
      expect(() => wake({ ...args, target: "other" })).toThrow();
      expect(() => wake({ ...args, message: "x".repeat(2001) })).toThrow();
      allow = false;
      expect(() => wake(args)).toThrow();
      allow = true;
      expect(c.signal.aborted).toBe(false);
      const receipt = wake(args);
      replay = () => {
        expect(c.signal.aborted).toBe(true);
        expect(wake(args)).toEqual(receipt);
        expect(() => wake({ ...args, message: "different" })).toThrow();
      };
      return { type: "answer", body: "late" };
    });
    replay();
    expect(
      db.prepare("SELECT end_reason FROM runs ORDER BY rowid DESC").get()
        ?.end_reason,
    ).toBe("handed_off");
    expect(db.prepare("SELECT * FROM messages").all()).toHaveLength(0);
    const restarted = runtime();
    await restarted.runNext(scope, "p", async (c) => {
      expect(c.inputs[0].body).toContain("Need credentials");
      expect(c.status(taskId).status).toBe("WAITING_EXTERNAL");
      const args = {
        action: "resume",
        taskId,
        revision: 1,
        runId: JSON.parse(String(c.inputs[0].body)).runId,
        message: "ready",
      };
      c.updateTask(
        action === "resume" ? args : { action: "cancel", taskId, revision: 1 },
      );
      expect(() => c.updateTask(args)).toThrow();
      return { type: "silent" };
    });
    if (action === "resume")
      await expect(
        restarted.runNext(side, "wrong", async () => ({ type: "silent" })),
      ).rejects.toThrow();
    const result = await restarted.runNext(side, "p", async (c) => {
      expect(c.inputs[0].body).toContain("ready");
      return { type: "answer", body: "done" };
    });
    expect(!!result).toBe(action === "resume");
    db.close();
  },
);

it("keeps separate full workspace answers through file revocation and aggregate byte pressure", async () => {
  const db = candidate();
  let allowed = true;
  let capacity = Infinity;
  const host = new ExecutionRuntime(
    db,
    () => true,
    (_, conversationId) => ({ ...scope, conversationId }),
    undefined,
    {
      resolve: (s, id) =>
        allowed && id === "f" ? { id, name: "report" } : undefined,
      maxBytes: () => capacity,
    },
  );
  const body = "\n" + "中".repeat(31994) + "\nEND\n";
  expect(body.length).toBe(32000);
  host.queue.enqueue(input);
  await host.runNext(scope, "p", async (c) => {
    for (const threadId of ["side", "other"])
      c.startTask({
        key: threadId,
        threadId,
        title: "test",
        description: "read",
      });
    return { type: "silent" };
  });
  for (const conversationId of ["side", "other"])
    await host.runNext({ ...scope, conversationId }, "p", async () => ({
      type: "answer",
      body: conversationId === "side" ? body : "second",
      artifactIds: ["f"],
    }));
  const read = () =>
    host.runNext(scope, "p", async (c) => {
      expect(c.results.map((r) => r.body)).toEqual([body, "second"]);
      expect(c.results[0].artifacts).toEqual([{ id: "f", name: "report" }]);
      allowed = false;
      const results = c.results.map(({ taskId, revision, messageId }) => ({
        taskId,
        revision,
        messageId,
      }));
      expect(() =>
        c.updateTask({ action: "complete", results, body: "done" }),
      ).toThrow(/attachment/i);
      allowed = true;
      return { type: "silent" };
    });
  allowed = false;
  await expect(read()).rejects.toThrow(/attachment/i);
  allowed = true;
  capacity = 32000;
  await expect(read()).rejects.toThrow(/capacity/i);
  expect(
    db
      .prepare("SELECT content FROM messages WHERE conversation_id='side'")
      .get()?.content,
  ).toBe(body);
  expect(
    db.prepare("SELECT * FROM business_tasks WHERE status='COMPLETED'").all(),
  ).toHaveLength(0);
  capacity = 200000;
  expect(await read()).toBeTruthy();
  db.close();
});
