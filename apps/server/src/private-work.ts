import type { TaskEvent } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";

// The user-facing API must not grant access just because a peer chose a Bot
// owned by this host. Rebuild from durable origins, including resumed reports.
export function privateWork(database: () => EntraDatabase) {
  let changes = -1;
  const tasks = new Set<string>(),
    threads = new Set<string>();
  const runs = new Set<string>(),
    files = new Set<string>();
  function current() {
    const db = database().sqlite;
    const next = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    if (changes === next) return;
    const rows = db
      .prepare(
        `WITH RECURSIVE origin(id) AS (
      SELECT task_id FROM workspace_incoming WHERE json_extract(request,'$.manual')=1
      UNION SELECT m.task_id FROM assistant_messages m JOIN manual_messages x ON x.id=m.id
      UNION SELECT wake_id FROM workspace_inbox WHERE json_extract(result,'$.peerTask') IS NOT NULL
      UNION SELECT p.task_id FROM task_plans p JOIN run_metadata r ON r.id=p.origin_run_id JOIN origin o ON r.task_id=o.id
      UNION SELECT m.task_id FROM assistant_messages m JOIN origin o ON o.id=m.target_task_id
    )
    SELECT m.id,m.conversation_id,r.id AS run FROM origin o JOIN turn_metadata m ON m.id=o.id
    LEFT JOIN run_metadata r ON r.task_id=m.id
    WHERE EXISTS(SELECT 1 FROM task_plans WHERE task_id=m.id)
       OR EXISTS(SELECT 1 FROM conversation_threads c WHERE c.id=m.conversation_id AND c.kind='side')`,
      )
      .all();
    tasks.clear();
    threads.clear();
    runs.clear();
    files.clear();
    const artifacts =
      db.prepare(`SELECT json_extract(a.value,'$.id') id FROM messages m,json_each(m.artifacts) a
      WHERE m.conversation_id=? UNION SELECT json_extract(a.value,'$.id') FROM run_metadata r,json_each(r.artifacts) a
      WHERE r.conversation_id=?`);
    for (const row of rows) {
      tasks.add(String(row.id));
      if (row.run) runs.add(String(row.run));
      if (!row.conversation_id || threads.has(String(row.conversation_id)))
        continue;
      const thread = String(row.conversation_id);
      threads.add(thread);
      for (const item of artifacts.all(thread, thread))
        files.add(String(item.id));
    }
    // Preserve files explicitly delivered in a visible conversation.
    if (files.size) {
      for (const row of db
        .prepare(
          `SELECT m.conversation_id,json_extract(a.value,'$.id') id
          FROM messages m,json_each(m.artifacts) a WHERE m.artifacts!='[]'`,
        )
        .all())
        if (!threads.has(String(row.conversation_id)))
          files.delete(String(row.id));
    }
    changes = next;
  }
  return {
    hidden(id?: string | null) {
      if (!id) return false;
      current();
      return tasks.has(id) || threads.has(id) || runs.has(id) || files.has(id);
    },
    visible(event: TaskEvent) {
      current();
      const thread = event.payload.thread as { id?: string } | undefined;
      return (
        !tasks.has(event.taskId ?? "") &&
        !runs.has(event.runId ?? "") &&
        !threads.has(event.conversationId ?? "") &&
        !threads.has(thread?.id ?? "")
      );
    },
  };
}
