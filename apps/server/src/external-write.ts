import { randomUUID } from "node:crypto";
import { ServiceError } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";

export async function externalWrite(
  db: EntraDatabase,
  request: { kind: string; requestId: string; digest: string; taskId?: string },
  send: () => Promise<unknown>,
) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const row = db.createExternalAction({
    id,
    kind: request.kind,
    idempotencyKey: "connector:" + request.requestId,
    taskId: request.taskId,
    payload: { digest: request.digest, version: 1, phase: "sending" },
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
  } catch {
    throw uncertain();
  }
}

export function actionSummary(row: ReturnType<EntraDatabase["createExternalAction"]>): import("@entra/contracts").ExternalActionSummary {
  const confirmed=row.status==="completed";
  return {actionId:row.id,kind:row.kind,version:confirmed?2:1,phase:confirmed?"confirmed":"unknown",canRetry:false,lastCheckedAt:null};
}
