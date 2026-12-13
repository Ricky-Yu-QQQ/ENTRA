import type { QuotaWindow, RunnerQuota } from "@entra/contracts";
import { asString, record } from "./stdio-rpc.js";

function quota(windows: QuotaWindow[], email?: unknown): RunnerQuota {
  // Only a masked label crosses the daemon boundary. A label is not a cross-host account ID.
  const match = /^([^@\s])[^@\s]*@([^@\s]+)$/u.exec(asString(email)?.trim() ?? "");
  const account = match ? match[1] + "•••@" + match[2] : undefined;
  return { status: windows.length ? "ready" : "unsupported", account, windows };
}

function resetTime(value: unknown): string | undefined {
  const time = typeof value === "number" ? value * 1000 : Date.parse(asString(value) ?? "");
  const date = new Date(time);
  if (time > 0 && date.getUTCFullYear() < 10000) return date.toISOString();
}

function fromUsed(pool: QuotaWindow["pool"], minutes: unknown, used: unknown, reset: unknown): QuotaWindow[] {
  if ((minutes !== 300 && minutes !== 10080) || typeof used !== "number" || !Number.isFinite(used) || used < 0) return [];
  return [{ pool, minutes, remainingPercent: Math.max(0, 100 - used), resetsAt: resetTime(reset) }];
}

export function codexQuota(result: unknown, email: unknown): RunnerQuota {
  const data = record(result);
  const limits = record(record(data.rateLimitsByLimitId).codex ?? data.rateLimits);
  // Weekly-only plans can place the weekly window in primary.
  return quota([limits.primary, limits.secondary].map(record).flatMap((window) =>
    fromUsed("codex", window.windowDurationMins, window.usedPercent, window.resetsAt)), email);
}

export function grokQuota(result: unknown, email: unknown): RunnerQuota {
  const config = record(record(result).config);
  const period = record(config.currentPeriod);
  const minutes = period.type === "USAGE_PERIOD_TYPE_WEEKLY" ? 10080
    : Math.round((Date.parse(asString(period.end) ?? "") - Date.parse(asString(period.start) ?? "")) / 60000);
  return quota(fromUsed("grok", minutes, config.creditUsagePercent, period.end), email);
}

export function antigravityQuota(result: unknown): RunnerQuota {
  const data = record(result);
  if (data.status !== "SUCCESS" || typeof data.response !== "string") throw new Error("Antigravity usage unavailable");
  const windows: QuotaWindow[] = [];
  // agy usage --json encloses tab-separated rows in the response string.
  for (const row of data.response.split(/\r?\n/u)) {
    const [name, limit, value, reset] = row.split("\t");
    const pool = name === "Gemini Models" ? "gemini" : name === "Claude and GPT models" ? "claude_gpt" : undefined;
    const minutes = limit === "Weekly Limit Remaining" ? 10080 : limit === "Five Hour Limit Remaining" ? 300 : undefined;
    if (!pool || !minutes || !/^\d+(?:\.\d+)?%$/u.test(value ?? "")) continue;
    const remainingPercent = Number(value.slice(0, -1));
    if (remainingPercent <= 100) windows.push({ pool, minutes, remainingPercent, resetsAt: resetTime(reset) });
  }
  return quota(windows);
}
