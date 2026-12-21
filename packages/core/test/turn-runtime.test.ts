import { it, expect } from "vitest";
import { candidate, scope, input } from "./turn-runtime-fixture.js";
import { TurnScheduler } from "../src/turn-runtime.js";

it("executes greetings, notes, silent channels and deduplicated checks with zero tasks", async () => {
  const db = candidate();
  const queue = new TurnScheduler(db, () => true);
  for (const source of ["chat", "peer", "channel", "automation"] as const) {
    const wake = {
      ...input,
      eventId: source,
      source,
      sourceId: source === "automation" ? "rule" : source,
    };
    const id = queue.enqueue(wake);
    expect(queue.enqueue(wake)).toBe(id);
    const response = await queue.execute(
      scope,
      "worker",
      "p",
      async ({ inputs }) => {
        expect(inputs.map((i) => i.body)).toEqual(["hi"]);
        return "complete";
      },
    );
    expect(response?.turn).toMatchObject({ id, state: "COMPLETED" });
    expect(queue.enqueue(wake)).toBe(id);
  }
  for (const table of ["tasks", "business_tasks", "task_runs"])
    expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
  expect(db.prepare("SELECT * FROM automation_runs").all()).toHaveLength(1);
  expect(db.prepare("SELECT * FROM runs").all()).toHaveLength(4);
  db.close();
});
it("serializes attempts, rejects late output, persists approval and distinguishes steering from withdrawal", () => {
  const db = candidate();
  const q = new TurnScheduler(db, () => true);
  const id = q.enqueue(input);
  const first = q.claim(scope, "worker", "p")!;
  expect(q.claim(scope, "worker", "p")).toBeUndefined();
  const next = q.enqueue({ ...input, eventId: "next" });
  q.withdraw(scope, next);
  expect(() => q.withdraw(scope, id)).toThrow();
  q.finish(first, "retry");
  const second = q.claim(scope, "worker", "p")!;
  expect(second.run.attempt).toBe(2);
  expect(() => q.finish(first, "complete")).toThrow();
  expect(() => q.append(first, { ...input, eventId: "late" })).toThrow();
  q.append(second, { ...input, eventId: "more" });
  q.append(second, { ...input, eventId: "more" });
  expect(q.inputs(second)).toHaveLength(2);
  q.finish(second, "requestApproval");
  const restarted = new TurnScheduler(db, () => true);
  expect(restarted.claim(scope, "other", "p")).toBeUndefined();
  restarted.finish(second, "approve");
  restarted.finish(second, "complete");
  expect(db.prepare("SELECT * FROM runs").all()).toHaveLength(2);
  expect(
    db.prepare("SELECT * FROM turns WHERE state='CANCELLED'").all(),
  ).toHaveLength(1);
  db.close();
});
it("requires positive death evidence and rechecks current grants after a lease expires", () => {
  const db = candidate();
  let grant = true;
  const q = new TurnScheduler(db, () => grant);
  q.enqueue(input);
  const active = q.claim(scope, "worker", "p")!;
  expect(q.recover(active, "dead", true)).toBe(false);
  db.exec("UPDATE turns SET lease_expires_at='2000-01-01T00:00:00Z'");
  expect(q.recover(active, "unknown")).toBe(false);
  expect(q.recover(active, "alive")).toBe(false);
  expect(q.recover(active, "dead", true)).toBe(true);
  grant = false;
  expect(() => q.claim(scope, "other", "p")).toThrow();
  expect(() => q.enqueue(input)).toThrow();
  db.close();
});

it("does not replay a dead worker with an unconfirmed side effect", () => {
  const db = candidate();
  const q = new TurnScheduler(db, () => true);
  q.enqueue(input);
  const active = q.claim(scope, "worker", "p")!;
  db.exec("UPDATE turns SET lease_expires_at='2000-01-01T00:00:00Z'");
  expect(q.recover(active, "dead", false)).toBe(false);
  expect(q.claim(scope, "another", "p")).toBeUndefined();
  db.close();
});
