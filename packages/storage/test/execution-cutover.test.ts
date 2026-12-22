import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { EntraDatabase, LocalFileStore, runMigrations } from "../src/index.js";

const seed = (storage: EntraDatabase) => {
  storage.sqlite
    .exec(`INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at)
  VALUES ('p','test','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
  INSERT INTO agents(id,name,description,role,provider_id,memory_scopes,skill_scopes,tool_permissions,workspace_path,status,created_at,updated_at)
  VALUES ('a','test','','bot','p','[]','[]','[]','/tmp','active','now','now');
  INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at)
  VALUES ('c','test','a','/tmp',0,'now','now')`);
  storage.upsertTask({
    id: "chat",
    conversationId: "c",
    agentId: "a",
    title: "plan",
    description: "options",
    source: "chat",
    status: "COMPLETED",
    attemptCount: 1,
    createdAt: "now",
    updatedAt: "now",
  });
  storage.upsertTaskRun({
    id: "run",
    taskId: "chat",
    conversationId: "c",
    agentId: "a",
    providerId: "p",
    attempt: 1,
    status: "COMPLETED",
    startedAt: "now",
    finishedAt: "now",
  });
  storage.upsertMessage({
    id: "choice",
    runId: "run",
    conversationId: "c",
    role: "user",
    content: "second option",
    createdAt: "now",
  });
};

