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

it("reconciles offline claims by host and wake without confusing colliding sequence numbers or old cycles", () => {
  const aDb = new DatabaseSync(":memory:"),
    bDb = new DatabaseSync(":memory:");
  const a = new DispatchChain(aDb, 2),
    b = new DispatchChain(bDb, 2);
  for (const host of [a, b]) {
    host.link("same", "root", "normal");
    expect(host.claim("same")).toBe(true);
  }
  const before = b.snapshot("root", "B");
  a.merge("root", "A", before);
  a.merge("root", "A", before);
  a.link("pending", "root", "immediate");
  expect(a.claim("pending")).toBe(false);
  expect(a.pending()).toMatchObject([{ used: 2, pending: 1 }]);
  a.control("root", 1, "continue", "resume");
  a.merge("root", "A", before);
  expect(a.claim("pending")).toBe(true);
  expect(a.reminder("pending")).toContain("1/2");
  expect(a.cycle("pending")).toBe(2);
  expect(a.snapshot("root", "A").claims).toHaveLength(1);
  aDb.close();
  bDb.close();
});

it("surfaces a remote-only paused chain and preserves its original cap after a settings change", () => {
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db);
  chain.merge("root", "A", {
    state: "paused",
    cycle: 1,
    cap: 1,
    pending: 1,
    claims: [{ host: "B", wake: "a".repeat(64) }],
  });
  chain.setLimit(512);
  expect(chain.pending()).toEqual([
    { chain: "root", cycle: 1, cap: 1, used: 1, pending: 1 },
  ]);
  db.close();
});

it("keeps each source independent when the registering cycle is paused", () => {
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db, 1);
  chain.link("first", "root", "normal");
  chain.claim("first");
  chain.link("wait", "root", "normal");
  chain.link("work", "other", "normal");
  chain.trackSources("wait", ["first", "work"]);
  expect(chain.claim("wait")).toBe(false);
  expect(chain.claim("work")).toBe(true);
  chain.link("next", "work", "normal");
  expect(chain.claim("next")).toBe(false);
  chain.control("root", 1, "continue", "resume");
  expect(chain.claim("wait")).toBe(true);
  expect(chain.claim("next")).toBe(false);
  expect(
    db
      .prepare(
        "SELECT chain,cycle FROM wake_sources WHERE wait_id='wait' ORDER BY chain",
      )
      .all(),
  ).toEqual([
    { chain: "other", cycle: 1 },
    { chain: "root", cycle: 1 },
  ]);
  db.close();
});

it("holds a reordered next-cycle delivery until the origin's continue is applied", () => {
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db, 1);
  chain.link("first", "chain", "normal");
  chain.claim("first");
  chain.link("pending", "chain", "normal");
  expect(chain.claim("pending")).toBe(false);
  chain.acceptRemote("early", {
    causalChainId: "chain",
    parentEventId: "peer",
    urgency: "normal",
    cycle: 2,
  });
  expect(chain.claim("early")).toBe(false);
  chain.control("chain", 1, "continue", "peer-control");
  expect(chain.claim("early")).toBe(true);
  expect(chain.claim("pending")).toBe(false);
  chain.acceptRemote("late", {
    causalChainId: "chain",
    parentEventId: "peer",
    urgency: "normal",
    cycle: 1,
  });
  expect(chain.claim("late")).toBe(false);
  db.close();
});

it("rejects arbitrary host aliases and unredacted wake IDs in a peer ledger", async () => {
  const { WakeSnapshotSchema } = await import("@entra/contracts");
  const snapshot = (host: string, wake: string) =>
    WakeSnapshotSchema.safeParse({
      state: "active",
      cycle: 1,
      claims: [{ host, wake }],
    }).success;
  expect(snapshot("a".repeat(64), "b".repeat(64))).toBe(true);
  expect(snapshot("peer", "b".repeat(64))).toBe(false);
  expect(snapshot("a".repeat(64), "z".repeat(64))).toBe(false);
});

