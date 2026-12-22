import type { Task, TaskRun, Turn } from "@entra/contracts";
import type { DatabaseSync } from "node:sqlite";

// Keep identifiers referenced by the journal, approvals, messages and third-party
// extension tables. Scheduling fields live exclusively in turns and runs.
// The old column layout is a read projection for existing API consumers.
export function installExecutionStorage(db: DatabaseSync) {
  if (!db.isTransaction)
    throw Error("Cutover requires the migration transaction");
  db.exec(`
    ALTER TABLE tasks RENAME TO turn_metadata;
    ALTER TABLE task_runs RENAME TO run_metadata;
    DROP INDEX tasks_status_idx;
    ALTER TABLE turn_metadata ADD COLUMN pending_state TEXT;
    ALTER TABLE turn_metadata ADD COLUMN origin_kind TEXT;
    UPDATE turn_metadata SET origin_kind=coalesce(
      (SELECT source FROM turns WHERE legacy_id=turn_metadata.id),source);
    INSERT INTO requirements SELECT id,revision,description FROM business_tasks;
    CREATE TABLE review_notices(notice_id TEXT PRIMARY KEY REFERENCES messages(id),
      task_id TEXT NOT NULL,revision INTEGER NOT NULL,
      FOREIGN KEY(task_id,revision) REFERENCES review_inbox(task_id,revision));
    CREATE TRIGGER confirm_peer_reply AFTER UPDATE OF status ON workspace_reply_log
    WHEN NEW.status='delivered' AND NEW.origin=NEW.task BEGIN
      UPDATE deliveries SET state='accepted',receipt='remote:'||NEW.task
      WHERE id='peer:'||NEW.task AND state='unknown' AND body=NEW.body;
    END;
    CREATE TRIGGER confirm_local_reply AFTER UPDATE OF reply_message_id ON assistant_messages
    WHEN NEW.reply_message_id IS NOT NULL AND NEW.route='message' BEGIN
      UPDATE deliveries SET state='accepted',receipt='message:'||NEW.reply_message_id
      WHERE id='peer:'||NEW.task_id AND state='unknown';
    END;
    CREATE TRIGGER close_peer_review AFTER UPDATE OF state ON deliveries
    WHEN NEW.state='accepted' AND NEW.id LIKE 'peer:%' BEGIN
      INSERT OR IGNORE INTO task_turns
        SELECT b.id,i.review_turn,k.role,b.revision FROM delivery_items d
        JOIN business_tasks b ON b.id=d.task_id AND b.revision=d.revision AND b.status='FOR_REVIEW'
        JOIN review_inbox i ON i.task_id=b.id AND i.revision=b.revision
        CROSS JOIN (SELECT 'review' role UNION ALL SELECT 'deliver') k
        WHERE d.delivery_id=NEW.id AND i.handled=0 AND i.review_turn IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM task_turns l JOIN turns t ON t.id=l.turn_id
          WHERE l.task_id=b.id AND l.role IN ('execute','supplement') AND t.state NOT IN ('CANCELLED','FAILED','COMPLETED'));
      UPDATE review_inbox SET handled=1 WHERE (task_id,revision,review_turn) IN (
        SELECT d.task_id,d.revision,l.turn_id FROM delivery_items d JOIN task_turns l
        ON d.task_id=l.task_id AND d.revision=l.revision AND l.role='deliver' WHERE d.delivery_id=NEW.id);
      UPDATE business_tasks SET status='COMPLETED' WHERE status='FOR_REVIEW' AND (id,revision) IN (
        SELECT d.task_id,d.revision FROM delivery_items d JOIN review_inbox i
        ON d.task_id=i.task_id AND d.revision=i.revision WHERE d.delivery_id=NEW.id AND i.handled=1);
      UPDATE deliveries SET state='closed' WHERE id=NEW.id;
    END;
    CREATE TRIGGER link_plan AFTER INSERT ON task_plans
      WHEN EXISTS(SELECT 1 FROM business_tasks WHERE id=NEW.task_id) BEGIN
      UPDATE business_tasks SET origin_conversation_id=(SELECT conversation_id FROM run_metadata WHERE id=NEW.origin_run_id)
      WHERE id=NEW.task_id;
      INSERT OR IGNORE INTO task_turns SELECT NEW.task_id,turn_id,'create',1 FROM runs WHERE id=NEW.origin_run_id;
      INSERT OR IGNORE INTO task_dependencies SELECT NEW.task_id,value FROM json_each(NEW.depends_on);
    END;
    CREATE TRIGGER link_supplement AFTER INSERT ON assistant_messages
    WHEN NEW.route='task' AND NEW.target_task_id IS NOT NULL AND NEW.task_id!=NEW.target_task_id AND EXISTS(
      SELECT 1 FROM business_tasks b JOIN turns t ON t.id='turn:'||NEW.task_id
      WHERE b.id=NEW.target_task_id AND t.agent_id=b.owner_agent_id AND b.workspace_id=t.conversation_id
    ) BEGIN
      UPDATE turns SET source='workspace' WHERE id='turn:'||NEW.task_id;
      UPDATE turn_inputs SET source_kind='workspace' WHERE turn_id='turn:'||NEW.task_id;
      UPDATE parent_requests SET resumed='turn:'||NEW.task_id
      WHERE task_id=NEW.target_task_id AND resumed IS NULL AND revision=(
        SELECT revision FROM business_tasks WHERE id=NEW.target_task_id);
      UPDATE business_tasks SET revision=revision+1,status='IN_PROGRESS' WHERE id=NEW.target_task_id;
      INSERT INTO requirements SELECT id,revision,NEW.body FROM business_tasks WHERE id=NEW.target_task_id;
      INSERT INTO task_turns SELECT id,'turn:'||NEW.task_id,'supplement',revision FROM business_tasks WHERE id=NEW.target_task_id;
    END;
    ALTER TABLE turn_metadata ADD COLUMN wait_kind TEXT;
    ALTER TABLE run_metadata ADD COLUMN wait_kind TEXT;
    UPDATE turn_metadata SET
      pending_state=CASE WHEN NOT EXISTS(SELECT 1 FROM turns WHERE legacy_id=turn_metadata.id) THEN status END,
      wait_kind=CASE WHEN status LIKE 'WAITING_%' THEN status END;
    UPDATE run_metadata SET wait_kind=CASE WHEN status LIKE 'WAITING_%' THEN status END;
    ALTER TABLE turn_metadata DROP COLUMN status;
    UPDATE turn_metadata SET lease_owner=NULL,lease_expires_at=NULL WHERE pending_state IS NULL;
    ALTER TABLE turn_metadata RENAME COLUMN lease_owner TO pending_owner;
    ALTER TABLE turn_metadata RENAME COLUMN lease_expires_at TO pending_expiry;
    ALTER TABLE turn_metadata DROP COLUMN attempt_count;
    ALTER TABLE run_metadata DROP COLUMN status;
    ALTER TABLE run_metadata DROP COLUMN finished_at;
    CREATE INDEX turn_lease_expiry ON turns(state,lease_expires_at);

    CREATE VIEW tasks AS
      SELECT m.rowid AS rowid,m.id,m.conversation_id,m.agent_id,m.title,m.description,
        CASE WHEN t.state='WAITING' THEN m.wait_kind ELSE coalesce(t.state,m.pending_state) END status,
        m.priority,coalesce(t.attempt_count,0) attempt_count,m.max_attempts,
        coalesce(t.lease_owner,m.pending_owner) lease_owner,coalesce(t.lease_expires_at,m.pending_expiry) lease_expires_at,
        m.checkpoint_json,m.error_message,m.outcome_id,m.created_at,m.updated_at,m.source
      FROM turn_metadata m LEFT JOIN turns t ON t.id='turn:'||m.id;
    CREATE VIEW task_runs AS
      SELECT m.rowid AS rowid,m.id,m.task_id,m.conversation_id,m.agent_id,r.provider_id,r.attempt,
        CASE WHEN r.state='WAITING' THEN m.wait_kind ELSE r.state END status,
        r.session_id,m.worktree_path,m.trace_metrics,m.trace_steps,m.artifacts,r.started_at,r.finished_at
      FROM run_metadata m JOIN runs r ON r.id=m.id;

    CREATE TRIGGER record_handoff AFTER UPDATE OF state ON runs WHEN NEW.state='COMPLETED'
      AND EXISTS(SELECT 1 FROM parent_requests WHERE run_id=NEW.id) BEGIN
      UPDATE runs SET end_reason='handed_off' WHERE id=NEW.id;
    END;
    CREATE TRIGGER verify_message_scope BEFORE INSERT ON execution_messages
    WHEN NOT EXISTS (
      SELECT 1 FROM messages m JOIN runs r ON r.id=NEW.run_id
      JOIN turns t ON t.id=r.turn_id AND t.conversation_id=m.conversation_id WHERE m.id=NEW.message_id
    ) BEGIN SELECT RAISE(ABORT,'Message owner mismatch'); END;

    CREATE TRIGGER bind_prompt AFTER INSERT ON execution_messages
    WHEN EXISTS (SELECT 1 FROM messages WHERE id=NEW.message_id AND role='user')
    BEGIN
      UPDATE turn_inputs SET source_id=NEW.message_id
      WHERE ordinal=0 AND source_kind='chat' AND turn_id='turn:'||source_id
        AND turn_id=(SELECT turn_id FROM runs WHERE id=NEW.run_id);
    END;

    -- A confirmed in-flight addition belongs to the active attempt. It must
    -- never appear as another runnable turn or lose its assignment link.
    CREATE TRIGGER confirm_input AFTER INSERT ON messages WHEN NEW.role='user' AND EXISTS (
      SELECT 1 FROM turns q JOIN turn_metadata m ON q.id='turn:'||m.id
      JOIN runs r ON r.id=NEW.run_id AND r.turn_id!=q.id
      JOIN turns active ON active.id=r.turn_id AND active.agent_id=q.agent_id
      WHERE m.id=NEW.id AND m.source='chat' AND q.conversation_id=NEW.conversation_id
        AND q.state='COMPLETED' AND q.attempt_count=0
    ) BEGIN
      INSERT INTO confirmed_steers VALUES(NEW.id,NEW.run_id,NEW.id);
      INSERT INTO turn_inputs(turn_id,conversation_id,agent_id,generation,event_id,source_kind,source_id,ordinal,scope_id)
        SELECT i.turn_id,i.conversation_id,i.agent_id,i.generation,'chat:'||NEW.id,'chat',NEW.id,
          max(i.ordinal)+1,i.scope_id FROM turn_inputs i JOIN runs r ON i.turn_id=r.turn_id
        WHERE r.id=NEW.run_id GROUP BY i.turn_id;
      INSERT INTO turn_payloads SELECT turn_id,ordinal,NEW.content FROM turn_inputs
        WHERE turn_id=(SELECT turn_id FROM runs WHERE id=NEW.run_id) AND event_id='chat:'||NEW.id;
      INSERT OR IGNORE INTO task_turns SELECT task_id,r.turn_id,role,revision FROM task_turns a
        JOIN runs r ON r.id=NEW.run_id WHERE a.turn_id='turn:'||NEW.id;
      UPDATE parent_requests SET resumed=(SELECT turn_id FROM runs WHERE id=NEW.run_id) WHERE resumed='turn:'||NEW.id;
      DELETE FROM task_turns WHERE turn_id='turn:'||NEW.id;
      DELETE FROM turn_payloads WHERE turn_id='turn:'||NEW.id;
      DELETE FROM turn_inputs WHERE turn_id='turn:'||NEW.id;
      DELETE FROM turns WHERE id='turn:'||NEW.id;
      UPDATE turn_metadata SET pending_state='COMPLETED' WHERE id=NEW.id;
    END;
    CREATE TRIGGER link_message AFTER INSERT ON messages WHEN NEW.run_id IS NOT NULL BEGIN
      INSERT INTO execution_messages(message_id,run_id) VALUES(NEW.id,NEW.run_id);
    END;
    CREATE TRIGGER unlink_message BEFORE DELETE ON messages BEGIN
      DELETE FROM execution_messages WHERE message_id=OLD.id;
    END;
    CREATE TRIGGER relink_message AFTER UPDATE OF run_id ON messages WHEN OLD.run_id IS NOT NEW.run_id BEGIN
      DELETE FROM execution_messages WHERE message_id=OLD.id;
      INSERT INTO execution_messages SELECT NEW.id,NEW.run_id WHERE NEW.run_id IS NOT NULL;
    END;
  `);
}