it.each([false, true])(
  "uses one execution state across a normal restart, previous database: %s",
  (existing) => {
    const root = mkdtempSync(join(tmpdir(), "entra-cutover-"));
    const files = new LocalFileStore(root);
    const path = join(files.dataDir, "entra.sqlite");
    try {
      if (existing) {
        const old = new EntraDatabase(path);
        try {
          seed(old);
        } finally {
          old.close();
        }
      }
      const storage = new EntraDatabase(path, { files });
      try {
        if (!existing) seed(storage);
        const db = storage.sqlite;
        expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(41);
        expect(() =>
          db.exec("UPDATE tasks SET status='FAILED' WHERE id='missing'"),
        ).toThrow(/view/);
        expect(() =>
          db.exec("UPDATE task_runs SET status='FAILED' WHERE id='missing'"),
        ).toThrow(/view/);
        expect(
          db
            .prepare(
              `SELECT name FROM sqlite_schema WHERE type='table' AND name IN
          ('peer_tasks','peer_in','peer_out','work_origins','internal_receipts','execution_events','result_attachments')`,
            )
            .all(),
        ).toEqual([]);
        expect(() => runMigrations(db)).toThrow(/Unsupported/);
        expect(
          db
            .prepare(
              "SELECT count(*) n FROM sqlite_schema WHERE name IN ('tasks','task_runs') AND type='table'",
            )
            .get()?.n,
        ).toBe(0);
        expect(
          db.prepare("SELECT count(*) n FROM business_tasks").get()?.n,
        ).toBe(0);
        expect(storage.getMessage("choice")?.content).toBe("second option");
        const chat = storage.getTask("chat")!;
        storage.upsertTask({
          ...chat,
          id: "work",
          source: "task",
          status: "CREATED",
          conversationId: null,
          attemptCount: 0,
        });
        storage.planTask("work", "run", []);
        storage.upsertTask({
          ...storage.getTask("work")!,
          conversationId: "c",
          status: "QUEUED",
        });
        expect(
          db.prepare("SELECT role FROM task_turns ORDER BY role").all(),
        ).toEqual([{ role: "create" }, { role: "execute" }]);
        expect(() =>
          storage.upsertTaskRun({
            ...storage.getTaskRun("run")!,
            taskId: "work",
          }),
        ).toThrow("Run identity mismatch");
        expect(() =>
          storage.upsertTask({ ...chat, conversationId: null }),
        ).toThrow("Turn owner mismatch");
        db.exec("UPDATE turns SET state='CANCELLED' WHERE id='turn:work'");
        expect(storage.getTask("work")?.status).toBe("CANCELLED");
      } finally {
        storage.close();
      }
      const next = new EntraDatabase(path, { files });
      try {
        expect(next.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual(
          [],
        );
        expect(
          next.sqlite.prepare("SELECT * FROM execution_messages").all(),
        ).toEqual([{ message_id: "choice", run_id: "run" }]);
        expect(next.getTaskRun("run")?.taskId).toBe("chat");
        next.upsertTask({
          ...next.getTask("chat")!,
          id: "additional",
          attemptCount: 0,
        });
        next.upsertMessage({
          id: "additional",
          role: "user",
          runId: "run",
          conversationId: "c",
          content: "keep the old ID",
          createdAt: "later",
        });
        expect(
          next.sqlite
            .prepare(
              "SELECT source_id FROM turn_inputs WHERE turn_id='turn:chat' ORDER BY ordinal",
            )
            .all(),
        ).toEqual([{ source_id: "choice" }, { source_id: "additional" }]);
        expect(
          next.sqlite
            .prepare("SELECT id FROM turns WHERE id='turn:additional'")
            .get(),
        ).toBeUndefined();
        expect(next.getTask("additional")?.status).toBe("COMPLETED");
        expect(
          readdirSync(root).filter((n) => n.endsWith(".verified")),
        ).toHaveLength(Number(existing));
      } finally {
        next.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("preserves the original schema and rolls back every intermediate migration on conflict", () => {
  const root = mkdtempSync(join(tmpdir(), "entra-rollback-"));
  const files = new LocalFileStore(root);
  const path = join(root, "entra.sqlite");
  try {
    const old = new EntraDatabase(path);
    old.sqlite.exec("PRAGMA user_version=38; CREATE TABLE turns(id TEXT)");
    old.close();
    expect(() => new EntraDatabase(path, { files })).toThrow(/turns/);
    expect(readdirSync(root).filter((n) => n.endsWith(".verified"))).toEqual(
      [],
    );
    for (const file of [path]) {
      const connection = new DatabaseSync(file, { readOnly: true });
      try {
        expect(
          connection.prepare("PRAGMA user_version").get()?.user_version,
        ).toBe(38);
        expect(
          connection.prepare("PRAGMA integrity_check").get()?.integrity_check,
        ).toBe("ok");
      } finally {
        connection.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects repeated starts before backup while a legacy result is unacknowledged", () => {
  const root = mkdtempSync(join(tmpdir(), "entra-undrained-"));
  const files = new LocalFileStore(root);
  const path = join(root, "entra.sqlite");
  try {
    const old = new EntraDatabase(path);
    old.sqlite
      .exec(`INSERT INTO mail_outbox(workspace,peer,id,action,payload,state)
      VALUES('w','peer','key','result_ack','{}','unknown')`);
    old.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => new EntraDatabase(path, { files })).toThrow(/not drained/);
    }
    expect(
      readdirSync(root).filter((n) => n.startsWith(".pre-upgrade-")),
    ).toEqual([]);
    const original = new EntraDatabase(path);
    expect(
      original.sqlite.prepare("SELECT state FROM mail_outbox").get()?.state,
    ).toBe("unknown");
    original.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["draft", "cancel", "dot", "ambiguous", "delete", "interrupted", "direct"])(
  "preserves legacy %s without inventing work",
  (mode) => {
    const root = mkdtempSync(join(tmpdir(), "entra-review-"));
    try {
      const files = new LocalFileStore(root);
      const path = join(root, "entra.sqlite");
      const old = new EntraDatabase(path);
      seed(old);
      const db = old.sqlite;
      if (mode === "dot")
        db.exec(`INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at)
    VALUES ('external-dot-mcp','dot','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
    UPDATE agents SET provider_id='external-dot-mcp'`);
      if (mode === "direct")
        db.exec(`UPDATE tasks SET status='RUNNING',lease_owner=NULL,lease_expires_at=NULL;
          UPDATE task_runs SET status='RUNNING',started_at='2000-01-01T00:00:00Z',finished_at=NULL;
          UPDATE conversations SET active_run_id='run'`);
      else if (mode === "interrupted")
        db.exec(
          "UPDATE tasks SET status='RUNNING',lease_owner='dead',lease_expires_at='2000-01-01T00:00:00Z'; UPDATE task_runs SET status='RUNNING',finished_at=NULL",
        );
      else
        old.upsertTask({
          ...old.getTask("chat")!,
          id: "legacy",
          conversationId: mode === "draft" ? undefined : "c",
          source: "task",
          status:
            mode === "ambiguous" || mode === "dot" ? "COMPLETED" : "CANCELLED",
          attemptCount: mode === "dot" || mode === "ambiguous" ? 1 : 0,
        });
      if (mode === "dot")
        db.exec(`INSERT INTO assistant_messages(id,dedupe_key,sender_run_id,recipient_agent_id,recipient_workspace_path,body,task_id,created_at,route)
    VALUES ('mail','key','run','a','/tmp','hello','legacy','now','message')`);
      old.close();
      const open = () => new EntraDatabase(path, { files });
      if (mode === "ambiguous") {
        for (let i = 0; i < 2; i++) expect(open).toThrow();
        expect(
          readdirSync(root).filter((n) => n.endsWith(".verified")).length,
        ).toBeLessThanOrEqual(1);
        return;
      }
      const current = open();
      try {
        if (mode === "interrupted" || mode === "direct")
          expect(current.getTask("chat")?.status).toBe("FAILED");
        else if (mode === "delete")
          expect(current.deleteTask("legacy")).toBe(true);
        else {
          expect(current.getTask("legacy")?.status).toBe(
            mode === "dot" ? "COMPLETED" : "CANCELLED",
          );
          expect(
            current.sqlite.prepare("SELECT count(*) n FROM runs").get()?.n,
          ).toBe(1);
          if (mode === "draft")
            expect(
              current.sqlite
                .prepare("SELECT status FROM business_tasks WHERE id='legacy'")
                .get()?.status,
            ).toBe("CANCELLED");
        }
        expect(
          current.sqlite.prepare("pragma foreign_key_check").all(),
        ).toEqual([]);
      } finally {
        current.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("refuses an incomplete v41 during read-only preflight without creating a backup", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "entra-incomplete-"));
  try {
    const db = new DatabaseSync(join(dir, "entra.sqlite"));
    db.exec("PRAGMA user_version=41");
    db.close();
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/preflight-execution.mts", dir],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr.split("\n")[0])).toMatchObject({
      schemaReady: false,
    });
    expect(readdirSync(dir)).toEqual(["entra.sqlite"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
