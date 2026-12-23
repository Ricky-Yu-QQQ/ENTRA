import type { TaskRun, TraceMetrics } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";

type Sample = Pick<
  TaskRun,
  "id" | "providerId" | "agentId" | "attempt" | "startedAt"
> & {
  host?: string;
  status: string;
  role?: string;
  turnId?: string;
  traceMetrics?: Pick<
    TraceMetrics,
    | "inputTokens"
    | "cachedInputTokens"
    | "outputTokens"
    | "cacheHitUnavailable"
    | "usagePartial"
  > | null;
};

// Use durable run snapshots, including cancelled runs without an assistant message.
// Never sum cumulative trace events or count a shared review once per role.
export function executionLedger(samples: readonly Sample[]) {
  let inputTokens = 0,
    outputTokens = 0,
    coveredInput = 0,
    cached = 0,
    partial = false;
  const runs = Array.from(
    new Map(samples.map((s) => [JSON.stringify([s.host ?? null,s.id]), s])).values(),
    (sample) => {
      const { traceMetrics: m, ...run } = sample;
      const known =
        m &&
        !m.cacheHitUnavailable &&
        m.cachedInputTokens >= 0 &&
        m.cachedInputTokens <= m.inputTokens;
      const cachedInput = known ? m.cachedInputTokens : null;
      if (!m || m.usagePartial || (!known && m.inputTokens)) partial = true;
      inputTokens += m?.inputTokens ?? 0;
      outputTokens += m?.outputTokens ?? 0;
      if (known) {
        coveredInput += m.inputTokens;
        cached += m.cachedInputTokens;
      }
      return {
        ...run,
        input: m?.inputTokens ?? null,
        output: m?.outputTokens ?? null,
        cachedInput,
        partial: !m || !!m.usagePartial,
      };
    },
  );
  return {
    runs,
    inputTokens,
    outputTokens,
    partial,
    coveredInput,
    cachedInput: coveredInput ? cached : null,
    uncachedInput: coveredInput ? coveredInput - cached : null,
    cacheRate: coveredInput ? cached / coveredInput : null,
  };
}

export function taskLedger(
  db: EntraDatabase,
  id: string,
  hidden: (id: string) => boolean,
) {
  const rows = db.sqlite
    .prepare(
      `
 SELECT r.id,r.provider_id providerId,r.agent_id agentId,r.attempt,r.started_at startedAt,r.status,
 actual.turn_id turnId,r.trace_metrics metrics,coalesce(group_concat(distinct t.role), 'execute') role
 FROM task_runs r JOIN runs actual ON actual.id=r.id
 LEFT JOIN task_turns t ON t.turn_id=actual.turn_id AND t.task_id=?
 WHERE t.task_id IS NOT NULL OR r.task_id=?
 GROUP BY r.id ORDER BY r.started_at,r.id
 `,
    )
    .all(id, id) as unknown as (Sample & { metrics: string | null })[];
  const visible = rows.filter((row) => !hidden(row.id));
  const report = executionLedger(
    visible.map(({ metrics, ...row }) => ({
      ...row,
      traceMetrics: metrics ? JSON.parse(metrics) : null,
    })),
  );
  return {
    ...report,
    partial: report.partial || visible.length !== rows.length,
  };
}
