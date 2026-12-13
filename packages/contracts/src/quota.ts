import { z } from "zod";

export const QuotaProviderSchema = z.enum(["codex-app-server", "grok-acp", "antigravity-acp"]);
export const QuotaWindowSchema = z.object({
  pool: z.enum(["codex", "grok", "gemini", "claude_gpt"]),
  minutes: z.union([z.literal(300), z.literal(10080)]),
  remainingPercent: z.number().min(0).max(100),
  resetsAt: z.string().datetime().optional(),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const RunnerQuotaSchema = z.object({
  status: z.enum(["ready", "auth_required", "unavailable", "unsupported", "failed"]),
  account: z.string().max(254).optional(),
  windows: z.array(QuotaWindowSchema).max(8),
});
export type RunnerQuota = z.infer<typeof RunnerQuotaSchema>;