export function writeTurn(db: DatabaseSync, t: Task, origin: Turn["source"]) {
  const source = t.source ?? "task";
  const waiting = t.status.startsWith("WAITING_");
  const bound = t.conversationId && t.status !== "CREATED";
  const id = "turn:" + t.id;
  db.prepare(
    `INSERT INTO turn_metadata
    (id,conversation_id,agent_id,title,description,priority,max_attempts,checkpoint_json,error_message,
    outcome_id,created_at,updated_at,source,pending_state,wait_kind,pending_owner,pending_expiry,origin_kind)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,title=excluded.title,
    description=excluded.description,priority=excluded.priority,max_attempts=excluded.max_attempts,
    checkpoint_json=excluded.checkpoint_json,error_message=excluded.error_message,outcome_id=excluded.outcome_id,
    updated_at=excluded.updated_at,pending_state=excluded.pending_state,wait_kind=excluded.wait_kind,
    pending_owner=excluded.pending_owner,pending_expiry=excluded.pending_expiry`,
  ).run(
    t.id,
    t.conversationId ?? null,
    t.agentId,
    t.title,
    t.description,
    t.priority,
    t.maxAttempts,
    t.checkpointJson ?? null,
    t.errorMessage ?? null,
    t.outcomeId ?? null,
    t.createdAt,
    t.updatedAt,
    source,
    bound ? null : t.status,
    waiting ? t.status : null,
    bound ? null : (t.leaseOwner ?? null),
    bound ? null : (t.leaseExpiresAt ?? null),
    origin,
  );
  if (origin === "task") {
    const status =
      t.status === "CREATED"
        ? "DRAFT"
        : t.status === "RUNNING" || t.status === "RETRYING"
          ? "IN_PROGRESS"
          : t.status === "WAITING_APPROVAL"
            ? "WAITING_EXTERNAL"
            : t.status;
    db.prepare(
      `INSERT INTO business_tasks(id,owner_agent_id,workspace_id,revision,status,title,description)
      VALUES(?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,
      title=excluded.title,description=excluded.description,
      revision=revision+(excluded.description!=description),
      status=CASE WHEN excluded.status='COMPLETED' AND (business_tasks.status='FOR_REVIEW' OR
        EXISTS(SELECT 1 FROM task_plans WHERE task_id=business_tasks.id) OR
        EXISTS(SELECT 1 FROM parent_requests p WHERE p.task_id=business_tasks.id AND p.revision=business_tasks.revision))
        THEN business_tasks.status ELSE excluded.status END`,
    ).run(
      t.id,
      t.agentId,
      t.conversationId ?? null,
      status,
      t.title,
      t.description,
    );
    db.prepare(
      "INSERT OR IGNORE INTO requirements SELECT id,revision,description FROM business_tasks WHERE id=?",
    ).run(t.id);
  }
  if (!bound || !t.conversationId) return;
  const state = waiting ? "WAITING" : t.status;
  const finished = ["FAILED", "CANCELLED", "COMPLETED"].includes(state);
  const owner = db
    .prepare("SELECT agent_id FROM conversations WHERE id=?")
    .get(t.conversationId);
  if (owner?.agent_id !== t.agentId) throw Error("Turn owner mismatch");
  db.prepare(
    `INSERT INTO turns
    (id,conversation_id,agent_id,source,state,priority,attempt_count,max_attempts,lease_owner,lease_expires_at,created_at,finished_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,priority=excluded.priority,
    attempt_count=excluded.attempt_count,max_attempts=excluded.max_attempts,lease_owner=excluded.lease_owner,
    lease_expires_at=excluded.lease_expires_at,finished_at=excluded.finished_at`,
  ).run(
    id,
    t.conversationId,
    t.agentId,
    origin,
    state,
    t.priority,
    t.attemptCount,
    t.maxAttempts,
    t.leaseOwner ?? null,
    t.leaseExpiresAt ?? null,
    t.createdAt,
    finished ? t.updatedAt : null,
  );
  db.prepare(
    `INSERT INTO turn_inputs(turn_id,conversation_id,agent_id,event_id,source_kind,source_id,ordinal,scope_id)
    SELECT ?,?,?,?,?,?,0,? WHERE NOT EXISTS(SELECT 1 FROM turn_inputs WHERE turn_id=?)`,
  ).run(
    id,
    t.conversationId,
    t.agentId,
    id,
    origin,
    t.id,
    t.conversationId,
    id,
  );
  if (origin === "task")
    db.prepare(
      "INSERT OR IGNORE INTO task_turns SELECT id,?,'execute',revision FROM business_tasks WHERE id=?",
    ).run(id, t.id);
  db.prepare(
    `INSERT INTO turn_payloads(turn_id,ordinal,body) VALUES(?,0,?)
    ON CONFLICT(turn_id,ordinal) DO NOTHING`,
  ).run(id, t.description);
}

