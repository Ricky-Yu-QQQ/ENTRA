import { migrateInTransaction } from "./migrations.js";
import {historicalReviewSchema,reviewSchema} from "./review-schema.js";
import { ExecutionSnapshotSchema } from "@entra/contracts";
import type { DatabaseSync } from "node:sqlite";

// The inventory is valid before the execution tables are installed.
export function inventory(db: DatabaseSync) {
  const count = (from: string) =>
    Number(db.prepare("SELECT count(*) n FROM " + from).get()?.n);
  return {
    tasks: count("tasks"),
    externalActions: count("external_actions"),
    attempts: count("task_runs"),
    messages: count("messages"),
    sessions: count("agent_sessions"),
    pendingApproval: count("approvals WHERE status='pending'"),
    waits: count("background_waits"),
    results: count("workspace_inbox"),
    queued: count("tasks WHERE status IN ('QUEUED','RETRYING')"),
    leases: count("tasks WHERE lease_owner IS NOT NULL"),
    followUps: count("workspace_follow_ups"),
    deliveries: count("channel_deliveries"),
    dependencies: count("task_plans,json_each(depends_on)"),
    unknownOperations: count(
      "mail_execution WHERE verification='unknown' OR (operation IS NOT NULL AND verification IS NULL)",
    ),
    pendingMail: count("mail_outbox WHERE state IN ('queued','unknown') OR (action IN ('result_ack','channel_ack') AND state!='delivered')"),
    files:
      count("messages,json_each(artifacts)") +
      count("task_runs,json_each(artifacts)") +
      count("channel_messages,json_each(artifacts)"),
  };
}
const fileLinks = `
 SELECT 'message' origin,m.id owner,f.value->>'id' file_id,f.value->>'sizeBytes' bytes FROM messages m,json_each(m.artifacts) f
 UNION ALL SELECT 'run',r.id,f.value->>'id',f.value->>'sizeBytes' FROM task_runs r,json_each(r.artifacts) f
 UNION ALL SELECT 'channel',c.id,f.value->>'id',f.value->>'sizeBytes' FROM channel_messages c,json_each(c.artifacts) f`;

// The caller supplies a manifest from its isolated backup. Never open paths
// from untrusted JSON. Ordinals are local to this export, including reused IDs.
export function auditCopy(
  db: DatabaseSync,
  files: ReadonlyMap<string, Uint8Array>,
) {
  const aliases = new Map<string, number>();
  function alias(kind: string, id: string) {
    const key = JSON.stringify([kind, id]);
    if (!aliases.has(key)) aliases.set(key, aliases.size + 1);
    return aliases.get(key)!;
  }
  const links = db
    .prepare(fileLinks)
    .all()
    .map(({ origin, owner, file_id, bytes }) => {
      if (
        typeof file_id !== "string" ||
        !files.has(file_id) ||
        files.get(file_id)?.byteLength !== bytes
      )
        throw Error("Unavailable or incomplete attachment");
      return {
        origin,
        owner: alias(String(origin), String(owner)),
        file: alias("artifact", file_id),
        bytes,
      };
    });
  return { counts: inventory(db), links };
}
const legacyResults = `SELECT workspace,peer,id,'result_ack' responsibility,state FROM mail_outbox WHERE action='result_ack' AND state!='delivered'
 UNION ALL SELECT s.workspace,s.peer,e.id,s.direction,e.result FROM mail_entry e JOIN mail_stream s ON s.key=e.stream
 WHERE e.result='pending' OR (e.result='none' AND json_extract(e.body,'$.request')=1)`;
