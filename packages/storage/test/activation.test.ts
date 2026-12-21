import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntraDatabase } from "../src/database.js";

it.each(["unknown","rejected"])("blocks activation until %s legacy receipts drain, reopens v40 and refuses legacy writers", state => {
  const dir = mkdtempSync(join(tmpdir(), "activation-"));
  const path = join(dir, "copy.sqlite");
  try {
    const old = new EntraDatabase(path);
    old.sqlite.prepare(
      "INSERT INTO mail_outbox(workspace,peer,id,action,payload,state) VALUES('w','peer','key','result_ack','{}',?)",
    ).run(state);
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

it.each(["gap", "unreviewed", "intent"])(
  "preserves legacy mail ownership across an inbound %s",
  (reason) => {
    const dir = mkdtempSync(join(tmpdir(), "activation-stream-"));
    const path = join(dir, "copy.sqlite");
    try {
      const old = new EntraDatabase(path);
      old.sqlite
        .prepare(
          "INSERT INTO mail_stream(key,workspace,peer,direction,scope,target,bound,received,reviewed) VALUES('k','w','p','in','s','t',1,?,?)",
        )
        .run(Number(reason !== "gap"), Number(reason === "intent"));
      if (reason !== "gap")
        old.sqlite
          .prepare(
            "INSERT INTO mail_entry(stream,position,id,body,intent) VALUES('k',1,'m','{}',?)",
          )
          .run(reason === "intent" ? "{}" : null);
      old.close();
      const activate = () =>
        new EntraDatabase(path, { execution: true }).close();
      expect(activate).toThrow(/legacy/);
      const restored = new EntraDatabase(path);
      restored.sqlite.exec(
        "INSERT OR IGNORE INTO mail_entry(stream,position,id,body) VALUES('k',1,'m','{}'); UPDATE mail_stream SET reviewed=1,received=1; UPDATE mail_entry SET activated=1,processing='done'",
      );
      restored.close();
      activate();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
