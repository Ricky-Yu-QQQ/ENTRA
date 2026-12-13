import { expect, it } from "vitest";
import { antigravityQuota, codexQuota, grokQuota } from "../src/quota.js";

it("classifies Codex windows by duration and masks the account", () => {
  expect(codexQuota({ rateLimitsByLimitId: { codex: {
    primary: { windowDurationMins: 10080, usedPercent: 74 },
    secondary: { windowDurationMins: 300, usedPercent: 0 },
  } } }, "example@example.test")).toEqual({ status: "ready", account: "e•••@example.test", windows: [
    { pool: "codex", minutes: 10080, remainingPercent: 26 },
    { pool: "codex", minutes: 300, remainingPercent: 100 },
  ] });
  expect(codexQuota({ rateLimits: { primary: { usedPercent: 45 } } }, null).windows).toEqual([]);
});

it("does not present a Grok monthly billing period as weekly", () => {
  const config = { creditUsagePercent: 19, currentPeriod: { start: "2030-01-01T00:00:00Z", end: "2030-02-01T00:00:00Z" } };
  expect(grokQuota({ config }, null).windows).toEqual([]);
  config.currentPeriod.end = "2030-01-01T05:00:00Z";
  expect(grokQuota({ config }, null).windows).toMatchObject([{ minutes: 300, remainingPercent: 81 }]);
});

it("ignores invalid and missing Google limits without inventing a reset or quota", () => {
  const response = [
    "Gemini Models\tFive Hour Limit Remaining\t101%\t",
    "Gemini Models\tWeekly Limit Remaining\t—\t",
    "Claude and GPT models\tFive Hour Limit Remaining\t12.5%\t",
  ].join("\r\n");
  expect(antigravityQuota({ status: "SUCCESS", response }).windows).toEqual([
    { pool: "claude_gpt", minutes: 300, remainingPercent: 12.5 },
  ]);
});
