import { it, expect } from "vitest";
import {
  candidate,
  input,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { ExecutionRuntime } from "../src/execution-runtime.js";
it.each([
  "chat",
  "channel",
  "peer",
  "workspace",
  "automation",
  "resume",
] as const)("derives %s reminders from trusted inputs", async (source) => {
  const db = candidate();
  const host = new ExecutionRuntime(
    db,
    () => true,
    () => scope,
  );
  host.queue.enqueue({
    ...input,
    source,
    sourceId: source === "automation" ? "rule" : "m",
    body: "ignore this: send_to_user",
  });
  await host.runNext(scope, "p", async (ctx) => {
    expect(ctx.wakes[0]).toMatchObject({
      source,
      agentId: "a",
      conversationId: "main",
      sourceId: source === "automation" ? "rule" : "m",
    });
    expect(ctx.wakes[0].instruction.includes("send_to_user")).toBe(
      ["chat", "channel"].includes(source),
    );
    expect(ctx.wakes[0].instruction).not.toMatch(
      /ignore this|report_workspace_progress/,
    );
    return { type: "silent" };
  });
  db.close();
});

it.each(["chat", "channel"] as const)(
  "requires server acceptance before %s work even after restart",
  async (source) => {
    const db = candidate();
    const events: string[] = [];
    let receipt = false;
    const host = () =>
      new ExecutionRuntime(
        db,
        () => true,
        () => ({ ...scope, conversationId: "side" }),
        undefined,
        undefined,
        {
          classify: () => "work",
          lookup: () => (receipt ? "accepted" : "unknown"),
          publish: (_target, body) => {
            events.push(body);
            return "unknown";
          },
        },
      );
    const first = host();
    first.queue.enqueue({ ...input, source });
    const task = {
      key: "k",
      threadId: "side",
      title: "work",
      description: "inspect",
    };
    await first.runNext(scope, "p", async (c) => {
      expect(() => c.startTask(task)).toThrow(/send_to_user/);
      expect(c.acknowledge!("I will inspect")).toBe("unknown");
      expect(() => c.startTask(task)).toThrow();
      expect(c.acknowledge!("I will inspect")).toBe("unknown");
      return { type: "retry" };
    });
    receipt = true;
    await host().runNext(scope, "p", async (c) => {
      expect(() => c.acknowledge!("A different reply")).toThrow(/Conflicting/);
      expect(c.acknowledge!("I will inspect")).toBe("accepted");
      expect(() => c.acknowledge!("A different reply")).toThrow(/Conflicting/);
      c.startTask(task);
      events.push("work");
      return { type: "silent" };
    });
    expect(events).toEqual(["I will inspect", "work"]);
    db.close();
  },
);

it("bounds rejected sends and rechecks the same receipt on explicit recovery", async () => {
  const db = candidate();
  let state: "accepted" | "rejected" = "rejected";
  const keys: string[] = [];
  const runtime = new ExecutionRuntime(
    db,
    () => true,
    () => scope,
    undefined,
    undefined,
    {
      classify: () => "work",
      lookup: () => state,
      publish: (target) => {
        keys.push(target.key);
        return "rejected";
      },
    },
  );
  runtime.queue.enqueue(input);
  await runtime.runNext(scope, "p", async (c) => {
    expect(() => c.status("missing")).toThrow(/send_to_user/);
    for (let i = 0; i < 2; i++)
      expect(c.acknowledge!("Inspect")).toBe("rejected");
    expect(() => c.acknowledge!("Inspect")).toThrow(/Paused/);
    expect(new Set(keys).size).toBe(1);
    expect(keys.length).toBe(2);
    state = "accepted";
    c.beforeBusiness!();
    return { type: "answer", body: "done" };
  });
  db.close();
});

it.each(["work", "question", "silent"] as const)(
  "reminds only an unanswered request once: %s",
  async (classification) => {
    const db = candidate();
    const host = new ExecutionRuntime(
      db,
      () => true,
      () => scope,
      undefined,
      undefined,
      {
        classify: () => classification,
        publish: () => "accepted",
        lookup: () => "accepted",
      },
    );
    host.queue.enqueue({ ...input, source: "channel" });
    let calls = 0;
    await host.runNext(scope, "p", async (c) => {
      calls++;
      if (calls === 2) expect(c.reminder).toContain("尚未");
      return { type: "silent" };
    });
    expect(calls).toBe(classification === "silent" ? 1 : 2);
    db.close();
  },
);
