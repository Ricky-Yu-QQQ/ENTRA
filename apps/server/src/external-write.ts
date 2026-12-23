import { z } from "zod";
import type { ConnectorService } from "./connectors.js";
import { createHash, randomUUID } from "node:crypto";
import { ServiceError } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";

export const writeRequestHint =
  " Use a new UUID requestId for each independent request, even with identical content. Reuse it only for retries of that request.";

export class ProviderRejection extends ServiceError {
  constructor(readonly httpStatus: number) {
    super(
      httpStatus,
      "Provider rejected the operation (HTTP " +
        httpStatus +
        "). Correct the request and use a new requestId.",
    );
  }
}

export function connectorOperationId(
  agent: string,
  digest: string,
  requestId?: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        agent,
        requestId ? "request" : "legacy",
        requestId ?? digest,
      ]),
    )
    .digest("hex");
}

export async function externalWrite(
  db: EntraDatabase,
  request: {
    kind: string;
    requestId: string;
    digest: string;
    taskId?: string;
    check?: z.infer<typeof verification>;
  },
  send: () => Promise<unknown>,
) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const row = db.createExternalAction({
    id,
    kind: request.kind,
    idempotencyKey: "connector:" + request.requestId,
    taskId: request.taskId,
    payload: {
      digest: request.digest,
      version: 1,
      phase: "sending",
      check: request.check,
    },
    createdAt: now,
    updatedAt: now,
  });
  const uncertain = () =>
    new ServiceError(
      409,
      "结果未知，待核实。请检查原操作，勿重复发送。 " + row.id,
    );
  if (row.id !== id) {
    if (row.payload.digest !== request.digest || row.kind !== request.kind)
      throw new ServiceError(409, "External request conflict");
    if (
      row.status === "failed" &&
      row.result?.phase === "rejected" &&
      typeof row.result.httpStatus === "number"
    )
      throw new ProviderRejection(row.result.httpStatus);
    if (row.status === "completed")
      return { alreadyCompleted: true, actionId: row.id, receipt: row.result };
    throw uncertain();
  }
  try {
    const value = await send();
    const ref =
      value && typeof value === "object" && "id" in value
        ? value.id
        : undefined;
    const receipt =
      typeof ref === "number" ||
      (typeof ref === "string" && /^[a-z0-9_-]{1,100}$/i.test(ref))
        ? ref
        : undefined;
    if (
      !db.updateExternalAction(id, {
        status: "completed",
        result: { phase: "confirmed", version: 2, receipt },
        updatedAt: new Date().toISOString(),
      })
    )
      throw uncertain();
    return value;
  } catch (error) {
    if (error instanceof ProviderRejection) {
      db.updateExternalAction(id, {
        status: "failed",
        result: { phase: "rejected", version: 2, httpStatus: error.httpStatus },
        updatedAt: new Date().toISOString(),
      });
      throw error;
    }
    throw uncertain();
  }
}

export function actionSummary(
  row: ReturnType<EntraDatabase["createExternalAction"]>,
): import("@entra/contracts").ExternalActionSummary {
  if (row.status === "failed" && row.result?.phase === "rejected")
    return {
      actionId: row.id,
      kind: row.kind,
      version: 2,
      phase: "rejected",
      canRetry: false,
      lastCheckedAt: null,
    };
  const confirmed = row.status === "completed";
  const check = verification.safeParse(row.payload.check);
  const version = Number(row.result?.version ?? (confirmed ? 2 : 1));
  const lastCheckedAt =
    typeof row.result?.lastCheckedAt === "string"
      ? row.result.lastCheckedAt
      : null;
  return {
    actionId: row.id,
    kind: row.kind,
    version,
    phase: confirmed ? "confirmed" : "unknown",
    canRetry: false,
    lastCheckedAt,
    ...(!confirmed && check.success ? { canCheck: true } : {}),
  };
}

const source = { agent: z.string().min(1), account: z.string().min(1) };
const verification = z.discriminatedUnion("type", [
  z.object({ ...source, type: z.literal("gmail") }),
  z.object({
    ...source,
    type: z.literal("merge"),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    number: z.number().int().positive(),
    sha: z.string().regex(/^[a-f0-9]{40}$/i),
  }),
]);

// A missing search result is inconclusive. In particular Gmail search may
// lag delivery and a PR can change heads while the original PUT is in flight.
export async function checkExternalAction(
  db: EntraDatabase,
  service: ConnectorService,
  id: string,
  version: number,
) {
  const row = db.getExternalAction(id);
  if (
    !row ||
    row.status !== "pending" ||
    !row.idempotencyKey.startsWith("connector:") ||
    actionSummary(row).version !== version
  )
    throw new ServiceError(409, "Refresh this action before checking it again");
  const check = verification.safeParse(row.payload.check);
  if (!check.success)
    throw new ServiceError(409, "Manual verification required");
  const ref = check.data;
  const kind = ref.type === "merge" ? "github" : "gmail";
  const repository = ref.type === "merge" ? ref.repository : undefined;
  const authorize = () =>
    service.authorize(ref.agent, ref.account, kind, false, repository);
  authorize();
  const path =
    ref.type === "merge"
      ? "/repos/" + ref.repository + "/pulls/" + ref.number
      : "/users/me/messages?maxResults=2&q=" +
        encodeURIComponent(
          "in:sent rfc822msgid:" +
            row.idempotencyKey.slice("connector:".length) +
            "@entra.invalid",
        );
  let receipt: string | undefined;
  try {
    const value = await service.request(
      ref.agent,
      ref.account,
      kind,
      false,
      repository,
      path,
      undefined,
      AbortSignal.timeout(15000),
      () => {
        authorize();
        return true;
      },
      "GET",
    );
    if (ref.type === "merge") {
      const match = z
        .object({
          merged: z.literal(true),
          head: z.object({ sha: z.literal(ref.sha) }),
          merge_commit_sha: z.string().regex(/^[a-f0-9]{40}$/i),
        })
        .safeParse(value);
      if (match.success) receipt = match.data.merge_commit_sha;
    } else {
      const match = z
        .object({
          messages: z
            .array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) }))
            .length(1),
        })
        .safeParse(value);
      if (match.success) receipt = match.data.messages[0].id;
    }
  } catch {
    /* Keep the indeterminate state on provider failures. */
  }
  authorize();
  const now = new Date().toISOString();
  const result = {
    phase: receipt ? "confirmed" : "unknown",
    receipt,
    lastCheckedAt: now,
    version: version + 1,
  };
  const changed = db.sqlite
    .prepare(
      `UPDATE external_actions SET result=?,status=?,updated_at=?
 WHERE id=? AND status='pending' AND COALESCE(json_extract(result,'$.version'),1)=?`,
    )
    .run(
      JSON.stringify(result),
      receipt ? "completed" : "pending",
      now,
      id,
      version,
    );
  if (!changed.changes) throw new ServiceError(409, "Action already checked");
  return actionSummary(db.getExternalAction(id)!);
}
