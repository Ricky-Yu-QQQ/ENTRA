import type { TaskRun } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";

// A retried attempt has a new run ID. Its conversation, member and original
// turn remain fixed. Never borrow a receipt from a sibling or another turn.
export function firstReceipt(database: EntraDatabase, run: TaskRun) {
  const sql = database.sqlite;
  const key = "ack:" + run.taskId;
  const receipt = () =>
    sql.prepare("SELECT * FROM first_receipts WHERE id=?").get(key);
  function required() {
    if (!database.unified) return false;
    const kind = database.getThread(run.conversationId)?.kind;
    if (kind === "side" || kind === "task") return false;
    const turn = sql
      .prepare(
        `SELECT source FROM turns WHERE id=? AND agent_id=? AND conversation_id=?`,
      )
      .get("turn:" + run.taskId, run.agentId, run.conversationId);
    return (
      turn?.source === "chat" ||
      (turn?.source === "channel" &&
        (database.getChannelDelivery(run.taskId)?.depth ?? -1) >= 0)
    );
  }
  function check() {
    if (!required()) return;
    if (
      !sql
        .prepare(
          `UPDATE first_receipts SET first_action_at=coalesce(first_action_at,?)
       WHERE id=? AND state='accepted'`,
        )
        .run(Date.now(), key).changes
    )
      throw new ServiceError(
        409,
        "Acknowledgement required. Call send_to_user with kind ack in the original chat. Describe your part and next step, then retry this action.",
      );
  }
  function submit(
    body: string,
    publish: (key: string) => { messageId: string },
  ) {
    if (!required()) return publish(key);
    const prior = receipt();
    if (prior?.state === "accepted" && prior.body !== body)
      throw new ServiceError(
        409,
        "Acknowledgement already reserved for this request",
      );
    if (prior?.state === "accepted") return publish(key);
    if (prior && Number(prior.attempts) >= 2)
      throw new ServiceError(
        409,
        "Confirmation failed twice. Check the original chat and restart the request.",
      );
    sql
      .prepare(
        `INSERT INTO first_receipts(id,body,state,attempts,called_at) VALUES(?,?,'unknown',1,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body,state='unknown',attempts=attempts+1`,
      )
      .run(key, body, Date.now());
    return database.transaction(() => {
      const result = publish(key);
      sql
        .prepare(
          "UPDATE first_receipts SET state='accepted',accepted_at=? WHERE id=?",
        )
        .run(Date.now(), key);
      return result;
    });
  }
  return { check, submit };
}
