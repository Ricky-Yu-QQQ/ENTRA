import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { it } from "vitest";
import type { EntraDatabase } from "@entra/storage";
import { taskLedger } from "../src/execution-ledger.js";

it("links merged dispatches to accepted revisions without counting the review twice", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE task_runs(id,task_id,provider_id,agent_id,attempt,started_at,status,trace_metrics);
      CREATE TABLE runs(id,turn_id);
      CREATE TABLE task_turns(task_id,turn_id,role,revision);
      CREATE TABLE workspace_inbox(message_id,wake_id);
      CREATE TABLE review_notices(notice_id,task_id,revision);
      CREATE TABLE task_events(run_id,type,payload,seq);
      CREATE TABLE background_waits(run_id,id,state);
      CREATE TABLE automatic_dispatches(dispatch_id,causal_chain_id,parent_event_id,merged_into);
      INSERT INTO task_runs VALUES('r','wake','provider','bot',1,'2026','COMPLETED',
        '{"inputTokens":100,"cachedInputTokens":80,"outputTokens":4}');
      INSERT INTO runs VALUES('r','turn:wake');
      INSERT INTO task_turns VALUES ('a','turn:wake','review',2),('a','turn:wake','deliver',2),('b','turn:wake','review',1);
      INSERT INTO workspace_inbox VALUES ('ma','wake'),('mb','wake'),('old','wake');
      INSERT INTO review_notices VALUES ('ma','a',2),('mb','b',1),('old','a',1);
      INSERT INTO automatic_dispatches VALUES ('ma','ca','pa','wake'),('mb','cb','pb','wake'),('old','obsolete','prior','wake');
    `);
    const report = (hidden: string) =>
      taskLedger({ sqlite } as EntraDatabase, "a", (id) => id === hidden);
    const ledger = report("");
    assert.equal(ledger.inputTokens, 100);
    assert.equal(ledger.runs.length, 1);
    assert.deepEqual(ledger.runs[0].sources, [
      {
        taskId: "a",
        dispatchId: "ma",
        causalChainId: "ca",
        parentEventId: "pa",
      },
      {
        taskId: "b",
        dispatchId: "mb",
        causalChainId: "cb",
        parentEventId: "pb",
      },
    ]);
    assert.equal(report("b").runs[0].sources?.length, 1);
    assert.ok(!JSON.stringify(report("pb")).includes('"cb"'));
  } finally {
    sqlite.close();
  }
});
