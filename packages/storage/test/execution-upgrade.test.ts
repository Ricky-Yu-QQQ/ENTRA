import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { runMigrations } from "../src/migrations.js";
import { upgradeCopy, inventory } from "../src/execution-upgrade.js";

function fixture(db: DatabaseSync) {
  runMigrations(db);
  db.exec(`
 INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at) VALUES ('p','test','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
 INSERT INTO agents(id,name,description,role,provider_id,memory_scopes,skill_scopes,tool_permissions,workspace_path,status,created_at,updated_at)
 VALUES ('a','private','private','bot','p','[]','[]','[]','/tmp','active','now','now');
 INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at) VALUES ('c','private','a','/tmp',0,'now','now');
 INSERT INTO agent_sessions VALUES('s','a','p','private','/tmp',null,1,0,null,'active','now','now');
 INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
 VALUES ('chat','a','c','hi','private','COMPLETED',2,'now','now','chat'),
 ('work','a','c','x','private','COMPLETED',1,'now','now','task'),
 ('more','a','c','x','private','WAITING_APPROVAL',1,'now','now','task'),
 ('draft','a',null,'x','private','CREATED',0,'now','now','task'),
 ('auto','a','c','x','private','QUEUED',0,'now','now','automation'),
 ('wake','a','c','x','private','QUEUED',0,'now','now','chat');
 INSERT INTO task_runs(id,task_id,conversation_id,agent_id,provider_id,attempt,status,session_id,started_at,finished_at)
 VALUES ('r1','chat','c','a','p',1,'FAILED','s','now','now'),('r2','chat','c','a','p',2,'COMPLETED','s','now','now'),
 ('r3','work','c','a','p',1,'COMPLETED','s','now','now'),('r4','more','c','a','p',1,'WAITING_APPROVAL','s','now',null);
 INSERT INTO task_plans VALUES('draft','r2',null,'["work"]');
 INSERT INTO assistant_messages(id,dedupe_key,sender_run_id,recipient_agent_id,recipient_workspace_path,body,task_id,route,target_task_id,created_at)
 VALUES('m','k','r2','a','/tmp','private','work','task',null,'now'),('n','l','r2','a','/tmp','private','more','task','work','now');
 INSERT INTO approvals(id,task_id,run_id,conversation_id,tool_name,summary,command_or_args,risk_level,idempotency_key,created_at)
 VALUES('ap','more','r4','c','tool','private','private','high','once','now');
 INSERT INTO messages(id,conversation_id,run_id,seq,role,content,created_at,artifacts) VALUES('reply','c','r3',1,'assistant','private','now','[{"id":"file","path":"private","sizeBytes":3}]');
 INSERT INTO workspace_inbox VALUES('reply','wake','{"report":"private"}');
 INSERT INTO background_waits VALUES('wait','c','r2','{}',0,0,'waiting',null);
 INSERT INTO mail_outbox(workspace,peer,id,action,payload,state) VALUES('w','b','original','result_ack','private','unknown');
 INSERT INTO mail_stream(key,workspace,peer,direction,scope,target) VALUES ('stream','w','b','in','test','a');
 INSERT INTO mail_entry(stream,position,id,body,processing,result) VALUES ('stream',1,'job','{"request":true}','COMPLETED','pending');
 INSERT INTO mail_execution(task,stream,request,run,operation,verification) VALUES ('work','stream','job','r3','private','unknown');
 INSERT INTO conversation_spaces VALUES ('space');
 INSERT INTO channels(id,space_id,title,instructions,lead_agent_id,created_at,updated_at) VALUES('group','space','private','','a','now','now');
 INSERT INTO channel_messages(id,channel_id,seq,content,created_at) VALUES('prompt','group',1,'private','now');
 INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
 VALUES('silent','a','c','x','private','CANCELLED',0,'now','now','task');
 INSERT INTO channel_deliveries(task_id,channel_id,root_message_id,prompt_message_id) VALUES('silent','group','prompt','prompt');
 INSERT INTO workspace_follow_ups VALUES('host','request','more');
 INSERT INTO routines(id,agent_id,title,prompt,interval_minutes,enabled,created_at) VALUES('rule','a','x','private',1,1,'now');
 CREATE TABLE cognition_routine_tasks(task_id TEXT PRIMARY KEY,routine_id TEXT);
 INSERT INTO cognition_routine_tasks VALUES('auto','rule');
 `);
}
it("initializes empty copy and validates restart", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  upgradeCopy(db);
  upgradeCopy(db);
  expect(db.prepare("pragma user_version").get()?.user_version).toBe(40);
  db.close();
});
it("rolls back interruptions and ambiguous evidence without disclosing text", () => {
  const db = new DatabaseSync(":memory:");
  fixture(db);
  db.exec("CREATE TABLE runs(id TEXT)");
  expect(() => upgradeCopy(db)).toThrow(/runs/);
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE name='turns'").get(),
  ).toBeUndefined();
  db.exec("DROP TABLE runs; UPDATE tasks SET attempt_count=3 WHERE id='chat'");
  expect(() => upgradeCopy(db)).toThrow(/attempt/);
  runMigrations(db);
  expect(db.prepare("pragma user_version").get()?.user_version).toBe(39);
  db.close();
});
it("restores the original backup, fences old startup, preserves all links and outstanding receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-"));
  try {
    const db = new DatabaseSync(join(dir, "source"));
    fixture(db);
    writeFileSync(join(dir, "file"), "abc");
    const before = inventory(db);
    expect(JSON.stringify(before)).not.toContain("private");
    db.prepare("VACUUM INTO ?").run(join(dir, "backup"));
    db.close();
    const backup = new DatabaseSync(join(dir, "backup"));
    backup.prepare("VACUUM INTO ?").run(join(dir, "candidate"));
    const copy = new DatabaseSync(join(dir, "candidate"));
    upgradeCopy(copy);
    copy.close();
    const next = new DatabaseSync(join(dir, "candidate"));
    upgradeCopy(next);
    expect(() => runMigrations(next)).toThrow(
      /Unsupported ENTRA schema version 40/,
    );
    expect(inventory(next)).toEqual(before);
    const rows = (sql: string) => next.prepare(sql).all();
    expect(rows("SELECT * FROM turns")).toHaveLength(6);
    expect(rows("SELECT * FROM runs")).toHaveLength(4);
    expect(rows("SELECT * FROM business_tasks")).toHaveLength(2);
    expect(
      rows(
        "SELECT role FROM task_turns WHERE task_id='work' ORDER BY role",
      ).map((r) => r.role),
    ).toEqual(["create", "execute", "supplement"]);
    expect(
      rows(
        "SELECT * FROM runs JOIN approvals ON run_id=runs.id WHERE session_id='s'",
      ),
    ).toHaveLength(1);
    expect(rows("SELECT * FROM turns WHERE state='QUEUED'")).toHaveLength(2);
    expect(
      rows("SELECT * FROM automation_runs WHERE rule_id='rule'"),
    ).toHaveLength(1);
    expect(
      rows("SELECT * FROM turn_inputs WHERE source_id='reply'"),
    ).toHaveLength(1);
    expect(rows("SELECT * FROM legacy_results")).toHaveLength(2);
    expect(
      rows("SELECT * FROM turn_inputs WHERE source_id='prompt'"),
    ).toHaveLength(1);
    expect(before.unknownOperations).toBe(1);
    next.exec(
      "BEGIN; UPDATE mail_outbox SET state='delivered'; UPDATE mail_entry SET result='confirmed'",
    );
    expect(rows("SELECT * FROM legacy_results")).toHaveLength(0);
    next.exec("ROLLBACK");
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
    expect(rows("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    for (const file of rows("SELECT * FROM execution_files"))
      expect(readFileSync(join(dir, String(file.file_id))).length).toBe(
        file.bytes,
      );
    next.close();
    backup.prepare("VACUUM INTO ?").run(join(dir, "restored"));
    backup.close();
    const restored = new DatabaseSync(join(dir, "restored"));
    runMigrations(restored);
    expect(inventory(restored)).toEqual(before);
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("exports only anonymous relationships and checks attachment bytes before commit", async () => {
  const { auditCopy } = await import("../src/execution-upgrade.js");
  const db = new DatabaseSync(":memory:");
  fixture(db);
  const files = new Map([["file", Buffer.from("abc")]]);
  expect(() => auditCopy(db, new Map())).toThrow(/attachment/);
  expect(() => auditCopy(db, new Map([["file", Buffer.from("a")]]))).toThrow(
    /attachment/,
  );
  const report = auditCopy(db, files);
  expect(report.links).toHaveLength(1);
  expect(JSON.stringify(report)).not.toMatch(/private|reply|r3|work|abc/);
  db.close();
});
it("refuses an ambiguous root, dependency cycle and cross-scope approval without waking a task", () => {
  for (const [sql, reason] of [
    ["DELETE FROM task_plans", /ambiguous/],
    [`UPDATE task_plans SET depends_on='["draft"]'`, /cycle/],
    ["UPDATE approvals SET task_id='chat'", /scope/],
  ] as const) {
    const db = new DatabaseSync(":memory:");
    fixture(db);
    db.exec(sql);
    const before = inventory(db);
    expect(() => upgradeCopy(db)).toThrow(reason);
    expect(inventory(db)).toEqual(before);
    runMigrations(db);
    db.close();
  }
});

it.each([38, 39] as const)(
  "exports a v%i snapshot with only anonymous links and placeholder files",
  async (version) => {
    const { exportFixture } = await import("../src/execution-export.js");
    const dir = mkdtempSync(join(tmpdir(), "export-"));
    try {
      const input = join(dir, "fixture");
      const db = new DatabaseSync(input);
      fixture(db);
      if (version === 38)
        db.exec(
          "ALTER TABLE agents DROP COLUMN workspace_runtime; PRAGMA user_version=38",
        );
      const expected = inventory(db);
      db.close();
      const bytes = readFileSync(input);
      expect(() =>
        exportFixture(input, version === 38 ? 39 : 38, join(dir, "wrong")),
      ).toThrow(/version/);
      const out = join(dir, "redacted");
      exportFixture(input, version, out);
      expect(readFileSync(input)).toEqual(bytes);
      const path = join(out, "snapshot.sqlite");
      const data = readFileSync(path);
      for (const secret of [
        "private",
        "/tmp",
        "/fixture",
        "original",
        "session-raw",
      ])
        expect(data.includes(Buffer.from(secret))).toBe(false);
      const copy = new DatabaseSync(path);
      expect(copy.prepare("pragma user_version").get()?.user_version).toBe(
        version,
      );
      expect(inventory(copy)).toEqual(expected);
      runMigrations(copy);
      upgradeCopy(copy);
      expect(inventory(copy)).toEqual(expected);
      const link = copy.prepare("SELECT * FROM execution_files").get()!;
      expect(readFileSync(join(out, String(link.file_id))).length).toBe(0);
      expect(
        copy.prepare("SELECT count(*) n FROM legacy_results").get()?.n,
      ).toBe(2);
      copy.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("maps a confirmed steer to its receiving run and preserves the external action receipt", () => {
  const db = new DatabaseSync(":memory:");
  fixture(db);
  db.exec(`
 INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
 VALUES('append','a','c','x','private','COMPLETED',0,'now','now','chat');
 INSERT INTO messages(id,conversation_id,run_id,seq,role,content,created_at) VALUES ('ask','c','r1',2,'user','private','now'),('append','c','r2',3,'user','private','now');
 INSERT INTO external_actions VALUES('op','key','write','completed','ap','more','private','private','now','now');
 `);
  upgradeCopy(db);
  expect(
    db
      .prepare(
        "SELECT source_id FROM turn_inputs JOIN turns ON turn_id=turns.id WHERE legacy_id='chat' ORDER BY ordinal",
      )
      .all(),
  ).toEqual([{ source_id: "ask" }, { source_id: "append" }]);
  expect(
    db.prepare("SELECT count(*) n FROM turns WHERE legacy_id='append'").get()
      ?.n,
  ).toBe(0);
  expect(inventory(db).externalActions).toBe(1);
  db.close();
});

it("checks the offline snapshot against wire types before the version commit", async () => {
  const { rehearsalSnapshot } = await import("../src/execution-upgrade.js");
  const db = new DatabaseSync(":memory:");
  fixture(db);
  db.exec("UPDATE tasks SET priority='invalid' WHERE id='chat'");
  expect(() => upgradeCopy(db)).toThrow(/contract/);
  expect(db.prepare("pragma user_version").get()?.user_version).toBe(39);
  db.exec("UPDATE tasks SET priority='medium' WHERE id='chat'");
  upgradeCopy(db);
  const snapshot = rehearsalSnapshot(db);
  expect(snapshot.runs.map((r) => r.id).sort()).toEqual([
    "r1",
    "r2",
    "r3",
    "r4",
  ]);
  expect(snapshot.tasks.map((t) => t.id).sort()).toEqual(["draft", "work"]);
  expect(snapshot.links).toHaveLength(4);
  db.close();
});

it("preserves failed and successful channel deliveries of one prompt as separate historical events", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`UPDATE tasks SET status='FAILED' WHERE id='silent';
  INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
  VALUES('retry','a','c','x','private','COMPLETED',0,'now','now','task');
  INSERT INTO channel_deliveries(task_id,channel_id,root_message_id,prompt_message_id) VALUES('retry','group','prompt','prompt')`);
    upgradeCopy(db);
    const rows = db
      .prepare(
        "SELECT source_id,event_id,state FROM turn_inputs i JOIN turns t ON t.id=i.turn_id WHERE source_kind='channel' ORDER BY state",
      )
      .all();
    expect(rows.map((r) => r.state)).toEqual(["COMPLETED", "FAILED"]);
    expect(rows.map((r) => r.source_id)).toEqual(["prompt", "prompt"]);
    expect(new Set(rows.map((r) => r.event_id)).size).toBe(2);
  } finally {
    db.close();
  }
});

it.each(["peer", "side", "unlinked"] as const)(
  "uses scoped routing evidence for %s without inventing business tasks",
  (kind) => {
    const db = new DatabaseSync(":memory:");
    try {
      fixture(db);
      db.exec(`INSERT INTO conversation_threads(id,space_id,kind) VALUES('c','space','main');
  INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at) VALUES('side','private','a','/tmp',0,'now','now');
  INSERT INTO conversation_threads(id,space_id,kind,parent_thread_id) VALUES('side','space','side','c');`);
      if (kind === "peer") {
        db.exec(`INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
   VALUES('inbound','a','c','x','private','COMPLETED',0,'now','now','task');
   INSERT INTO workspace_incoming VALUES('peer','wire','inbound','{}')`);
      } else {
        db.exec(`UPDATE tasks SET conversation_id='side' WHERE id='wake';
   DELETE FROM workspace_inbox;
   INSERT INTO assistant_messages(id,dedupe_key,sender_run_id,recipient_agent_id,recipient_workspace_path,body,task_id,route,target_task_id,created_at)
   VALUES('update','u','r2','a','/tmp','private','wake','task',null,'now')`);
        if (kind === "unlinked") {
          db.exec(
            "UPDATE conversation_threads SET parent_thread_id=NULL WHERE id='side'",
          );
          expect(() => upgradeCopy(db)).toThrow(/ambiguous/);
          return;
        }
      }
      upgradeCopy(db);
      expect(
        db
          .prepare("SELECT source FROM turns WHERE legacy_id=?")
          .get(kind === "peer" ? "inbound" : "wake")?.source,
      ).toBe(kind === "peer" ? "peer" : "workspace");
      expect(db.prepare("SELECT count(*) n FROM business_tasks").get()?.n).toBe(
        2,
      );
    } finally {
      db.close();
    }
  },
);

it.each([true, false])("retains completed non-routine automation (receipt present: %s)", present => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`INSERT INTO tasks(id,agent_id,conversation_id,title,description,status,attempt_count,created_at,updated_at,source)
      VALUES('delivery','a','c','x','private','COMPLETED',1,'now','now','automation');
      INSERT INTO task_runs(id,task_id,conversation_id,agent_id,provider_id,attempt,status,started_at,finished_at)
      VALUES('delivered','delivery','c','a','p',1,'COMPLETED','now','now')`);
    if (present) db.exec("INSERT INTO bot_receipts VALUES('delivery','internal','a','c','request','target',0,'timeout',-1)");
    upgradeCopy(db);
    expect(db.prepare("SELECT t.source,t.state FROM turns t JOIN runs r ON r.turn_id=t.id WHERE r.id='delivered'").get())
      .toEqual({source: present ? "resume" : "automation", state:"COMPLETED"});
    expect(db.prepare("SELECT 1 FROM automation_runs WHERE turn_id='turn:delivery'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM business_tasks WHERE id='delivery'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it("refuses an unclaimed pending automation without choosing a rule", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec("DELETE FROM cognition_routine_tasks");
    expect(() => upgradeCopy(db)).toThrow(/ambiguous/);
  } finally {
    db.close();
  }
});

it("restores run-backed message links without copying or reordering historical interactions", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`
      INSERT INTO messages(id,conversation_id,run_id,seq,role,content,created_at,reply_to_message_id)
      VALUES('quote','c','r3',2,'user','continue','now','reply'),
            ('unsent','c',NULL,3,'user','not executed','now',NULL);
    `);
    const before = db.prepare("SELECT * FROM messages ORDER BY seq").all();
    upgradeCopy(db);
    upgradeCopy(db);
    expect(db.prepare("SELECT * FROM messages ORDER BY seq").all()).toEqual(before);
    expect(db.prepare("SELECT * FROM execution_messages ORDER BY message_id").all()).toEqual([
      { message_id: "quote", run_id: "r3" },
      { message_id: "reply", run_id: "r3" },
    ]);
    expect(db.prepare("SELECT count(*) n FROM review_inbox").get()?.n).toBe(0);
  } finally {
    db.close();
  }
});

it("blocks a historical run link to a different thread before committing", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at)
      VALUES ('elsewhere','other','a','/tmp',0,'now','now');
      DELETE FROM workspace_inbox;
      UPDATE messages SET conversation_id='elsewhere' WHERE id='reply'`);
    expect(() => upgradeCopy(db)).toThrow(/message scope/);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(39);
  } finally {
    db.close();
  }
});
