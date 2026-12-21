import { expect, it } from "vitest";
import {
  TurnSchema,
  BusinessTaskSchema,
  ExecutionEventSchema,
} from "@entra/contracts";
import { transition } from "../src/turn.js";

const queued = {
  id: "t",
  agentId: "a",
  conversationId: "c",
  source: "chat",
  priority: "medium",
  state: "QUEUED",
  attemptCount: 0,
  maxAttempts: 2,
  createdAt: "now",
};
const start = {
  type: "start",
  runId: "r",
  providerId: "p",
  owner: "w",
  expiresAt: "2099-01-01T00:00:00Z",
} as const;
it("isolates scheduling, attempts and business status", () => {
  expect(BusinessTaskSchema.shape.status.safeParse("RETRYING").success).toBe(
    false,
  );
  for (const source of [
    "chat",
    "automation",
    "channel",
    "peer",
    "resume",
    "workspace",
  ]) {
    const initial = { turn: TurnSchema.parse({ ...queued, source }), runs: [] };
    const active = transition(initial, start);
    expect(() => transition(active, start)).toThrow();
    const failed = transition(active, { type: "retry", runId: "r" });
    const second = transition(failed, {
      ...start,
      runId: "s",
      providerId: "new",
    });
    expect(() =>
      transition(second, { type: "complete", runId: "r" }),
    ).toThrow();
    const done = transition(second, { type: "complete", runId: "s" });
    expect(done.runs.map((r) => [r.turnId, r.attempt, r.state])).toEqual([
      ["t", 1, "FAILED"],
      ["t", 2, "COMPLETED"],
    ]);
    expect(done.turn.leaseOwner).toBeNull();
    expect(done).not.toHaveProperty("tasks");
    expect(() => transition(done, start)).toThrow();
    expect(
      ExecutionEventSchema.parse({
        type: "execution.changed",
        turn: done.turn,
        run: done.runs[1],
      }),
    ).toBeTruthy();
    expect(() =>
      ExecutionEventSchema.parse({
        type: "execution.changed",
        turn: done.turn,
        run: active.runs[0],
      }),
    ).toThrow();
    expect(transition(initial, { type: "withdraw" }).runs).toEqual([]);
    expect(() => transition(active, { type: "withdraw" })).toThrow();
  }
});
it("keeps approval on the same attempt and fences late callbacks", () => {
  const active = transition(
    { turn: TurnSchema.parse(queued), runs: [] },
    start,
  );
  const waiting = transition(active, { type: "requestApproval", runId: "r" });
  expect(() => transition(waiting, { type: "complete", runId: "r" })).toThrow();
  const resumed = transition(waiting, { type: "approve", runId: "r" });
  expect(
    transition(resumed, { type: "handoff", runId: "r" }).runs[0].endReason,
  ).toBe("handed_off");
  const stopped = transition(waiting, { type: "stop", runId: "r" });
  expect(() => transition(stopped, { type: "approve", runId: "r" })).toThrow();
});