it("replays the same queue after restart and identifies the first admission, order or reminder divergence", () => {
  function replay(limit: number) {
    const db = new DatabaseSync(":memory:");
    let chain = new DispatchChain(db);
    chain.setLimit(limit);
    const pending = [
      "normal",
      ...Array.from({ length: limit + 4 }, (_, i) => "i" + i),
    ];
    for (const id of pending)
      chain.link(id, "root", id === "normal" ? "normal" : "immediate");
    const result = {
      limit,
      falseBlocks: 0,
      missedBlocks: 0,
      firstDivergence: null as string | null,
    };
    let ordinal = 0;
    while (pending.length) {
      const expected =
        ordinal === 3 ? "normal" : "i" + (ordinal - Number(ordinal > 3));
      const id = pending
        .sort((a, b) => chain.order(a, "thread") - chain.order(b, "thread"))
        .shift()!;
      ordinal++;
      const admitted = chain.claim(id, "thread");
      if (!admitted && ordinal <= limit) result.falseBlocks++;
      if (admitted && ordinal > limit) result.missedBlocks++;
      if (ordinal <= limit && id !== expected)
        result.firstDivergence ??= "order-" + ordinal;
      if (admitted !== ordinal <= limit)
        result.firstDivergence ??= "admission-" + ordinal;
      if (!!chain.reminder(id) !== (ordinal <= limit && ordinal > limit - 2))
        result.firstDivergence ??= "reminder-" + ordinal;
      if (ordinal === 3 || ordinal === limit) chain = new DispatchChain(db);
      if (chain.claim(id, "thread") !== admitted)
        result.firstDivergence ??= "retry-" + ordinal;
    }
    db.close();
    return result;
  }
  const expected = [1, 4, 128].map((limit) => ({
    limit,
    falseBlocks: 0,
    missedBlocks: 0,
    firstDivergence: null,
  }));
  for (let pass = 0; pass < 2; pass++)
    expect([1, 4, 128].map(replay)).toEqual(expected);
});

it.each(["continue", "stop"] as const)(
  "reconciles receiver %s back to the paused sender",
  (action) => {
    const a = new DispatchChain(new DatabaseSync(":memory:"), 1);
    const b = new DispatchChain(new DatabaseSync(":memory:"));
    for (const id of ["first", "next"]) {
      a.link(id, "root", "normal");
      a.claim(id);
    }
    const old = a.snapshot("root", "A");
    b.merge("root", "B", old, "A");
    const delayed = b.snapshot("root", "B");
    b.control("root", 1, action, "receiver");
    a.merge("root", "A", b.snapshot("root", "B"), "B", "receiver");
    expect(a.snapshot("root", "A")).toMatchObject(
      action === "continue"
        ? { cycle: 2, state: "active" }
        : { cycle: 1, state: "stopped" },
    );
    expect(() => a.control("root", 1, "continue", "stale")).toThrow();
    expect(a.claim("next")).toBe(action === "continue");
    expect(() => a.merge("root", "A", old, "B", "receiver")).toThrow(
      "Unrelated",
    );
    a.merge("root", "A", delayed, "B", "receiver");
    expect(a.pending()).toEqual([]);
  },
);

it("persists a tightened upstream cap across restart, reordering and legacy replay", () => {
  const db = new DatabaseSync(":memory:");
  const a = new DispatchChain(new DatabaseSync(":memory:"));
  const b = new DispatchChain(db);
  a.link("first", "root", "normal");
  a.claim("first");
  const old = a.snapshot("root", "A");
  b.merge("root", "B", old, "A");
  a.setLimit(1);
  b.merge("root", "B", a.snapshot("root", "A"), "A");
  b.merge("root", "B", old, "A");
  b.merge(
    "root",
    "B",
    { cycle: 1, state: "active", cap: 128, claims: [] },
    "A",
  );
  b.link("next", "root", "normal");
  expect(new DispatchChain(db).claim("next")).toBe(false);
  expect(b.pending()).toMatchObject([{ cap: 1, used: 1 }]);
});

it("makes a concurrent stop win over a disconnected continue", () => {
  const a = new DispatchChain(new DatabaseSync(":memory:"), 1);
  const b = new DispatchChain(new DatabaseSync(":memory:"));
  for (const id of ["one", "two"]) {
    a.link(id, "root", "normal");
    a.claim(id);
  }
  b.merge("root", "B", a.snapshot("root", "A"), "A");
  b.control("root", 1, "stop", "stop");
  a.control("root", 1, "continue", "continue");
  a.merge("root", "A", b.snapshot("root", "B"), "B", "receiver");
  expect(a.claim("two")).toBe(false);
  expect(a.snapshot("root", "A").state).toBe("stopped");
});

