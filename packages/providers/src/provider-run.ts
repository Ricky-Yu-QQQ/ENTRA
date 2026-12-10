import { randomUUID } from "node:crypto";
import type { ApprovalAnswer, ArtifactRef } from "@entra/contracts";
import type { ApprovalDecision, PlanEntry, ProviderEvent, ProviderEventHandler, ProviderTraceMetrics, ToolStatus } from "./types.js";

type WithoutContext<Event> = Event extends ProviderEvent ? Omit<Event, "sessionId" | "runId"> : never;
export type RunEvent = WithoutContext<ProviderEvent>;
export type TerminalEvent = Extract<RunEvent, { type: "run_finished" | "run_failed" | "run_cancelled" }>;
export type ApprovalResponder = (decision: ApprovalDecision | "cancelled", answers?: Record<string, ApprovalAnswer>) => void | Promise<void>;

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export class ProviderRun {
  readonly id: string;
  readonly startedAt = performance.now();
  readonly approvals = new Map<string, ApprovalResponder>();
  readonly artifacts: ArtifactRef[] = [];
  private firstTokenAt?: number;
  private usage: Partial<TokenUsage> = {};

  constructor(id?: string) {
    this.id = id ?? randomUUID();
  }

  markText(): boolean {
    if (this.firstTokenAt !== undefined) return false;
    this.firstTokenAt = performance.now();
    return true;
  }

  updateUsage(usage: Partial<TokenUsage>): void {
    if (usage.inputTokens !== undefined) {
      // Each input token snapshot needs its own cache count.
      delete this.usage.cachedInputTokens;
    }
    this.usage = { ...this.usage, ...usage };
  }

  metrics(): ProviderTraceMetrics {
    const now = performance.now();
    const { inputTokens, cachedInputTokens, outputTokens = 0 } = this.usage;
    const generationMs = now - (this.firstTokenAt ?? now);
    return {
      inputTokens: inputTokens ?? 0,
      outputTokens,
      ttftMs: this.firstTokenAt === undefined ? 0 : this.firstTokenAt - this.startedAt,
      outputTokensPerSec: generationMs > 0 ? outputTokens * 1_000 / generationMs : 0,
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(cachedInputTokens === undefined || inputTokens === undefined ? {} : {
        cacheHitRate: inputTokens > 0 ? Math.min(1, cachedInputTokens / inputTokens) : 0,
      }),
      durationMs: now - this.startedAt,
    };
  }

  async resolveApproval(id: string, decision: ApprovalDecision, answers?: Record<string, ApprovalAnswer>): Promise<void> {
    const respond = this.approvals.get(id);
    if (!respond) throw new Error(`Unknown or resolved approval: ${id}`);
    await respond(decision, answers);
    this.approvals.delete(id);
  }

  clearApprovals(cancel: boolean): void {
    if (cancel) for (const respond of this.approvals.values()) {
      // Cancellation may race with the runner closing its input stream.
      void Promise.resolve().then(() => respond("cancelled")).catch(() => undefined);
    }
    this.approvals.clear();
  }
}

export function dispatch(handlers: Set<ProviderEventHandler>, sessionId: string, run: ProviderRun, event: RunEvent): void {
  const message: ProviderEvent = { ...event, sessionId, runId: run.id };
  for (const handler of [...handlers]) {
    try {
      handler(message);
    } catch {
      // Subscribers are independent from the provider's stream.
    }
  }
}

export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function toolStatus(value: unknown): ToolStatus | undefined {
  switch (value) {
    case "in_progress":
    case "inProgress":
    case "running": return "running";
    case "interrupted":
    case "declined":
    case "cancelled": return "cancelled";
    case "pending":
    case "completed":
    case "failed": return value;
    default: return undefined;
  }
}

export function planStatus(value: unknown): PlanEntry["status"] {
  if (value === "inProgress" || value === "in_progress") return "in_progress";
  return value === "completed" ? "completed" : "pending";
}
