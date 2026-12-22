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

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The caller holds the daemon lock. Never back up just the main file: recent
// commits can still be in the WAL. Publish only a checked, self-contained copy.
export function backupExecutionSource(db: DatabaseSync, files: LocalFileStore) {
  const root = files.dataDir;
  const source = db.prepare("PRAGMA database_list").get()?.file;
  if (typeof source !== "string" || source !== join(root, basename(source)))
    throw Error("Unexpected migration source directory");
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version !== 39) throw Error("Expected v39 migration source");
  const staging = mkdtempSync(join(root, ".pre-upgrade-"));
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
        JSON.stringify(inventory(snapshot)) !== JSON.stringify(inventory(db))
      )
        throw Error("Invalid migration snapshot");
      const target = new LocalFileStore(staging);
      const artifacts = [];
      const refs = snapshot.prepare(`
        SELECT DISTINCT json_extract(f.value,'$.id') id, json_extract(f.value,'$.sizeBytes') bytes
        FROM (
          SELECT artifacts FROM messages UNION ALL SELECT artifacts FROM task_runs
          UNION ALL SELECT artifacts FROM channel_messages
        ) rows, json_each(rows.artifacts) f
      `);
      for (const { id, bytes } of refs.iterate()) {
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
          counts: inventory(snapshot),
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