const expand = `
CREATE TABLE turns(
 id TEXT PRIMARY KEY NOT NULL, legacy_id TEXT UNIQUE REFERENCES tasks(id),
 conversation_id TEXT NOT NULL REFERENCES conversations(id),agent_id TEXT NOT NULL REFERENCES agents(id),
 source TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('QUEUED','RETRYING','RUNNING','WAITING','COMPLETED','FAILED','CANCELLED')),
 priority TEXT NOT NULL,attempt_count INTEGER NOT NULL CHECK(attempt_count>=0),max_attempts INTEGER NOT NULL CHECK(max_attempts>0),
 lease_owner TEXT,lease_expires_at TEXT,created_at TEXT NOT NULL,finished_at TEXT,
 UNIQUE(id,conversation_id,agent_id)
);
CREATE INDEX turn_queue ON turns(conversation_id,state,priority,created_at);
CREATE TABLE runs(
 id TEXT PRIMARY KEY NOT NULL, turn_id TEXT NOT NULL REFERENCES turns(id),attempt INTEGER NOT NULL CHECK(attempt>0),
 provider_id TEXT NOT NULL REFERENCES providers(id),session_id TEXT REFERENCES agent_sessions(id),
 state TEXT NOT NULL CHECK(state IN ('RUNNING','WAITING_APPROVAL','WAITING','COMPLETED','FAILED','CANCELLED')),
 started_at TEXT NOT NULL,finished_at TEXT,end_reason TEXT,UNIQUE(turn_id,attempt)
);
CREATE TABLE turn_inputs(
 turn_id TEXT NOT NULL,conversation_id TEXT NOT NULL,agent_id TEXT NOT NULL,
 generation INTEGER NOT NULL DEFAULT 0,event_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0),scope_id TEXT NOT NULL,
 FOREIGN KEY(turn_id,conversation_id,agent_id) REFERENCES turns(id,conversation_id,agent_id),
 PRIMARY KEY(turn_id,ordinal),UNIQUE(conversation_id,agent_id,generation,event_id)
);
CREATE TABLE turn_payloads(
 turn_id TEXT NOT NULL,ordinal INTEGER NOT NULL,body TEXT NOT NULL,
 PRIMARY KEY(turn_id,ordinal), FOREIGN KEY(turn_id,ordinal) REFERENCES turn_inputs(turn_id,ordinal));
CREATE TABLE automation_runs(rule_id TEXT NOT NULL REFERENCES routines(id),trigger_id TEXT NOT NULL,
 turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),PRIMARY KEY(rule_id,trigger_id));
CREATE TABLE business_tasks(
 id TEXT PRIMARY KEY NOT NULL,owner_agent_id TEXT NOT NULL REFERENCES agents(id),origin_conversation_id TEXT REFERENCES conversations(id),
 origin_message_id TEXT REFERENCES messages(id),workspace_id TEXT REFERENCES conversations(id),
 revision INTEGER NOT NULL CHECK(revision>0),status TEXT NOT NULL CHECK(status IN ('DRAFT','QUEUED','IN_PROGRESS','WAITING_USER','WAITING_EXTERNAL','FOR_REVIEW','COMPLETED','FAILED','CANCELLED')),
 title TEXT NOT NULL,description TEXT NOT NULL
);
CREATE TABLE task_turns(task_id TEXT NOT NULL REFERENCES business_tasks(id),turn_id TEXT NOT NULL REFERENCES turns(id),
 role TEXT NOT NULL CHECK(role IN ('create','execute','supplement','review','deliver')),revision INTEGER NOT NULL CHECK(revision>0),
 PRIMARY KEY(task_id,turn_id,role,revision));
CREATE TABLE task_dependencies(task_id TEXT NOT NULL REFERENCES business_tasks(id),requires TEXT NOT NULL REFERENCES business_tasks(id),PRIMARY KEY(task_id,requires));
CREATE VIEW execution_files AS ${fileLinks};
CREATE VIEW legacy_results AS ${legacyResults};
`;
const backfill = `
CREATE TEMP VIEW evidence AS
 SELECT t.*,m.target_task_id root,m.sender_run_id sender,m.id request,d.prompt_message_id prompt,
 CASE WHEN d.task_id IS NOT NULL THEN 'channel'
 WHEN a.task_id IS NOT NULL THEN 'automation'
 WHEN t.source='automation' AND EXISTS(SELECT 1 FROM bot_receipts b
   WHERE b.id=t.id AND b.owner=t.agent_id AND b.thread=t.conversation_id) THEN 'resume'
 WHEN EXISTS(SELECT 1 FROM workspace_inbox i WHERE i.wake_id=t.id)
 OR EXISTS(SELECT 1 FROM background_waits w WHERE w.id=t.id AND w.conversation_id=t.conversation_id)
 OR EXISTS(SELECT 1 FROM messages msg WHERE msg.id=t.id AND msg.conversation_id=t.conversation_id AND json_extract(msg.assistant_interaction,'$.kind')='reply') THEN 'resume'
 WHEN t.source='task' AND m.id IS NULL AND NOT EXISTS(SELECT 1 FROM task_plans WHERE task_id=t.id)
 AND (SELECT count(*) FROM workspace_incoming WHERE task_id=t.id)=1
 AND EXISTS(SELECT 1 FROM conversation_threads WHERE id=t.conversation_id AND kind='main') THEN 'peer'
 WHEN m.target_task_id IS NOT NULL OR m.route='task' THEN 'workspace'
 WHEN m.route IN ('message','follow_up') THEN 'peer'
 ELSE t.source END kind
 FROM tasks t LEFT JOIN assistant_messages m ON m.task_id=t.id
 LEFT JOIN channel_deliveries d ON d.task_id=t.id LEFT JOIN claims a ON a.task_id=t.id;
CREATE TABLE confirmed_steers(
 legacy_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),run_id TEXT NOT NULL REFERENCES task_runs(id),
 message_id TEXT UNIQUE NOT NULL REFERENCES messages(id));
INSERT INTO confirmed_steers
 SELECT e.id,r.id,m.id FROM evidence e JOIN messages m ON m.id=e.id AND m.conversation_id=e.conversation_id
 JOIN task_runs r ON r.id=m.run_id AND r.conversation_id=e.conversation_id AND r.agent_id=e.agent_id
 WHERE e.source='chat' AND e.status='COMPLETED' AND e.attempt_count=0 AND m.role='user' AND r.task_id!=e.id;
INSERT INTO turns
 SELECT 'turn:'||id,id,conversation_id,agent_id,kind,
 CASE WHEN status LIKE 'WAITING_%' THEN 'WAITING' ELSE status END,
 priority,attempt_count,max_attempts,lease_owner,lease_expires_at,created_at,
 CASE WHEN status IN ('COMPLETED','FAILED','CANCELLED') THEN updated_at END FROM evidence WHERE status!='CREATED' AND NOT (status='CANCELLED' AND source='task' AND conversation_id IS NULL AND attempt_count=0) AND id NOT IN (SELECT legacy_id FROM confirmed_steers);
INSERT INTO runs SELECT r.id,t.id,r.attempt,r.provider_id,r.session_id,
 CASE WHEN r.status IN ('WAITING_USER','WAITING_EXTERNAL') THEN 'WAITING' ELSE r.status END,r.started_at,r.finished_at,NULL
 FROM task_runs r JOIN turns t ON t.legacy_id=r.task_id AND t.agent_id=r.agent_id AND t.conversation_id=r.conversation_id;
INSERT INTO automation_runs SELECT a.routine_id,a.task_id,t.id FROM claims a JOIN turns t ON t.legacy_id=a.task_id;
INSERT INTO turn_inputs(turn_id,conversation_id,agent_id,event_id,source_kind,source_id,ordinal,scope_id)
 -- A retry or interface action may reuse the original channel prompt.
 -- The delivery task identifies the event. Keep the prompt as source_id.
 SELECT t.id,t.conversation_id,t.agent_id,t.source||':'||
 CASE WHEN t.source='channel' THEN e.id ELSE coalesce(i.message_id,u.id,e.prompt,e.request,e.id) END,t.source,
 coalesce(i.message_id,u.id,e.prompt,e.request,e.id),row_number() OVER(PARTITION BY t.id ORDER BY coalesce(msg.seq,u.seq))-1,t.conversation_id
 FROM turns t JOIN evidence e ON e.id=t.legacy_id LEFT JOIN workspace_inbox i ON i.wake_id=e.id
 LEFT JOIN messages msg ON msg.id=i.message_id
 LEFT JOIN (SELECT r.turn_id,m.id,m.seq,m.conversation_id FROM messages m JOIN runs r ON r.id=m.run_id WHERE m.role='user') u
 ON u.turn_id=t.id AND u.conversation_id=t.conversation_id AND t.source='chat' AND i.message_id IS NULL;
INSERT INTO business_tasks
 SELECT e.id,e.agent_id,r.conversation_id,NULL,e.conversation_id,1,
 CASE e.status WHEN 'CREATED' THEN 'DRAFT' WHEN 'RUNNING' THEN 'IN_PROGRESS' WHEN 'RETRYING' THEN 'IN_PROGRESS'
 WHEN 'WAITING_APPROVAL' THEN 'WAITING_EXTERNAL' ELSE e.status END,e.title,e.description
 FROM evidence e LEFT JOIN task_plans p ON p.task_id=e.id LEFT JOIN task_runs r ON r.id=coalesce(e.sender,p.origin_run_id)
 WHERE e.kind IN ('task','workspace') AND e.root IS NULL AND e.source='task';
INSERT INTO task_turns SELECT b.id,t.id,'execute',1 FROM business_tasks b JOIN turns t ON t.legacy_id=b.id;
INSERT INTO task_turns SELECT e.root,t.id,'supplement',1 FROM evidence e JOIN turns t ON t.legacy_id=e.id WHERE e.root IS NOT NULL;
INSERT OR IGNORE INTO task_turns SELECT e.root,r.turn_id,'supplement',1 FROM evidence e
 JOIN confirmed_steers s ON s.legacy_id=e.id JOIN runs r ON r.id=s.run_id WHERE e.root IS NOT NULL;
INSERT INTO task_turns SELECT b.id,r.turn_id,'create',1 FROM business_tasks b JOIN evidence e ON e.id=b.id
 LEFT JOIN task_plans p ON p.task_id=b.id JOIN runs r ON r.id=coalesce(e.sender,p.origin_run_id);
INSERT INTO task_dependencies SELECT p.task_id,j.value FROM task_plans p,json_each(p.depends_on) j;
`;
function reject(db: DatabaseSync, query: string, reason: string) {
  if (db.prepare(query).get()) throw Error("Upgrade blocked: " + reason);
}

