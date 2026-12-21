import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { runMigrations } from "../src/migrations.js";
import { upgradeCopy } from "../src/execution-upgrade.js";

// Only the child and its synthetic database are interrupted. The child
// verifies the expanded schema before exiting without SQLite cleanup.
it.each(["before", "after"])(
  "recovers after abrupt process exit %s the version commit",
  (phase) => {
    const dir = mkdtempSync(join(tmpdir(), "entra-upgrade-crash-"));
    try {
      const path = join(dir, "copy.sqlite");
      const db = new DatabaseSync(path);
      runMigrations(db);
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE control(value TEXT); INSERT INTO control VALUES('retained')",
      );
      db.close();
      const probe = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
          "--input-type=module",
          "-e",
          `
      import { DatabaseSync } from "node:sqlite";
      import { upgradeCopy } from ${JSON.stringify(new URL("../src/execution-upgrade.ts", import.meta.url).href)};
      const copy=new DatabaseSync(process.argv[1]);
      const exec=copy.exec.bind(copy);
      copy.exec=sql=>{
        if(!sql.includes("user_version=40")) return exec(sql);
        if(!copy.isTransaction || !copy.prepare("SELECT count(*) n FROM turns").get()) throw Error("not expanded");
        if(process.argv[2]==="after")exec(sql);
        process.exit(71);
      };
      upgradeCopy(copy);
    `,
          path,
          phase,
        ],
        { cwd: dir, env: { PATH: dir }, timeout: 8000 },
      );
      expect(probe.status, probe.stderr?.toString()).toBe(71);
      const reopened = new DatabaseSync(path);
      try {
        expect(
          reopened.prepare("PRAGMA user_version").get()?.user_version,
        ).toBe(phase === "before" ? 39 : 40);
        if (phase === "before") {
          expect(
            reopened
              .prepare("SELECT 1 FROM sqlite_schema WHERE name='turns'")
              .get(),
          ).toBeUndefined();
          runMigrations(reopened);
        }
        upgradeCopy(reopened);
        expect(() => runMigrations(reopened)).toThrow(
          /Unsupported ENTRA schema version 40/,
        );
        expect(reopened.prepare("SELECT value FROM control").get()?.value).toBe(
          "retained",
        );
        expect(
          reopened.prepare("PRAGMA integrity_check").get()?.integrity_check,
        ).toBe("ok");
        expect(reopened.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
