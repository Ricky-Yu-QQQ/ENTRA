// Part of the same offline v40 transaction as turns and business_tasks.
export const reviewSchema = `
CREATE TABLE reply_reminders(turn_id TEXT PRIMARY KEY REFERENCES turns(id));
CREATE TABLE first_receipts(id TEXT PRIMARY KEY,body TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('unknown','accepted','rejected')),attempts INTEGER NOT NULL,called_at INTEGER NOT NULL,accepted_at INTEGER,first_action_at INTEGER);
CREATE TABLE execution_messages(message_id TEXT PRIMARY KEY REFERENCES messages(id),run_id TEXT NOT NULL REFERENCES runs(id));
CREATE TABLE parent_requests(
 run_id TEXT PRIMARY KEY REFERENCES runs(id),task_id TEXT NOT NULL REFERENCES business_tasks(id),
 revision INTEGER NOT NULL,parent_turn TEXT NOT NULL UNIQUE REFERENCES turns(id),reason TEXT NOT NULL,
 resumed TEXT UNIQUE REFERENCES turns(id));
CREATE TABLE requirements(task_id TEXT REFERENCES business_tasks(id), revision INTEGER NOT NULL,description TEXT NOT NULL,
 PRIMARY KEY(task_id,revision));
CREATE TABLE work_results(
 task_id TEXT NOT NULL,revision INTEGER NOT NULL,run_id TEXT NOT NULL REFERENCES runs(id),
 message_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(task_id,revision),
 FOREIGN KEY(task_id,revision) REFERENCES requirements(task_id,revision),
 UNIQUE(task_id,revision,message_id));
CREATE TRIGGER immutable_result BEFORE UPDATE ON work_results BEGIN SELECT RAISE(ABORT,'Immutable result'); END;
CREATE TRIGGER keep_result BEFORE DELETE ON work_results BEGIN SELECT RAISE(ABORT,'Immutable result'); END;
CREATE TABLE review_inbox(task_id TEXT NOT NULL,revision INTEGER NOT NULL,
 review_turn TEXT REFERENCES turns(id),handled INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(task_id,revision),FOREIGN KEY(task_id,revision) REFERENCES work_results(task_id,revision));
CREATE TABLE deliveries(id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
 body TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('ready','unknown','accepted','closed','void')),receipt TEXT UNIQUE);
CREATE TABLE delivery_items(delivery_id TEXT NOT NULL REFERENCES deliveries(id),task_id TEXT NOT NULL,revision INTEGER NOT NULL,message_id TEXT NOT NULL,
 PRIMARY KEY(delivery_id,task_id),FOREIGN KEY(task_id,revision,message_id) REFERENCES work_results(task_id,revision,message_id));

CREATE TRIGGER outstanding_review AFTER UPDATE OF state ON turns
 WHEN NEW.state IN ('COMPLETED','FAILED','CANCELLED')
 BEGIN
 UPDATE business_tasks SET status='FOR_REVIEW' WHERE status='IN_PROGRESS' AND EXISTS(
 SELECT 1 FROM review_inbox i WHERE review_turn=NEW.id AND i.task_id=business_tasks.id AND i.revision=business_tasks.revision AND handled=0);
 END;
`;

// Only the archived v40 fixture uses these tables.
export const historicalReviewSchema = `
CREATE TABLE peer_in(id TEXT PRIMARY KEY,scope TEXT NOT NULL,packet TEXT NOT NULL,turn TEXT REFERENCES turns(id));
CREATE TABLE peer_out(id TEXT PRIMARY KEY,scope TEXT NOT NULL,packet TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES runs(id),status TEXT NOT NULL CHECK(status IN ('unknown','accepted','rejected')));
CREATE TABLE peer_tasks(task_id TEXT PRIMARY KEY REFERENCES business_tasks(id),request_id TEXT NOT NULL REFERENCES peer_in(id));
CREATE TABLE work_origins(
 task_id TEXT PRIMARY KEY REFERENCES business_tasks(id), creator TEXT NOT NULL REFERENCES turns(id),
 request_key TEXT NOT NULL, scope_id TEXT NOT NULL,generation INTEGER NOT NULL,
 workspace_scope TEXT NOT NULL, workspace_generation INTEGER NOT NULL,
 UNIQUE(creator,request_key));
CREATE TABLE result_attachments(message_id TEXT REFERENCES execution_messages(message_id),file_id TEXT NOT NULL,name TEXT NOT NULL,
 PRIMARY KEY(message_id,file_id));
CREATE TABLE internal_receipts(task_id TEXT NOT NULL,revision INTEGER NOT NULL,message_id TEXT NOT NULL,
 consumer TEXT NOT NULL REFERENCES business_tasks(id),PRIMARY KEY(task_id,revision),
 FOREIGN KEY(task_id,revision,message_id) REFERENCES work_results(task_id,revision,message_id));
CREATE TABLE execution_events(
 seq INTEGER PRIMARY KEY,turn_id TEXT NOT NULL REFERENCES turns(id),run_id TEXT REFERENCES runs(id),payload TEXT NOT NULL);
`;