export function assertDrained(db: DatabaseSync, carryChat: boolean) {
  // The existing daemon owns the outbox. Never invent a receipt or
  // consume its retry key during schema conversion.
  // Only the normal daemon has the durable input queue and its original
  // request IDs. A sandbox must still start with no outstanding work.
  const transferable = carryChat ? `(status='QUEUED' AND source='chat' AND attempt_count=0
    AND lease_owner IS NULL AND lease_expires_at IS NULL
    AND CASE WHEN json_valid(checkpoint_json) THEN
      json_extract(checkpoint_json,'$.type')='chat-prompt'
      AND json_type(checkpoint_json,'$.artifacts')='array'
      AND json_type(checkpoint_json,'$.pendingSteer') IS NULL ELSE 0 END
    AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=tasks.conversation_id AND c.agent_id=tasks.agent_id)
    AND NOT EXISTS(SELECT 1 FROM assistant_messages m WHERE m.task_id=tasks.id))` : "0";
  const blockers = {
    results: `SELECT 1 FROM (${legacyResults})`,
    streams: `SELECT 1 FROM mail_stream WHERE received!=bound OR reviewed!=bound`,
    intents: `SELECT 1 FROM mail_entry WHERE intent IS NOT NULL AND activated=0`,
    outbox: `SELECT 1 FROM mail_outbox WHERE state IN ('unknown','queued')`,
    tasks: `SELECT 1 FROM tasks WHERE (status NOT IN ('COMPLETED','FAILED','CANCELLED','CREATED') OR lease_owner IS NOT NULL)
      AND NOT coalesce(${transferable},0)`,
    waits: `SELECT 1 FROM background_waits WHERE state='waiting'`,
    approvals: `SELECT 1 FROM approvals WHERE status='pending'`,
    externalActions: `SELECT 1 FROM external_actions WHERE status='pending'`,
    verification: `SELECT 1 FROM mail_execution WHERE verification='unknown' OR (operation IS NOT NULL AND verification IS NULL)`,
    delegations: `SELECT 1 FROM workspace_outgoing WHERE json_extract(state,'$.status') NOT IN ('COMPLETED','FAILED','CANCELLED')
      OR EXISTS(SELECT 1 FROM json_each(state,'$.followUps') WHERE NOT coalesce(json_extract(value,'$.finished'),0))`,
    leases: "SELECT 1 FROM tasks WHERE lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL",
  };
  const counts = Object.fromEntries(Object.entries(blockers).map(([key, sql]) =>
    [key, Number(db.prepare(`SELECT count(*) n FROM (${sql})`).get()?.n)]));
  if (Object.values(counts).some(Boolean)) throw Error(
    "Upgrade blocked: legacy work has not drained " + JSON.stringify(counts) +
    ". Resolve approvals, waits and live leases on the previous daemon. Verify unknown external receipts manually before retrying. Do not replay actions.");

}

