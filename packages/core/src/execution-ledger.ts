import type { TaskRun, TraceMetrics } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";

type Source = {
  taskId?: string;
  dispatchId?: string;
  parentEventId?: string;
  causalChainId?: string;
};

type Sample = Pick<
  TaskRun,
  "id" | "providerId" | "agentId" | "attempt" | "startedAt"
> & {
  host?: string;
  sources?: Source[];
  catalogBytes?: number | null;
  wakeInputs?: number;
  waits?: { id: string; state: string }[];
  preemption?: string | null;
  toolCalls?: number | null;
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

// A host owns its run IDs. A causal chain can span many runs and a single
// review can serve many chains. Never use the chain as the sample key.
export function mergeRunSnapshots<T extends Sample>(
  previous: T,
  incoming: T,
): T {
  const terminal = (s: T) =>
    ["COMPLETED", "CANCELLED", "FAILED"].includes(s.status);
  const stale = terminal(previous) && !terminal(incoming);
  const a = previous.traceMetrics,
    b = incoming.traceMetrics;
  // Completeness only breaks ties. Never transfer it to different counters
  // or treat an unavailable cache count as a reported zero.
  const sameUsage =
    a &&
    b &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    !!a.cacheHitUnavailable === !!b.cacheHitUnavailable;
  const keepMetrics =
    a &&
    (!b ||
      stale ||
      (sameUsage && !a.usagePartial && b.usagePartial) ||
      a.inputTokens > b.inputTokens ||
      a.outputTokens > b.outputTokens ||
      (a.inputTokens === b.inputTokens &&
        a.outputTokens === b.outputTokens &&
        !a.cacheHitUnavailable &&
        b.cacheHitUnavailable));
  return {
    ...(stale ? previous : incoming),
    traceMetrics: keepMetrics ? a : b,
  };
}

function uniqueRuns(samples: readonly Sample[]) {
  const runs = new Map<string, Sample>();
  for (const sample of samples) {
    const key = JSON.stringify([sample.host ?? null, sample.id]);
    const previous = runs.get(key);
    const sources = new Map(
      [...(previous?.sources ?? []), ...(sample.sources ?? [])].map((s) => [
        JSON.stringify([
          s.taskId,
          s.dispatchId,
          s.parentEventId,
          s.causalChainId,
        ]),
        s,
      ]),
    );
    runs.set(key, {
      ...(previous ? mergeRunSnapshots(previous, sample) : sample),
      sources: [...sources.values()],
    });
  }
  return runs.values();
}

// Use durable run snapshots, including cancelled runs without an assistant message.
// Never sum cumulative trace events or count a shared review once per role.
export function executionLedger(samples: readonly Sample[]) {
  let inputTokens = 0,
    outputTokens = 0,
    reportedRuns = 0,
    coveredRuns = 0,
    coveredInput = 0,
    cached = 0,
    partial = false;
  const runs = Array.from(uniqueRuns(samples), (sample) => {
    const {
      traceMetrics: m,
      id,
      providerId,
      agentId,
      attempt,
      startedAt,
      host,
      status,
      role,
      turnId,
      catalogBytes,
      wakeInputs,
      preemption,
      toolCalls,
    } = sample;
    const known =
      m &&
      !m.cacheHitUnavailable &&
      m.cachedInputTokens >= 0 &&
      m.cachedInputTokens <= m.inputTokens;
    const cachedInput = known ? m.cachedInputTokens : null;
    if (!m || m.usagePartial || (!known && m.inputTokens)) partial = true;
    inputTokens += m?.inputTokens ?? 0;
    outputTokens += m?.outputTokens ?? 0;
    if (m) reportedRuns++;
    if (known) {
      coveredRuns++;
      coveredInput += m.inputTokens;
      cached += m.cachedInputTokens;
    }
    return {
      // A full TaskRun may be passed structurally. Never forward trace steps,
      // session handles, artifact paths or unrecognized peer fields.
      id,
      providerId,
      agentId,
      attempt,
      startedAt,
      host,
      status,
      role,
      turnId,
      catalogBytes,
      wakeInputs,
      preemption,
      toolCalls,
      waits: sample.waits?.map(({ id, state }) => ({ id, state })),
      sources: sample.sources?.map(
        ({ taskId, causalChainId, parentEventId, dispatchId }) => ({
          taskId,
          causalChainId,
          parentEventId,
          dispatchId,
        }),
      ),
      input: m?.inputTokens ?? null,
      output: m?.outputTokens ?? null,
      uncachedInput: known ? m.inputTokens - m.cachedInputTokens : null,
      cachedInput,
      partial: !m || !!m.usagePartial,
    };
  });
  return {
    runs,
    inputTokens,
    outputTokens,
    partial,
    reportedRuns,
    coveredRuns,
    coveredInput,
    cachedInput: coveredRuns ? cached : null,
    uncachedInput: coveredRuns ? coveredInput - cached : null,
    cacheRate: coveredInput ? cached / coveredInput : null,
  };
}

export function taskLedger(
  db: EntraDatabase,
  id: string,
  hidden: (id: string) => boolean,
) {
  const exists = db.sqlite.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
  );
  const catalog =
    exists.get("tool_catalogs") &&
    db.sqlite.prepare("SELECT bytes FROM tool_catalogs WHERE run_id=?");
  const chain =
    exists.get("automatic_dispatches") &&
    db.sqlite.prepare(
      "SELECT dispatch_id dispatchId, parent_event_id parentEventId, causal_chain_id causalChainId FROM automatic_dispatches WHERE dispatch_id=?",
    );
  // A merged wake dispatch is keyed by the notice, not by the business
  // task. Match both the accepted revision and the wake that consumed it.
  const shared = db.sqlite.prepare(`
    SELECT DISTINCT t.task_id, w.message_id
    FROM task_turns t
    LEFT JOIN (workspace_inbox w JOIN review_notices n ON n.notice_id=w.message_id)
      ON w.wake_id=? AND n.task_id=t.task_id AND n.revision=t.revision
    WHERE t.turn_id=? AND t.role='review' ORDER BY t.task_id,w.message_id`);
  const waits = db.sqlite.prepare(
    "SELECT id,state FROM background_waits WHERE run_id=? ORDER BY id",
  );
  const rows = db.sqlite
    .prepare(
      `
 SELECT r.id,r.provider_id providerId,r.agent_id agentId,r.attempt,r.started_at startedAt,r.status,
 actual.turn_id turnId,r.task_id wakeId,
 (SELECT count(*) FROM workspace_inbox i WHERE i.wake_id=r.task_id) wakeInputs,
 (SELECT nullif(count(distinct json_extract(e.payload,'$.step.id')),0) FROM task_events e
    WHERE e.run_id=r.id AND e.type='tool_call') toolCalls,
 (SELECT json_extract(e.payload,'$.stopReason') FROM task_events e
    WHERE e.run_id=r.id AND e.type='run_cancelled' ORDER BY seq DESC LIMIT 1) preemption,
 r.trace_metrics metrics,coalesce(group_concat(distinct t.role), 'execute') role
 FROM task_runs r JOIN runs actual ON actual.id=r.id
 LEFT JOIN task_turns t ON t.turn_id=actual.turn_id AND t.task_id=?
 WHERE t.task_id IS NOT NULL OR r.task_id=?
 GROUP BY r.id ORDER BY r.started_at,r.id
 `,
    )
    .all(id, id) as unknown as (Sample & {
    metrics: string | null;
    wakeId: string;
  })[];
  const visible = rows.filter((row) => !hidden(row.id));
  const report = executionLedger(
    visible.map(({ metrics, wakeId, ...row }) => {
      const tasks = row.role?.split(",").includes("review")
        ? shared.all(wakeId, row.turnId!).map((item) => ({
            taskId: String(item.task_id),
            notice:
              typeof item.message_id === "string" ? item.message_id : undefined,
          }))
        : [{ taskId: id, notice: undefined }];
      const sources = tasks
        .filter(({ taskId }) => !hidden(taskId))
        .map(({ taskId, notice }) => {
          const origin =
            (notice && !hidden(notice) && chain?.get(notice)) ||
            chain?.get(taskId);
          return {
            taskId,
            ...(origin &&
            !hidden(String(origin.parentEventId)) &&
            !hidden(String(origin.causalChainId))
              ? origin
              : {}),
          };
        });
      return {
        ...row,
        sources,
        preemption: ["preempted_by_user", "preempted_by_immediate"].includes(
          row.preemption ?? "",
        )
          ? row.preemption
          : null,
        waits: waits
          .all(row.id)
          .filter((w) => !hidden(String(w.id)))
          .map((w) => ({ id: String(w.id), state: String(w.state) })),
        catalogBytes: catalog?.get(row.id)?.bytes as number | undefined,
        traceMetrics: metrics ? JSON.parse(metrics) : null,
      };
    }),
  );
  return {
    ...report,
    partial: report.partial || visible.length !== rows.length,
  };
}
