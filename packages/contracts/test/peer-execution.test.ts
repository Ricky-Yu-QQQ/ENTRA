import { it, expect } from "vitest";
import { acceptExecution, ExecutionSnapshotSchema } from "../src/index.js";

it("fails closed on absent or partial capabilities and never downgrades a send", () => {
  const peer = {
    version: 2,
    turns: true,
    completeResults: true,
    messageUnits: 8000,
  };
  expect(acceptExecution(peer)).toEqual(peer);
  for (const input of [
    null,
    {},
    { ...peer, version: 1 },
    { ...peer, messageUnits: 4000 },
    { ...peer, completeResults: false },
  ])
    expect(() => acceptExecution(input)).toThrow(/upgrade/i);
});
it("refuses missing or orphaned state even in a valid envelope", () => {
  const snapshot = { version: 2, turns: [], runs: [], tasks: [], links: [] };
  expect(ExecutionSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  expect(() =>
    ExecutionSnapshotSchema.parse({
      ...snapshot,
      links: [{ taskId: "x", turnId: "t", role: "review", revision: 1 }],
    }),
  ).toThrow();
});
