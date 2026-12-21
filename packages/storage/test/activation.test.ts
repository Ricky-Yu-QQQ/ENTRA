import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntraDatabase } from "../src/database.js";

it("blocks activation until outstanding legacy receipts drain, reopens v40 and refuses legacy writers", () => {
  const dir = mkdtempSync(join(tmpdir(), "activation-"));
  const path = join(dir, "copy.sqlite");
  try {
    const old = new EntraDatabase(path);
    old.sqlite.exec(
      "INSERT INTO mail_outbox(workspace,peer,id,action,payload,state) VALUES('w','peer','key','result_ack','{}','unknown')",
    );
    old.close();
    const open = () => new EntraDatabase(path, { execution: true });
    expect(() => open()).toThrow(/legacy/);
    const drain = new EntraDatabase(path);
    expect(
      drain.sqlite.prepare("pragma user_version").get()?.user_version,
    ).toBe(39);
    drain.sqlite.exec(
      "UPDATE mail_outbox SET state='delivered'; CREATE TABLE turns(conflict TEXT)",
    );
    drain.close();
    expect(() => open()).toThrow(/turns/);
    const restored = new EntraDatabase(path);
    restored.sqlite.exec("DROP TABLE turns");
    restored.close();
    for (let i = 0; i < 2; i++) {
      const db = open();
      expect(db.sqlite.prepare("pragma user_version").get()?.user_version).toBe(
        40,
      );
      expect(
        db.sqlite.prepare("pragma integrity_check").get()?.integrity_check,
      ).toBe("ok");
      expect(db.sqlite.prepare("pragma foreign_key_check").all()).toEqual([]);
      db.close();
      expect(() => new EntraDatabase(path)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
