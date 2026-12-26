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
    SELECT m.id,CASE WHEN c.kind IN ('side','task') THEN m.conversation_id END conversation_id,r.id AS run FROM origin o JOIN turn_metadata m ON m.id=o.id
    LEFT JOIN run_metadata r ON r.task_id=m.id
    LEFT JOIN conversation_threads c ON c.id=m.conversation_id`,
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
    // A private intake and its review can run in a public main thread.
    if (runs.size) {
      for (const file of db.prepare(`SELECT run_key run_id, json_extract(a.value,'$.id') file FROM
        (SELECT id AS run_key,artifacts FROM run_metadata WHERE artifacts!='[]') r, json_each(r.artifacts) a`).all())
        if (runs.has(String(file.run_id))) files.add(String(file.file));
    }
    // Preserve files explicitly delivered in a visible conversation.
    if (files.size) {
      for (const row of db
        .prepare(
          `SELECT m.conversation_id,m.run_id,json_extract(m.assistant_interaction,'$.traceRunId') trace,json_extract(m.assistant_interaction,'$.peerConversationId') peer,json_extract(a.value,'$.id') id
          FROM messages m,json_each(m.artifacts) a WHERE m.artifacts!='[]'`,
        )
        .all())
        if (!threads.has(String(row.conversation_id)) && !threads.has(String(row.peer)) && !runs.has(String(row.run_id)) && !runs.has(String(row.trace)))
          files.delete(String(row.id));
    }
    changes = next;
  }
  const hiddenId = (id: string) => tasks.has(id) || threads.has(id) || runs.has(id) || files.has(id);
  return {
    visibleTasks<T extends { id: string }>(items: T[]): T[] {
      if (!items.length) return [];
      current();
      return items.filter(item => !hiddenId(item.id));
    },
    hiddenMessageSources() {
      current();
      return [...runs, ...threads];
    },
    hidden(id?: string | null) {
      if (!id) return false;
      current();
      return hiddenId(id);
    },
    visible(event: TaskEvent) {
      current();
      const msg = event.payload.message as {runId?:string; assistantInteraction?:{traceRunId?:string;peerConversationId?:string}} | undefined;
      if (runs.has(msg?.runId ?? "") || runs.has(msg?.assistantInteraction?.traceRunId ?? "") ||
          threads.has(msg?.assistantInteraction?.peerConversationId ?? "")) return false;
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
