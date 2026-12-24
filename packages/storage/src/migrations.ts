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
  {
    version: 6,
    sql: `
      CREATE TABLE assistant_messages (
        id TEXT PRIMARY KEY NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        sender_run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
        recipient_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        recipient_project_id TEXT,
        recipient_workspace_path TEXT NOT NULL,
        body TEXT NOT NULL,
        artifact_ids TEXT NOT NULL DEFAULT '[]',
        task_id TEXT UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        delivered_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        reply_message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
        reply_attempt INTEGER,
        reply_delivered_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX assistant_messages_inbox_idx ON assistant_messages(recipient_agent_id, created_at);
      CREATE INDEX assistant_messages_sender_idx ON assistant_messages(sender_run_id, created_at);
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE conversation_spaces (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversation_threads (
        id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        space_id TEXT NOT NULL REFERENCES conversation_spaces(id),
        kind TEXT NOT NULL CHECK (kind IN ('main', 'side', 'task', 'channel')),
        parent_thread_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        branch_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        archived_at TEXT
      );
      CREATE INDEX conversation_threads_space_idx ON conversation_threads(space_id, kind);
      CREATE UNIQUE INDEX conversation_threads_main_idx ON conversation_threads(space_id) WHERE kind = 'main';
      INSERT INTO conversation_spaces SELECT 'legacy-' || id FROM conversations;
      INSERT INTO conversation_threads (id, space_id, kind)
        SELECT id, 'legacy-' || id, 'main' FROM conversations;
      UPDATE conversation_threads SET kind = 'task', archived_at = (
        SELECT CASE WHEN count(*) = count(CASE WHEN t.status IN ('COMPLETED', 'FAILED', 'CANCELLED') THEN 1 END)
          THEN max(t.updated_at) END FROM tasks t WHERE t.conversation_id = conversation_threads.id
      ) WHERE EXISTS (
        SELECT 1 FROM tasks t JOIN assistant_messages m ON m.task_id = t.id WHERE t.conversation_id = conversation_threads.id
      ) AND NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.conversation_id = conversation_threads.id
          AND NOT EXISTS (SELECT 1 FROM assistant_messages m WHERE m.task_id = t.id)
      );
      CREATE TABLE thread_branch_messages (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL
      );

      ALTER TABLE assistant_messages ADD COLUMN route TEXT NOT NULL DEFAULT 'legacy'
        CHECK (route IN ('legacy', 'message', 'task', 'follow_up'));
      ALTER TABLE assistant_messages ADD COLUMN target_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
      ALTER TABLE assistant_messages ADD COLUMN expects_reply INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE assistant_messages ADD COLUMN steered_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL;

      CREATE TABLE channels (
        id TEXT PRIMARY KEY NOT NULL,
        space_id TEXT NOT NULL UNIQUE REFERENCES conversation_spaces(id),
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        lead_agent_id TEXT NOT NULL REFERENCES agents(id),
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        thread_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
        PRIMARY KEY (channel_id, agent_id)
      );
      CREATE TABLE channel_messages (
        id TEXT PRIMARY KEY NOT NULL,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        author_agent_id TEXT REFERENCES agents(id),
        content TEXT NOT NULL,
        reply_to_message_id TEXT REFERENCES channel_messages(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (channel_id, seq)
      );
      CREATE TABLE channel_deliveries (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        root_message_id TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
        prompt_message_id TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
        public_message_id TEXT REFERENCES channel_messages(id) ON DELETE SET NULL,
        depth INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX channel_deliveries_channel_idx ON channel_deliveries(channel_id, root_message_id);
      CREATE TABLE thread_compactions (
        thread_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        scope_key TEXT NOT NULL,
        history_floor INTEGER NOT NULL,
        through_seq INTEGER NOT NULL,
        source_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, scope_key, history_floor, through_seq)
      );
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE native_turn_checkpoints (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        prompt_index INTEGER,
        cwd TEXT NOT NULL,
        access_key TEXT NOT NULL,
        history_after_seq INTEGER NOT NULL,
        recall TEXT NOT NULL
      );
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE providers ADD COLUMN diagnostic TEXT;
      ALTER TABLE providers ADD COLUMN executable_source TEXT;
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL;
      ALTER TABLE messages ADD COLUMN assistant_interaction TEXT;
      ALTER TABLE channel_messages ADD COLUMN run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL;
    `,
  },
  {
    version: 11,
    sql: `
      WITH roots AS MATERIALIZED (
        SELECT t.id, t.space_id,
          first_value(t.id) OVER bot_threads AS main_id,
          first_value(t.space_id) OVER bot_threads AS main_space
        FROM conversation_threads t
        JOIN conversations c ON c.id = t.id
        JOIN agents a ON a.id = c.agent_id
        WHERE t.kind = 'main'
        WINDOW bot_threads AS (PARTITION BY c.agent_id ORDER BY
          (t.archived_at IS NOT NULL),
          (c.project_id IS NOT a.project_id OR c.workspace_path <> a.workspace_path),
          c.created_at, c.id)
      )
      UPDATE conversation_threads AS thread
      SET space_id = roots.main_space,
        kind = CASE WHEN thread.id = roots.id THEN 'side' ELSE thread.kind END,
        parent_thread_id = CASE WHEN thread.id = roots.id THEN roots.main_id ELSE thread.parent_thread_id END
      FROM roots
      WHERE roots.id <> roots.main_id AND thread.space_id = roots.space_id;
    `,
  },
  {
    version: 12,
    sql: `
      ALTER TABLE devices ADD COLUMN pairing_key_hash TEXT;
      CREATE UNIQUE INDEX devices_platform_pairing_key ON devices (platform, pairing_key_hash);
    `,
  },
  {
    version: 13,
    sql: `ALTER TABLE messages ADD COLUMN reply_to_part TEXT;`,
  },
  {
    version: 14,
    sql: `
      CREATE TABLE workspace_hosts (
        id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT
      );
      CREATE TABLE workspace_invites (
        code_hash TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL,
        redeemed_by TEXT
      );
      CREATE TABLE workspace_membership (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        endpoint TEXT NOT NULL,
        public_key TEXT NOT NULL,
        name TEXT NOT NULL,
        snapshot TEXT
      );
      CREATE TABLE workspace_selection (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        host_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL
      );
      CREATE TABLE workspace_outgoing (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        dedupe_key TEXT UNIQUE NOT NULL,
        state TEXT NOT NULL
      );
      CREATE INDEX workspace_outgoing_conversation ON workspace_outgoing(conversation_id);
      CREATE TABLE workspace_incoming (
        host_id TEXT NOT NULL,
        id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        request TEXT NOT NULL,
        PRIMARY KEY (host_id, id)
      );
      CREATE TABLE workspace_follow_ups (
        host_id TEXT NOT NULL,
        id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (host_id, id)
      );
    `,
  },
  {
    version: 15,
    sql: `
      ALTER TABLE workspace_hosts ADD COLUMN display_name TEXT;
      CREATE TABLE workspace_host_profile (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        display_name TEXT NOT NULL
      );
    `,
  },
  {
    version: 16,
    sql: `ALTER TABLE workspace_membership ADD COLUMN embedded_tailnet INTEGER NOT NULL DEFAULT 0 CHECK (embedded_tailnet IN (0, 1));`,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE workspace_mesh (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL
      );
      CREATE TABLE workspace_mesh_records (
        key TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        author TEXT NOT NULL,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 18,
    sql: `
      CREATE TABLE IF NOT EXISTS memory_forget_markers (
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('content', 'message')),
        value TEXT NOT NULL,
        PRIMARY KEY (scope, owner_id, kind, value)
      );
    `,
  },
  {
    version: 19,
    sql: `
      UPDATE conversation_threads AS workspace SET kind = 'side'
      WHERE workspace.kind = 'task' AND workspace.parent_thread_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM tasks t
        JOIN assistant_messages m ON m.task_id = t.id AND m.route = 'task' AND m.recipient_agent_id = t.agent_id
        JOIN task_runs r ON r.id = m.sender_run_id AND r.agent_id = t.agent_id
        JOIN conversation_threads parent ON parent.id = r.conversation_id AND parent.kind IN ('main', 'side')
        WHERE t.conversation_id = workspace.id AND parent.id = workspace.parent_thread_id
      );
    `,
  },
  { version: 20, sql: `ALTER TABLE approvals ADD COLUMN interaction TEXT;` },
  {
    version: 21,
    sql: `
      CREATE TABLE workspace_agent_creations (
        request_id TEXT PRIMARY KEY NOT NULL,
        fingerprint TEXT NOT NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL
      );
    `,
  },
  {
    version: 22,
    sql: `
      ALTER TABLE conversation_threads ADD COLUMN workspace_origin TEXT CHECK (workspace_origin IN ('user', 'bot'));
      ALTER TABLE conversation_threads ADD COLUMN auto_archive INTEGER NOT NULL DEFAULT 0 CHECK (auto_archive IN (0, 1));
      UPDATE conversation_threads SET workspace_origin = 'bot', auto_archive = 1
      WHERE kind = 'side' AND id IN (
        SELECT work.conversation_id FROM messages notice
        JOIN assistant_messages request ON request.id = json_extract(notice.assistant_interaction, '$.requestId')
        JOIN tasks work ON work.id = request.task_id AND work.agent_id = request.recipient_agent_id
        JOIN task_runs sender ON sender.id = request.sender_run_id AND sender.agent_id = work.agent_id
        WHERE request.route = 'task' AND notice.conversation_id = sender.conversation_id
          AND json_extract(notice.assistant_interaction, '$.kind') = 'sent'
          AND json_extract(notice.assistant_interaction, '$.workspaceActivity') = 'started'
          AND json_extract(notice.assistant_interaction, '$.peerConversationId') = work.conversation_id
      );
    `,
  },
  {
    version: 23,
    sql: `
      ALTER TABLE outcomes ADD COLUMN agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL;
      ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'task' CHECK (source IN ('task', 'chat', 'automation'));
      ALTER TABLE routines ADD COLUMN schedule TEXT;
      CREATE INDEX IF NOT EXISTS assistant_messages_target_task_idx ON assistant_messages(target_task_id) WHERE target_task_id IS NOT NULL;
      UPDATE tasks SET source = 'chat'
      WHERE CASE WHEN json_valid(checkpoint_json) THEN json_extract(checkpoint_json, '$.type') = 'chat-prompt' END
      OR EXISTS (
        SELECT 1 FROM task_runs r WHERE r.task_id = tasks.id AND (
          SELECT e.type FROM task_events e
          WHERE e.run_id = r.id AND e.type IN ('run_started', 'task_updated')
          ORDER BY e.seq LIMIT 1
        ) = 'run_started'
      ) OR id IN (
        SELECT mail.task_id FROM messages note
        JOIN assistant_messages mail ON mail.id = json_extract(note.assistant_interaction, '$.requestId')
        JOIN task_runs sender ON sender.id = mail.sender_run_id AND sender.conversation_id = note.conversation_id
        WHERE mail.route = 'task' AND sender.agent_id = mail.recipient_agent_id
          AND json_extract(note.assistant_interaction, '$.kind') = 'sent'
          AND json_extract(note.assistant_interaction, '$.workspaceActivity') = 'updated'
      );
      UPDATE messages AS notice
      SET assistant_interaction = json_set(notice.assistant_interaction, '$.taskId', root.id, '$.taskTitle', root.title)
      FROM assistant_messages AS request
      JOIN tasks AS root ON root.id = coalesce(request.target_task_id, request.task_id) AND root.source = 'task'
      WHERE request.route = 'task' AND request.recipient_agent_id = root.agent_id
        AND json_extract(notice.assistant_interaction, '$.requestId') = request.id
        AND json_extract(notice.assistant_interaction, '$.peerAgentId') = root.agent_id
        AND json_extract(notice.assistant_interaction, '$.workspaceActivity') IS NOT NULL
        AND json_extract(notice.assistant_interaction, '$.taskId') IS NULL;
    `,
  },
  { version: 24, sql: `ALTER TABLE conversations ADD COLUMN runtime_override TEXT;` },
  {
    version: 25,
    sql: `
      CREATE INDEX IF NOT EXISTS messages_workspace_input_idx ON messages(json_extract(assistant_interaction, '$.taskId'))
      WHERE json_extract(assistant_interaction, '$.taskNeedsUserInput') = 1;
    `,
  },
  {
    version: 26,
    sql: `
      CREATE TABLE task_plans (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        origin_run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
        source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        depends_on TEXT NOT NULL DEFAULT '[]'
      );
    `,
  },
  {
    version: 27,
    sql: `
      CREATE INDEX IF NOT EXISTS assistant_messages_task_idx ON assistant_messages(task_id) WHERE route = 'task';
      CREATE INDEX IF NOT EXISTS messages_run_steps_idx ON messages(run_id, seq) WHERE role = 'assistant';
      CREATE INDEX IF NOT EXISTS messages_progress_idx ON messages(json_extract(assistant_interaction, '$.requestId'), seq)
        WHERE json_extract(assistant_interaction, '$.workspaceActivity') = 'progress';
      -- Older daemons put every step on the final reply. Only redistribute
      -- those runs, leaving single replies and already partitioned data intact.
      CREATE TEMP TABLE reply_windows AS
      SELECT id, run_id, created_at,
        max(created_at) OVER (PARTITION BY run_id ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_at,
        lead(seq) OVER replies AS next_seq,
        last_value(id) OVER replies AS final_id,
        count(*) OVER replies AS total,
        sum(json_array_length(trace_steps)) OVER replies AS steps
      FROM messages
      WHERE role = 'assistant' AND run_id IS NOT NULL AND assistant_interaction IS NULL
      WINDOW replies AS (PARTITION BY run_id ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING);
      CREATE TEMP TABLE reply_traces AS
      SELECT w.id, (
        SELECT json_group_array(json(step.value)) FROM json_each(last.trace_steps) AS step
        WHERE (w.previous_at IS NULL OR coalesce(json_extract(step.value, '$.startedAt'), 'Z') > w.previous_at)
          AND (w.next_seq IS NULL OR json_extract(step.value, '$.startedAt') <= w.created_at)
      ) AS steps
      FROM reply_windows AS w JOIN messages AS last ON last.id = w.final_id
      WHERE w.total > 1 AND w.steps = json_array_length(last.trace_steps);
      UPDATE messages SET trace_steps = part.steps
      FROM reply_traces AS part WHERE messages.id = part.id;
      UPDATE task_runs SET trace_steps = '[]'
      WHERE finished_at IS NOT NULL AND trace_steps <> '[]' AND json(trace_steps) = (
        SELECT json_group_array(json(step.value) ORDER BY m.seq, step.key)
        FROM messages m, json_each(m.trace_steps) step WHERE m.run_id = task_runs.id AND m.role = 'assistant'
      );
      DROP TABLE reply_traces;
      DROP TABLE reply_windows;
    `,
  },
  {
    version: 28,
    // For queued prompts the user message is written when the run starts.
    sql: `ALTER TABLE assistant_messages ADD COLUMN prompt_message_id TEXT;`,
  },
  {
    version: 29,
    sql: `ALTER TABLE channel_messages ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 30,
    sql: `
      CREATE TABLE IF NOT EXISTS bot_watches (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, agent TEXT NOT NULL, thread TEXT NOT NULL,
        target TEXT NOT NULL, UNIQUE(workspace,agent,thread,target)
      );
      CREATE TABLE IF NOT EXISTS bot_reply_attempts (
        task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        request TEXT NOT NULL, fingerprint TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_reply_request ON bot_reply_attempts(request);
    `,
  },
  {
    version: 31,
    sql: `
      CREATE TABLE IF NOT EXISTS bot_receipts (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner TEXT NOT NULL, thread TEXT NOT NULL,
        request TEXT NOT NULL, target TEXT NOT NULL, deadline INTEGER NOT NULL,
        status TEXT NOT NULL, notify INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS bot_receipts_due ON bot_receipts(kind,notify,deadline);
    `,
  },
  {
    version: 32,
    // A paired host owns its agent and thread. Keep their qualified IDs without local foreign keys.
    sql: `
      DROP INDEX channel_deliveries_channel_idx;
      ALTER TABLE channel_deliveries RENAME TO old_deliveries;
      ALTER TABLE channel_members RENAME TO old_members;
      ALTER TABLE channel_messages RENAME TO old_messages;
      ALTER TABLE channels RENAME TO old_channels;
      CREATE TABLE channels (
        id TEXT PRIMARY KEY NOT NULL,
        space_id TEXT NOT NULL UNIQUE REFERENCES conversation_spaces(id),
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        lead_agent_id TEXT NOT NULL,
        filter_open INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        thread_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY (channel_id, agent_id)
      );
      CREATE TABLE channel_messages (
        id TEXT PRIMARY KEY NOT NULL,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        author_agent_id TEXT,
        content TEXT NOT NULL,
        reply_to_message_id TEXT REFERENCES channel_messages(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
        artifacts TEXT NOT NULL DEFAULT '[]',
        audience TEXT,
        UNIQUE (channel_id, seq)
      );
      CREATE TABLE channel_deliveries (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        root_message_id TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
        prompt_message_id TEXT NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
        public_message_id TEXT REFERENCES channel_messages(id) ON DELETE SET NULL,
        depth INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX channel_deliveries_channel_idx ON channel_deliveries(channel_id, root_message_id);

      INSERT INTO channels (id, space_id, title, instructions, lead_agent_id, archived_at, created_at, updated_at) SELECT id, space_id, title, instructions, lead_agent_id, archived_at, created_at, updated_at FROM old_channels;
      INSERT INTO channel_members SELECT * FROM old_members;
      INSERT INTO channel_messages SELECT id,channel_id,seq,author_agent_id,content,reply_to_message_id,created_at,run_id,artifacts,NULL FROM old_messages;
      INSERT INTO channel_deliveries (task_id, channel_id, root_message_id, prompt_message_id, public_message_id, depth)
      SELECT task_id, channel_id, root_message_id, prompt_message_id, public_message_id, depth FROM old_deliveries;
      DROP TABLE old_deliveries;
      DROP TABLE old_members;
      DROP TABLE old_messages;
      DROP TABLE old_channels;
      CREATE TABLE channel_progress (
        thread TEXT PRIMARY KEY REFERENCES channel_members(thread_id) ON DELETE CASCADE,
        shown INTEGER NOT NULL DEFAULT 0, woken INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO channel_progress(thread) SELECT thread_id FROM channel_members;
      CREATE TABLE channel_wakes (
        ticket INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES channel_progress(thread) ON DELETE CASCADE,
        root TEXT NOT NULL REFERENCES channel_messages(id), prompt TEXT NOT NULL REFERENCES channel_messages(id),
        bound INTEGER NOT NULL, depth INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        active TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'queued', UNIQUE(thread,prompt)
      );
      CREATE TABLE IF NOT EXISTS channel_requests (id TEXT PRIMARY KEY, scope TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_notes(
        host TEXT, id TEXT, recipient TEXT, sender TEXT, name TEXT, body TEXT, artifacts TEXT, delivered TEXT,
        workspace_path TEXT NOT NULL, project_id TEXT,
        PRIMARY KEY(host,id)
      );
      CREATE TABLE IF NOT EXISTS manual_messages(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS channel_mirrors (origin TEXT,thread TEXT,agent TEXT,channel TEXT UNIQUE, PRIMARY KEY(origin,thread,agent));
      CREATE TABLE IF NOT EXISTS channel_receipts(channel TEXT,prompt TEXT,local_id TEXT UNIQUE,context TEXT NOT NULL,PRIMARY KEY(channel,prompt));
      CREATE TABLE IF NOT EXISTS channel_peers(id TEXT PRIMARY KEY,name TEXT);
      CREATE INDEX channel_message_root ON channel_messages(json_extract(audience,'$.root'));
      CREATE INDEX channel_message_parent ON channel_messages(reply_to_message_id);
      CREATE INDEX channel_wake_root ON channel_wakes(root);
      CREATE INDEX channel_wake_thread ON channel_wakes(thread,state);
    `,
  },
  {
    version: 33,
    sql: `
      CREATE TABLE IF NOT EXISTS publication_receipts (
        conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        request TEXT NOT NULL, fingerprint TEXT NOT NULL, message TEXT NOT NULL,
        PRIMARY KEY(conversation,request)
      );
      ALTER TABLE channel_wakes ADD COLUMN owed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE channel_wakes ADD COLUMN dispatched INTEGER;
      ALTER TABLE channel_wakes ADD COLUMN settled INTEGER;
      CREATE TABLE IF NOT EXISTS channel_clock (id INTEGER PRIMARY KEY CHECK(id=1), tick INTEGER NOT NULL);
      INSERT OR IGNORE INTO channel_clock VALUES(1,0);
      CREATE TRIGGER channel_wake_timing AFTER UPDATE OF state ON channel_wakes
      WHEN NEW.state != OLD.state BEGIN
        UPDATE channel_clock SET tick=tick+1 WHERE id=1;
        UPDATE channel_wakes SET
          dispatched=CASE WHEN NEW.state IN ('running','sent','remote') THEN (SELECT tick FROM channel_clock) ELSE dispatched END,
          settled=CASE WHEN NEW.state IN ('running','sent','remote','queued') THEN NULL ELSE (SELECT tick FROM channel_clock) END
        WHERE ticket=NEW.ticket;
      END;
    `,
  },
  {
    version: 34,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_reply_log (
        task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        origin TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        body TEXT NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL, deadline INTEGER NOT NULL,
        PRIMARY KEY (task, origin)
      );
    `,
  },
  {
    version: 35,
    sql: `
      CREATE TABLE IF NOT EXISTS channel_copies (
        workspace TEXT NOT NULL, address TEXT NOT NULL, definition TEXT NOT NULL,
        page TEXT NOT NULL DEFAULT '[]', local TEXT UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
        PRIMARY KEY (workspace, address)
      );
      CREATE TABLE IF NOT EXISTS channel_send_routes (
        workspace TEXT NOT NULL, address TEXT NOT NULL, request TEXT NOT NULL,
        local INTEGER NOT NULL, PRIMARY KEY(workspace,address,request)
      );
      CREATE TABLE IF NOT EXISTS channel_copy_log (
        position INTEGER PRIMARY KEY, local TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        message TEXT NOT NULL UNIQUE REFERENCES channel_messages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS channel_copy_order ON channel_copy_log(local, position);
      CREATE TABLE IF NOT EXISTS channel_copy_ack (
        local TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, peer TEXT NOT NULL,
        position INTEGER NOT NULL, PRIMARY KEY(local, peer)
      );
    `,
  },
  {
    version: 36,
    sql: `
      CREATE TABLE IF NOT EXISTS channel_history (
        workspace TEXT NOT NULL,address TEXT NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL,
        PRIMARY KEY(workspace,address,seq)
      );
      CREATE TABLE IF NOT EXISTS channel_history_cursor (
        workspace TEXT NOT NULL,address TEXT NOT NULL,version TEXT NOT NULL,before_seq INTEGER,
        complete INTEGER NOT NULL DEFAULT 0,next_try INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(workspace,address)
      );
      CREATE TABLE IF NOT EXISTS mail_stream (
        key TEXT PRIMARY KEY, workspace TEXT NOT NULL, peer TEXT NOT NULL, direction TEXT NOT NULL,
        scope TEXT NOT NULL, target TEXT NOT NULL, bound INTEGER NOT NULL DEFAULT 0,
        received INTEGER NOT NULL DEFAULT 0, reviewed INTEGER NOT NULL DEFAULT 0,
        memo TEXT NOT NULL DEFAULT '{}', tries INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER, reason TEXT, notified TEXT
      );
      CREATE TABLE IF NOT EXISTS mail_entry (
        stream TEXT NOT NULL REFERENCES mail_stream(key) ON DELETE CASCADE,
        position INTEGER NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '[]',
        intent TEXT, activated INTEGER NOT NULL DEFAULT 0, decision TEXT, processing TEXT NOT NULL DEFAULT 'waiting', result TEXT NOT NULL DEFAULT 'none',
        PRIMARY KEY(stream,position), UNIQUE(stream,id)
      );
      CREATE INDEX IF NOT EXISTS mail_by_request ON mail_entry(id);
      CREATE TABLE IF NOT EXISTS mail_execution (
        task TEXT PRIMARY KEY, stream TEXT NOT NULL, request TEXT NOT NULL, run TEXT, operation TEXT,
        verification TEXT, evidence TEXT,
        FOREIGN KEY(stream,request) REFERENCES mail_entry(stream,id)
      );
      CREATE TABLE IF NOT EXISTS mail_notice (
        id INTEGER PRIMARY KEY, stream TEXT NOT NULL REFERENCES mail_stream(key), kind TEXT NOT NULL,
        reason TEXT NOT NULL, created INTEGER NOT NULL, handled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS mail_result_files (
        workspace TEXT NOT NULL,peer TEXT NOT NULL,request TEXT NOT NULL,remote TEXT NOT NULL,local TEXT NOT NULL,
        PRIMARY KEY(workspace,peer,request,remote)
      );
      CREATE TABLE IF NOT EXISTS mail_outbox (
        workspace TEXT NOT NULL, peer TEXT NOT NULL, id TEXT NOT NULL, action TEXT NOT NULL,
        payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(workspace, peer, action, id)
      );
    `,
  },
  {
    version: 37,
    sql: `
      CREATE TABLE IF NOT EXISTS background_waits (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE, spec TEXT NOT NULL,
        deadline INTEGER NOT NULL, next_check INTEGER NOT NULL, state TEXT NOT NULL, result TEXT
      );
      CREATE INDEX IF NOT EXISTS waits_due ON background_waits(state,next_check);
      CREATE INDEX IF NOT EXISTS waits_owner ON background_waits(conversation_id,state);
    `,
  },
  {
    version: 38,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_inbox (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        wake_id TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_inbox_wake ON workspace_inbox(wake_id);
    `,
  },
  {
    version: 39,
    sql: `
      UPDATE agents SET workspace_runtime = json_object(
        'providerId', provider_id, 'modelName', model_name, 'reasoningEffort', reasoning_effort
      ) WHERE workspace_runtime IS NULL AND trim(model_name) <> '';

      -- Freeze the effective main runtime, even if a different workspace default already exists.
      UPDATE conversations AS c SET runtime_override = json_object(
        'providerId', a.provider_id, 'modelName', a.model_name, 'reasoningEffort', a.reasoning_effort
      ) FROM agents AS a, conversation_threads AS t
      WHERE c.agent_id = a.id AND t.id = c.id AND t.kind IN ('side', 'task')
        AND c.runtime_override IS NULL AND trim(a.model_name) <> '';
    `,
  },
];

export function runMigrations(sqlite: DatabaseSync): void {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    migrateInTransaction(sqlite);
    sqlite.exec("COMMIT");
  } catch (error) {
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
    throw error;
  }
}

export function migrateInTransaction(sqlite: DatabaseSync) {
  if (!sqlite.isTransaction) throw Error("Migration requires a transaction");
  const currentVersion = Number(sqlite.prepare("PRAGMA user_version").get()?.user_version);
  const latestVersion = migrations.at(-1)!.version;
  if (currentVersion < 0 || currentVersion > latestVersion) {
    throw new Error(`Unsupported ENTRA schema version ${currentVersion} (latest: ${latestVersion})`);
  }

  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;
    if (migration.version === 39 && !sqlite.prepare(
      "SELECT 1 FROM pragma_table_info('agents') WHERE name='workspace_runtime'"
    ).get()) sqlite.exec("ALTER TABLE agents ADD COLUMN workspace_runtime TEXT");
    sqlite.exec(migration.sql);
    sqlite.exec(`PRAGMA user_version = ${migration.version}`);
  }
}
