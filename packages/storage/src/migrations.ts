import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  readonly version: number;
  readonly sql: string;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE devices (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        tailnet_node_name TEXT,
        token_hash TEXT UNIQUE,
        revoked INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE providers (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        command TEXT NOT NULL,
        args TEXT NOT NULL,
        isolated_home_dir TEXT NOT NULL,
        isolation_mode TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        status TEXT NOT NULL,
        version TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE agents (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        role TEXT NOT NULL,
        provider_id TEXT NOT NULL REFERENCES providers(id),
        model_name TEXT,
        project_id TEXT,
        memory_scopes TEXT NOT NULL,
        skill_scopes TEXT NOT NULL,
        tool_permissions TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX agents_provider_idx ON agents(provider_id);

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        project_id TEXT,
        workspace_path TEXT NOT NULL,
        compaction_epoch INTEGER NOT NULL,
        active_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX conversations_agent_idx ON conversations(agent_id, updated_at);

      CREATE TABLE outcomes (
        id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        aim TEXT NOT NULL,
        status TEXT NOT NULL,
        needs TEXT NOT NULL,
        results TEXT NOT NULL,
        routine_ids TEXT NOT NULL,
        task_ids TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX outcomes_owner_idx ON outcomes(owner_id, updated_at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'medium',
        attempt_count INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        lease_owner TEXT,
        lease_expires_at TEXT,
        checkpoint_json TEXT,
        error_message TEXT,
        outcome_id TEXT REFERENCES outcomes(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_conversation_idx ON tasks(conversation_id, updated_at);
      CREATE INDEX tasks_agent_idx ON tasks(agent_id);
      CREATE INDEX tasks_status_idx ON tasks(status, lease_expires_at);

      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        provider_id TEXT NOT NULL REFERENCES providers(id),
        external_session_id TEXT NOT NULL,
        isolated_home_dir TEXT NOT NULL,
        worktree_path TEXT,
        supports_resume INTEGER NOT NULL,
        compaction_epoch INTEGER NOT NULL,
        last_prompt_hash TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX agent_sessions_agent_idx ON agent_sessions(agent_id, updated_at);

      CREATE TABLE task_runs (
        id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        provider_id TEXT NOT NULL REFERENCES providers(id),
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
        worktree_path TEXT,
        trace_metrics TEXT,
        trace_steps TEXT NOT NULL DEFAULT '[]',
        artifacts TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX task_runs_attempt_idx ON task_runs(task_id, attempt);
      CREATE INDEX task_runs_conversation_idx ON task_runs(conversation_id, started_at);

      CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        trace_metrics TEXT,
        trace_steps TEXT NOT NULL DEFAULT '[]',
        artifacts TEXT NOT NULL DEFAULT '[]',
        a2ui_surfaces TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX messages_conversation_seq_idx ON messages(conversation_id, seq);

      CREATE TABLE task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX task_events_task_seq_idx ON task_events(task_id, seq);
      CREATE INDEX task_events_run_seq_idx ON task_events(run_id, seq);
      CREATE INDEX task_events_conversation_seq_idx ON task_events(conversation_id, seq);

      CREATE TABLE memories (
        id TEXT PRIMARY KEY NOT NULL,
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        edited_by TEXT NOT NULL,
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CONSTRAINT memories_version_positive CHECK (version > 0),
        CONSTRAINT memories_confidence_range CHECK (confidence BETWEEN 0 AND 1)
      );
      CREATE INDEX memories_scope_owner_idx ON memories(scope, owner_id);

      CREATE TABLE memory_sources (
        id TEXT PRIMARY KEY NOT NULL,
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        transcript_id TEXT NOT NULL,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        quote TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX memory_sources_memory_idx ON memory_sources(memory_id);

      CREATE TABLE routines (
        id TEXT PRIMARY KEY NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        outcome_id TEXT REFERENCES outcomes(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        last_run_at TEXT,
        next_run_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX routines_agent_idx ON routines(agent_id);
      CREATE INDEX routines_schedule_idx ON routines(enabled, next_run_at);

      CREATE TABLE skills (
        id TEXT PRIMARY KEY NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        validation_status TEXT NOT NULL,
        markdown_content TEXT NOT NULL,
        source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        installed_agent_ids TEXT NOT NULL DEFAULT '[]',
        metrics TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX skills_scope_owner_slug_idx ON skills(scope, owner_id, slug);

      CREATE TABLE skill_versions (
        id TEXT PRIMARY KEY NOT NULL,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        markdown_content TEXT NOT NULL,
        validation_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX skill_versions_version_idx ON skill_versions(skill_id, version);

      CREATE TABLE skill_usage_events (
        id TEXT PRIMARY KEY NOT NULL,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX skill_usage_events_skill_idx ON skill_usage_events(skill_id, created_at);

      CREATE TABLE approvals (
        id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        run_id TEXT NOT NULL REFERENCES task_runs(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        command_or_args TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        idempotency_key TEXT NOT NULL UNIQUE,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX approvals_run_idx ON approvals(run_id, created_at);

      CREATE TABLE pairing_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        pair_code_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL
      );

      CREATE TABLE external_actions (
        id TEXT PRIMARY KEY NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        approval_id TEXT REFERENCES approvals(id),
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        payload TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX external_actions_task_idx ON external_actions(task_id);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, content, content='memories', content_rowid='rowid'
      );

      CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END;
      CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content)
        VALUES ('delete', old.rowid, old.title, old.content);
      END;
      CREATE TRIGGER memories_fts_update AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content)
        VALUES ('delete', old.rowid, old.title, old.content);
        INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END;

      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS agent_provider_selections (
        agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 4,
    sql: `ALTER TABLE agents ADD COLUMN avatar_id TEXT`,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE agents ADD COLUMN avatar_design TEXT;
      ALTER TABLE agents ADD COLUMN reasoning_effort TEXT;
    `,
  },
];

export function runMigrations(sqlite: DatabaseSync): void {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const currentVersion = Number(sqlite.prepare("PRAGMA user_version").get()?.user_version);
    const latestVersion = migrations.at(-1)!.version;
    if (currentVersion < 0 || currentVersion > latestVersion) {
      throw new Error(`Unsupported ENTRA schema version ${currentVersion} (latest: ${latestVersion})`);
    }

    for (const migration of migrations) {
      if (migration.version <= currentVersion) continue;
      sqlite.exec(migration.sql);
      sqlite.exec(`PRAGMA user_version = ${migration.version}`);
    }
    sqlite.exec("COMMIT");
  } catch (error) {
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
    throw error;
  }
}
