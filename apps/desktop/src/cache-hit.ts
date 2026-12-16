import type { TraceMetrics } from "@entra/contracts";
import { language } from "./preferences";

// A cache count larger than input may be exclusive. Without the provider's
// denominator neither adding the counters nor clamping the ratio is reliable.
export function cacheHitLabel(metrics: Pick<TraceMetrics, "inputTokens" | "cachedInputTokens" | "cacheHitUnavailable">) {
  const { inputTokens, cachedInputTokens, cacheHitUnavailable } = metrics;
  if (cacheHitUnavailable || !inputTokens || cachedInputTokens == null || cachedInputTokens > inputTokens) return "—";
  return (cachedInputTokens * 100 / inputTokens).toLocaleString(language(), { maximumFractionDigits: 1 }) + "%";
}
