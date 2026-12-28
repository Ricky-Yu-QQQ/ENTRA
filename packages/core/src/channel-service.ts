import { createHash, randomUUID } from "node:crypto";
import { SteerUnavailableError } from "@entra/providers";
import { encodePromptData } from "@entra/cognition";
import type { RunArtifacts } from "./run-workspace.js";
import {
  parseWorkspaceItemId,
  channelAudience,
  defaultChannelDiscussionLimit,
  filterOpenRecipients,
  maxChatAttachmentBytes,
  type ArtifactRef,
  type Channel,
  type ChannelDiscussionMode,
  type ChannelDiscussionPauseReason,
  type ChannelDiscussionState,
  type ChannelMessage,
  type Conversation,
  type Message,
  type ReplyTarget,
  type Task,
  type TaskRun,
} from "@entra/contracts";
import type { ChannelDelivery, EntraDatabase } from "@entra/storage";
import type { ConversationService } from "./conversation-service.js";
import { EventJournal, type AppendEvent } from "./event-journal.js";
import { ServiceError } from "./service-error.js";
import type { TaskEngine } from "./task-engine.js";

type ChannelIntent = "ack" | "progress" | "attention" | "result";

export interface ChannelToolset {
  history(limit: number, before?: number): { messages: ChannelMessage[]; nextBefore: number | null };
  post(content: string, final?: boolean, intent?: ChannelIntent): ChannelMessage;
  assign(agentIds: string[], message: string): { messageId: string; assignedAgentIds: string[] };
}

interface ChannelOptions {
  title: string;
  instructions: string;
  leadAgentId?: string;
  filterOpen?: boolean;
  memberIds: string[];
  discussionMode?: Channel["discussionMode"];
  discussionLimit?: number | null;
}

export interface ChannelInput {
  attachments?: { name: string; mimeType: string; bytes: Buffer }[];
  content: string;
  targetAgentIds?: string[];
  replyToMessageId?: string;
  requestId?: string;
  broadcast?: boolean;
}

const open = new Set<Task["status"]>([
  "CREATED",
  "QUEUED",
  "RUNNING",
  "RETRYING",
  "WAITING_USER",
  "WAITING_APPROVAL",
  "WAITING_EXTERNAL",
]);
const turnLimit = 24;
const mutualLoopEdgeLimit = 8;

const interfaceActionDepth = -2;
type RoomTasks = Pick<TaskEngine, "createTask" | "drainQueued" | "cancelTask">;
type RoomConversations = Pick<ConversationService, "createConversation">;

