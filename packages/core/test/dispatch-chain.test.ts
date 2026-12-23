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
