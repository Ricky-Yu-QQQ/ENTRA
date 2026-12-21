import { DatabaseSync } from "node:sqlite";
import { EntraDatabase, runMigrations } from "@entra/storage";
import { upgradeCopy } from "../../storage/src/execution-upgrade.js";

export function candidate(path = ":memory:") {
  const db = new DatabaseSync(path);
  runMigrations(db);
  return populate(db);
}

export function candidateStorage() {
  const storage = new EntraDatabase();
  populate(storage.sqlite);
  return storage;
}

function populate(db: DatabaseSync) {
  db.exec(`
 INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at) VALUES ('p','test','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
 INSERT INTO agents(id,name,description,role,provider_id,memory_scopes,skill_scopes,tool_permissions,workspace_path,status,created_at,updated_at)
 VALUES ('a','test','','bot','p','[]','[]','[]','/tmp','active','now','now');
 INSERT INTO conversations(id,title,agent_id,workspace_path,compaction_epoch,created_at,updated_at)
 VALUES ('main','main','a','/tmp',0,'now','now'),('side','workspace','a','/tmp',0,'now','now'),('other','other','a','/tmp',0,'now','now');
 INSERT INTO routines(id,agent_id,title,prompt,interval_minutes,enabled,created_at) VALUES('rule','a','x','check',1,1,'now');
 `);
  upgradeCopy(db);
  return db;
}
export const scope = {
  agentId: "a",
  conversationId: "main",
  generation: 1,
  scopeId: "private",
};
export const input = {
  ...scope,
  eventId: "hello",
  source: "chat" as const,
  sourceId: "msg",
  body: "hi",
};