export class ChannelService {
  constructor(
    private readonly database: EntraDatabase,
    private readonly journal: EventJournal,
    private readonly scheduler: () => RoomTasks,
    private readonly artifacts: RunArtifacts,
  ) {
    // Channel messages have their own sequence and never belong to a member's private history.
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS channel_notifications(
        message_id TEXT PRIMARY KEY REFERENCES channel_messages(id) ON DELETE CASCADE,
        intent TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, read_at TEXT);
      CREATE INDEX IF NOT EXISTS channel_unread ON channel_notifications(message_id) WHERE read_at IS NULL;
      CREATE TABLE IF NOT EXISTS channel_notification_attempts(
        message_id TEXT NOT NULL REFERENCES channel_notifications(message_id) ON DELETE CASCADE,
        device TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(message_id,device));
    `);
  }

  appendToMember?: (taskId: string, threadId: string, text: string) => Promise<void> | undefined;

  remote?: {
    confirm?(thread:string,member:string,id:string):void;
    record?(thread:string,member:string,message:ChannelMessage,request:boolean):void;
    deliver(
      id: string,
      thread: string,
      title: string,
      message: ChannelMessage,
      context: unknown,
      active: () => boolean,
    ): Promise<string[]>;
  };
  private stopped = false;
  stop() {
    this.stopped = true;
  }
  rememberPeers(entries: { id: string; name: string }[]) {
    const save = this.database.sqlite.prepare("INSERT OR REPLACE INTO channel_peers VALUES(?,?)");
    for (const entry of entries) save.run(entry.id, entry.name);
  }
  private peer(id: string) {
    return (
      parseWorkspaceItemId(id) &&
      this.database.sqlite.prepare("SELECT name FROM channel_peers WHERE id=?").get(id)?.name
    );
  }
  recover() {
    this.journal.commit((append) => {
      const db = this.database.sqlite;
      // A crash between the provider write and acknowledgement must not replay it.
      db.prepare("UPDATE channel_wakes SET state='failed' WHERE state='steering'").run();
      db.prepare("UPDATE channel_wakes SET state='queued',attempts=max(0,attempts-1) WHERE state='remote'").run();
      for (const row of db
        .prepare(
          `SELECT DISTINCT channel_id,agent_id,thread FROM (
            SELECT m.channel_id,m.agent_id,w.thread FROM channel_wakes w JOIN channel_members m ON w.thread=m.thread_id WHERE w.state IN ('queued','running')
            UNION
            SELECT m.channel_id,m.agent_id,rw.thread FROM channel_review_wakes rw JOIN channel_members m ON rw.thread=m.thread_id WHERE rw.state IN ('queued','running')
          )`,
        )
        .all()) {
        const room = this.database.getChannel(String(row.channel_id));
        if (!room || room.archivedAt) continue;
        const running = db
          .prepare("SELECT active FROM channel_wakes WHERE state='running' AND thread=? UNION SELECT active FROM channel_review_wakes WHERE state='running' AND thread=? LIMIT 1")
          .get(row.thread, row.thread);
        const task = running && this.database.getTask(String(running.active));
        if (task) this.settle(task, append);
        else this.pump(room, String(row.agent_id), String(row.thread));
      }
    });
  }

  private external?: {
    id: string;
    enqueue: (message: ChannelMessage) => void;
    sending: (thread: string) => boolean;
  };

  registerExternal(id: string, enqueue: (message: ChannelMessage) => void, sending: (thread: string) => boolean) {
    this.external = { id, enqueue, sending };
  }

  // The webhook orders events, not answers. Keep each sent wake independently
  // replyable until Dot completes it or the original authority is revoked.
  externalDeliveryFinished(id: string, agentId: string) {
    if (this.external?.id !== agentId) return;
    const db = this.database.sqlite;
    const queued = db.prepare(`SELECT m.channel_id, m.thread_id FROM channel_members m
      JOIN channel_wakes w ON w.thread=m.thread_id
      WHERE w.prompt=? AND w.state='sent' AND m.agent_id=?
      AND EXISTS (SELECT 1 FROM channel_wakes q WHERE q.thread=w.thread AND q.state='queued')`).get(id, agentId);
    if (!queued) return;
    const room = this.database.getChannel(String(queued.channel_id));
    if (!room || room.archivedAt) return;
    this.journal.commit(append => {
      this.pump(room, agentId, String(queued.thread_id));
      this.changed(append, room.id);
    });
  }

  externalTurn(id: string, agentId: string) {
    const prompt = this.database.getChannelMessage(id);
    if (!prompt || this.external?.id !== agentId) throw new ServiceError(403, "Unknown external turn");
    const channel = this.activeChannel(prompt.channelId);
    const member = this.database.channelMemberThreads(channel.id).find((m) => m.agentId === agentId);
    const agent = this.database.getAgent(agentId);
    if (!member || !agent || agent.status === "paused") throw new ServiceError(409, "Unavailable Dot membership");
    const thread = member.threadId;
    const db = this.database.sqlite;
    if (
      prompt.audience &&
      !db.prepare("SELECT 1 FROM channel_wakes WHERE thread=? AND prompt=? AND state='sent'").get(thread, id)
    )
      throw new ServiceError(409, "Stale Dot delivery");
    return { prompt, channel, thread };
  }

  private externalRoster(channel: Channel, thread: string) {
    return this.roster(channel).map(({id,name}) => ({
      id, name: id === name ? "Unavailable member" : name,
      key: createHash("sha256").update(JSON.stringify([thread,id])).digest("hex"),
    }));
  }

  externalHistory(id: string, agentId: string, before?: number, limit = 24) {
    const {prompt,channel,thread} = this.externalTurn(id,agentId);
    const roster = this.externalRoster(channel,thread);
    const author = (m: ChannelMessage) => m.authorAgentId
      ? roster.find(a=>a.id===m.authorAgentId)?.name ?? "Former member" : "User";
    const upper = Math.min(prompt.seq+1, before ?? prompt.seq+1);
    const rows = this.database.listChannelMessages(channel.id,limit+1,upper);
    const page = rows.slice(-limit);
    return {beforeSeq: rows.length>limit ? page[0].seq : null, messages: page.map(row=>{
      const quote = row.replyToMessageId && this.database.getChannelMessage(row.replyToMessageId);
      return {seq:row.seq, author:author(row), text:row.content.slice(0,16000), truncated:row.content.length>16000,
        attachments:row.artifacts.map(({name,mimeType,sizeBytes})=>({name,mimeType,sizeBytes})),
        quote:quote && quote.channelId===channel.id && quote.seq<row.seq
          ? {seq:quote.seq,author:author(quote),text:quote.content.slice(0,16000)} : undefined};
    })};
  }

  expireExternal(id: string, agentId: string) {
    this.journal.commit(append=>{
      const prompt=this.database.getChannelMessage(id);
      if (!prompt) return;
      const room=this.database.getChannel(prompt.channelId);
      const thread=room && this.database.channelMemberThreads(room.id).find(m=>m.agentId===agentId)?.threadId;
      if(!room || room.archivedAt || !thread) return;
      const db=this.database.sqlite;
      if(!db.prepare("UPDATE channel_wakes SET state='expired' WHERE thread=? AND prompt=? AND state='sent'").run(thread,id).changes) return;
      db.prepare("UPDATE channel_progress SET failures=failures+1 WHERE thread=?").run(thread);
      this.pump(room,agentId,thread);
      this.changed(append,room.id);
    });
  }

  externalContext(id: string, agentId: string) {
    const { prompt, channel, thread } = this.externalTurn(id, agentId);
    const members = this.externalRoster(channel,thread);
    const author = (row: ChannelMessage) =>
      row.authorAgentId ? (members.find((m) => m.id === row.authorAgentId)?.name ?? "Former member") : "User";
    const quote = prompt.replyToMessageId && this.database.getChannelMessage(prompt.replyToMessageId);
    const shown = Number(
      this.database.sqlite.prepare("SELECT shown FROM channel_progress WHERE thread=?").get(thread)?.shown ?? 0,
    );
    const page = this.database.listChannelMessages(channel.id, turnLimit, prompt.seq).filter((row) => row.seq > shown);
    const root = prompt.audience?.root ?? id;
    const round = prompt.audience?.depth ?? 0;
    const effectiveLimit = this.effectiveDiscussionLimit(channel, root);
    // Dot receives only public display data. Raw workspace IDs, thread credentials and attachment paths stay local.
    return {
      thread,
      root,
      quote: quote && quote.channelId === channel.id ? author(quote) + ": " + quote.content : undefined,
      info: {
        title: channel.title,
        author: author(prompt),
        members: members.map((m) => m.name),
        originalTargets: (prompt.audience?.targets ?? [{ id: agentId }]).flatMap(target => {
          const member = members.find(m => m.id === target.id);
          return member ? [{ name: member.name, self: member.id === agentId }] : [];
        }),
        directlyAddressed: prompt.audience?.kind === "direct" && prompt.audience.targets.some(m => m.id === agentId),
        // Keep the original outgoing field for existing subscribers.
        recipients: members.filter(m => m.id !== agentId).map(({name, key}) => ({name, key})),
        gap: page.length === turnLimit ? [shown+1,page[0].seq] : undefined,
        seq: prompt.seq,
        audience: prompt.audience?.kind ?? "direct",
        round: round + 1,
        closing: effectiveLimit !== null && this.discussionCount(root) >= Math.max(1, effectiveLimit - 2),
        truncated: page.length === turnLimit || page.some((row) => row.content.length > 8000),
        recent: page
          .slice(1 - turnLimit)
          .filter((row) => row.authorAgentId !== agentId)
          .map((row) => ({ seq: row.seq, author: author(row), text: row.content.slice(0, 16000) })),
      },
    };
  }

  // Caller supplies an authenticated external identity. Never let the remote tool choose the channel or recipient.
  publishExternal(
    append: AppendEvent,
    agentId: string,
    promptId: string,
    content: string,
    handoffTo?: string,
    artifacts: ArtifactRef[] = [],
    options: { ongoing?: boolean; targets?: string[] } = {},
  ) {
    const { prompt, channel, thread } = this.externalTurn(promptId, agentId);
    const db = this.database.sqlite;
    if (content || artifacts.length) {
      const roster=this.externalRoster(channel,thread);
      const targets=options.targets?.map(key=>{
        const member=roster.find(m=>m.key===key && m.id!==agentId);
        if(!member) throw new ServiceError(403,"Unknown channel recipient");
        return member.id;
      });
      this.contribute(
        append,
        channel,
        agentId,
        prompt,
        content,
        targets ?? (handoffTo ? [handoffTo] : undefined),
        undefined,
        artifacts,
        "keep-text",
        false,
        options.ongoing ? "progress" : "result",
      );
    } else this.changed(append, channel.id);
    if(options.ongoing) return;
    db.prepare("UPDATE channel_wakes SET state='done' WHERE thread=? AND prompt=?").run(thread, promptId);
    db.prepare("UPDATE channel_progress SET shown=max(shown,?),failures=0 WHERE thread=?").run(prompt.seq, thread);
    this.pump(channel, agentId, thread);
  }

  list(): Channel[] {
    const mirrors = new Set(
      this.database.sqlite
        .prepare("SELECT channel FROM channel_mirrors UNION SELECT local FROM channel_copies")
        .all()
        .map((r) => r.channel),
    );
    return this.database.listChannels().filter((c) => !mirrors.has(c.id));
  }

  // Replication records public history only. Only the original send schedules work.
  importTranscript(id: string, rows: ChannelMessage[], seed = false) {
    this.journal.commit((append) => {
      const channel = this.activeChannel(id);
      let last: ChannelMessage | undefined;
      for (const row of rows) {
        const existing = this.database.getChannelMessage(row.id);
        if (existing) {
          if (existing.channelId !== id || existing.content !== row.content || existing.authorAgentId !== row.authorAgentId ||
            existing.replyToMessageId !== row.replyToMessageId && !seed)
            throw new ServiceError(409, "Conflicting channel message");
          continue;
        }
        if (!seed && row.authorAgentId && !channel.memberIds.includes(row.authorAgentId))
          throw new ServiceError(403, "Former channel member");
        let quote = row.replyToMessageId;
        if (quote && this.database.getChannelMessage(quote)?.channelId !== id) {
          if (!seed) throw new ServiceError(409, "Missing referenced message");
          quote = null;
        }
        last = this.database.appendChannelMessage({ ...row, channelId: id, replyToMessageId: quote, runId: null });
      }
      if (last) {
        this.database.saveChannel({ ...channel, updatedAt: new Date().toISOString() });
        this.changed(append, id, last);
      }
    });
  }

  retryMember(id: string, promptId: string, agentId: string) {
    this.journal.commit((append) => {
      const room = this.activeChannel(id);
      const member = this.database.channelMemberThreads(id).find((m) => m.agentId === agentId);
      if (!member) throw new ServiceError(404, "Member unavailable");
      const db = this.database.sqlite;
      const wake = db
        .prepare("SELECT * FROM channel_wakes WHERE thread=? AND prompt=? AND state='failed'")
        .get(member.threadId, promptId);
      if (!wake) throw new ServiceError(409, "Delivery is no longer waiting for retry.");
      // Keep attempts monotonic. After the automatic retries each click grants one attempt.
      if (this.exhausted(room, String(wake.root), Number(wake.depth)))
        throw new ServiceError(409, "Channel discussion limit reached.");

      db.prepare("UPDATE channel_wakes SET state='queued' WHERE ticket=?").run(wake.ticket);
      this.pump(room, agentId, member.threadId);
      this.changed(append, id);
    });
  }

  async cancel(id: string) {
    const tasks = this.journal.commit((append) => {
      const room = this.activeChannel(id);
      const db = this.database.sqlite;
      const rows = db
        .prepare(
          `SELECT active FROM channel_wakes JOIN channel_members ON thread=thread_id WHERE channel_id=? AND state='running'
           UNION
           SELECT active FROM channel_review_wakes WHERE channel_id=? AND state='running'`,
        )
        .all(id, id);
      const activeRoots = new Set<string>();
      for (const item of db
        .prepare(
          `SELECT DISTINCT root FROM channel_wakes JOIN channel_members ON thread=thread_id
           WHERE channel_id=? AND state IN ('running','queued','steering','sent','remote','failed','exhausted')`,
        )
        .all(id)) {
        activeRoots.add(String(item.root));
      }
      const latestRoot = this.latestUserRoot(id);
      if (latestRoot) activeRoots.add(latestRoot);
      db.prepare(
        "UPDATE channel_wakes SET state='cancelled' WHERE thread IN (SELECT thread_id FROM channel_members WHERE channel_id=?) AND state IN ('running','queued','steering','sent','remote','failed','exhausted')",
      ).run(id);
      db.prepare(
        "UPDATE channel_review_wakes SET state='cancelled' WHERE channel_id=? AND state IN ('running','queued')",
      ).run(id);
      for (const root of activeRoots) this.recordRoundPause(room, root, "stopped");
      this.changed(append, id);
      return rows;
    });
    for (const row of tasks) {
      const task = this.database.getTask(String(row.active));
      if (task && open.has(task.status)) await this.scheduler().cancelTask(task.id, { acceptFinishedAttempt: true });
    }
    this.recoverQueued(id);
  }

  continueDiscussion(id: string, root?: string): { discussion: ChannelDiscussionState } {
    return this.journal.commit((append) => {
      const channel = this.activeChannel(id);
      const rootId = root ?? this.latestUserRoot(id);
      if (!rootId) throw new ServiceError(404, "No discussion round found in this channel.");
      const rootMessage = this.database.getChannelMessage(rootId);
      if (!rootMessage || rootMessage.channelId !== id || rootMessage.authorAgentId !== null) {
        throw new ServiceError(404, "The discussion round was not found in this channel.");
      }
      const row = this.roundRow(rootId);
      if (row?.stopped_at) {
        throw new ServiceError(409, "This discussion was stopped. Send a new message to start a new round.");
      }
      if (!row?.paused_reason) {
        throw new ServiceError(409, "This discussion is not paused.");
      }
      const latestSeq = Number(
        this.database.sqlite
          .prepare("SELECT coalesce(max(seq), 0) AS seq FROM channel_messages WHERE channel_id=?")
          .get(id)?.seq ?? 0,
      );
      let addBonus = 0;
      if (row.paused_reason === "limit_reached" && this.channelMode(channel) === "limited") {
        const effective = this.effectiveDiscussionLimit(channel, rootId)!;
        const needed = Math.max(0, this.discussionCount(rootId) - effective);
        addBonus = needed + this.channelBaseLimit(channel);
      }
      this.clearRoundPause(rootId, { addBonus, resetLoopToSeq: latestSeq });
      this.database.sqlite
        .prepare("UPDATE channel_wakes SET state='queued' WHERE root=? AND state='exhausted'")
        .run(rootId);
      for (const member of this.database.channelMemberThreads(id)) {
        this.pump(channel, member.agentId, member.threadId);
      }
      this.changed(append, id);
      return { discussion: this.discussionState(channel) };
    });
  }

  private recoverQueued(id: string) {
    this.journal.commit((append) => {
      const room = this.requireChannel(id);
      if (room.archivedAt) return;
      for (const m of this.database.channelMemberThreads(id)) this.pump(room, m.agentId, m.threadId);
      this.changed(append, id);
    });
  }

  private stats(id: string, messages: ChannelMessage[]) {
    const roots = messages.filter((m) => !m.authorAgentId && m.audience).map((m) => m.id);
    if (!roots.length) return {};
    const db = this.database.sqlite;
    const counts = db
      .prepare(
        `
      SELECT d.root_message_id AS root,count(r.id) started, count(nullif(json_extract(r.trace_metrics,'$.inputTokens')+json_extract(r.trace_metrics,'$.outputTokens'),0)) measured,
        sum(nullif(json_extract(r.trace_metrics,'$.inputTokens')+json_extract(r.trace_metrics,'$.outputTokens'),0)) tokens
      FROM channel_deliveries d JOIN task_runs r ON r.task_id=d.task_id
      WHERE d.channel_id=? AND d.root_message_id IN (SELECT value FROM json_each(?)) AND d.depth>=0
      GROUP BY d.root_message_id`,
      )
      .all(id, JSON.stringify(roots));
    const external = db.prepare(
      "SELECT 1 FROM channel_wakes WHERE root=? AND state IN ('remote','sent') OR root=? AND active IS NULL AND attempts>0 LIMIT 1",
    );
    return Object.fromEntries(
      roots.map((root) => {
        const count = counts.find((row) => row.root === root);
        const partial = !!external.get(root, root) || count?.started !== count?.measured;
        return [
          root,
          { started: count?.started ?? 0, replies: this.postCount(root), tokens: count?.tokens ?? null, partial },
        ];
      }),
    );
  }

  read(id: string, before?: number) {
    const channel = this.requireChannel(id);
    const page = this.database.listChannelMessages(channel.id, 101, before);
    const messages = page.slice(-100).map((row) => this.visible(row));
    const names = new Map(this.roster(channel).map(({ id, name }) => [id, name]));
    const pending = this.pendingCount(id);
    const visibleIds = new Set(messages.map((row) => row.id));
    const replyTargets: Record<string, ReplyTarget> = {};
    for (const row of messages) {
      const refId = row.replyToMessageId;
      if (!refId || visibleIds.has(refId) || Object.hasOwn(replyTargets, refId)) continue;
      const target = this.database.getChannelMessage(refId);
      if (!target || target.channelId !== channel.id) continue;
      replyTargets[refId] = {
        role: target.authorAgentId ? "assistant" : "user",
        authorAgentId: target.authorAgentId,
        content: Array.from(target.content).slice(0, 240).join(""),
        ...(target.artifacts.length && {
          attachmentCount: target.artifacts.length,
          firstAttachmentName: target.artifacts[0]?.name,
        }),
      };
    }
    return {
      channel,
      discussion: this.discussionState(channel, pending),
      messages,
      ...(Object.keys(replyTargets).length && { replyTargets }),
      stats: this.stats(id, messages),
      // Only the task reference belongs in the room. Keep briefs, reports and other private turns out.
      taskActivities: messages.length ? this.database.sqlite.prepare(`
        SELECT n.id, n.created_at AS createdAt, m.agent_id AS agentId,
          json_extract(n.assistant_interaction,'$.workspaceActivity') AS workspaceActivity,
          json_extract(n.assistant_interaction,'$.taskId') AS taskId,
          ${this.database.unified ? "CASE WHEN json_extract(n.assistant_interaction,'$.workspaceActivity')='completed' THEN (SELECT status FROM business_tasks WHERE id=json_extract(n.assistant_interaction,'$.taskId')) END" : "NULL"} AS taskStatus,
          json_extract(n.assistant_interaction,'$.taskTitle') AS taskTitle,
          json_extract(n.assistant_interaction,'$.peerConversationId') AS workspaceId
        FROM channel_members m JOIN messages n ON n.conversation_id=m.thread_id
        WHERE m.channel_id=? AND n.created_at>=? AND n.created_at<?
          AND n.assistant_interaction IS NOT NULL
          AND json_extract(n.assistant_interaction,'$.peerAgentId')=m.agent_id
          AND json_extract(n.assistant_interaction,'$.workspaceActivity') IS NOT NULL
          AND json_extract(n.assistant_interaction,'$.taskId') IS NOT NULL
        ORDER BY n.created_at,n.seq
      `).all(id, messages[0].createdAt, before === undefined ? "9999" :
          this.database.sqlite.prepare("SELECT created_at FROM channel_messages WHERE channel_id=? AND seq=?")
            .get(id,before)?.created_at ?? "9999") : [],
      nextBefore: page.length > messages.length ? messages[0].seq : null,
      members: this.database.channelMemberThreads(id).map(member => ({ ...member, name: names.get(member.agentId) })),
      // Only link approvals to prompts. Details come from the user's private approval stream.
      approvalRefs: this.database.sqlite.prepare(`
        WITH relevant(task_id) AS (
          SELECT task_id FROM channel_deliveries
          WHERE channel_id=? AND root_message_id IN (SELECT value FROM json_each(?))
          UNION
          SELECT r.task_id FROM channel_members m JOIN conversations c ON c.id=m.thread_id
          JOIN task_runs r ON r.id=c.active_run_id WHERE m.channel_id=?
        )
        SELECT a.id, a.status, d.prompt_message_id AS prompt, m.agent_id AS agentId, p.seq,
          CASE WHEN a.status='rejected' AND a.resolution_note IN
            ('The run ended','The tool call was cancelled','The provider cancelled the approval request')
            THEN 1 ELSE 0 END AS expired
        FROM relevant JOIN channel_deliveries d USING(task_id)
        JOIN channel_messages p ON p.id=d.prompt_message_id
        JOIN task_runs r ON r.task_id=d.task_id JOIN approvals a ON a.run_id=r.id
        JOIN channel_members m ON m.thread_id=a.conversation_id AND m.channel_id=d.channel_id
        WHERE d.channel_id=? ORDER BY a.created_at
      `).all(id, JSON.stringify(messages.map(m => m.audience?.root ?? m.id)), id, id),
      pending,
      // Keep an explicit receipt for manual retries. A missing failure may also mean cancellation.
      // Sent external turns already have a Dot receipt, even while awaiting a reply.
      retryStates: this.database.sqlite.prepare(`
        SELECT prompt, agent_id AS agentId, state FROM channel_wakes
        JOIN channel_members ON thread=thread_id
        WHERE channel_id=? AND prompt IN (SELECT value FROM json_each(?))
          AND (attempts>3 OR (attempts=3 AND state='queued') OR
            ((attempts>1 OR (attempts=1 AND state='queued')) AND EXISTS (
              SELECT 1 FROM task_runs r WHERE r.task_id=channel_wakes.active AND r.provider_id='antigravity-acp'
            ))) AND state NOT IN ('failed','sent')
      `).all(id, JSON.stringify(messages.map(m => m.id))),
      failed: this.database.sqlite
        .prepare(
          "SELECT prompt,agent_id AS agentId, attempts FROM channel_wakes JOIN channel_members ON thread=thread_id WHERE channel_id=? AND state='failed' ORDER BY ticket DESC LIMIT 100",
        )
        .all(id),
      runs: Object.fromEntries(
        [...new Set(messages.flatMap(({ runId }) => (runId ? [runId] : [])))].flatMap((runId) => {
          const run = this.database.getTaskRun(runId);
          const delivery = run && this.database.getChannelDelivery(run.taskId);
          return run && delivery?.channelId === id
            ? [
                [
                  runId,
                  {
                    conversationId: run.conversationId,
                    requestId: delivery.rootMessageId,
                    durationMs: run.finishedAt
                      ? Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt))
                      : null,
                  },
                ],
              ]
            : [];
        }),
      ),
    };
  }

  create(input: ChannelOptions, conversations: RoomConversations): Channel {
    return this.journal.commit((append) => {
      const memberIds = this.requireMembers(input);
      const now = new Date().toISOString();
      const channel = this.database.saveChannel({
        id: randomUUID(),
        spaceId: this.database.createConversationSpace(),
        title: input.title,
        instructions: input.instructions,
        leadAgentId: input.leadAgentId ?? memberIds[0],
        filterOpen: input.filterOpen,
        discussionMode: input.discussionMode ?? null,
        discussionLimit: input.discussionLimit ?? null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      for (const agentId of memberIds) this.addMember(channel, agentId, conversations);
      return this.changed(append, channel.id);
    });
  }

  update(
    id: string,
    input: Partial<ChannelOptions> & { archived?: boolean },
    conversations: RoomConversations,
  ): Channel {
    return this.journal.commit((append) => {
      const previous = this.requireChannel(id);
      const { archived, ...changes } = input;
      const channel = { ...previous, ...changes };
      const members = this.requireMembers(channel);
      const removed = previous.memberIds.filter((old) => !members.includes(old));
      if ((archived || removed.length) && this.database.countOpenChannelTurns(id, archived ? undefined : removed)) {
        throw new ServiceError(409, "Wait for the affected channel turns before archiving or removing members.");
      }
      const now = new Date().toISOString();
      const updated = this.database.saveChannel({
        ...channel,
        discussionMode: changes.discussionMode === undefined ? previous.discussionMode ?? null : changes.discussionMode,
        discussionLimit: changes.discussionLimit === undefined ? previous.discussionLimit ?? null : changes.discussionLimit,
        leadAgentId: channel.leadAgentId ?? members[0],
        updatedAt: now,
        archivedAt: archived === undefined ? previous.archivedAt : archived ? (previous.archivedAt ?? now) : null,
      });
      if (archived) {
        this.database.sqlite
          .prepare(
            `UPDATE channel_wakes SET state='cancelled'
        WHERE thread IN (SELECT thread_id FROM channel_members WHERE channel_id=?) AND state IN ('sent','queued','steering','remote','failed')`,
          )
          .run(id);
        this.database.sqlite
          .prepare("UPDATE channel_review_wakes SET state='cancelled' WHERE channel_id=? AND state IN ('running','queued')")
          .run(id);
      }
      for (const agentId of removed) this.database.removeChannelMember(id, agentId);
      for (const agentId of members.filter((id) => !previous.memberIds.includes(id)))
        this.addMember(updated, agentId, conversations);
      if (
        !updated.archivedAt &&
        (changes.discussionMode !== undefined || changes.discussionLimit !== undefined)
      ) {
        const root = this.latestUserRoot(id);
        const row = root ? this.roundRow(root) : undefined;
        if (root && row?.paused_reason === "limit_reached" && !row.stopped_at) {
          const newLimit = this.effectiveDiscussionLimit(updated, root);
          const used = this.discussionCount(root);
          if (newLimit === null || used < newLimit) {
            this.clearRoundPause(root);
            this.database.sqlite
              .prepare("UPDATE channel_wakes SET state='queued' WHERE root=? AND state='exhausted'")
              .run(root);
            for (const member of this.database.channelMemberThreads(id)) {
              this.pump(updated, member.agentId, member.threadId);
            }
          } else {
            this.database.sqlite
              .prepare("UPDATE channel_rounds SET paused_limit=?, updated_at=? WHERE root=?")
              .run(newLimit, now, root);
          }
        }
      }
      return this.changed(append, id);
    });
  }

  send(id: string, input: ChannelInput) {
    return this.journal.commit((append) => {
      const channel = this.activeChannel(id);
      const reply = input.replyToMessageId ? this.database.getChannelMessage(input.replyToMessageId) : undefined;
      if (input.replyToMessageId && reply?.channelId !== id)
        throw new ServiceError(404, "The reply target was not found in this channel.");
      const files = input.attachments ?? [];
      const scope = JSON.stringify([
        input.broadcast ?? false,
        input.targetAgentIds && [...new Set(input.targetAgentIds)].sort(),
      ]);
      const previous = input.requestId && this.database.getChannelMessage(input.requestId);
      if (previous) {
        const savedScope = this.database.sqlite
          .prepare("SELECT scope FROM channel_requests WHERE id=?")
          .get(previous.id)?.scope;
        if (
          (savedScope && savedScope !== scope) ||
          previous.channelId !== id ||
          previous.authorAgentId ||
          previous.content !== input.content ||
          previous.artifacts.length !== files.length ||
          previous.artifacts.some(
            (file, i) =>
              file.name !== files[i].name ||
              file.mimeType !== files[i].mimeType.toLowerCase() ||
              !this.artifacts.read(file.id).content.equals(files[i].bytes),
          ) ||
          previous.replyToMessageId !== (input.replyToMessageId ?? null)
        ) {
          throw new ServiceError(409, "The channel request ID was already used.");
        }
        const assigned = this.database.listChannelDeliveries(id, previous.id).filter(({ depth }) => depth === 0);
        return { message: previous, taskIds: assigned.map(({ id }) => id) };
      }
      const audience = this.route(channel, input);
      const root = input.requestId ?? randomUUID();
      const message = this.publish(append, channel, null, input.content, input.replyToMessageId ?? null, {
        id: root,
        audience: { ...audience, root, depth: 0 },
        artifacts: files.map((file) =>
          this.artifacts.importArtifact(file.name, "file", file.bytes, file.mimeType, maxChatAttachmentBytes),
        ),
      });
      this.database.sqlite.prepare("INSERT INTO channel_requests VALUES(?,?)").run(message.id, scope);
      const taskIds = this.dispatch(
        channel,
        message,
        message.id,
        audience.targets.map((m) => m.id),
        0,
      );
      return { message, taskIds };
    });
  }

  submitInterfaceAction(threadId: string, sourceRunId: string | null | undefined, content: string) {
    return this.journal.commit((append) => {
      const run = sourceRunId ? this.database.getTaskRun(sourceRunId) : undefined;
      const source = run && this.database.getChannelDelivery(run.taskId);
      if (
        !run ||
        run.conversationId !== threadId ||
        !source ||
        !this.channelMember(source.channelId, run.agentId, threadId)
      ) {
        throw new ServiceError(404, "This interface action has no current channel member.");
      }
      const channel = this.activeChannel(source.channelId);
      const message = this.database.getChannelMessage(source.promptMessageId)!;
      const [taskId] = this.dispatch(
        channel,
        message,
        source.rootMessageId,
        [run.agentId],
        interfaceActionDepth,
        content,
      );
      this.changed(append, channel.id);
      return { taskId, queued: true as const };
    });
  }

  getTurn(run: TaskRun, conversation: Conversation): ChannelDelivery | undefined {
    const delivery = this.database.getChannelDelivery(run.taskId);
    if (!delivery) {
      if (this.database.getThread(conversation.id)?.kind === "channel") {
        throw new ServiceError(403, "This turn has no channel delivery.");
      }
      return;
    }
    const channel = this.activeChannel(delivery.channelId);
    const assistant = this.database.getAgent(run.agentId);
    if (
      !assistant ||
      assistant.status === "paused" ||
      !this.channelMember(channel.id, run.agentId, run.conversationId)
    ) {
      throw new ServiceError(403, "This assistant can no longer run in this channel.");
    }
    return delivery;
  }

  prompt(delivery: ChannelDelivery, run: TaskRun): string {
    const channel = this.activeChannel(delivery.channelId);
    const message = this.database.getChannelMessage(delivery.promptMessageId)!;
    const state = this.database.sqlite
      .prepare("SELECT shown FROM channel_progress WHERE thread=?")
      .get(run.conversationId);
    const shown = Number(state?.shown ?? 0);
    // A directed delta was already delivered, but intervening public messages
    // were not. Keep the history cursor and omit only those exact inputs.
    const delivered = new Set(this.database.sqlite.prepare(`SELECT prompt FROM channel_wakes
      WHERE thread=? AND bound>? AND bound<? AND state IN ('steered','reviewed')`)
      .all(run.conversationId, shown, message.seq).map(row => row.prompt));
    const page = this.database
      .listChannelMessages(channel.id, turnLimit + 1, message.seq)
      .filter(row => !delivered.has(row.id))
      .filter((row) => row.seq > shown);
    const excerpt = (row: ChannelMessage) => {
      const quote = row.replyToMessageId && this.database.getChannelMessage(row.replyToMessageId);
      return {
        id: row.id, seq: row.seq, authorAgentId: row.authorAgentId, createdAt: row.createdAt,
        kind: row.audience?.kind,
        targets: row.audience?.kind === "direct" ? row.audience.targets.map(t => t.id) : undefined,
        artifacts: row.artifacts?.length ? row.artifacts : undefined,
        content: row.content.slice(0, 16000),
        quote:
          quote && quote.channelId === channel.id
            ? { seq: quote.seq, authorAgentId: quote.authorAgentId, content: quote.content }
            : undefined,
      };
    };
    const mirrored = this.database.sqlite
      .prepare("SELECT context FROM channel_receipts WHERE local_id=?")
      .get(message.id);
    const context = mirrored && JSON.parse(String(mirrored.context));
    const kind = context?.kind ?? message.audience?.kind;
    // The current message already carries its quote. Keep the newest contiguous
    // window and report omissions so older material remains available on demand.
    const recent = [];
    let remaining = 8000;
    let gap = page.length >= turnLimit ? [shown + 1, page.at(-turnLimit)!.seq] : undefined;
    for (const row of page.slice(1 - turnLimit).reverse()) {
      if (row.authorAgentId === run.agentId || row.id === message.replyToMessageId) continue;
      const item = excerpt(row);
      remaining -= JSON.stringify(item).length;
      if (remaining < 0) {
        gap = [shown + 1, row.seq];
        break;
      }
      recent.unshift(item);
    }
    const interfaceAction =
      delivery.depth === interfaceActionDepth ? this.database.getTask(run.taskId)?.description : undefined;
    const isAcceptance = !!delivery.reviewNoticeId;
    const effectiveLimit = isAcceptance ? null : this.effectiveDiscussionLimit(channel, delivery.rootMessageId);
    return [
      ...(isAcceptance
        ? ["This is a task acceptance turn for the original channel request and workspace result revision below. Deliver your conclusion in this channel using send_to_user(kind=final, content, reviews=[{taskId,revision,messageId}]) or propose follow-up requirements with update_task."]
        : []),
      "Use the supplied request directly. Only send_to_user publishes when available. Return names as plain text. Use @name only to ask for a response.",
      kind === "direct"
        ? "You were addressed. Respond to the request unless already resolved."
        : kind === "broadcast"
          ? "Everyone was addressed. Give only your own contribution."
          : "If the user requests a reply from everyone, give your own answer once. Otherwise stay silent unless you have specific new information or your expertise is needed.",
      !isAcceptance && effectiveLimit !== null && this.discussionCount(delivery.rootMessageId) >= Math.max(1, effectiveLimit - 2)
        ? "Discussion is closing. Only add essential facts or risks."
        : "",
      "<channel_context>",
      encodePromptData({
        id: channel.id,
        title: channel.title,
        instructions: channel.instructions,
        agentId: run.agentId,
        members: context?.members ?? this.roster(channel),
        request: { ...excerpt(message), ...(context?.quote && { quote: context.quote }) },
        recent: context?.recent ?? recent,
        review: context?.review,
        ...(isAcceptance && {
          acceptance: {
            taskId: delivery.reviewTaskId,
            revision: delivery.reviewRevision,
            noticeId: delivery.reviewNoticeId,
          },
        }),
        gap,
        interfaceAction,
      }),
      "</channel_context>",
    ].join("\n");
  }

  tools(run: TaskRun): ChannelToolset | undefined {
    const current = this.database.getChannelDelivery(run.taskId);
    if (!current || current.depth === interfaceActionDepth) return;
    return {
      history: (limit, before) => {
        const { channel } = this.authorize(run);
        const upper = this.database.getChannelMessage(current.promptMessageId)!.seq+1;
        const page = this.database.listChannelMessages(channel.id, limit + 1, Math.min(before ?? upper,upper));
        const messages = page
          .slice(-limit)
          .map(({ content, runId: _runId, ...row }) => ({ ...row, content: content.slice(0, 16000) }));
        return { messages, nextBefore: page.length > limit ? messages[0].seq : null };
      },
      post: (content, final = true, intent) => this.post(run, content, undefined, final, intent),
      assign: (ids, content) => {
        const message = this.post(run, content, ids);
        return { messageId: message.id, assignedAgentIds: message.audience!.targets.map((m) => m.id) };
      },
    };
  }

  postTo(run: TaskRun, id: string, content: string) {
    return this.journal.commit((append) => {
      const room = this.activeChannel(id);
      this.requireTargets(room, [run.agentId]);
      if (this.database.getConversation(run.conversationId)?.activeRunId !== run.id)
        throw new ServiceError(409, "Turn ended");
      const source = this.database.getChannelDelivery(run.taskId);
      if (source) {
        this.authorize(run);
        if (this.database.sqlite.prepare("SELECT 1 FROM channel_mirrors WHERE channel=?").get(source.channelId))
          throw new ServiceError(403, "Forwarding outside the source host is unavailable");
      }
      if (source?.channelId === id) return { messageId: this.post(run, content).id };
      const db = this.database.sqlite;
      const prior = db
        .prepare("SELECT id FROM channel_messages WHERE channel_id=? AND run_id=? AND content=?")
        .get(id, run.id, content);
      if (prior) return { messageId: String(prior.id) };
      const root =
        source?.rootMessageId ??
        String(
          db.prepare("SELECT id FROM channel_messages WHERE run_id=? ORDER BY created_at LIMIT 1").get(run.id)?.id ??
            randomUUID(),
        );
      const depth = source ? source.depth + 1 : 0;
      if (
        depth >= 3 ||
        this.discussionLimitReached(room, root) ||
        Number(db.prepare("SELECT count(*) n FROM channel_messages WHERE run_id=?").get(run.id)?.n) >= 3
      )
        throw new ServiceError(409, "Discussion limit reached");
      const audience = this.route(room, { content }, run.agentId);
      const message = this.publish(append, room, run.agentId, content, null, {
        id: !source && !this.database.getChannelMessage(root) ? root : undefined,
        runId: run.id,
        audience: { ...audience, root, depth },
      });
      this.dispatch(
        room,
        message,
        root,
        audience.targets.map((t) => t.id),
        depth,
      );
      return { messageId: message.id };
    });
  }

  private post(run: TaskRun, content: string, ids?: string[], final = true, intent?: ChannelIntent) {
    return this.journal.commit((append) => {
      const { delivery, channel } = this.authorize(run);
      const message = this.contribute(
        append,
        channel,
        run.agentId,
        this.database.getChannelMessage(delivery.promptMessageId)!,
        content,
        ids,
        run.id,
        [],
        "reject",
        !!delivery.reviewNoticeId,
        intent ?? (final ? "result" : "progress"),
      );
      if (final) this.database.markChannelPosted(run.taskId, message.id);
      return message;
    });
  }

  private pendingCount(channelId: string) {
    const db = this.database.sqlite;
    return (
      this.database.countOpenChannelTurns(channelId) +
      Number(
        db
          .prepare(
            "SELECT count(*) n FROM channel_wakes JOIN channel_members ON thread=thread_id WHERE channel_id=? AND state IN ('remote','queued','steering','sent')",
          )
          .get(channelId)?.n ?? 0,
      ) +
      Number(
        db
          .prepare("SELECT count(*) n FROM channel_review_wakes WHERE channel_id=? AND state='queued'")
          .get(channelId)?.n ?? 0,
      )
    );
  }

  private latestUserRoot(channelId: string): string | null {
    const row = this.database.sqlite
      .prepare(
        "SELECT id FROM channel_messages WHERE channel_id=? AND author_agent_id IS NULL ORDER BY seq DESC LIMIT 1",
      )
      .get(channelId);
    return row ? String(row.id) : null;
  }

  private channelMode(channel: Channel): ChannelDiscussionMode {
    return channel.discussionMode ?? "limited";
  }

  private channelBaseLimit(channel: Channel): number {
    return channel.discussionLimit ?? defaultChannelDiscussionLimit;
  }

  private roundRow(root: string) {
    return this.database.sqlite.prepare("SELECT * FROM channel_rounds WHERE root=?").get(root);
  }

  private effectiveDiscussionLimit(channel: Channel, root: string): number | null {
    if (this.channelMode(channel) === "continuous") return null;
    return this.channelBaseLimit(channel) + Number(this.roundRow(root)?.bonus_limit ?? 0);
  }

  private discussionCount(root: string) {
    return Number(
      this.database.sqlite
        .prepare(
          `SELECT count(*) n FROM channel_messages m
           WHERE json_extract(m.audience,'$.root')=? AND m.author_agent_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM task_runs r JOIN channel_deliveries d ON d.task_id=r.task_id
               WHERE r.id=m.run_id AND d.review_notice_id IS NOT NULL
             )`,
        )
        .get(root)?.n ?? 0,
    );
  }

  private discussionLimitReached(channel: Channel, root: string): boolean {
    const limit = this.effectiveDiscussionLimit(channel, root);
    return limit !== null && this.discussionCount(root) >= limit;
  }

  private isRoundStopped(root: string): boolean {
    return !!this.roundRow(root)?.stopped_at;
  }

  private recordRoundPause(channel: Channel, root: string, reason: ChannelDiscussionPauseReason) {
    const existing = this.roundRow(root);
    if (existing?.stopped_at && reason !== "stopped") return;
    const now = new Date().toISOString();
    const count = this.discussionCount(root);
    const limit = this.effectiveDiscussionLimit(channel, root);
    const stoppedAt = reason === "stopped" ? (existing?.stopped_at ? String(existing.stopped_at) : now) : null;
    this.database.sqlite
      .prepare(
        `INSERT INTO channel_rounds(root,channel_id,bonus_limit,paused_reason,paused_count,paused_limit,paused_at,stopped_at,loop_reset_seq,updated_at)
         VALUES(?,?,0,?,?,?,?,?,0,?)
         ON CONFLICT(root) DO UPDATE SET
           paused_reason=excluded.paused_reason,
           paused_count=excluded.paused_count,
           paused_limit=excluded.paused_limit,
           paused_at=excluded.paused_at,
           stopped_at=coalesce(excluded.stopped_at,channel_rounds.stopped_at),
           updated_at=excluded.updated_at`,
      )
      .run(root, channel.id, reason, count, limit, now, stoppedAt, now);
  }

  private clearRoundPause(root: string, options: { addBonus?: number; resetLoopToSeq?: number } = {}) {
    const now = new Date().toISOString();
    this.database.sqlite
      .prepare(
        `UPDATE channel_rounds SET
           bonus_limit=bonus_limit+?,
           paused_reason=NULL,
           paused_count=NULL,
           paused_limit=NULL,
           paused_at=NULL,
           loop_reset_seq=max(loop_reset_seq,?),
           updated_at=?
         WHERE root=?`,
      )
      .run(options.addBonus ?? 0, options.resetLoopToSeq ?? 0, now, root);
  }

  private discussionState(channel: Channel, pending?: number): ChannelDiscussionState {
    const rootMessageId = this.latestUserRoot(channel.id);
    const mode = this.channelMode(channel);
    const limit = this.channelBaseLimit(channel);
    const effectiveLimit = rootMessageId
      ? this.effectiveDiscussionLimit(channel, rootMessageId)
      : mode === "continuous"
        ? null
        : limit;
    const used = rootMessageId ? this.discussionCount(rootMessageId) : 0;
    const row = rootMessageId ? this.roundRow(rootMessageId) : undefined;
    let pausedReason = (row?.paused_reason as ChannelDiscussionPauseReason | null | undefined) ?? null;
    if (pausedReason === "limit_reached" && (effectiveLimit === null || used < effectiveLimit)) {
      pausedReason = null;
    }
    const activePending = pending ?? this.pendingCount(channel.id);
    return {
      mode,
      limit,
      effectiveLimit,
      rootMessageId,
      used,
      pausedReason,
      canContinue: !channel.archivedAt && (pausedReason === "limit_reached" || pausedReason === "loop_detected"),
      canStop: !channel.archivedAt && activePending > 0,
    };
  }

  private normalizeLoopText(text: string, roster: { id: string; name: string }[]) {
    let cleaned = "";
    let last = 0;
    channelAudience(roster, text, {
      onMention: (start, end) => {
        cleaned += text.slice(last, start);
        last = end;
      },
    });
    cleaned += text.slice(last);
    return cleaned.toLowerCase().replace(/\s+/gu, " ").replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
  }

  private detectMentionLoop(
    channel: Channel,
    root: string,
    message: ChannelMessage,
    sender: string,
    audience: { kind: "broadcast" | "direct" | "open"; targets: readonly { id: string; name: string }[] },
    content: string,
  ): { allowedTargets: string[]; blockedTargets: string[] } {
    const db = this.database.sqlite;
    const latestAcceptanceSeq = Number(
      db
        .prepare(
          `SELECT coalesce(max(m.seq), 0) AS seq FROM channel_messages m
           JOIN task_runs r ON r.id=m.run_id
           JOIN channel_deliveries d ON d.task_id=r.task_id
           WHERE m.channel_id=? AND json_extract(m.audience,'$.root')=? AND d.review_notice_id IS NOT NULL`,
        )
        .get(channel.id, root)?.seq ?? 0,
    );
    const loopFloor = Math.max(Number(this.roundRow(root)?.loop_reset_seq ?? 0), latestAcceptanceSeq);
    const prior = db
      .prepare(
        `SELECT m.id, m.seq, m.author_agent_id AS authorAgentId, m.reply_to_message_id AS replyToMessageId,
           m.content, m.audience
         FROM channel_messages m
         WHERE m.channel_id=? AND json_extract(m.audience,'$.root')=? AND m.author_agent_id IS NOT NULL
           AND m.seq>? AND m.seq<?
           AND NOT EXISTS (
             SELECT 1 FROM task_runs r JOIN channel_deliveries d ON d.task_id=r.task_id
             WHERE r.id=m.run_id AND d.review_notice_id IS NOT NULL
           )
         ORDER BY m.seq ASC`,
      )
      .all(channel.id, root, loopFloor, message.seq)
      .map((row) => ({
        id: String(row.id),
        seq: Number(row.seq),
        authorAgentId: String(row.authorAgentId),
        replyToMessageId: row.replyToMessageId ? String(row.replyToMessageId) : null,
        content: String(row.content),
        audience: row.audience ? (JSON.parse(String(row.audience)) as ChannelMessage["audience"]) : null,
      }));
    const roster = this.roster(channel);
    const norm = this.normalizeLoopText(content, roster);
    const byId = new Map(prior.map((row) => [row.id, row]));
    const allowedTargets: string[] = [];
    const blockedTargets: string[] = [];
    for (const target of audience.targets) {
      let blocked = false;
      if (audience.kind === "direct") {
        // Layer 1: repeated identical or empty direct mutual mention.
        const repeated = prior.some(
          (row) =>
            row.authorAgentId === sender &&
            row.audience?.kind === "direct" &&
            row.audience.targets.some((entry) => entry.id === target.id) &&
            (norm === "" || norm === this.normalizeLoopText(row.content, roster)) &&
            prior.some((reply) => reply.authorAgentId === target.id && reply.seq > row.seq),
        );
        if (repeated) {
          blocked = true;
        } else {
          // Layer 2: varying-text closed mutual-mention chain cap.
          let edgeCount = 0;
          let cursor = message.replyToMessageId;
          const visited = new Set<string>();
          while (cursor && !visited.has(cursor)) {
            visited.add(cursor);
            const node = byId.get(cursor);
            if (!node || node.audience?.kind !== "direct") break;
            if (node.authorAgentId === sender && node.audience.targets.some((entry) => entry.id === target.id)) {
              edgeCount++;
            }
            cursor = node.replyToMessageId;
          }
          if (edgeCount >= mutualLoopEdgeLimit) blocked = true;
        }
      } else if (norm !== "") {
        // Layer 3: repeated identical open/broadcast spam by same sender.
        const repeats = prior.filter(
          (row) => row.authorAgentId === sender && this.normalizeLoopText(row.content, roster) === norm,
        ).length;
        if (repeats >= 1) blocked = true;
      }
      if (blocked) blockedTargets.push(target.id);
      else allowedTargets.push(target.id);
    }
    return { allowedTargets, blockedTargets };
  }

  private insertExhaustedWakes(
    channel: Channel,
    message: ChannelMessage,
    rootMessageId: string,
    ids: string[],
    depth: number,
  ) {
    if (!ids.length) return;
    const db = this.database.sqlite;
    for (const { agentId, threadId } of this.database.channelMemberThreads(channel.id)) {
      if (!ids.includes(agentId)) continue;
      db.prepare("UPDATE channel_progress SET woken=max(woken,?) WHERE thread=?").run(message.seq, threadId);
      db.prepare("INSERT OR IGNORE INTO channel_wakes(thread,root,prompt,bound,depth,state) VALUES(?,?,?,?,?,'exhausted')").run(
        threadId,
        rootMessageId,
        message.id,
        message.seq,
        depth,
      );
    }
  }

  private postCount(root: string) {
    return Number(
      this.database.sqlite
        .prepare(
          "SELECT count(*) n FROM channel_messages WHERE json_extract(audience,'$.root')=? AND author_agent_id IS NOT NULL",
        )
        .get(root)?.n,
    );
  }

  private contribute(
    append: AppendEvent,
    channel: Channel,
    sender: string,
    prompt: ChannelMessage,
    content: string,
    ids?: string[],
    runId?: string,
    artifacts: ArtifactRef[] = [],
    invalidMention: "reject" | "keep-text" = "reject",
    acceptance = false,
    intent: ChannelIntent = "result",
  ) {
    const root = prompt.audience?.root ?? prompt.id;
    const depth = (prompt.audience?.depth ?? 0) + 1;
    const rows = this.database.sqlite
      .prepare(
        "SELECT id, content FROM channel_messages WHERE reply_to_message_id=? AND author_agent_id=? AND run_id IS ?",
      )
      .all(prompt.id, sender, runId ?? null);
    const previous = rows.find((r) => r.content === content);
    if (previous) return this.database.getChannelMessage(String(previous.id))!;
    if (rows.length >= 3 || (!acceptance && this.discussionLimitReached(channel, root)))
      throw new ServiceError(409, "Discussion limit reached");
    if (
      runId &&
      Number(this.database.sqlite.prepare("SELECT count(*) n FROM channel_messages WHERE run_id=?").get(runId)?.n) >= 3
    )
      throw new ServiceError(409, "Turn message limit reached");
    const mirrored = this.database.sqlite.prepare("SELECT 1 FROM channel_mirrors WHERE channel=?").get(channel.id);
    const audience =
      mirrored
        ? { kind: "open" as const, targets: [] }
        : this.route(channel, { content, targetAgentIds: ids }, sender, invalidMention);
    const message = this.publish(append, channel, sender, content, prompt.id, {
      runId,
      artifacts,
      audience: { ...audience, root, depth },
      intent,
    });
    if (this.isRoundStopped(root)) return message;
    if (this.discussionLimitReached(channel, root)) {
      if (!acceptance || audience.kind === "direct") {
        this.insertExhaustedWakes(channel, message, root, audience.targets.map((t) => t.id), depth);
      }
      this.recordRoundPause(channel, root, "limit_reached");
      return message;
    }
    if (!audience.targets.length) return message;
    if (!acceptance && depth > 0) {
      const { allowedTargets, blockedTargets } = this.detectMentionLoop(
        channel,
        root,
        message,
        sender,
        audience,
        content,
      );
      if (blockedTargets.length) {
        this.insertExhaustedWakes(channel, message, root, blockedTargets, depth);
        if (!allowedTargets.length) this.recordRoundPause(channel, root, "loop_detected");
      }
      if (allowedTargets.length) this.dispatch(channel, message, root, allowedTargets, depth);
      return message;
    }
    this.dispatch(
      channel,
      message,
      root,
      audience.targets.map((t) => t.id),
      depth,
    );
    return message;
  }

  // A private reply must re-enter the originating member thread, never the public transcript.
  resumeForReply(run: TaskRun, reply?: Message) {
    const delivery = this.database.getChannelDelivery(run.taskId);
    const room = delivery && this.database.getChannel(delivery.channelId);
    if (!room || !delivery || room.archivedAt || !this.channelMember(room.id, run.agentId, run.conversationId)) return;
    const db = this.database.sqlite;
    if (reply?.assistantInteraction?.workspaceActivity === "completed") {
      let workTaskId: string;
      let revision: number;
      let resultMessageId: string | null;
      if (this.database.unified) {
        const row = db
          .prepare(
            `SELECT n.task_id, n.revision, w.message_id, i.handled, b.status, b.revision AS current_revision
             FROM review_notices n
             JOIN review_inbox i ON i.task_id=n.task_id AND i.revision=n.revision
             JOIN work_results w ON w.task_id=n.task_id AND w.revision=n.revision
             JOIN business_tasks b ON b.id=n.task_id
             WHERE n.notice_id=? AND b.owner_agent_id=? AND b.origin_conversation_id=?`,
          )
          .get(reply.id, run.agentId, run.conversationId);
        if (
          !row ||
          Number(row.handled) !== 0 ||
          row.status !== "FOR_REVIEW" ||
          Number(row.revision) !== Number(row.current_revision)
        ) {
          return;
        }
        workTaskId = String(row.task_id);
        revision = Number(row.revision);
        resultMessageId = String(row.message_id);
      } else {
        workTaskId = reply.assistantInteraction.taskId ?? reply.id;
        revision = 0;
        resultMessageId = reply.assistantInteraction.peerMessageId ?? null;
      }
      this.journal.commit((append) => {
        if (
          revision === 0 &&
          resultMessageId &&
          db
            .prepare("SELECT 1 FROM channel_review_wakes WHERE work_task_id=? AND result_message_id=?")
            .get(workTaskId, resultMessageId)
        ) {
          return;
        }
        const inserted = db
          .prepare(
            `INSERT OR IGNORE INTO channel_review_wakes
               (thread, channel_id, root, prompt, notice_id, work_task_id, revision, result_message_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            run.conversationId,
            room.id,
            delivery.rootMessageId,
            delivery.promptMessageId,
            reply.id,
            workTaskId,
            revision,
            resultMessageId,
          );
        if (!inserted.changes) return;
        this.pump(room, run.agentId, run.conversationId);
        this.changed(append, room.id);
      });
      return;
    }
    this.journal.commit((append) => {
      const wake = db
        .prepare("SELECT * FROM channel_wakes WHERE thread=? AND prompt=? AND state IN ('running','done','queued')")
        .get(run.conversationId, delivery.promptMessageId);
      if (
        !wake ||
        Number(wake.attempts) >= 3 ||
        this.discussionLimitReached(room, delivery.rootMessageId) ||
        this.isRoundStopped(delivery.rootMessageId)
      )
        return;
      if (wake.state === "running") db.prepare("UPDATE channel_wakes SET owed=1 WHERE ticket=?").run(wake.ticket);
      if (wake.state === "done") {
        db.prepare("UPDATE channel_wakes SET state='queued',active=NULL WHERE ticket=?").run(wake.ticket);
        this.pump(room, run.agentId, run.conversationId);
      }
      this.changed(append, room.id);
    });
  }

  settle(task: Task, append: AppendEvent, content?: string): void {
    if (open.has(task.status)) return;
    const delivery = this.database.getChannelDelivery(task.id);
    if (!delivery) return;
    const channel = this.database.getChannel(delivery.channelId);
    if (!channel || channel.archivedAt) return;
    const db = this.database.sqlite;
    const reviewWake = db
      .prepare("SELECT * FROM channel_review_wakes WHERE active=? AND state='running'")
      .get(task.id);
    if (reviewWake) {
      const success = task.status === "COMPLETED" || !!delivery.publicMessageId;
      if (task.status === "COMPLETED" && content?.trim() && !delivery.publicMessageId) {
        this.contribute(
          append,
          channel,
          task.agentId,
          this.database.getChannelMessage(delivery.promptMessageId)!,
          content.trim(),
          undefined,
          this.database.listTaskRuns(task.id).at(-1)?.id,
          [],
          "keep-text",
          true,
        );
      }
      const state = success
        ? "done"
        : task.status === "CANCELLED"
          ? "cancelled"
          : db.prepare("SELECT 1 FROM mail_execution WHERE task=? AND verification='unknown'").get(task.id)
            ? "failed"
            : this.database.listTaskRuns(task.id).at(-1)?.providerId === "antigravity-acp"
              ? "failed"
              : Number(reviewWake.attempts) < 3
                ? "queued"
                : "failed";
      db.prepare("UPDATE channel_review_wakes SET state=? WHERE ticket=?").run(state, reviewWake.ticket);
      if (success) db.prepare("UPDATE channel_progress SET failures=0 WHERE thread=?").run(reviewWake.thread);
      else if (task.status !== "CANCELLED")
        db.prepare("UPDATE channel_progress SET failures=failures+1 WHERE thread=?").run(reviewWake.thread);
      this.pump(channel, task.agentId, String(reviewWake.thread));
      this.changed(append, channel.id);
      return;
    }
    const wake = db.prepare("SELECT * FROM channel_wakes WHERE active=? AND state='running'").get(task.id);
    if (delivery.depth < 0 || !wake) {
      this.changed(append, channel.id);
      return;
    }
    const success = task.status === "COMPLETED" || !!delivery.publicMessageId;
    if (
      task.status === "COMPLETED" &&
      content?.trim() &&
      !delivery.publicMessageId &&
      !this.discussionLimitReached(channel, delivery.rootMessageId)
    ) {
      // A published plain-text answer has the same audience and discussion
      // budget as a tool post. Private MCP final text never reaches this path.
      this.contribute(
        append,
        channel,
        task.agentId,
        this.database.getChannelMessage(delivery.promptMessageId)!,
        content.trim(),
        undefined,
        this.database.listTaskRuns(task.id).at(-1)?.id,
        [],
        "keep-text",
      );
    }
    const state = success
      ? "done"
      : task.status === "CANCELLED"
        ? "cancelled"
        : db.prepare("SELECT 1 FROM mail_execution WHERE task=? AND verification='unknown'").get(task.id) ? "failed"
        // agy owns pre-prompt retries. A generic replay could duplicate a submitted turn.
        : this.database.listTaskRuns(task.id).at(-1)?.providerId === "antigravity-acp" ? "failed"
        : Number(wake.attempts) < 3
          ? "queued"
          : "failed";
    const resume =
      state === "done" &&
      wake.owed &&
      Number(wake.attempts) < 3 &&
      !this.isRoundStopped(delivery.rootMessageId) &&
      !this.discussionLimitReached(channel, delivery.rootMessageId);
    db.prepare("UPDATE channel_wakes SET state=?, owed=0 WHERE ticket=?").run(resume?"queued":state, wake.ticket);
    if (success)
      db.prepare("UPDATE channel_progress SET shown=max(shown,?), failures=0 WHERE thread=?").run(
        wake.bound,
        wake.thread,
      );
    else if (task.status !== "CANCELLED")
      db.prepare("UPDATE channel_progress SET failures=failures+1 WHERE thread=?").run(wake.thread);
    if (state === "cancelled")
      db.prepare("UPDATE channel_wakes SET state='cancelled' WHERE root=? AND state='queued'").run(wake.root);
    this.pump(channel, task.agentId, String(wake.thread));
    this.changed(append, channel.id);
  }

  private authorize(run: TaskRun) {
    const conversation = this.database.getConversation(run.conversationId);
    if (!conversation || conversation.activeRunId !== run.id)
      throw new ServiceError(409, "This channel run has ended.");
    const delivery = this.getTurn(run, conversation);
    if (!delivery) throw new ServiceError(403, "A channel delivery is required.");
    if (
      this.database.sqlite
        .prepare(
          `SELECT 1 FROM channel_wakes WHERE active=? AND state!='running'
           UNION SELECT 1 FROM channel_review_wakes WHERE active=? AND state!='running'`,
        )
        .get(run.taskId, run.taskId)
    )
      throw new ServiceError(409, "This channel turn has stopped");
    return { delivery, channel: this.activeChannel(delivery.channelId) };
  }

  private requireMembers(input: Pick<ChannelOptions, "leadAgentId" | "memberIds">): string[] {
    const members = [...new Set(input.memberIds)];
    if (!members.length) throw new ServiceError(400, "Choose a member.");
    if (members.some((id) => !this.database.getAgent(id) && !this.peer(id)))
      throw new ServiceError(404, "A channel member was not found.");
    return members;
  }

  private requireTargets(channel: Channel, agentIds: string[]): string[] {
    const ids = [...new Set(agentIds)];
    if (!ids.length || ids.some((id) => !channel.memberIds.includes(id))) {
      throw new ServiceError(400, "Choose assistants that belong to this channel.");
    }
    return ids;
  }

  private roster(channel: Channel) {
    return channel.memberIds.map((id) => ({
      id,
      name: this.database.getAgent(id)?.name ?? String(this.peer(id) ?? id),
    }));
  }

  private route(
    channel: Channel, input: ChannelInput, sender?: string,
    invalidMention: "reject" | "keep-text" = "reject",
  ) {
    const { kind, targets, invalid } = channelAudience(this.roster(channel), input.content, {
      ...input,
      sender,
    });
    // Completed replies cannot be edited by the sender. Preserve the text,
    // but never widen an unresolved mention or an invalid explicit scope.
    if (invalid && invalidMention === "keep-text" && !input.targetAgentIds)
      return { kind: "open" as const, targets: [] };
    if (invalid) throw new ServiceError(400, "Unknown or ambiguous mention. Choose a current member.");
    if (!channel.filterOpen || kind !== "open" || input.attachments?.length || sender)
      return { kind, targets };
    return { kind, targets: filterOpenRecipients(targets, input.content, id => this.database.getAgent(id)?.role) };
  }

  private dispatch(
    channel: Channel,
    message: ChannelMessage,
    rootMessageId: string,
    ids: string[],
    depth: number,
    content = message.content,
  ): string[] {
    const tasks: string[] = [];
    const db = this.database.sqlite;
    for (const { agentId, threadId } of this.database.channelMemberThreads(channel.id)) {
      if (!ids.includes(agentId)) continue;
      if (depth < 0) {
        tasks.push(this.launch(channel, agentId, threadId, message, rootMessageId, depth, content));
        continue;
      }
      db.prepare("UPDATE channel_progress SET woken=max(woken,?) WHERE thread=?").run(message.seq, threadId);
      // Merge overlapping bot updates for this discussion. A new human request retains its own budget.
      if (this.external?.id !== agentId && depth > 0 && !message.artifacts.length)
        db.prepare(
          `UPDATE channel_wakes SET state='merged'
        WHERE thread=? AND root=? AND depth>0 AND state='queued' AND attempts=0 AND owed=0
        AND EXISTS (SELECT 1 FROM channel_messages WHERE id=channel_wakes.prompt AND channel_id=? AND artifacts='[]')`,
        ).run(threadId, rootMessageId, channel.id);
      db.prepare("INSERT OR IGNORE INTO channel_wakes(thread,root,prompt,bound,depth) VALUES(?,?,?,?,?)").run(
        threadId,
        rootMessageId,
        message.id,
        message.seq,
        depth,
      );
      const task = this.pump(channel, agentId, threadId);
      if (task) tasks.push(task);
      else if (!depth && !message.authorAgentId && message.audience?.kind === "direct" && this.appendToMember) {
        this.database.afterCommit(() => this.tryAppend(channel, agentId, threadId));
      }
    }
    return tasks;
  }

  memberReady(run: TaskRun, channelId: string) {
    const room = this.database.getChannel(channelId);
    if (room && !room.archivedAt && this.database.getConversation(run.conversationId)?.activeRunId === run.id)
      this.tryAppend(room, run.agentId, run.conversationId);
  }

  private tryAppend(channel: Channel, agentId: string, thread: string) {
    if (!this.appendToMember || this.stopped || parseWorkspaceItemId(agentId)) return;
    const db = this.database.sqlite;
    const running = db.prepare("SELECT active,ticket FROM channel_wakes WHERE thread=? AND state='running'").get(thread);
    if (!running) return;
    // Never pass an earlier user input, even if it has unsupported attachments.
    const next = db.prepare(`SELECT ticket,prompt FROM channel_wakes
      WHERE thread=? AND depth=0 AND state IN ('queued','steering') ORDER BY ticket LIMIT 1`).get(thread);
    if (!next || Number(next.ticket) <= Number(running.ticket)) return;
    const message = this.database.getChannelMessage(String(next.prompt));
    if (!message || message.channelId !== channel.id || message.authorAgentId || message.artifacts.length ||
        message.audience?.kind !== "direct" || !message.audience.targets.some(t => t.id === agentId)) return;
    const quote = message.replyToMessageId && this.database.getChannelMessage(message.replyToMessageId);
    const text = "New user input addressed to you in this channel. Reconsider pending actions. " +
      "Use update_task with the matching task ID if needed. Do not repeat completed work.\n" +
      encodePromptData({ id: message.id, seq: message.seq, content: message.content,
        quote: quote && quote.channelId === channel.id ? { id: quote.id, content: quote.content } : undefined });
    if (!db.prepare("UPDATE channel_wakes SET state='steering' WHERE ticket=? AND state='queued'").run(next.ticket).changes) return;
    const settle = (state: "queued" | "steered" | "failed") => this.journal.commit(append => {
      if (!db.prepare("UPDATE channel_wakes SET state=? WHERE ticket=? AND state='steering'").run(state, next.ticket).changes) return;
      const room = this.database.getChannel(channel.id);
      if (this.stopped || !room || room.archivedAt || !this.channelMember(room.id, agentId, thread)) return;
      this.changed(append, room.id);
      this.pump(room, agentId, thread);
      if (state === "steered") this.database.afterCommit(() => this.tryAppend(room, agentId, thread));
    });
    let pending: Promise<void> | undefined;
    try {
      pending = this.appendToMember(String(running.active), thread, text);
    } catch (error) {
      return settle(error instanceof SteerUnavailableError ? "queued" : "failed");
    }
    if (!pending) return settle("queued");
    void pending.then(() => settle("steered"), error => settle(error instanceof SteerUnavailableError ? "queued" : "failed"));
  }

  beforeDispatch(run: TaskRun) {
    // This synchronous check and start_task run in the same JS turn. A tool result
    // gives the model a chance to revise a call generated before the handoff.
    const db = this.database.sqlite;
    const newer = db.prepare(`SELECT w.ticket,w.state,m.id,m.content FROM channel_wakes current
      JOIN channel_wakes w ON w.thread=current.thread AND w.ticket>current.ticket
      JOIN channel_messages m ON m.id=w.prompt
      WHERE current.active=? AND current.state='running' AND w.depth=0 AND w.state IN ('queued','steering','steered')
      AND m.author_agent_id IS NULL AND json_extract(m.audience,'$.kind')='direct' ORDER BY w.ticket LIMIT 8`).all(run.taskId);
    if (!newer.length) return;
    if (newer.some(row => row.state !== "steered"))
      throw new ServiceError(409, "No task created. A newer user message is pending. Defer dispatch until it is processed.");
    db.prepare("UPDATE channel_wakes SET state='reviewed' WHERE ticket IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(newer.map(row => row.ticket)));
    throw new ServiceError(409, "No task created. Review these delivered inputs before deciding whether to dispatch: " +
      encodePromptData(newer.map(({ id, content }) => ({ id, content }))));
  }

  private pump(channel: Channel, agentId: string, threadId: string): string | undefined {
    const db = this.database.sqlite;
    if (
      db
        .prepare(
          `SELECT 1 FROM channel_wakes WHERE thread=? AND state IN ('running','remote','steering')
           UNION SELECT 1 FROM channel_review_wakes WHERE thread=? AND state='running'`,
        )
        .get(threadId, threadId)
    )
      return;
    if (this.external?.id === agentId && this.external.sending(threadId)) return;
    // Priority 1: task acceptance wakes are decoupled from free-discussion limits and round stops.
    const reviewWake = db
      .prepare("SELECT * FROM channel_review_wakes WHERE thread=? AND state='queued' ORDER BY ticket LIMIT 1")
      .get(threadId);
    if (reviewWake) {
      if (this.database.unified) {
        const pendingReview = db
          .prepare(
            `SELECT i.handled, b.status, b.revision
             FROM review_inbox i JOIN business_tasks b ON b.id=i.task_id
             WHERE i.task_id=? AND i.revision=?`,
          )
          .get(reviewWake.work_task_id, reviewWake.revision);
        if (
          !pendingReview ||
          Number(pendingReview.handled) !== 0 ||
          pendingReview.status !== "FOR_REVIEW" ||
          Number(pendingReview.revision) !== Number(reviewWake.revision)
        ) {
          db.prepare("UPDATE channel_review_wakes SET state='done' WHERE ticket=?").run(reviewWake.ticket);
          return this.pump(channel, agentId, threadId);
        }
      }
      const member = this.database.getAgent(agentId);
      const promptMessage = this.database.getChannelMessage(String(reviewWake.prompt));
      if (!member || member.status === "paused" || member.providerId === "external-dot-mcp" || !promptMessage) {
        db.prepare("UPDATE channel_review_wakes SET state='failed' WHERE ticket=?").run(reviewWake.ticket);
        return this.pump(channel, agentId, threadId);
      }
      let task: string;
      try {
        task = this.launch(
          channel,
          agentId,
          threadId,
          promptMessage,
          String(reviewWake.root),
          0,
          promptMessage.content,
          {
            reviewNoticeId: String(reviewWake.notice_id),
            reviewTaskId: String(reviewWake.work_task_id),
            reviewRevision: Number(reviewWake.revision),
          },
        );
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        db.prepare("UPDATE channel_review_wakes SET state='failed' WHERE ticket=?").run(reviewWake.ticket);
        return this.pump(channel, agentId, threadId);
      }
      db.prepare("UPDATE channel_review_wakes SET active=?, state='running', attempts=attempts+1 WHERE ticket=?").run(
        task,
        reviewWake.ticket,
      );
      return task;
    }
    const wake = db
      .prepare("SELECT * FROM channel_wakes WHERE thread=? AND state='queued' ORDER BY ticket LIMIT 1")
      .get(threadId);
    if (!wake) return;
    if (this.isRoundStopped(String(wake.root))) {
      db.prepare("UPDATE channel_wakes SET state='cancelled' WHERE ticket=?").run(wake.ticket);
      return this.pump(channel, agentId, threadId);
    }
    const message = this.database.getChannelMessage(String(wake.prompt))!;
    if (this.exhausted(channel, String(wake.root), Number(wake.depth))) {
      db.prepare("UPDATE channel_wakes SET state='exhausted' WHERE ticket=?").run(wake.ticket);
      if (Number(wake.depth) > 0 && this.discussionLimitReached(channel, String(wake.root))) {
        this.recordRoundPause(channel, String(wake.root), "limit_reached");
      }
      return this.pump(channel, agentId, threadId);
    }
    if (parseWorkspaceItemId(agentId)) {
      db.prepare("UPDATE channel_wakes SET state='remote', attempts=attempts+1 WHERE ticket=?").run(wake.ticket);
      this.database.afterCommit(() => void this.forward(channel, agentId, threadId, message, Number(wake.attempts)));
      return;
    }
    if (this.external?.id === agentId) {
      try {
        this.external.enqueue(message);
        db.prepare("UPDATE channel_wakes SET state='sent', attempts=attempts+1 WHERE ticket=?").run(wake.ticket);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        db.prepare("UPDATE channel_wakes SET state='failed', attempts=attempts+1 WHERE ticket=?").run(wake.ticket);
        return this.pump(channel, agentId, threadId);
      }
      return;
    }
    const member = this.database.getAgent(agentId);
    if (!member || member.status === "paused" || member.providerId === "external-dot-mcp") {
      db.prepare("UPDATE channel_wakes SET state='failed' WHERE ticket=?").run(wake.ticket);
      return this.pump(channel, agentId, threadId);
    }
    let task: string;
    try {
      task = this.launch(channel, agentId, threadId, message, String(wake.root), Number(wake.depth), message.content);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      db.prepare("UPDATE channel_wakes SET state='failed' WHERE ticket=?").run(wake.ticket);
      return this.pump(channel, agentId, threadId);
    }
    db.prepare("UPDATE channel_wakes SET active=?, state='running', attempts=attempts+1 WHERE ticket=?").run(
      task,
      wake.ticket,
    );
    return task;
  }

  private exhausted(channel: Channel, root: string, depth: number) {
    if (this.isRoundStopped(root)) return true;
    const limit = this.effectiveDiscussionLimit(channel, root);
    if (limit === null) return false;
    if (depth > 0 && this.discussionCount(root) >= limit) return true;
    const used = Number(this.database.sqlite.prepare("SELECT sum(attempts) n FROM channel_wakes WHERE root=?").get(root)?.n);
    const attemptBudget = Math.max(36, channel.memberIds.length * 3, limit * Math.max(3, channel.memberIds.length));
    return used >= attemptBudget;
  }

  private async forward(channel: Channel, agentId: string, thread: string, message: ChannelMessage, attempt: number) {
    if (attempt && attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    if (this.stopped) return;
    const db = this.database.sqlite;
    const active = () =>
      db.prepare("SELECT 1 FROM channel_wakes WHERE thread=? AND prompt=? AND state='remote'").get(thread, message.id);
    if (!active()) return;
    const shown = Number(db.prepare("SELECT shown FROM channel_progress WHERE thread=?").get(thread)?.shown ?? 0);
    const quote = message.replyToMessageId && this.database.getChannelMessage(message.replyToMessageId);
    const context = {
      quote: quote && quote.channelId === channel.id
        ? { seq: quote.seq, authorAgentId: quote.authorAgentId, content: quote.content } : undefined,
      kind: message.audience!.kind,
      depth: message.audience!.depth,
      members: this.roster(channel),
      recent: this.database
        .listChannelMessages(channel.id, turnLimit - 1, message.seq)
        .filter((m) => m.seq > shown && m.authorAgentId !== agentId)
        .map((m) => ({ seq: m.seq, authorAgentId: m.authorAgentId, content: m.content.slice(0, 16000) })),
    };
    const replies = await this.remote
      ?.deliver(agentId, thread, channel.title, message, context, () => !!active())
      .catch(() => undefined);
    if (this.stopped || !active()) return;
    this.journal.commit((append) => {
      const current = this.requireChannel(channel.id);
      const stopped = this.isRoundStopped(message.audience!.root);
      const state = current.archivedAt || stopped ? "cancelled" : replies ? "done" : attempt < 2 ? "queued" : "failed";
      db.prepare("UPDATE channel_wakes SET state=? WHERE thread=? AND prompt=?").run(state, thread, message.id);
      if (state === "done") {
        db.prepare("UPDATE channel_progress SET shown=max(shown,?), failures=0 WHERE thread=?").run(
          message.seq,
          thread,
        );
        this.remote?.confirm?.(thread,agentId,message.id);
        for (const text of replies!) {
          if (this.discussionLimitReached(current, message.audience!.root)) {
            this.recordRoundPause(current, message.audience!.root, "limit_reached");
            break;
          }
          this.contribute(append, current, agentId, message, text, undefined, undefined, [], "keep-text");
        }
      }
      if (!replies) db.prepare("UPDATE channel_progress SET failures=failures+1 WHERE thread=?").run(thread);
      if (!current.archivedAt) this.pump(current, agentId, thread);
      this.changed(append, current.id);
    });
  }

  private launch(
    channel: Channel,
    agentId: string,
    threadId: string,
    message: ChannelMessage,
    rootMessageId: string,
    depth: number,
    description: string,
    review?: { reviewNoticeId: string; reviewTaskId: string; reviewRevision: number },
  ) {
    const scheduler = this.scheduler();
    const task = scheduler.createTask(
      { agentId, conversationId: threadId, title: channel.title, description, autoStart: true },
      { deferStart: true, origin: "channel" },
    );
    this.database.addChannelDelivery({
      id: task.id,
      channelId: channel.id,
      rootMessageId,
      promptMessageId: message.id,
      depth,
      ...review,
    });
    this.database.afterCommit(() =>
      setImmediate(() => {
        if (!this.stopped) scheduler.drainQueued(threadId);
      }),
    );
    return task.id;
  }

  private addMember(channel: Channel, agentId: string, conversations: RoomConversations): void {
    if (parseWorkspaceItemId(agentId)) {
      this.database.addChannelMember(channel.id, agentId, randomUUID());
      return;
    }
    const thread = conversations.createConversation(agentId, channel.title, {
      kind: "channel",
      spaceId: channel.spaceId,
    });
    this.database.addChannelMember(channel.id, agentId, thread.id);
  }

  private channelMember(channelId: string, agentId: string, threadId: string): boolean {
    return this.database
      .channelMemberThreads(channelId)
      .some((member) => member.agentId === agentId && member.threadId === threadId);
  }

  private publish(
    append: AppendEvent,
    channel: Channel,
    authorAgentId: string | null,
    content: string,
    replyToMessageId: string | null,
    {
      id = randomUUID(),
      runId,
      artifacts = [],
      audience,
      intent = "result",
    }: { intent?: ChannelIntent; audience?: ChannelMessage["audience"]; id?: string; runId?: string; artifacts?: ArtifactRef[] } = {},
  ) {
    const now = new Date().toISOString();
    const message = this.database.appendChannelMessage({
      id,
      audience,
      artifacts,
      channelId: channel.id,
      authorAgentId,
      runId,
      content,
      replyToMessageId,
      createdAt: now,
    });
    if (authorAgentId) {
      this.database.sqlite.prepare("INSERT INTO channel_notifications(message_id,intent) VALUES(?,?)")
        .run(message.id, intent);
    }
    if (this.remote?.record) for (const member of this.database.channelMemberThreads(channel.id)) {
      if (parseWorkspaceItemId(member.agentId)) this.remote.record(member.threadId, member.agentId, message,
        !!message.audience?.targets.some(t => t.id === member.agentId));
    }
    this.database.sqlite.prepare(
      "INSERT INTO channel_copy_log(local,message) SELECT local,? FROM channel_copies WHERE local=?",
    ).run(message.id, channel.id);
    this.database.saveChannel({ ...channel, updatedAt: now });
    this.changed(append, channel.id, message);
    return message;
  }

  private visible(message: ChannelMessage) {
    if (!message.runId) return message;
    const run = this.database.getTaskRun(message.runId);
    return run && this.database.getChannelDelivery(run.taskId)?.channelId === message.channelId
      ? message
      : { ...message, runId: null };
  }

  private changed(append: AppendEvent, channelId: string, message?: ChannelMessage): Channel {
    const channel = this.requireChannel(channelId);
    append({
      id: randomUUID(),
      type: "channel_updated",
      payload: { channel, ...(message && { message: this.visible(message) }) },
      createdAt: new Date().toISOString(),
    });
    return channel;
  }

  private requireChannel(id: string): Channel {
    const channel = this.database.getChannel(id);
    if (!channel) throw new ServiceError(404, "The channel was not found.");
    return channel;
  }

  private activeChannel(id: string): Channel {
    const channel = this.requireChannel(id);
    if (channel.archivedAt) throw new ServiceError(409, "Restore this channel before sending.");
    return channel;
  }
}
