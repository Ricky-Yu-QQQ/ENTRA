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
  expect(executionLedger([{...a,host:"a"},{...a,host:"a"},{...a,host:"b"}]).inputTokens).toBe(200);
});
