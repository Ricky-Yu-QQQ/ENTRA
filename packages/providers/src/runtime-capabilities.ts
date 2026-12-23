import type { ProviderCapabilities } from "@entra/contracts";

type Support = "verified" | "unsupported" | "unknown";
export interface RuntimeCapabilities {
  sessionResume: Support;
  fork: Support;
  resumePromptUpdate: "replace" | "append" | "create_only" | "unknown";
  nativeCompaction: { observable: Support; triggerable: Support };
  immediateSteer: Support;
  cancellation: {
    request: Support;
    confirmed: Support;
    afterCancelResume: "safe" | "rebuild" | "unknown";
  };
  usageMetrics: {
    counter: "cumulative" | "delta" | "mixed" | "unknown";
    cache: Support;
  };
  tools: { observable: Support; interceptable: Support };
  ephemeralBackgroundRun: Support;
}

// Use the current handshake, including version opt-outs. Never infer a sandbox
// or permission to re-use an interrupted thread from mere protocol support.
export function runtimeCapabilities(
  driver: string,
  caps: Partial<ProviderCapabilities>,
  evidence: { isolatedProbe?: boolean; compactRpc?: boolean } = {},
): RuntimeCapabilities {
  const codex = driver === "codex-app-server";
  const agy = driver === "antigravity-acp";
  const grok = driver === "grok-acp";
  const known = codex || agy || grok;
  const flag = (value?: boolean): Support =>
    value === undefined ? "unknown" : value ? "verified" : "unsupported";
  return {
    sessionResume: flag(caps.supportsResume),
    fork: codex ? "verified" : "unknown",
    resumePromptUpdate: grok ? "create_only" : "unknown",
    nativeCompaction: {
      observable: codex ? "verified" : "unknown",
      triggerable: flag(evidence.compactRpc),
    },
    immediateSteer: flag(
      caps.supportsSteer === false
        ? false
        : codex || agy
          ? caps.supportsSteer
          : undefined,
    ),
    cancellation: {
      request: known ? "verified" : "unknown",
      confirmed: codex ? "verified" : "unknown",
      afterCancelResume: "unknown",
    },
    usageMetrics: {
      counter: codex ? "mixed" : "unknown",
      cache: caps.reportsCacheMetrics ? "verified" : "unknown",
    },
    tools: {
      observable: known ? "verified" : "unknown",
      interceptable: "unknown",
    },
    ephemeralBackgroundRun: flag(evidence.isolatedProbe),
  };
}

export interface CounterSample {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}
const zero = (): CounterSample => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
});

// The first cumulative event after reopening may include the entire history.
// Preserve only provable increments and never sum two cumulative snapshots.
export class UsageCounter {
  private accumulated = zero();
  private partial = false;
  constructor(public previous?: CounterSample) {}
  reset() {
    this.previous = zero();
  }
  snapshot(total: CounterSample, last?: CounterSample) {
    const previous = this.previous;
    if (
      previous &&
      (total.inputTokens < previous.inputTokens ||
        total.outputTokens < previous.outputTokens)
    ) {
      // An unannounced decrease may be an out-of-order event. Keep the high water mark.
      this.partial = true;
      return { ...this.accumulated, partial: true };
    }
    this.previous = total;
    const delta = previous
      ? {
          inputTokens: total.inputTokens - previous.inputTokens,
          outputTokens: total.outputTokens - previous.outputTokens,
          cachedInputTokens:
            total.cachedInputTokens === undefined ||
            previous.cachedInputTokens === undefined
              ? undefined
              : total.cachedInputTokens - previous.cachedInputTokens,
        }
      : last;
    if (!delta) this.partial = true;
    else {
      this.accumulated.inputTokens += delta.inputTokens;
      this.accumulated.outputTokens += delta.outputTokens;
      if (
        delta.cachedInputTokens === undefined ||
        delta.cachedInputTokens < 0 ||
        delta.cachedInputTokens > delta.inputTokens
      )
        delete this.accumulated.cachedInputTokens;
      else if (this.accumulated.cachedInputTokens !== undefined)
        this.accumulated.cachedInputTokens += delta.cachedInputTokens;
    }
    return { ...this.accumulated, partial: this.partial };
  }
}