export function writeRun(db: DatabaseSync, r: TaskRun) {
  const turnId = "turn:" + r.taskId;
  if (
    !db
      .prepare(
        "SELECT 1 FROM turns WHERE id=? AND conversation_id=? AND agent_id=?",
      )
      .get(turnId, r.conversationId, r.agentId)
  )
    throw Error("Run owner mismatch");
  const waiting = ["WAITING_USER", "WAITING_EXTERNAL"].includes(r.status);
  db.prepare(
    `INSERT INTO runs(id,turn_id,attempt,provider_id,session_id,state,started_at,finished_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id,
    session_id=excluded.session_id,state=excluded.state,finished_at=excluded.finished_at`,
  ).run(
    r.id,
    turnId,
    r.attempt,
    r.providerId,
    r.sessionId ?? null,
    waiting ? "WAITING" : r.status,
    r.startedAt,
    r.finishedAt ?? null,
  );
  db.prepare(
    `INSERT INTO run_metadata
    (id,task_id,conversation_id,agent_id,provider_id,attempt,session_id,worktree_path,trace_metrics,trace_steps,artifacts,started_at,wait_kind)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET worktree_path=excluded.worktree_path,
    trace_metrics=excluded.trace_metrics,trace_steps=excluded.trace_steps,artifacts=excluded.artifacts,wait_kind=excluded.wait_kind`,
  ).run(
    r.id,
    r.taskId,
    r.conversationId,
    r.agentId,
    r.providerId,
    r.attempt,
    r.sessionId ?? null,
    r.worktreePath ?? null,
    r.traceMetrics ? JSON.stringify(r.traceMetrics) : null,
    JSON.stringify(r.traceSteps),
    JSON.stringify(r.artifacts),
    r.startedAt,
    waiting ? r.status : null,
  );
}

