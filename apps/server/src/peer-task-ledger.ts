import type { DatabaseSync } from "node:sqlite";
import { WorkspaceItemIdSchema } from "@entra/contracts";
import { executionLedger, mergeRunSnapshots } from "@entra/core";
import { z } from "zod";

const tokens = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const peerSample = z.object({
  id: WorkspaceItemIdSchema,
  providerId: z.string().max(160),
  agentId: WorkspaceItemIdSchema,
  attempt: tokens,
  status: z.string().max(48),
  startedAt: z.string().max(48),
  traceMetrics: z
    .object({
      inputTokens: tokens,
      cachedInputTokens: tokens,
      outputTokens: tokens,
      cacheHitUnavailable: z.boolean().optional(),
      usagePartial: z.boolean().optional(),
    })
    .nullable(),
});

// Bad historical telemetry must not prevent reading a task or applying
// its next status update. An empty snapshot is displayed as incomplete.
function storedSamples(value: unknown) {
  try {
    const result = z.array(peerSample).max(128).safeParse(JSON.parse(String(value)));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

export function peerTaskLedger(
  db: DatabaseSync,
  source: string,
  peers: readonly { id: string; online: boolean }[],
  hidden: (id: string) => boolean,
) {
  // Origin is the local dispatch. The remote sample cannot nominate a
  // different source or host. Never read the message or its attachments.
  const rows = db
    .prepare(
      `SELECT o.id, u.samples, json_extract(o.state,'$.targetHostId') host,
        json_extract(o.state,'$.originRunId') parent,json_extract(o.state,'$.dispatch.causalChainId') chain
      FROM workspace_outgoing o
      LEFT JOIN task_runs r ON r.id=json_extract(o.state,'$.originRunId')
      LEFT JOIN peer_usage u ON u.request=o.id AND u.source=? AND u.host=json_extract(o.state,'$.targetHostId')
      WHERE coalesce(json_extract(o.state,'$.sourceTaskId'),r.task_id)=?
        AND coalesce(json_extract(o.state,'$.manual'),0)=0`,
    )
    .all(source, source);
  let gap = false;
  const samples = rows.flatMap((row) => {
    const peer = peers.find((p) => p.id === row.host);
    const parentEventId =
      typeof row.parent === "string" ? row.parent : undefined;
    if (parentEventId && hidden(parentEventId)) return [];
    if (!peer || !row.samples) {
      gap = true;
      return [];
    }
    const runs = storedSamples(row.samples);
    if (!peer.online || !runs.length || runs.length >= 128) gap = true;
    const origin = {
      dispatchId: String(row.id),
      parentEventId,
      causalChainId:
        typeof row.chain === "string" && !hidden(row.chain)
          ? row.chain
          : undefined,
    };
    return runs.map((run) => ({ ...run, host: peer.id, sources: [origin] }));
  });
  const report = executionLedger(samples);
  return { ...report, partial: report.partial || gap };
}

export function savePeerUsage(
  db: DatabaseSync,
  request: string,
  source: string,
  host: string,
  usage: z.infer<typeof peerSample>[],
) {
  const previous = db
    .prepare("SELECT samples FROM peer_usage WHERE request=?")
    .get(request);
  const retained = new Map<string, z.infer<typeof peerSample>>();
  const prior = previous
    ? storedSamples(previous.samples)
    : [];
  for (const run of [...prior, ...usage]) {
    const old = retained.get(run.id);
    retained.set(run.id, old ? mergeRunSnapshots(old, run) : run);
  }
  const samples = [...retained.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 128);
  db.prepare(
    `INSERT INTO peer_usage(request,source,host,samples) VALUES(?,?,?,?)
          ON CONFLICT(request) DO UPDATE SET samples=excluded.samples`,
  ).run(request, source, host, JSON.stringify(samples));
}
