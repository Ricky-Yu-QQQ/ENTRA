import type { DatabaseSync } from "node:sqlite";
import type { Message } from "@entra/contracts";
import { atomic } from "./atomic.js";

// The notice is the local receipt key. Never infer a revision from the latest
// task status when processing a late response from an earlier review.
export function stageLocalReview(
  db: DatabaseSync,
  taskId: string,
  notice: Message,
  answer: Message,
) {
  const runId = answer.runId;
  if (!runId || answer.role !== "assistant") return;
  atomic(db, () => {
    const row = db
      .prepare(
        `SELECT b.revision FROM business_tasks b
      JOIN task_turns l ON l.task_id=b.id AND l.revision=b.revision AND l.role IN ('execute','supplement')
      JOIN runs r ON r.turn_id=l.turn_id AND r.id=?
      JOIN turns t ON t.id=l.turn_id AND t.agent_id=b.owner_agent_id AND t.conversation_id=b.workspace_id
      WHERE b.id=? AND b.origin_conversation_id=? AND b.workspace_id=?
      AND b.status NOT IN ('CANCELLED','FAILED')
      AND NOT EXISTS (SELECT 1 FROM work_results WHERE task_id=b.id AND revision=b.revision)`,
      )
      .get(runId, taskId, notice.conversationId, answer.conversationId);
    if (!row) return;
    const revision = Number(row.revision);
    db.prepare("INSERT INTO work_results VALUES(?,?,?,?,?)").run(
      taskId,
      revision,
      runId,
      answer.id,
      answer.content,
    );
    db.prepare("INSERT INTO review_inbox(task_id,revision) VALUES(?,?)").run(
      taskId,
      revision,
    );
    db.prepare("INSERT INTO review_notices VALUES(?,?,?)").run(
      notice.id,
      taskId,
      revision,
    );
    db.prepare("UPDATE business_tasks SET status='FOR_REVIEW' WHERE id=?").run(
      taskId,
    );
  });
}

export type ReviewSelection = { taskId: string; revision: number; messageId: string };

export function acceptLocalReport(
  db: DatabaseSync,
  message: Message,
  notices: ReadonlySet<string>,
  selected: readonly ReviewSelection[] = [],
) {
  if (
    !selected.length || !message.runId ||
    !message.replyToMessageId ||
    !notices.has(message.replyToMessageId)
  )
    return new Set<string>();
  return atomic(db, () => {
    const accepted = new Set<string>();
    const eligible =
      db.prepare(`SELECT b.id,i.revision,r.turn_id,w.message_id FROM review_notices n
      JOIN review_inbox i ON i.task_id=n.task_id AND i.revision=n.revision AND i.handled=0
      JOIN work_results w ON w.task_id=i.task_id AND w.revision=i.revision
      JOIN business_tasks b ON b.id=i.task_id AND b.revision=i.revision AND b.status='FOR_REVIEW'
      JOIN (
        SELECT id,conversation_id,run_id,reply_to_message_id,content FROM messages WHERE role='assistant'
        UNION ALL
        SELECT c.id,cm.thread_id,c.run_id,w.message_id,c.content FROM channel_messages c
        JOIN channel_members cm ON cm.channel_id=c.channel_id AND cm.agent_id=c.author_agent_id
        JOIN channel_deliveries d ON d.channel_id=c.channel_id AND d.public_message_id=c.id
        JOIN workspace_inbox w ON w.wake_id=d.task_id
          AND (d.review_notice_id IS NULL OR w.message_id=d.review_notice_id)
      ) m ON m.id=? AND m.conversation_id=b.origin_conversation_id
      JOIN runs r ON r.id=m.run_id JOIN turns t ON t.id=r.turn_id AND t.agent_id=b.owner_agent_id
      JOIN workspace_inbox inbox ON inbox.message_id=n.notice_id AND 'turn:'||inbox.wake_id=r.turn_id
      LEFT JOIN channel_deliveries cd ON 'turn:'||cd.task_id=r.turn_id
      WHERE n.notice_id=? AND m.run_id=? AND m.reply_to_message_id=? AND m.content=?
        AND (cd.review_notice_id IS NULL OR (cd.review_notice_id=n.notice_id AND cd.review_task_id=b.id AND cd.review_revision=b.revision))
        AND NOT EXISTS (SELECT 1 FROM task_turns l JOIN turns a ON a.id=l.turn_id
        WHERE l.task_id=b.id AND l.role IN ('execute','supplement') AND a.state NOT IN ('CANCELLED','FAILED','COMPLETED'))`);
    const delivery = "local:" + message.id;
    for (const notice of notices) {
      const row = eligible.get(
        message.id,
        notice,
        message.runId!,
        message.replyToMessageId!,
        message.content,
      );
      if (!row || !selected.some(item => item.taskId === row.id && item.revision === row.revision &&
        item.messageId === row.message_id)) continue;
      accepted.add(notice);
      db.prepare(
        "INSERT OR IGNORE INTO deliveries VALUES(?,?,?,'closed',?)",
      ).run(delivery, message.conversationId, message.content, message.id);
      db.prepare("INSERT INTO delivery_items VALUES(?,?,?,?)").run(
        delivery,
        row.id,
        row.revision,
        row.message_id,
      );
      db.prepare(
        "UPDATE review_inbox SET handled=1,review_turn=? WHERE task_id=? AND revision=?",
      ).run(row.turn_id, row.id, row.revision);
      db.prepare("UPDATE business_tasks SET status='COMPLETED' WHERE id=?").run(
        row.id,
      );
      for (const role of ["review", "deliver"])
        db.prepare("INSERT INTO task_turns VALUES(?,?,?,?)").run(
          row.id,
          row.turn_id,
          role,
          row.revision,
        );
    }
    if (accepted.size !== selected.length) throw Error("Stale or unavailable review selection");
    return accepted;
  });
}

// Bind a receipt to exactly the results the reviewer saw, before transport.
// A later retry may confirm those references but never add a newer revision.
export function preparePeerReport(
  db: DatabaseSync,
  runId: string,
  task: string,
  body: string,
) {
  const rows = db
    .prepare(
      `SELECT b.id,b.revision,w.message_id,b.origin_conversation_id,r.turn_id
    FROM runs r JOIN turns t ON t.id=r.turn_id
    JOIN workspace_inbox x ON 'turn:'||x.wake_id=t.id
    JOIN review_notices n ON n.notice_id=x.message_id
    JOIN business_tasks b ON b.id=n.task_id AND b.revision=n.revision
      AND b.owner_agent_id=t.agent_id AND b.origin_conversation_id=t.conversation_id
    JOIN work_results w ON w.task_id=b.id AND w.revision=b.revision
    JOIN review_inbox i ON i.task_id=b.id AND i.revision=b.revision
    WHERE r.id=? AND r.state='RUNNING' AND b.status='FOR_REVIEW' AND i.handled=0
      AND json_extract(x.result,'$.peerTask')=?`,
    )
    .all(runId, task);
  if (!rows.length) return;
  const key = "peer:" + task;
  if (
    !db
      .prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,'unknown',NULL)")
      .run(key, rows[0].origin_conversation_id, body).changes
  )
    return;
  for (const row of rows) {
    db.prepare("INSERT INTO delivery_items VALUES(?,?,?,?)").run(
      key,
      row.id,
      row.revision,
      row.message_id,
    );
    db.prepare(
      "UPDATE review_inbox SET review_turn=? WHERE task_id=? AND revision=?",
    ).run(row.turn_id, row.id, row.revision);
  }
}
