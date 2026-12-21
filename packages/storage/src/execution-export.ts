import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrations, runMigrations } from "./migrations.js";

// This is a structural fixture, never a restorable production backup.
// Select only relationship columns. All free text, paths and credentials
// are omitted. No ATTACH, source backup, raw SQL dump or external calls.
const projection = {
  providers: "id",
  agents: "id provider_id project_id",
  conversations: "id agent_id project_id active_run_id",
  conversation_spaces: "id",
  conversation_threads:
    "id space_id kind parent_thread_id branch_message_id archived_at workspace_origin auto_archive",
  tasks:
    "id agent_id conversation_id source status priority attempt_count max_attempts lease_owner lease_expires_at",
  agent_sessions: "id agent_id provider_id external_session_id",
  task_runs:
    "id task_id agent_id conversation_id provider_id attempt session_id status finished_at artifacts",
  messages:
    "id run_id conversation_id seq role artifacts reply_to_message_id assistant_interaction",
  task_events: "seq id task_id run_id conversation_id",
  external_actions: "id idempotency_key status approval_id task_id",
  approvals: "id task_id run_id conversation_id status idempotency_key",
  routines: "id agent_id enabled",
  cognition_routine_tasks: "task_id routine_id",
  assistant_messages:
    "id dedupe_key sender_run_id recipient_agent_id recipient_project_id artifact_ids task_id delivered_run_id reply_message_id reply_attempt reply_delivered_run_id route target_task_id expects_reply steered_run_id prompt_message_id",
  task_plans: "task_id origin_run_id source_task_id depends_on",
  channels: "id space_id lead_agent_id archived_at",
  channel_members: "channel_id agent_id thread_id",
  channel_messages:
    "id channel_id seq author_agent_id reply_to_message_id run_id artifacts",
  channel_deliveries:
    "task_id channel_id root_message_id prompt_message_id public_message_id depth",
  background_waits: "id conversation_id run_id state",
  workspace_inbox: "message_id wake_id",
  workspace_follow_ups: "host_id id task_id",
  workspace_incoming: "host_id id task_id",
  workspace_outgoing: "id conversation_id agent_id dedupe_key",
  workspace_reply_log: "task origin status",
  bot_receipts: "id owner thread request target status notify",
  mail_stream:
    "key workspace peer direction scope target bound received reviewed",
  mail_entry: "stream position id body activated processing result",
  mail_execution: "task stream request run operation verification",
  mail_result_files: "workspace peer request remote local",
  mail_outbox: "workspace peer id action state attempts",
};
const codes = new Set(
  "task chat automation CREATED QUEUED RUNNING WAITING_USER WAITING_APPROVAL WAITING_EXTERNAL RETRYING COMPLETED FAILED CANCELLED low medium high urgent main side channel bot user assistant system tool legacy message follow_up pending approved denied rejected cancelled resolved waiting started completed finished failed timeout queued unknown delivered confirmed none merged withdraw read result_ack channel_ack channel_write bot_note bot_reply in out not_executed".split(
    " ",
  ),
);
const categorical = new Set(
  "source status state kind workspace_origin role route priority processing result verification action direction".split(
    " ",
  ),
);
const numeric = new Set(
  "seq position attempt_count max_attempts attempt depth enabled expects_reply reply_attempt activated notify bound received reviewed attempts auto_archive".split(
    " ",
  ),
);
const stamp = "2000-01-01T00:00:00.000Z";

export function exportFixture(
  input: string,
  expected: 38 | 39,
  directory: string,
) {
  const src = new DatabaseSync(input, { readOnly: true });
  const dst = new DatabaseSync(":memory:");
  const ids = new Map<string, string>();
  const placeholders = new Set<string>();
  function alias(value: unknown) {
    if (typeof value !== "string") throw Error("Invalid relationship");
    if (!ids.has(value)) ids.set(value, "ref-" + (ids.size + 1));
    return ids.get(value)!;
  }
  function sanitize(table: string, key: string, value: unknown): SQLInputValue {
    if (value === null) return null;
    if (numeric.has(key)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw Error("Invalid counter");
      return value;
    }
    if (categorical.has(key)) {
      if (typeof value !== "string" || !codes.has(value))
        throw Error("Unsupported category: " + table + "." + key);
      return value;
    }
    if (key.endsWith("_at")) return stamp;
    if (key === "body")
      return JSON.stringify({
        request: JSON.parse(String(value)).request === true,
      });
    if (key === "assistant_interaction") {
      const info = JSON.parse(String(value));
      return JSON.stringify({
        kind: info?.kind === "reply" ? "reply" : "other",
      });
    }
    if (key === "depends_on" || key === "artifact_ids")
      return JSON.stringify(JSON.parse(String(value)).map(alias));
    if (key === "artifacts")
      return JSON.stringify(
        JSON.parse(String(value)).map((item: { id: string }) => {
          const id = alias(item.id);
          placeholders.add(id);
          return {
            id,
            path: id,
            name: id,
            kind: "file",
            mimeType: "application/octet-stream",
            sizeBytes: 0,
            createdAt: stamp,
          };
        }),
      );
    return alias(value);
  }
  try {
    src.exec(
      "PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN",
    );
    if (src.prepare("PRAGMA user_version").get()?.user_version !== expected)
      throw Error("Unexpected source version");
    if (expected === 39) runMigrations(dst);
    else {
      for (const migration of migrations)
        if (migration.version <= 38) dst.exec(migration.sql);
      dst.exec("PRAGMA user_version=38");
    }
    dst.exec("BEGIN; PRAGMA defer_foreign_keys=ON");
    for (const [table, names] of Object.entries(projection)) {
      if (table === "cognition_routine_tasks") {
        if (
          !src
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cognition_routine_tasks'",
            )
            .get()
        )
          continue;
        dst.exec(
          "CREATE TABLE cognition_routine_tasks(task_id TEXT PRIMARY KEY REFERENCES tasks(id),routine_id TEXT REFERENCES routines(id))",
        );
      }
      const fields = names.split(" ");
      const defaults = new Map<string, SQLInputValue>();
      for (const row of dst.prepare("PRAGMA table_info(" + table + ")").all()) {
        const key = String(row.name);
        if (fields.includes(key) || !row.notnull || row.dflt_value !== null)
          continue;
        defaults.set(
          key,
          row.type === "INTEGER" ? 0 : key.endsWith("_at") ? stamp : "{}",
        );
      }
      const columns = [...fields, ...defaults.keys()];
      const write = dst.prepare(
        "INSERT INTO " +
          table +
          "(" +
          columns.join(",") +
          ") VALUES(" +
          columns.map(() => "?").join(",") +
          ")",
      );
      const read = src.prepare("SELECT " + fields.join(",") + " FROM " + table);
      for (const row of read.iterate()) {
        write.run(
          ...fields.map((key) => sanitize(table, key, row[key])),
          ...defaults.values(),
        );
      }
    }
    src.exec("ROLLBACK");
    dst.exec("COMMIT");
    if (
      dst.prepare("PRAGMA foreign_key_check").get() ||
      dst.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok"
    )
      throw Error("Invalid export");
    mkdirSync(directory, { mode: 0o700 });
    for (const id of placeholders)
      writeFileSync(join(directory, id), "", { flag: "wx", mode: 0o600 });
    dst.prepare("VACUUM INTO ?").run(join(directory, "snapshot.sqlite"));
  } finally {
    src.close();
    dst.close();
  }
}
