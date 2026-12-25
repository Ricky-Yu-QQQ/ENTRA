import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { executionInputs } from "@entra/contracts";
import { DispatchChain } from "../src/dispatch-chain.js";

it("retains immediate delivery and counts only claimed dispatches across restart", () => {
  const input = {
    target: { type: "agent", id: "bot" },
    message: "change",
    priority: true,
    urgency: "immediate",
  };
  expect(executionInputs.send_to_agent.parse(input)).toEqual(input);
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db, 2);
  chain.link("t1", "root", "immediate");
  expect(chain.priority("t1")).toBe(1);
  expect(chain.claim("t1")).toBe(true);
  expect(chain.claim("t1")).toBe(true);
  chain.link("t2", "t1", "normal");
  expect(chain.claim("t2")).toBe(true);
  const restart = new DispatchChain(db, 2);
  restart.link("t3", "t2", "immediate");
  expect(restart.claim("t3")).toBe(false);
  expect(restart.claim("unrelated")).toBe(true);
  db.close();
});

it("does not renew a connector attempt when a later turn has already finished", async () => {
  const { UserInputs } = await import("../src/user-inputs.js");
  const db = new DatabaseSync(":memory:");
  const inputs = new UserInputs(db);
  const first = inputs.record("one", "a");
  expect(inputs.record("one", "a")).toBe(first);
  const other = inputs.record("two", "b");
  expect(inputs.current("one", first)).toBe(true);
  const next = inputs.record("one", "c");
  expect(next).toBeGreaterThan(first);
  const restarted = new UserInputs(db);
  expect(restarted.current("one", first)).toBe(false);
  expect(restarted.current("two", other)).toBe(true);
  expect(restarted.current("one", next)).toBe(true);
  db.close();
});

it("accepts urgent corrections on both workspace tools without accepting silent updates", () => {
  for (const [schema, target] of [
    [executionInputs.update_task, { taskId: "work" }],
    [executionInputs.message_workspace, { threadId: "thread" }],
  ] as const) {
    const correction = { ...target, message: "Pause", urgency: "immediate" };
    expect(schema.parse(correction)).toEqual(correction);
    expect(schema.safeParse({ ...correction, urgency: "note" }).success).toBe(
      false,
    );
  }
});

it("keeps parent and wait authorization at the originating input across restart", async () => {
  const { UserInputs } = await import("../src/user-inputs.js");
  const db = new DatabaseSync(":memory:");
  const inputs = new UserInputs(db);
  inputs.record("main", "merge");
  inputs.bind("work", ["side", "main"]);
  inputs.inherit("wait", "work");
  expect(inputs.permits("work", ["side", "main"])).toBe(true);
  inputs.record("main", "hold");
  const restarted = new UserInputs(db);
  restarted.bind("wait", ["side", "main"]);
  expect(restarted.permits("work", ["side", "main"])).toBe(false);
  expect(restarted.permits("wait", ["side", "main"])).toBe(false);
  restarted.bind("fresh", ["side", "main"]);
  expect(restarted.permits("fresh", ["side", "main"])).toBe(true);
  restarted.record("side", "new");
  expect(restarted.permits("fresh", ["side", "main"])).toBe(false);
  db.close();
});

it.each([1, 4, 128])(
  "claims only %i wakes and freezes the last two reminders",
  (limit) => {
    const db = new DatabaseSync(":memory:");
    const chain = new DispatchChain(db, limit === 128 ? undefined : limit);
    for (let i = 1; i <= limit + 2; i++) {
      const id = "wake" + i;
      chain.link(id, "root", "normal");
      expect(chain.claim(id)).toBe(i <= limit);
      expect(chain.reminder(id)).toEqual(
        i > limit - 2 && i <= limit
          ? `本周期第 ${i}/${limit} 次，本次后还可自动唤醒 ${limit - i} 次，请保存进度`
          : undefined,
      );
    }
    const restarted = new DispatchChain(db, 1024);
    expect(restarted.claim("wake1")).toBe(true);
    expect(restarted.claim("wake" + (limit + 1))).toBe(false);
    expect(restarted.reminder("wake" + limit)).toBe(
      chain.reminder("wake" + limit),
    );
    expect(restarted.pending()).toMatchObject([
      { cycle: 1, used: limit, pending: 2 },
    ]);
    expect(restarted.control("root", 1, "continue", "a")).toBe(2);
    expect(restarted.control("root", 1, "continue", "a")).toBe(2);
    expect(() => restarted.control("root", 1, "continue", "b")).toThrow();
    expect(restarted.claim("wake" + (limit + 1))).toBe(true);
    restarted.link("late", "wake1", "normal");
    expect(restarted.claim("late")).toBe(false);
    restarted.control("root", 2, "stop", "c");
    expect(restarted.claim("wake" + (limit + 2))).toBe(false);
    db.close();
  },
);