it("keeps the local ceiling and only accepts versioned increases from upstream", () => {
  const b = new DispatchChain(new DatabaseSync(":memory:"));
  b.setLimit(4);
  const a = new DispatchChain(new DatabaseSync(":memory:"));
  a.setLimit(1);
  a.link("first", "root", "normal");
  a.claim("first");
  const legacy = a.snapshot("root", "A", false);
  expect(legacy).not.toHaveProperty("policy");
  b.merge("root", "B", legacy, "A", "dispatch");
  b.link("blocked", "root", "normal");
  expect(b.claim("blocked")).toBe(false);
  a.setLimit(9);
  b.merge("root", "B", a.snapshot("root", "A"), "A");
  expect(b.claim("blocked")).toBe(false);
  b.control("root", 1, "continue", "user");
  expect(b.snapshot("root", "B").cap).toBe(4);
  b.merge("root", "B", legacy, "A");
  expect(b.snapshot("root", "B").cap).toBe(4);
  expect(b.claim("blocked")).toBe(true);
});

it("does not let receiver policy or a skipped cycle reset an active source", () => {
  const a = new DispatchChain(new DatabaseSync(":memory:"), 4);
  a.link("first", "root", "normal");
  a.claim("first");
  for (const cycle of [2, 3])
    a.merge(
      "root",
      "A",
      {
        cycle,
        state: "active",
        policy: { limit: 1, revision: 99, continuedFrom: cycle - 1 },
        claims: [],
      },
      "B",
      "receiver",
    );
  expect(a.snapshot("root", "A")).toMatchObject({
    cycle: 1,
    cap: 4,
    state: "active",
  });
});

it("does not echo a peer revision into unrelated outbound chains", () => {
  const host = new DispatchChain(new DatabaseSync(":memory:"));
  const prior = host.snapshot("local", "A");
  host.merge(
    "remote",
    "A",
    {
      cycle: 1,
      state: "active",
      policy: { limit: 3, revision: 8 },
      claims: [],
    },
    "B",
    "dispatch",
  );
  expect(host.snapshot("local", "A")).toEqual(prior);
});

it("rejects an unrelated origin before importing a stop or a claim", () => {
  const b = new DispatchChain(new DatabaseSync(":memory:"));
  b.merge(
    "chain",
    "B",
    { cycle: 1, state: "active", cap: 4, claims: [] },
    "A",
    "dispatch",
  );
  expect(() =>
    b.merge(
      "chain",
      "B",
      {
        cycle: 1,
        state: "stopped",
        claims: [{ host: "C", wake: "c".repeat(64) }],
      },
      "C",
      "origin",
    ),
  ).toThrow();
  expect(b.snapshot("chain", "B")).toMatchObject({
    state: "active",
    claims: [],
  });
});

it("cannot initialize the sender's root to a fabricated future cycle from a response", () => {
  const a = new DispatchChain(new DatabaseSync(":memory:"));
  a.merge(
    "root",
    "A",
    { cycle: 7, state: "active", claims: [] },
    "B",
    "receiver",
  );
  expect(a.snapshot("root", "A").cycle).toBe(1);
});

it.each(["origin", "receiver"] as const)(
  "recovers missed control records from the %s after a cold reconnect",
  (direction) => {
    for (const [end, stop] of [
      [2, false],
      [2, true],
      [3, true],
    ] as const) {
      const left = new DatabaseSync(":memory:"),
        right = new DatabaseSync(":memory:");
      const a = new DispatchChain(left, 1),
        b = new DispatchChain(right, 1);
      a.link("pending", "root", "normal");
      b.link("first", "root", "normal");
      const stale = b.snapshot("root", "B");
      let event = "first";
      for (let n = 1; n <= end; n++) {
        if (!stop && n === end) break;
        expect(b.claim(event)).toBe(true);
        b.link("next" + n, event, "normal");
        event = "next" + n;
        expect(b.claim(event)).toBe(false);
        b.control("root", n, n === end ? "stop" : "continue", "control" + n);
      }
      for (let i = 0; i < 5; i++) {
        const sender = new DispatchChain(left, 1),
          receiver = new DispatchChain(right, 1);
        sender.merge(
          "root",
          "A",
          receiver.snapshot("root", "B"),
          "B",
          direction,
        );
        sender.merge("root", "A", stale, "B", direction);
        receiver.merge(
          "root",
          "B",
          sender.snapshot("root", "A"),
          "A",
          direction === "origin" ? "receiver" : "origin",
        );
      }
      const restored = new DispatchChain(left, 1);
      expect(restored.snapshot("root", "A")).toMatchObject({
        cycle: end,
        state: stop ? "stopped" : "active",
      });
      expect(restored.claim("pending")).toBe(!stop);
      if (stop)
        expect(() =>
          restored.control("root", end, "continue", "retry"),
        ).toThrow();
      left.close();
      right.close();
    }
  },
);

