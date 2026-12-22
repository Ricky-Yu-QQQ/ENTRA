import { EventJournal } from "../src/event-journal.js";
import { TaskEngine } from "../src/task-engine.js";
import { expect, it } from "vitest";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptLocalReport } from "../src/local-review.js";

it.each([false,true])("keeps unaccepted work pending until a decision, cancel=%s", async cancel => {
  const dir = mkdtempSync(join(tmpdir(), "entra-review-"));
  const db = new EntraDatabase(join(dir, "entra.sqlite"), {
    files: new LocalFileStore(dir),
  });
  const d = db.sqlite;
  try {
    d.exec(`INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at)
  VALUES ('p','test','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
  INSERT INTO agents(id,name,description,role,provider_id,memory_scopes,skill_scopes,tool_permissions,workspace_path,status,created_at,updated_at)
  VALUES ('a','test','','bot','p','[]','[]','[]','/tmp','active','now','now');
  INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at)
  VALUES ('c','test','a','/tmp',0,'now','now')`);
    for (const id of ["wake", "first", "second"]) {
      const user = id === "wake",
        c = user ? "c" : "side" + id;
      if (!user)
        d.prepare(
          "INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at) VALUES(?,'test','a','/tmp',0,'now','now')",
        ).run(c);
      db.upsertTask(
        {
          id,
          conversationId: c,
          agentId: "a",
          title: "test",
          description: "test",
          source: user ? "chat" : "task",
          status: user ? "RUNNING" : "COMPLETED",
          attemptCount: 1,
          createdAt: "now",
          updatedAt: "now",
        },
        user ? "resume" : "task",
      );
      db.upsertTaskRun({
        id: "r" + id,
        taskId: id,
        conversationId: c,
        agentId: "a",
        providerId: "p",
        attempt: 1,
        status: user ? "RUNNING" : "COMPLETED",
        startedAt: "now",
      });
      if (user) continue;
      db.upsertMessage({
        id: "res" + id,
        runId: "r" + id,
        conversationId: c,
        role: "assistant",
        content: "result",
        createdAt: "now",
      });
      db.upsertMessage({
        id: "n" + id,
        conversationId: "c",
        role: "system",
        content: "",
        createdAt: "now",
      });
      d.prepare(
        "UPDATE business_tasks SET status='FOR_REVIEW',origin_conversation_id='c' WHERE id=?",
      ).run(id);
      d.prepare("INSERT INTO work_results VALUES(?,1,?,?,'result')").run(
        id,
        "r" + id,
        "res" + id,
      );
      d.prepare("INSERT INTO review_inbox(task_id,revision) VALUES(?,1)").run(
        id,
      );
      d.prepare("INSERT INTO review_notices VALUES(?,?,1)").run("n" + id, id);
      d.prepare("INSERT INTO workspace_inbox VALUES(?,'wake','{}')").run(
        "n" + id,
      );
    }
    const msg = db.upsertMessage({
      id: "question",
      runId: "rwake",
      conversationId: "c",
      role: "assistant",
      replyToMessageId: "nfirst",
      content: "还需要你确认，应该使用哪个证书？",
      createdAt: "now",
    });
    acceptLocalReport(d, msg, new Set(["nfirst", "nsecond"]));

    const states = () =>
      d
        .prepare("select status from business_tasks order by id")
        .all()
        .map((row) => row.status);
    expect(states()).toEqual(["FOR_REVIEW", "FOR_REVIEW"]);
    const final = db.upsertMessage({
      ...msg,
      id: "receipt",
      content: "Accepted first.",
    });
    acceptLocalReport(d, final, new Set(["nfirst", "nsecond"]), [
      { taskId: "first", revision: 1, messageId: "resfirst" },
    ]);
    expect(states()).toEqual(["COMPLETED", "FOR_REVIEW"]);
    if (cancel) {
      const engine = new TaskEngine(db,new EventJournal(db),async () => {throw Error("unexpected execution")});
      expect((await engine.cancelTrackedTask("second")).status).toBe("CANCELLED");
      expect(engine.taskSummary("second").reviewPending).toBeFalsy();
      expect(d.prepare("SELECT handled FROM review_inbox WHERE task_id='second'").get()?.handled).toBe(1);
      expect(db.getTaskRun("rsecond")?.status).toBe("COMPLETED");
      expect(db.getMessage("ressecond")?.content).toBe("result");
      return;
    }
    d.exec(`INSERT INTO task_plans(task_id,origin_run_id,depends_on) VALUES ('second','rwake','["first"]');
UPDATE task_plans SET depends_on='[]' WHERE task_id='second';`);
    expect.soft(db.taskDependencies("second")).toEqual(["first"]);
    const next = db.upsertTask(
      {
        ...db.getTask("second")!,
        id: "more",
        source: "chat",
        status: "QUEUED",
        attemptCount: 0,
      },
      "workspace",
    );
    d.exec(`INSERT INTO assistant_messages(id,dedupe_key,sender_run_id,recipient_agent_id,recipient_workspace_path,body,task_id,created_at,route,target_task_id)
VALUES ('extra','extra','rwake','a','/tmp','new requirement','more','now','task','second');
UPDATE assistant_messages SET steered_run_id='rsecond' WHERE id='extra';`);
    db.upsertTask({ ...next, status: "COMPLETED" });
    expect
      .soft(
        d
          .prepare(
            "SELECT turn_id FROM task_turns WHERE task_id='second' AND revision=2 AND role='supplement'",
          )
          .all(),
      )
      .toEqual([{ turn_id: "turn:second" }]);
    db.upsertTask({ ...db.getTask("second")!, status: "COMPLETED" });
    expect
      .soft(
        d.prepare("SELECT status FROM business_tasks WHERE id='second'").get()
          ?.status,
      )
      .toBe("IN_PROGRESS");
    expect(d.prepare("pragma foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