// Existing v41 databases have the chat-message trigger, but an assistant
// addition can be acknowledged without inserting a new user message.
export function ensureExecutionRules(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS peer_review_events(delivery_id TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS enqueue_peer_review AFTER UPDATE OF state ON deliveries
    WHEN NEW.state='closed' AND OLD.state='accepted' AND NEW.id LIKE 'peer:%' BEGIN
      INSERT OR IGNORE INTO peer_review_events VALUES(NEW.id);
    END;
    DROP TRIGGER IF EXISTS recover_turn;
    DROP TRIGGER IF EXISTS recover_run;
    CREATE TRIGGER IF NOT EXISTS confirm_assistant_steer AFTER UPDATE OF steered_run_id ON assistant_messages
    WHEN NEW.steered_run_id IS NOT NULL AND OLD.steered_run_id IS NULL AND NEW.route='task'
    AND EXISTS (SELECT 1 FROM task_turns WHERE task_id=NEW.target_task_id AND turn_id='turn:'||NEW.task_id AND role='supplement')
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM runs r JOIN turns t ON t.id=r.turn_id JOIN turns q ON q.id='turn:'||NEW.task_id
        WHERE r.id=NEW.steered_run_id AND t.conversation_id=q.conversation_id AND t.agent_id=q.agent_id
          AND q.agent_id=NEW.recipient_agent_id AND t.id!=q.id
      ) THEN RAISE(ABORT,'Steer outside assigned workspace') END;
      UPDATE task_turns SET turn_id=(SELECT turn_id FROM runs WHERE id=NEW.steered_run_id)
        WHERE task_id=NEW.target_task_id AND turn_id='turn:'||NEW.task_id AND role='supplement';
      UPDATE parent_requests SET resumed=(SELECT turn_id FROM runs WHERE id=NEW.steered_run_id)
        WHERE task_id=NEW.target_task_id AND resumed='turn:'||NEW.task_id;
    END;`);
}

export function verifyExecutionSchema(db: DatabaseSync) {
  const count=db.prepare(`SELECT count(*) n FROM sqlite_schema
    WHERE (type='view' AND name IN ('tasks','task_runs'))
       OR (type='table' AND name IN ('turns','runs','turn_metadata','run_metadata','task_turns',
          'business_tasks','task_dependencies','turn_inputs','work_results','review_inbox','delivery_items','deliveries'))`).get()?.n;
  if (count !== 14) throw Error("Incomplete execution schema");
}
