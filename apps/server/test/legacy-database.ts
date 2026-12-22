import { DatabaseSync } from "node:sqlite";
import { renameSync } from "node:fs";
import { runMigrations } from "@entra/storage";

// Recreate the pre-cutover tables before a test removes later columns.
// The caller has closed the synthetic server, including its WAL connection.
export function legacyFixture(path: string) {
  const snapshot = path + ".legacy";
  const db = new DatabaseSync(snapshot);
  try {
    runMigrations(db);
    db.prepare("ATTACH DATABASE ? AS fixture").run(path);
    db.exec("BEGIN; PRAGMA defer_foreign_keys=ON");
    const tables = db
      .prepare(
        "SELECT name FROM main.pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
    for (const { name } of tables) {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?, 'main')")
        .all(name)
        .map((c) => '"' + c.name + '"')
        .join(",");
      db.exec(
        `INSERT OR REPLACE INTO main."${name}" (${columns}) SELECT ${columns} FROM fixture."${name}"`,
      );
    }
    db.exec("COMMIT; DETACH DATABASE fixture");
  } finally {
    db.close();
  }
  renameSync(snapshot, path);
}