it("keeps FIFO and owes a normal wake after three immediate claims even across restart", () => {
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db);
  for (const id of ["z", "a", "i1", "i2", "i3", "i4", "i5"])
    chain.link(id, "root", id.startsWith("i") ? "immediate" : "normal");
  for (const id of ["i1", "i1", "i2"]) chain.claim(id, "thread");
  expect(chain.order("i3", "thread")).toBeLessThan(chain.order("z", "thread"));
  chain.claim("i3", "thread");
  chain.claim("i4", "thread");
  const next = new DispatchChain(db);
  expect(next.order("z", "thread")).toBeLessThan(next.order("a", "thread"));
  expect(next.order("a", "thread")).toBeLessThan(next.order("i5", "thread"));
  expect(next.order("i5", "other")).toBeLessThan(next.order("z", "other"));
  next.claim("z", "thread");
  expect(next.order("i5", "thread")).toBeLessThan(next.order("a", "thread"));
  db.close();
});

it("upgrades 32 legacy claims without resetting paused chains and applies changed limits only to new claims", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE automatic_dispatches(dispatch_id TEXT PRIMARY KEY, causal_chain_id TEXT NOT NULL, parent_event_id TEXT NOT NULL,
    immediate INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0);
    INSERT INTO automatic_dispatches VALUES('old','paused','paused',0,0,1)`);
  for (let i = 0; i < 32; i++)
    db.prepare(
      "INSERT INTO automatic_dispatches VALUES(?,'active','active',0,1,0)",
    ).run("job" + i);
  const chain = new DispatchChain(db);
  expect(chain.claim("old")).toBe(false);
  chain.link("new", "job1", "normal");
  expect(chain.claim("new")).toBe(true);
  chain.setLimit(33);
  chain.link("more", "new", "normal");
  expect(chain.claim("more")).toBe(false);
  chain.setLimit(99);
  expect(chain.claim("more")).toBe(false);
  expect(chain.pending()).toContainEqual({
    chain: "active",
    cycle: 1,
    cap: 33,
    used: 33,
    pending: 1,
  });
  db.close();
});

it("isolates a saturated chain from another in the same window, including across independent connections", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  const db = new DatabaseSync(join(dir, "test.db"));
  const other = new DatabaseSync(join(dir, "test.db"));
  try {
    const a = new DispatchChain(db);
    const b = new DispatchChain(other);
    for (let n = 1; n <= 126; n++) {
      a.link("a" + n, "a", "normal");
      expect(a.claim("a" + n)).toBe(true);
      if (n <= 2) {
        b.link("b" + n, "b", "normal");
        b.claim("b" + n);
      }
    }
    for (let n = 127; n <= 130; n++) a.link("a" + n, "a", "normal");
    expect(
      await Promise.all(
        [a, b, a, b].map(async (connection, index) =>
          connection.claim("a" + (127 + index)),
        ),
      ),
    ).toEqual([true, true, false, false]);
    b.link("b3", "b", "normal");
    expect(b.claim("b3")).toBe(true);
    expect(a.pending()).toEqual([
      { chain: "a", cycle: 1, used: 128, cap: 128, pending: 2 },
    ]);
    expect(
      db
        .prepare(
          "SELECT ordinal FROM automatic_dispatches WHERE dispatch_id='b3'",
        )
        .get()?.ordinal,
    ).toBe(3);
    expect(a.control("a", 1, "continue", "desktop")).toBe(2);
    expect(() => b.control("a", 1, "continue", "phone")).toThrow();
  } finally {
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