it("rejects gapped, reordered and cross-chain control records before changing claims", () => {
  const a = new DispatchChain(new DatabaseSync(":memory:"), 1),
    b = new DispatchChain(new DatabaseSync(":memory:"), 1);
  a.link("pending", "root", "normal");
  b.link("one", "root", "normal");
  b.claim("one");
  b.link("two", "one", "normal");
  b.claim("two");
  b.control("root", 1, "continue", "c1");
  b.claim("two");
  b.link("three", "two", "normal");
  b.claim("three");
  b.control("root", 2, "continue", "c2");
  b.control("root", 3, "stop", "s");
  const snapshot = b.snapshot("root", "B");
  const controls = snapshot.controls!;
  for (const records of [
    controls.records.slice(1),
    [...controls.records].reverse(),
    controls.records.slice(0, -1),
  ]) {
    expect(() =>
      a.merge(
        "root",
        "A",
        { ...snapshot, controls: { ...controls, records } },
        "B",
        "receiver",
      ),
    ).toThrow();
    expect(a.snapshot("root", "A")).toMatchObject({
      cycle: 1,
      state: "active",
      claims: [],
    });
  }
  expect(() => a.merge("elsewhere", "A", snapshot, "B", "receiver")).toThrow();
});

it("blocks a retry of an earlier claim after a verified stop survives database reopen", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "reconnect-"));
  const path = join(dir, "a.sqlite");
  let db = new DatabaseSync(path);
  const peer = new DatabaseSync(join(dir, "b.sqlite"));
  try {
    const a = new DispatchChain(db),
      b = new DispatchChain(peer);
    a.link("retry", "root", "normal");
    expect(a.claim("retry")).toBe(true);
    b.merge("root", "B", a.snapshot("root", "A"), "A");
    b.control("root", 1, "stop", "stop");
    a.merge("root", "A", b.snapshot("root", "B"), "B", "receiver");
    db.close();
    db = new DatabaseSync(path);
    const restart = new DispatchChain(db);
    expect(restart.claim("retry")).toBe(false);
    expect(restart.snapshot("root", "A").claims).toHaveLength(1);
  } finally {
    db.close();
    peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("extends only the verified terminal history after a legacy stop, even with competing proofs", () => {
  const a = new DispatchChain(new DatabaseSync(":memory:"));
  a.link("waiting", "root", "normal");
  const stale = a.snapshot("root", "B");
  const history = (end: number) => {
    const peer = new DispatchChain(new DatabaseSync(":memory:"), 1);
    peer.link("1", "root", "normal");
    for (let n = 1; n < end; n++) {
      peer.claim(String(n));
      peer.link(String(n + 1), String(n), "normal");
      expect(peer.claim(String(n + 1))).toBe(false);
      peer.control("root", n, "continue", "continue" + n);
    }
    peer.control("root", end, "stop", "end");
    return peer;
  };
  const two = history(2),
    three = history(3);
  a.merge("root", "A", two.snapshot("root", "B", true, false), "B", "receiver");
  expect(a.snapshot("root", "A")).toMatchObject({ state: "stopped", cycle: 1 });
  for (const [peer, id] of [
    [two, "B"],
    [three, "C"],
    [two, "B"],
  ] as const) {
    a.merge("root", "A", peer.snapshot("root", id), id, "receiver");
    a.merge("root", "A", stale, "B", "receiver");
    expect(a.claim("waiting")).toBe(false);
  }
  const result = a.snapshot("root", "A");
  expect(result).toMatchObject({ state: "stopped", cycle: 3 });
  expect(result.controls?.records.map((r) => r.action)).toEqual([
    "continue",
    "continue",
    "stop",
  ]);
  const downstream = new DispatchChain(new DatabaseSync(":memory:"));
  downstream.merge("root", "D", result, "A", "origin");
  expect(downstream.snapshot("root", "D")).toMatchObject({
    state: "stopped",
    cycle: 3,
  });
});
