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

it("isolates deliveries by agent, generation and thread, and appends only on confirmed steer", async () => {
  const { admitInput } = await import("../src/turn.js");
  const first = TurnSchema.parse({ ...queued, source: "channel" });
  const event = {
    sourceKind: "channel" as const,
    sourceId: "m",
    eventId: "ev",
    generation: 3,
    scopeId: "g",
  };
  const once = admitInput([], first, event);
  expect(once.turnId).toBe("t");
  const records = [{ turn: first, input: once }];
  expect(admitInput(records, { ...first, id: "duplicate" }, event)).toEqual(
    once,
  );
  expect(
    admitInput(records, { ...first, agentId: "b", id: "member" }, event).turnId,
  ).toBe("member");
  expect(
    admitInput(
      records,
      { ...first, id: "rejoined" },
      { ...event, generation: 4 },
    ).turnId,
  ).toBe("rejoined");
  const active = transition({ turn: first, runs: [] }, start);
  const history = [{ turn: active.turn, input: once }];
  const next = { ...event, eventId: "ev2", sourceId: "m2" };
  expect(admitInput(history, { ...first, id: "q" }, next).turnId).toBe("q");
  expect(
    admitInput(history, { ...first, id: "q" }, next, active),
  ).toMatchObject({ turnId: "t", ordinal: 1 });
  expect(() =>
    admitInput(history, { ...first, id: "q", agentId: "b" }, next, active),
  ).toThrow();
  expect(() =>
    admitInput(
      history,
      { ...first, id: "q" },
      { ...next, generation: 4 },
      active,
    ),
  ).toThrow();
});
it("links creation, work and review without a message, enforcing fresh authorization and revision", async () => {
  const { linkTask } = await import("../src/turn.js");
  const task = BusinessTaskSchema.parse({
    id: "job",
    ownerAgentId: "a",
    revision: 1,
    status: "IN_PROGRESS",
    title: "work",
    description: "do it",
  });
  const main = TurnSchema.parse(queued);
  const work = { ...main, id: "w", conversationId: "side" };
  const review = { ...main, id: "review" };
  let links = linkTask([], task, main, "create", 1, () => true);
  links = linkTask(links, task, work, "execute", 1, () => true);
  links = linkTask(links, task, review, "review", 1, () => true);
  expect(linkTask(links, task, review, "review", 1, () => true)).toHaveLength(
    3,
  );
  expect(
    linkTask(links, { ...task, id: "other" }, review, "review", 1, () => true),
  ).toHaveLength(4);
  expect(() =>
    linkTask(links, task, review, "review", 1, () => false),
  ).toThrow();
  expect(() =>
    linkTask(links, { ...task, revision: 2 }, review, "review", 1, () => true),
  ).toThrow();
});