export function upgradeCopy(db: DatabaseSync, activate = false, finalize?: (db: DatabaseSync) => void) {
  if (!db.prepare("PRAGMA foreign_keys").get()?.foreign_keys)
    throw Error("Foreign keys required");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (finalize) {
      migrateInTransaction(db);
      // Only settle expired local chat attempts. Never start another provider or
      // infer acceptance of a tool call from an expired lease.
      db.exec(`CREATE TEMP TABLE expired_chat AS SELECT t.id,r.id run FROM tasks t JOIN task_runs r
        ON r.task_id=t.id AND r.attempt=t.attempt_count AND r.status='RUNNING' AND r.finished_at IS NULL
        WHERE t.source='chat' AND t.status='RUNNING' AND (
          julianday(t.lease_expires_at)<julianday('now') OR
          (t.lease_owner IS NULL AND t.lease_expires_at IS NULL AND julianday(r.started_at)<julianday('now','-5 minutes')
            AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=t.conversation_id AND c.active_run_id=r.id AND c.agent_id=r.agent_id)
            AND NOT EXISTS(SELECT 1 FROM messages WHERE run_id=r.id AND role!='user')
            AND NOT EXISTS(SELECT 1 FROM mail_execution WHERE task=t.id)))
        AND NOT EXISTS(SELECT 1 FROM external_actions WHERE task_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM assistant_messages WHERE task_id=t.id OR sender_run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM channel_deliveries WHERE task_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM approvals WHERE task_id=t.id);
        UPDATE task_runs SET status='FAILED',finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (SELECT run FROM expired_chat);
        UPDATE tasks SET status='FAILED',lease_owner=NULL,lease_expires_at=NULL,error_message='Interrupted before upgrade. Check prior output before retrying.'
          WHERE id IN (SELECT id FROM expired_chat);
        UPDATE conversations SET active_run_id=NULL WHERE active_run_id IN (SELECT run FROM expired_chat);
        DROP TABLE expired_chat;`);
      assertDrained(db,true);
    }
    const version = db.prepare("pragma user_version").get()?.user_version;
    if (version !== 39 && version !== 40)
      throw Error("Expected v39 or rehearsal v40");
    if (version === 39) {
      db.exec(expand);
      db.exec(reviewSchema);
      if (!finalize) db.exec(historicalReviewSchema);
      db.exec(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE name='cognition_routine_tasks'",
          )
          .get()
          ? "CREATE TEMP VIEW claims AS SELECT task_id,routine_id FROM cognition_routine_tasks"
          : "CREATE TEMP VIEW claims AS SELECT NULL task_id,NULL routine_id WHERE 0",
      );
      db.exec(backfill);
      // External delivery attempts remain in assistant_messages. They never
      // started a local provider, so they cannot count as local runs.
      db.exec(`UPDATE turns AS t SET attempt_count=0 WHERE (t.source='peer' AND t.state IN ('COMPLETED','FAILED','CANCELLED') AND t.attempt_count=1
 AND NOT EXISTS(SELECT 1 FROM runs WHERE turn_id=t.id)
 AND EXISTS(SELECT 1 FROM assistant_messages m JOIN agents a ON a.id=m.recipient_agent_id
 WHERE m.task_id=t.legacy_id AND m.route='message' AND m.recipient_agent_id=t.agent_id AND a.provider_id='external-dot-mcp'))`);
      reject(
        db,
        "SELECT 1 FROM evidence e JOIN business_tasks b ON b.id=e.root WHERE b.owner_agent_id!=e.agent_id OR b.workspace_id IS NOT e.conversation_id",
        "follow-up ownership",
      );
      reject(
        db,
        "SELECT 1 FROM turns t JOIN conversations c ON c.id=t.conversation_id WHERE c.agent_id!=t.agent_id",
        "conversation ownership",
      );
      reject(
        db,
        "SELECT 1 FROM workspace_inbox i JOIN turns t ON t.legacy_id=i.wake_id JOIN messages m ON m.id=i.message_id WHERE m.conversation_id!=t.conversation_id",
        "inbox scope",
      );
      reject(
        db,
        "SELECT 1 FROM approvals a JOIN runs r ON r.id=a.run_id JOIN turns t ON t.id=r.turn_id WHERE a.task_id!=t.legacy_id OR a.conversation_id!=t.conversation_id",
        "approval scope",
      );
      reject(
        db,
        `SELECT 1 FROM evidence e WHERE (kind='automation'
 -- Delivery receipts expire, and presence notifications and webhooks have no rule.
 -- Keep their terminal history without fabricating a trigger or replaying it.
 AND status NOT IN ('COMPLETED','CANCELLED','FAILED') AND NOT EXISTS(SELECT 1 FROM claims WHERE task_id=e.id))
 OR (status='CREATED' AND NOT EXISTS(SELECT 1 FROM business_tasks WHERE id=e.id))
 OR (kind='task' AND NOT (status='CANCELLED' AND attempt_count=0) AND NOT EXISTS(SELECT 1 FROM task_plans WHERE task_id=e.id)
    AND NOT EXISTS(SELECT 1 FROM conversation_threads WHERE id=e.conversation_id AND kind='task')
    AND NOT (e.status IN ('COMPLETED','CANCELLED','FAILED') AND EXISTS(
      SELECT 1 FROM task_runs r WHERE r.task_id=e.id AND r.agent_id=e.agent_id AND r.conversation_id=e.conversation_id
       AND r.status=e.status AND r.finished_at IS NOT NULL)))
 OR (kind='workspace' AND root IS NULL AND source!='task' AND NOT EXISTS(
 SELECT 1 FROM assistant_messages m JOIN task_runs r ON r.id=m.sender_run_id
 JOIN conversation_threads th ON th.id=e.conversation_id AND th.kind='side' AND th.parent_thread_id=r.conversation_id
 WHERE e.source='chat' AND m.id=e.request AND m.route='task' AND m.recipient_agent_id=e.agent_id AND r.agent_id=e.agent_id))`,
        "ambiguous source",
      );
      db.exec("DROP VIEW temp.evidence; DROP VIEW temp.claims");
    }
    reject(
      db,
      `SELECT 1 FROM turns t WHERE attempt_count!=(SELECT count(*) FROM runs WHERE turn_id=t.id)
 OR attempt_count!=coalesce((SELECT max(attempt) FROM runs WHERE turn_id=t.id),0)
 UNION ALL SELECT 1 FROM task_runs r LEFT JOIN runs n ON n.id=r.id WHERE n.id IS NULL`,
      "attempt mapping",
    );
    // v40 copies created before this backfill can already have new messages.
    // Adopt only the original immutable run links, never infer a run from order.
    reject(db, `SELECT 1 FROM messages m
      JOIN runs r ON r.id=m.run_id JOIN turns t ON t.id=r.turn_id
      LEFT JOIN execution_messages x ON x.message_id=m.id
      WHERE m.conversation_id!=t.conversation_id OR x.run_id!=r.id`,
      "message scope");
    db.exec(`INSERT INTO execution_messages(message_id,run_id)
      SELECT m.id,r.id FROM messages m JOIN runs r ON r.id=m.run_id
      WHERE NOT EXISTS(SELECT 1 FROM execution_messages x WHERE x.message_id=m.id)`);
    reject(
      db,
      `WITH RECURSIVE paths(a,b) AS (SELECT * FROM task_dependencies UNION SELECT a,requires FROM paths JOIN task_dependencies ON b=task_id)
 SELECT 1 FROM paths WHERE a=b`,
      "dependency cycle",
    );
    reject(
      db,
      "SELECT 1 FROM execution_files WHERE file_id IS NULL OR bytes IS NULL",
      "artifact mapping",
    );
    reject(db, "PRAGMA foreign_key_check", "orphan");
    reject(
      db,
      "SELECT 1 FROM pragma_integrity_check WHERE integrity_check!='ok'",
      "integrity",
    );
    if (activate) assertDrained(db, !!finalize);
    rehearsalSnapshot(db);
    if (finalize) {
      if (!activate || version !== 39) throw Error("Requires drained v39 database");
      finalize(db);
      reject(db, "PRAGMA foreign_key_check", "orphan after cutover");
      reject(db, "SELECT 1 FROM pragma_integrity_check WHERE integrity_check!='ok'", "cutover integrity");
    }
    db.exec(finalize ? "PRAGMA user_version=41; COMMIT" : "PRAGMA user_version=40; COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

// Offline consistency check only. This unfiltered snapshot must never be
// exposed by a client endpoint or included in the anonymous inventory.
export function rehearsalSnapshot(db: DatabaseSync) {
  const parsed = ExecutionSnapshotSchema.safeParse({
    version: 2,
    turns: db
      .prepare(
        `SELECT id,conversation_id conversationId,agent_id agentId,source,state,priority,
 attempt_count attemptCount,max_attempts maxAttempts,lease_owner leaseOwner,lease_expires_at leaseExpiresAt,
 created_at createdAt,finished_at finishedAt FROM turns`,
      )
      .all(),
    runs: db
      .prepare(
        `SELECT id,turn_id turnId,attempt,provider_id providerId,session_id sessionId,
 state,started_at startedAt,finished_at finishedAt,end_reason endReason FROM runs`,
      )
      .all(),
    tasks: db
      .prepare(
        `SELECT id,owner_agent_id ownerAgentId,origin_conversation_id originConversationId,
 origin_message_id originMessageId,workspace_id workspaceId,revision,status,title,description FROM business_tasks`,
      )
      .all(),
    links: db
      .prepare(
        "SELECT task_id taskId,turn_id turnId,role,revision FROM task_turns",
      )
      .all(),
  });
  if (!parsed.success) throw Error("Execution snapshot contract mismatch");
  return parsed.data;
}
