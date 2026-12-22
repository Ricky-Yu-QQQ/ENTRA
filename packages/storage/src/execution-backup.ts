import { tmpdir } from "node:os";
import { runMigrations } from "./migrations.js";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalFileStore } from "./file-store.js";
import { inventory } from "./execution-upgrade.js";

export function withDatabaseCopy<T>(
  source: DatabaseSync,
  use: (copy: DatabaseSync, path: string) => T,
): T {
  const root = mkdtempSync(join(tmpdir(), "entra-check-"));
  try {
    const path = join(root, "check.sqlite");
    source.prepare("VACUUM INTO ?").run(path);
    const copy = new DatabaseSync(path);
    try {
      copy.exec("PRAGMA foreign_keys=ON");
      return use(copy, path);
    } finally {
      copy.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The caller holds the daemon lock. Never back up just the main file: recent
// commits can still be in the WAL. Publish only a checked, self-contained copy.
export function backupExecutionSource(db: DatabaseSync, files: LocalFileStore) {
  return snapshotExecution(db, files, false);
}

function snapshotExecution(
  db: DatabaseSync,
  files: LocalFileStore,
  recovery: boolean,
) {
  const root = files.dataDir;
  const source = db.prepare("PRAGMA database_list").get()?.file;
  if (typeof source !== "string" || source !== join(root, basename(source)))
    throw Error("Unexpected migration source directory");
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (
    typeof version !== "number" ||
    (recovery ? version !== 41 : version < 1 || version > 39)
  )
    throw Error("Unexpected snapshot source version");
  function counts(connection: DatabaseSync) {
    if (version === 39 || recovery) return inventory(connection);
    return connection
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => {
        const table = '"' + String(name).replaceAll('"', '""') + '"';
        return [
          name,
          connection.prepare("SELECT count(*) n FROM " + table).get()?.n,
        ];
      });
  }
  const staging = mkdtempSync(
    join(root, recovery ? ".recovery-" : ".pre-upgrade-"),
  );
  const backup = staging + ".verified";
  try {
    const path = join(staging, basename(source));
    db.prepare("VACUUM INTO ?").run(path);
    chmodSync(path, 0o600);
    const snapshot = new DatabaseSync(path, { readOnly: true });
    try {
      if (
        snapshot.prepare("PRAGMA user_version").get()?.user_version !==
          version ||
        snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check !==
          "ok" ||
        snapshot.prepare("PRAGMA foreign_key_check").get() ||
        JSON.stringify(counts(snapshot)) !== JSON.stringify(counts(db))
      )
        throw Error("Invalid migration snapshot");
      const target = new LocalFileStore(staging);
      const artifacts = [];
      const tables = ["messages", "task_runs", "channel_messages"].filter(
        (table) =>
          snapshot
            .prepare(
              "SELECT 1 FROM pragma_table_info(?) WHERE name='artifacts'",
            )
            .get(table),
      );
      const queries = tables.map((table) => "SELECT artifacts FROM " + table);
      if (
        snapshot
          .prepare(
            "SELECT 1 FROM pragma_table_info('tasks') WHERE name='checkpoint_json'",
          )
          .get()
      )
        queries.push(`SELECT json_extract(checkpoint_json,'$.artifacts') AS artifacts FROM tasks
          WHERE CASE WHEN json_valid(checkpoint_json) THEN json_extract(checkpoint_json,'$.type')='chat-prompt' END`);
      const refs = queries.length
        ? snapshot
            .prepare(
              `
        SELECT DISTINCT json_extract(f.value,'$.id') id, json_extract(f.value,'$.sizeBytes') bytes
        FROM (${queries.join(" UNION ALL ")}) rows, json_each(rows.artifacts) f
      `,
            )
            .iterate()
        : [];
      for (const { id, bytes } of refs) {
        if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id))
          throw Error("Invalid migration attachment ID");
        const meta = files.read("artifacts", id + "/metadata.json");
        const ref = JSON.parse(meta.toString("utf8"));
        const content = files.read("artifacts", id + "/content");
        if (
          ref.id !== id ||
          ref.path !== id + "/content" ||
          ref.sizeBytes !== bytes ||
          content.length !== bytes
        )
          throw Error("Incomplete migration attachment");
        const hash = digest(content);
        target.write("artifacts", id + "/content", content);
        target.write("artifacts", id + "/metadata.json", meta);
        if (
          digest(target.read("artifacts", id + "/content")) !== hash ||
          !target.read("artifacts", id + "/metadata.json").equals(meta)
        )
          throw Error("Attachment backup verification failed");
        artifacts.push({ id, bytes, hash });
      }
      writeFileSync(
        join(staging, "manifest.json"),
        JSON.stringify({
          version,
          database: basename(source),
          counts: counts(snapshot),
          artifacts,
        }),
        { mode: 0o600, flag: "wx" },
      );
    } finally {
      snapshot.close();
    }
    renameSync(staging, backup);
    return backup;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

// Capture the new writer before any recovery decision. Never downgrade a live
// database or replay outbox rows. Compare projections in both directions so
// edits and deletions remain visible even if total row counts are unchanged.
export function reconcileExecution(files: LocalFileStore, baseline: string) {
  if (!/^\.pre-upgrade-[a-zA-Z0-9_-]+\.verified$/.test(baseline))
    throw Error("Select a verified snapshot name in this data directory");
  files.acquireDaemonLock();
  try {
    const source = new DatabaseSync(join(files.dataDir, "entra.sqlite"), {
      readOnly: true,
    });
    let saved: string;
    try {
      saved = snapshotExecution(source, files, true);
    } finally {
      source.close();
    }
    const original = new DatabaseSync(
      join(files.dataDir, baseline, "entra.sqlite"),
      { readOnly: true },
    );
    try {
      return withDatabaseCopy(original, (copy, path) => {
        const version = Number(
          copy.prepare("PRAGMA user_version").get()?.user_version,
        );
        if (version < 1 || version > 39)
          throw Error("Unexpected baseline version");
        if (version < 39) runMigrations(copy);
        const db = new DatabaseSync(join(saved, "entra.sqlite"), {
          readOnly: true,
        });
        try {
          db.prepare("ATTACH DATABASE ? AS prior").run(path);
          db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
          if (
            db.prepare("PRAGMA prior.user_version").get()?.user_version !==
              39 ||
            db.prepare("PRAGMA prior.integrity_check").get()
              ?.integrity_check !== "ok" ||
            db.prepare("PRAGMA prior.foreign_key_check").get()
          )
            throw Error("Expected an intact v39 comparison snapshot");
          const changes: Record<string, { current: number; previous: number }> =
            {};
          for (const name of [
            "messages",
            "channel_messages",
            "tasks",
            "task_runs",
            "approvals",
            "external_actions",
            "workspace_reply_log",
            "mail_outbox",
            "workspace_inbox",
            "assistant_messages",
            "publication_receipts",
            "channel_deliveries",
            "agent_sessions",
          ]) {
            const columns = db
              .prepare(
                "SELECT name FROM pragma_table_info(?, 'prior') ORDER BY cid",
              )
              .all(name)
              .map(({ name }) => '"' + String(name).replaceAll('"', '""') + '"')
              .join(",");
            const difference = (left: string, right: string) =>
              Number(
                db
                  .prepare(
                    `SELECT count(*) n FROM (SELECT ${columns} FROM ${left}.${name} EXCEPT SELECT ${columns} FROM ${right}.${name})`,
                  )
                  .get()?.n,
              );
            const current = difference("main", "prior"),
              previous = difference("prior", "main");
            if (current || previous) changes[name] = { current, previous };
          }
          const pending = db
            .prepare(
              `SELECT
        (SELECT count(*) FROM deliveries WHERE state IN ('ready','unknown','accepted')) deliveries,
        (SELECT count(*) FROM first_receipts WHERE state='unknown') confirmations,
        (SELECT count(*) FROM review_inbox WHERE handled=0) reviews,
        (SELECT count(*) FROM mail_outbox WHERE state IN ('unknown','queued')) outbox`,
            )
            .get();
          const report = {
            snapshot: basename(saved),
            baseline,
            changes,
            pending,
          };
          writeFileSync(
            join(saved, "reconciliation.json"),
            JSON.stringify(report, null, 2),
            { flag: "wx", mode: 0o600 },
          );
          return report;
        } finally {
          db.close();
        }
      });
    } finally {
      original.close();
    }
  } finally {
    files.releaseDaemonLock();
  }
}
