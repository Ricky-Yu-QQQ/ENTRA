import { it, expect } from "vitest";
import { executionLedger } from "../src/execution-ledger.js";
it("counts shared attempts once, retaining failures and known cache coverage", () => {
  const a = {
    id: "a",
    providerId: "p",
    agentId: "bot",
    attempt: 1,
    status: "FAILED",
    startedAt: "2026",
    traceMetrics: { inputTokens: 100, cachedInputTokens: 90, outputTokens: 4 },
  };
  const result = executionLedger([
    a,
    a,
    {
      ...a,
      id: "b",
      attempt: 2,
      traceMetrics: {
        inputTokens: 900,
        cachedInputTokens: 10,
        outputTokens: 6,
      },
    },
    {
      ...a,
      id: "c",
      traceMetrics: { ...a.traceMetrics, cacheHitUnavailable: true },
    },
    { ...a, id: "d", traceMetrics: null },
  ]);
  expect(result).toMatchObject({
    inputTokens: 1100,
    outputTokens: 14,
    cacheRate: 0.1,
    coveredInput: 1000,
    uncachedInput: 900,
    partial: true,
  });
  expect(result.runs).toHaveLength(4);
  expect(result.runs[2].cachedInput).toBeNull();
  expect(executionLedger([]).cacheRate).toBeNull();
  expect(
    executionLedger([
      { ...a, host: "a" },
      { ...a, host: "a" },
      { ...a, host: "b" },
    ]).inputTokens,
  ).toBe(200);
});

it("unions shared review origins across replays without charging a chain or stale snapshot", () => {
  const review = {
    host: "peer",
    id: "review",
    providerId: "p",
    agentId: "bot",
    attempt: 1,
    status: "COMPLETED",
    startedAt: "2026",
    traceMetrics: {
      inputTokens: 30000,
      cachedInputTokens: 25000,
      outputTokens: 500,
    },
  };
  const sources = ["a", "b"].map((id) => ({
    dispatchId: id,
    parentEventId: "run-" + id,
    causalChainId: "chain-" + id,
  }));
  const result = executionLedger([
    ...sources.map((source) => ({ ...review, sources: [source] })),
    { ...review, status: "RUNNING", traceMetrics: null, sources: [sources[0]] },
    { ...review, id: "other", sources: [sources[0]] },
  ]);
  expect(result.runs[0]).toMatchObject({
    sources,
    status: "COMPLETED",
    input: 30000,
    uncachedInput: 5000,
  });
  expect(result).toMatchObject({
    inputTokens: 60000,
    outputTokens: 1000,
    coveredRuns: 2,
  });
  const missing = executionLedger([{ ...review, traceMetrics: null }]);
  expect(missing).toMatchObject({
    reportedRuns: 0,
    partial: true,
    cacheRate: null,
  });
  const zero = executionLedger([
    {
      ...review,
      traceMetrics: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    },
  ]);
  expect(zero).toMatchObject({
    reportedRuns: 1,
    coveredRuns: 1,
    uncachedInput: 0,
    cacheRate: null,
  });
});

it("keeps a cancelled terminal state when late metrics arrive and ignores replays", () => {
  const terminal = {
    id: "run",
    providerId: "fixture",
    agentId: "bot",
    attempt: 1,
    startedAt: "2026",
    status: "CANCELLED",
    traceMetrics: null,
  };
  const late = {
    ...terminal,
    status: "RUNNING",
    traceMetrics: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 },
  };
  const report = executionLedger([terminal, late, late, terminal]);
  expect(report.runs).toMatchObject([
    { status: "CANCELLED", input: 10, output: 1, cachedInput: 0 },
  ]);
  expect(report.cacheRate).toBe(0);
});

it("only returns diagnostic fields even for a full stored run", () => {
  const raw = {
    id: "r",
    providerId: "fixture",
    agentId: "bot",
    attempt: 1,
    startedAt: "2026",
    status: "FAILED",
    traceSteps: [{ detail: "sensitive arguments" }],
    worktreePath: "sensitive path",
    sources: [{ taskId: "a", body: "sensitive prompt" }],
  };
  expect(JSON.stringify(executionLedger([raw]))).not.toContain("sensitive");
});
