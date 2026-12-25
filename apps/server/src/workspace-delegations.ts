import { peerSample, peerTaskLedger, savePeerUsage } from "./peer-task-ledger.js";
import {workspacePayloadLimit} from "./workspace-wire.js";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import {
  WakeSnapshotSchema, fieldSchema, inputLimits, maxChatAttachmentBytes, ArtifactRefSchema, TaskStatusSchema, WorkspaceApprovalSchema, WorkspaceDelegationSchema, WorkspaceItemIdSchema, parseWorkspaceItemId, resolveBotIdentity, workspaceItemId,
  type AssistantChat, type AssistantChatMessage, type AssistantInteraction, type Conversation, type Task, type TaskRun, type WorkspaceDelegation,
} from "@entra/contracts";
import {
  DispatchChain, inputScope, UserInputs, botDeliveryTimeoutMs, delivery, replyRejected, interactionMessageId, ServiceError,
  type DeliveryStatus, type ExistingReplyStatus, type ReplyReceipt, type AssistantInboxItem, type AssistantMessaging, type ConversationService, type EventJournal,
  type RunArtifacts, type SendAssistantMessage, type TaskEngine,
} from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import { BotReceipts, deliveryEvent } from "./bot-receipts.js";
import type { PeerMail } from "./peer-mail.js";
import { BotPresence } from "./bot-presence.js";
import type { DotBridge } from "./dot-mcp/bridge.js";
import type { WorkspaceHosts } from "./workspace-hosts.js";
import type { WorkspaceCall } from "./workspace-wire.js";

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const message = fieldSchema("agentMessage");
const name = z.string().min(1).max(256);
const id = z.string().uuid();
const attachment = ArtifactRefSchema.pick({ name: true, kind: true, mimeType: true }).extend({
  bytes: z.string().max(Math.ceil(maxChatAttachmentBytes/3)*4).regex(/^[A-Za-z0-9+/]*={0,2}$/u)
    .refine(value => Buffer.byteLength(value,"base64") <= maxChatAttachmentBytes),
});
const noteBody = z.object({id,recipient:WorkspaceItemIdSchema,sender:WorkspaceItemIdSchema,name,message,
  attachments:z.array(attachment).max(4)}).strict();
const dispatchInfo=z.object({
  dispatchId:id,parentEventId:z.string().min(1).max(193),causalChainId:z.string().min(1).max(193),
  urgency:z.enum(["normal","immediate"]),
  originHostId:z.string().max(193).optional(),cycle:z.number().int().positive().optional(),
  wakes:WakeSnapshotSchema.optional(),
}).strict();
const dispatchBody = z.object({
  dispatch:dispatchInfo.optional(),
  bound:z.number().int().positive(), manual:z.boolean().optional(),
  id, targetAgentId: WorkspaceItemIdSchema, sourceAgentId: WorkspaceItemIdSchema, sourceConversationId: WorkspaceItemIdSchema,
  sourceName: name, message, ancestors: z.array(z.string().max(193)).min(1).max(8),
  deliveryDeadline:z.number().int().positive().optional(), cancel: z.boolean(), expectsReply: z.boolean().optional(),
}).strict();
const followUpBody = z.object({ bound:z.number().int().positive(), deliveryDeadline:z.number().int().positive().optional(),id, actionId: id, message: fieldSchema("update") }).strict();
const taskRead = z.object({ id }).strict();
const retryBody = taskRead.extend({ attemptCount: z.number().int().nonnegative() }).strict();
const maxAnswerBytes = 4 * 1024 * 1024;
function answerPreview(content:string, oversized:boolean) {
  const suffix=oversized ? "\n[Answer truncated above 4 MiB. Open the original on the source host.]" : "";
  let end=16000-suffix.length;
  const last=content.charCodeAt(end-1);
  if(last>=0xd800 && last<=0xdbff)end--;
  return content.slice(0,end)+suffix;
}
const answerRef = z.object({hash:z.string().regex(/^[a-f0-9]{64}$/), size:z.number().int().positive().max(maxAnswerBytes)});
const answerChunk = 16384;
const snapshot = z.object({
  usage:z.array(peerSample).max(128).optional(),
  taskId: WorkspaceItemIdSchema, conversationId: WorkspaceItemIdSchema.nullish(),
  resultConversationId: WorkspaceItemIdSchema.nullish(), resultMessageId: WorkspaceItemIdSchema.optional(),
  manualReply:z.boolean().optional(), status: TaskStatusSchema, attemptCount: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(),
  errorMessage: z.string().nullish(), answer: answerRef.optional(), content: z.string().max(16000).optional(), artifacts: z.array(ArtifactRefSchema).max(16),
  approvals: z.array(WorkspaceApprovalSchema).max(32),
});
type Dispatch = z.infer<typeof dispatchBody>;
type Snapshot = z.infer<typeof snapshot>;
type ReplySlot = { replyMessageId?: string; deliveredRunId?: string; explicitReply?: string };
type FollowUp = ReplySlot & Omit<z.infer<typeof followUpBody>, "attachments"|"bound"> & { artifactIds: string[]; outcome?: Snapshot["status"]; delivered?: boolean; finished?: boolean; failure?:"offline"|"timeout"|"rejected" };
type Incoming = Pick<Dispatch, "dispatch" | "id" | "sourceAgentId" | "sourceConversationId" | "sourceName" | "message" | "ancestors"> & {
  review?:string; parentRequestId?: string; manual?:boolean; expectsReply?: boolean; hostId: string; artifactIds: string[]; projectId: string | null; workspacePath: string;
};
type Outgoing = WorkspaceDelegation & {
  dispatch?: Dispatch["dispatch"];
  sourceTaskId?: string;
  agentId: string; sourceName: string; ancestors: string[]; artifactIds: string[]; expectsReply: boolean;
  manual?:boolean;
  respondToReply?: boolean;
  originRunId?: string;
  explicitReply?: string;
  originalReply?: ReplySlot;
  deliveryDeadline?: number;
  followUps: FollowUp[]; retryAttempt?: number; repliedAttempt?: number; replyMessageId?: string; deliveredRunId?: string;
};
type Origin = Pick<Conversation, "id" | "agentId">;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ServiceError(400, "Invalid workspace delegation");
  return result.data;
}

export class WorkspaceDelegations {
  private readonly chain: DispatchChain;
  private readonly inputs: UserInputs;
  dot?: () => DotBridge | undefined;
  readonly presence:BotPresence;
  readonly receipts: BotReceipts;
  private readonly delivering = new Map<string,Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private polling?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly database: EntraDatabase,
    private readonly journal: EventJournal,
    private readonly conversations: ConversationService,
    private readonly tasks: TaskEngine,
    private readonly assistants: AssistantMessaging,
    private readonly artifacts: RunArtifacts,
    private readonly hosts: WorkspaceHosts,
    private readonly mail:PeerMail,
  ) {
    this.chain=new DispatchChain(database.sqlite);
    database.sqlite.exec(`CREATE TABLE IF NOT EXISTS peer_usage(
      request TEXT PRIMARY KEY REFERENCES workspace_outgoing(id) ON DELETE CASCADE,
      source TEXT NOT NULL, host TEXT NOT NULL, samples TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS peer_usage_source ON peer_usage(source)`);
    this.inputs=new UserInputs(database.sqlite);
    this.database.sqlite.exec(`CREATE TABLE IF NOT EXISTS workspace_reply_files(
      task TEXT PRIMARY KEY, ids TEXT NOT NULL, floor INTEGER NOT NULL)`);
    this.receipts = new BotReceipts(database, "internal", async ({ owner, thread }, data) => {
      if(data.delivered || this.get(data.requestId))return true;
      if (database.getConversation(thread)?.agentId !== owner || database.getThread(thread)?.archivedAt) return true;
      if (database.getTask(data.deliveryId)) return true;
      if (this.presence.local(owner) !== "online") return false;
      tasks.createTask(
        {
          agentId: owner,
          conversationId: thread,
          source: "automation",
          autoStart: true,
          title: "Bot delivery",
          description:
            "Delivery result only. Do not resend delivered messages. Retry only if still needed and authorized, with the original requestId.\n" +
            JSON.stringify({ event: deliveryEvent, ...data }),
        },
        { id: data.deliveryId },
      );
      return true;
    });
    this.presence=new BotPresence(database,hosts,tasks,id=>{
      const dot=this.dot?.();
      return !!dot?.available(id);
    });
  }

  start(): void {
    this.timer = setInterval(() => this.wake(), 1_200).unref();
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.receipts.stop();
    await this.presence.stop();
    await this.polling;
    await this.syncing;
    await Promise.allSettled(this.delivering.values());
  }

  async findBots(run: TaskRun, query: string, limit: number) {
    const { hosts } = await this.hosts.overview();
    if (hosts.length < 2) return;
    const terms = query.toLowerCase().split(/\s+/u);
    const ancestors = new Set(this.ancestors(run));
    return hosts.flatMap((host) => host.agents.filter((agent) => agent.status !== "paused" &&
      !ancestors.has(workspaceItemId(host.id, agent.id)) &&
      terms.every((term) => `${agent.name} ${agent.role} ${host.name} ${host.platform}`.toLowerCase().includes(term)))
      .map((agent) => {
        const identity = resolveBotIdentity({
          id: agent.id,
          name: agent.name,
          providerId: agent.providerId,
          hostId: host.id,
          hostName: host.name,
          cloudIdentity: agent.cloudIdentity,
        });
        return {
          id: host.id === this.hosts.id ? agent.id : workspaceItemId(host.id, agent.id),
          name: agent.name, role: agent.role,
          host: identity.kind === "cloud_verified" ? "Cloud" : host.name, platform: host.platform, online: host.online,
        };
      })).slice(0, limit);
  }

  // Probe only for messages above the previous protocol limit. A failed probe
  // must not reserve an idempotency key or append to either host's outbox.
  private async requireCapacity(hostId:string, id:string, text:string) {
    if (text.length <= 4000) return;
    const response = await this.hosts.call(hostId,"bot_presence",{id,limits:true}).catch(()=>null);
    if (!z.object({messageUnits:z.number().int().min(text.length)}).safeParse(response).success)
      throw new ServiceError(409,"Upgrade or reconnect the paired host before sending more than 4000 UTF-16 units. Nothing was sent.");
  }

  private hasVisibleReceivedMessage(conversationId: string, floor: number, requestId: string, peerAgentId: string): boolean {
    return !!this.database.sqlite.prepare(`SELECT 1 FROM messages
      WHERE conversation_id=? AND seq>? AND json_extract(assistant_interaction,'$.requestId')=?
      AND json_extract(assistant_interaction,'$.kind')='received'
      AND json_extract(assistant_interaction,'$.peerAgentId')=?`)
      .get(conversationId, floor, requestId, peerAgentId);
  }

  private replyConflictReceipt(run: Pick<TaskRun, "agentId" | "conversationId">, taskId: string, incoming: Incoming): ReplyReceipt {
    const sql = this.database.sqlite;
    const requestId = incoming.id;
    const botId = workspaceItemId(incoming.hostId, incoming.sourceAgentId);
    const scope = { owner: run.agentId, thread: run.conversationId };
    const log = sql.prepare("SELECT status, deadline FROM workspace_reply_log WHERE task=? AND origin=task").get(taskId) as
      | { status: string; deadline: number }
      | undefined;
    const receiptRow = this.receipts.exposeExisting(scope, requestId, botId, -1);
    const workspace = this.hosts.connectorDirectory()?.workspace;
    const outbox = typeof workspace === "string"
      ? (sql.prepare("SELECT state FROM mail_outbox WHERE workspace=? AND peer=? AND action='bot_reply' AND id=?")
          .get(workspace, incoming.hostId, requestId) as { state: string } | undefined)
      : undefined;
    const confirmed = !!sql.prepare(`SELECT 1 FROM mail_execution x JOIN mail_entry e ON e.stream=x.stream AND e.id=x.request
      WHERE x.task=? AND x.request=? AND e.result='confirmed'`).get(taskId, requestId);
    let existingStatus: ExistingReplyStatus = "unknown";
    if (log?.status === "delivered" || outbox?.state === "delivered") {
      existingStatus = "delivered";
    } else if (log?.status === "pending") {
      existingStatus = Number(log.deadline) > Date.now() ? "pending" : "unknown";
    } else if (
      log?.status === "offline" ||
      log?.status === "unknown" ||
      log?.status === "rejected" ||
      log?.status === "cancelled"
    ) {
      existingStatus = log.status;
    } else if (receiptRow) {
      existingStatus =
        receiptRow.status === "timeout"
          ? "unknown"
          : receiptRow.status === "duplicate"
            ? "delivered"
            : receiptRow.status;
    }
    const checkHint = receiptRow ? ` You can inspect the existing reply receipt with get_delivery({ deliveryId: "${receiptRow.deliveryId}" }).` : "";
    const nextStep =
      existingStatus === "delivered"
        ? `Do not treat this new message as delivered and do not retry with replyTo.${checkHint} If additional authorized information must be sent, send a new message without replyTo.`
        : existingStatus === "pending"
          ? `Do not treat this new message as delivered and do not resend while pending.${checkHint}`
          : existingStatus === "offline" || existingStatus === "unknown"
            ? `Do not treat this new message as delivered and do not retry different content with replyTo.${checkHint} Retry the original reply content only if still needed, or send a new message without replyTo if authorized.`
            : `Do not treat this new message as delivered and do not retry with replyTo.${checkHint}`;
    const message = `Not sent. This request already has a different reply (existing status: ${existingStatus}). The new content was not delivered.`;
    return replyRejected("reply_content_conflict", message, {
      requestId,
      botId,
      existingStatus,
      ...(receiptRow && { existingDeliveryId: receiptRow.deliveryId }),
      ...(confirmed && { existingReceipt: "confirmed" as const }),
      nextStep,
    });
  }

  private replyStatusMessage(status: DeliveryStatus, botId: string, requestId: string): ReplyReceipt {
    const base = { ...delivery(status), botId, requestId };
    switch (status) {
      case "duplicate":
        return {
          ...base,
          reason: "duplicate_reply",
          message: "This exact reply was already delivered for this request. No duplicate message was sent.",
        };
      case "offline":
        return {
          ...base,
          reason: "peer_offline",
          message: "Not delivered because the requester Bot is offline. Watch presence or retry the same reply when online.",
        };
      case "timeout":
        return {
          ...base,
          reason: "delivery_timeout",
          message: "Delivery confirmation timed out. Do not assume failure; check get_delivery before retrying the same reply.",
        };
      case "cancelled":
        return {
          ...base,
          reason: "request_cancelled",
          message: "Not sent. The original request was cancelled. Do not resend.",
        };
      case "rejected":
        return {
          ...base,
          reason: "peer_rejected",
          message: "Not sent. The remote host rejected this reply. Do not resend blindly.",
        };
      default:
        return base;
    }
  }

  getDelivery(run: Pick<TaskRun, "agentId" | "conversationId">, deliveryId: string, floor = 0) {
    const scope = { owner: run.agentId, thread: run.conversationId };
    const entry = this.receipts.get(scope, deliveryId);
    const remote = parseWorkspaceItemId(entry.botId);
    if (remote) {
      const row = this.database.sqlite
        .prepare(`SELECT i.task_id FROM workspace_incoming i JOIN tasks t ON t.id=i.task_id
          WHERE i.host_id=? AND i.id=? AND t.agent_id=? AND t.conversation_id=?
          AND json_extract(i.request,'$.sourceAgentId')=?`)
        .get(remote.hostId, entry.requestId, run.agentId, run.conversationId, remote.id) as { task_id: string } | undefined;
      if (row) {
        const inspected = this.inspectIncoming({ agentId: run.agentId, taskId: row.task_id });
        if (
          !inspected ||
          inspected.authError ||
          this.database.getThread(run.conversationId)?.archivedAt ||
          (floor > 0 && !this.hasVisibleReceivedMessage(run.conversationId, floor, entry.requestId, entry.botId))
        ) {
          throw new ServiceError(404, "Unknown delivery");
        }
        if (entry.status === "pending") {
          const log = this.database.sqlite
            .prepare("SELECT status FROM workspace_reply_log WHERE task=? AND origin=task")
            .get(row.task_id) as { status: string } | undefined;
          if (log && log.status !== "pending") {
            const settled: DeliveryStatus =
              log.status === "delivered"
                ? "delivered"
                : log.status === "offline" || log.status === "rejected" || log.status === "cancelled"
                  ? log.status
                  : "timeout";
            this.receipts.finish(deliveryId, settled);
            return this.receipts.get(scope, deliveryId);
          }
        }
      }
    }
    return entry;
  }

  async reply(
    run: TaskRun,
    requestId: string,
    text: string,
    target?: string,
    ids: string[] = [],
    floor = 0,
    authorize: () => boolean = () => true,
  ): Promise<ReplyReceipt> {
    const sql = this.database.sqlite;
    const conversation = this.database.getConversation(run.conversationId);
    if (
      !authorize() ||
      conversation?.activeRunId !== run.id ||
      (conversation.agentId !== undefined && conversation.agentId !== run.agentId)
    ) {
      return replyRejected(
        "run_inactive",
        "Not sent. This run is no longer active in this conversation. Do not resend from an inactive context.",
      );
    }
    // A workspace can return work to its owner, but it cannot borrow the
    // owner's cross-host request. Verify the actual dispatch chain first.
    if (this.database.getThread(run.conversationId)?.kind === "side") {
      const row = sql.prepare(`SELECT i.task_id FROM task_plans p JOIN task_runs r ON r.id=p.origin_run_id
        JOIN workspace_incoming i ON i.task_id=r.task_id
        WHERE p.task_id=? AND i.id=? AND r.agent_id=? AND json_extract(i.request,'$.manual')=1`)
        .get(run.taskId, requestId, run.agentId);
      if (row) {
        const task = String(row.task_id);
        const original = this.inspectIncoming({ ...run, taskId: task });
        if (!original) {
          return replyRejected(
            "reply_not_authorized",
            "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
          );
        }
        const expectedBotId = workspaceItemId(original.incoming.hostId, original.incoming.sourceAgentId);
        const targetMatches = !target || target === expectedBotId;
        if (original.authError) {
          return targetMatches
            ? replyRejected(
                "reply_permission_revoked",
                "Not sent. Reply permission for this request is no longer valid because pairing, workspace, or thread access changed. Online presence does not grant reply permission. Do not resend.",
              )
            : replyRejected(
                "reply_not_authorized",
                "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
              );
        }
        if (!targetMatches) {
          return replyRejected(
            "reply_not_authorized",
            "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
          );
        }
        if (!original.incoming.expectsReply) {
          return replyRejected(
            "reply_not_expected",
            "Not sent. The original request did not request a reply. Do not resend.",
            { requestId, botId: expectedBotId },
          );
        }
        sql.prepare("INSERT OR IGNORE INTO workspace_reply_log VALUES (?,?,?,?,?,0)")
          .run(task, run.taskId, text, "original_chat", new Date().toISOString());
        return {
          ...delivery("rejected"),
          reason: "reply_from_original_chat",
          message: "Not sent. Return the result to the main chat that received this request. Only it can reply.",
        };
      }
    }
    const address = target ? parseWorkspaceItemId(target) : undefined;
    if (address) {
      const source = sql.prepare(`SELECT i.task_id,t.status FROM workspace_incoming i JOIN tasks t ON t.id=i.task_id
        WHERE i.host_id=? AND i.id=? AND t.agent_id=? AND t.conversation_id=?
        AND json_extract(i.request,'$.sourceAgentId')=? AND coalesce(json_extract(i.request,'$.manual'),0)=0
        AND coalesce(json_extract(i.request,'$.expectsReply'),1)=1`)
        .get(address.hostId, requestId, run.agentId, run.conversationId, address.id);
      if (source && source.task_id !== run.taskId && terminal.has(String(source.status))) {
        const autoInspected = this.inspectIncoming({ ...run, taskId: String(source.task_id) });
        if (!autoInspected || autoInspected.authError || this.database.getThread(run.conversationId)?.archivedAt) {
          return replyRejected(
            "reply_permission_revoked",
            "Not sent. Reply permission for this request is no longer valid because pairing, workspace, or thread access changed. Online presence does not grant reply permission. Do not resend.",
          );
        }
        const expectedBotId = workspaceItemId(autoInspected.incoming.hostId, autoInspected.incoming.sourceAgentId);
        if (floor > 0 && !this.hasVisibleReceivedMessage(run.conversationId, floor, requestId, expectedBotId)) {
          return replyRejected(
            "reply_not_authorized",
            "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
          );
        }
        const confirmed = sql.prepare(`SELECT 1 FROM mail_execution x JOIN mail_entry e ON e.stream=x.stream AND e.id=x.request
          WHERE x.task=? AND x.request=? AND e.result='confirmed'`).get(source.task_id, requestId);
        const receipt = confirmed ? "confirmed" : "unknown";
        sql.prepare("INSERT OR IGNORE INTO workspace_reply_log VALUES (?,?,?,'rejected',?,0)")
          .run(source.task_id, run.taskId, "automatic_return:" + receipt, new Date().toISOString());
        return {
          ...delivery("rejected"),
          reason: "automatic_return",
          receipt,
          message: "Automatic return owns this request. Check the original receipt before any further action. Do not resend.",
        };
      }
    }
    const previous = sql
      .prepare(
        `SELECT t.id FROM bot_reply_attempts r JOIN tasks t ON t.id=r.task
         LEFT JOIN workspace_incoming i ON i.task_id=t.id
         WHERE r.request=? AND t.conversation_id=? AND t.agent_id=?
         ORDER BY CASE WHEN i.host_id=? THEN 0 ELSE 1 END, t.rowid DESC LIMIT 1`,
      )
      .get(requestId, run.conversationId, run.agentId, address?.hostId ?? null);
    const manual = sql
      .prepare(
        `SELECT t.id FROM workspace_incoming i JOIN tasks t ON t.id=i.task_id
         WHERE i.id=? AND t.conversation_id=? AND t.agent_id=? AND json_extract(i.request,'$.manual')=1
         ORDER BY CASE WHEN i.host_id=? THEN 0 ELSE 1 END, t.rowid DESC LIMIT 1`,
      )
      .get(requestId, run.conversationId, run.agentId, address?.hostId ?? null);
    const taskId = previous ? String(previous.id) : manual ? String(manual.id) : run.taskId;
    const inspected = this.inspectIncoming({ ...run, taskId });
    if (!inspected) {
      const source = this.database.getAssistantMessage(requestId);
      if (!source || source.recipientAgentId !== run.agentId || source.route !== "message") {
        return replyRejected(
          "reply_not_authorized",
          "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
        );
      }
      const sourceTask = source.taskId ? this.database.getTask(source.taskId) : undefined;
      const sourceSender = this.database.getTaskRun(source.senderRunId);
      if (!sourceTask || sourceTask.conversationId !== run.conversationId || !sourceSender) {
        return replyRejected(
          "reply_not_authorized",
          "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
        );
      }
      const localTargetMatches = !target || target === sourceSender.agentId;
      if (floor > 0 && !this.hasVisibleReceivedMessage(run.conversationId, floor, requestId, sourceSender.agentId)) {
        return replyRejected(
          "reply_not_authorized",
          "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
        );
      }
      const localAgent = this.database.getAgent(run.agentId);
      if (
        !localAgent ||
        localAgent.status === "paused" ||
        localAgent.workspacePath !== source.recipientWorkspacePath ||
        (localAgent.projectId ?? null) !== source.recipientProjectId ||
        this.database.getThread(run.conversationId)?.archivedAt
      ) {
        return localTargetMatches
          ? replyRejected(
              "reply_permission_revoked",
              "Not sent. Reply permission for this request is no longer valid because workspace, project, or thread access changed. Online presence does not grant reply permission. Do not resend.",
            )
          : replyRejected(
              "reply_not_authorized",
              "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
            );
      }
      if (!localTargetMatches) {
        return replyRejected(
          "reply_target_mismatch",
          "Not sent. The target Bot does not match the original requester for this request. Verify the requester Bot ID; do not resend blindly.",
        );
      }
      let artifacts;
      try {
        artifacts = this.selectArtifacts(run.conversationId, ids, floor);
      } catch (error) {
        if (error instanceof ServiceError) {
          return replyRejected(
            "attachment_unavailable",
            "Not sent. One or more attachments are unavailable in this conversation. Verify attachment access before retrying.",
            { requestId, botId: sourceSender.agentId },
          );
        }
        throw error;
      }
      return this.assistants.replyMessage(run, requestId, text, artifacts, { target, floor });
    }
    const { incoming } = inspected;
    const expectedBotId = workspaceItemId(incoming.hostId, incoming.sourceAgentId);
    if (incoming.id !== requestId) {
      return replyRejected(
        "reply_not_authorized",
        "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
      );
    }
    if (floor > 0 && !this.hasVisibleReceivedMessage(run.conversationId, floor, requestId, expectedBotId)) {
      return replyRejected(
        "reply_not_authorized",
        "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
      );
    }
    const targetMatches = !target || target === expectedBotId;
    if (inspected.authError || this.database.getThread(run.conversationId)?.archivedAt) {
      return targetMatches
        ? replyRejected(
            "reply_permission_revoked",
            "Not sent. Reply permission for this request is no longer valid because pairing, workspace, or thread access changed. Online presence does not grant reply permission. Do not resend.",
          )
        : replyRejected(
            "reply_not_authorized",
            "Not sent. This conversation is not authorized to reply to this request. Do not resend.",
          );
    }
    if (!targetMatches) {
      return replyRejected(
        "reply_target_mismatch",
        "Not sent. The target Bot does not match the original requester for this request. Verify the requester Bot ID; do not resend blindly.",
      );
    }
    if (incoming.expectsReply === false) {
      return replyRejected(
        "reply_not_expected",
        "Not sent. The original request did not request a reply. Do not resend.",
        { requestId, botId: expectedBotId },
      );
    }
    let files: string[];
    try {
      files = this.selectArtifacts(run.conversationId, ids, floor).map(file => file.id).sort();
    } catch (error) {
      if (error instanceof ServiceError) {
        return replyRejected(
          "attachment_unavailable",
          "Not sent. One or more attachments are unavailable in this conversation. Verify attachment access before retrying.",
          { requestId, botId: expectedBotId },
        );
      }
      throw error;
    }
    const priorClaim = sql.prepare("SELECT request, fingerprint FROM bot_reply_attempts WHERE task=?").get(taskId);
    if (priorClaim) {
      const matches = this.assistants.claimReply(taskId, requestId, text, undefined, files);
      if (!matches) return this.replyConflictReceipt(run, taskId, incoming);
      const prior = sql.prepare("SELECT status, deadline FROM workspace_reply_log WHERE task=? AND origin=task").get(taskId) as
        | { status: string; deadline: number }
        | undefined;
      const scope = { owner: run.agentId, thread: run.conversationId };
      if (prior?.status === "delivered") {
        const existing = this.receipts.latest(scope, requestId, expectedBotId);
        return {
          ...this.replyStatusMessage("duplicate", expectedBotId, requestId),
          ...(existing && { deliveryId: existing.deliveryId }),
        };
      }
      if (prior?.status === "pending" && Number(prior.deadline) > Date.now()) {
        const pending = this.receipts.exposePending(scope, requestId, expectedBotId, Number(prior.deadline), 0);
        return { ...pending, botId: expectedBotId };
      }
      if (prior?.status === "cancelled") {
        return this.replyStatusMessage("cancelled", expectedBotId, requestId);
      }
      if (prior?.status === "rejected") {
        return this.replyStatusMessage("rejected", expectedBotId, requestId);
      }
    }
    if (this.database.getTask(taskId)?.status === "CANCELLED") {
      return this.replyStatusMessage("cancelled", expectedBotId, requestId);
    }
    try {
      await this.requireCapacity(incoming.hostId, incoming.sourceAgentId, text);
    } catch (error) {
      if (error instanceof ServiceError) {
        return replyRejected("payload_unsupported", error.message, { requestId, botId: expectedBotId });
      }
      throw error;
    }
    const latestConversation = this.database.getConversation(run.conversationId);
    if (!authorize() || latestConversation?.activeRunId !== run.id) {
      return {
        ...delivery("cancelled"),
        reason: "run_inactive",
        message: "Not sent. This run ended before the reply could be sent. Do not resend from an inactive context.",
      };
    }
    const rechecked = this.inspectIncoming({ agentId: run.agentId, taskId });
    if (!rechecked || rechecked.authError || this.database.getThread(run.conversationId)?.archivedAt) {
      return replyRejected(
        "reply_permission_revoked",
        "Not sent. Reply permission for this request is no longer valid because pairing, workspace, or thread access changed. Online presence does not grant reply permission. Do not resend.",
      );
    }
    if (this.database.getTask(taskId)?.status === "CANCELLED") {
      return this.replyStatusMessage("cancelled", expectedBotId, requestId);
    }
    if (files.length) {
      try {
        this.exportArtifacts(files);
      } catch (error) {
        if (error instanceof ServiceError) {
          return replyRejected("payload_unsupported", error.message, { requestId, botId: expectedBotId });
        }
        throw error;
      }
    }
    const claimed = this.database.transaction(() => {
      if (!this.assistants.claimReply(taskId, requestId, text, run.id, files)) return false;
      if (files.length) {
        this.database.sqlite.prepare("INSERT OR IGNORE INTO workspace_reply_files VALUES(?,?,?)")
          .run(taskId, JSON.stringify(files), floor);
      }
      return true;
    });
    if (!claimed) return this.replyConflictReceipt(run, taskId, incoming);
    return this.sendClaimedReply(run, taskId, incoming, text, files);
  }

  retryReply(conversationId: string, requestId: string) {
    const conversation = this.database.getConversation(conversationId);
    const row = this.database.sqlite.prepare(`SELECT l.task, l.body FROM workspace_reply_log l
      JOIN workspace_incoming i ON i.task_id=l.task JOIN tasks t ON t.id=l.task
      WHERE i.id=? AND t.conversation_id=? AND l.origin=l.task AND l.status='offline' AND t.status!='CANCELLED'`)
      .all(requestId, conversationId);
    if (!conversation || this.database.getThread(conversationId)?.archivedAt || row.length !== 1)
      throw new ServiceError(409, "Reply unavailable for retry");
    const { agentId } = conversation;
    const taskId = String(row[0].task);
    const text = String(row[0].body);
    const inspected = this.inspectIncoming({ agentId, taskId });
    if (!inspected) throw new ServiceError(409, "Reply unavailable for retry");
    if (inspected.authError === "pairing_revoked") throw new ServiceError(403, "Pairing revoked");
    if (inspected.authError === "workspace_changed" || inspected.authError === "agent_paused") {
      throw new ServiceError(409, "Reply unavailable for retry");
    }
    const { incoming } = inspected;
    const stored = this.database.sqlite.prepare("SELECT ids,floor FROM workspace_reply_files WHERE task=?").get(taskId);
    const current = this.database.unified ? this.database.sqlite.prepare("SELECT history_after_seq FROM cognition_prompt_baselines WHERE conversation_id=?").get(conversationId) : undefined;
    const files = stored
      ? this.selectArtifacts(conversationId, JSON.parse(String(stored.ids)), Math.max(Number(stored.floor), Number(current?.history_after_seq ?? 0))).map(file => file.id).sort()
      : [];
    if (!incoming.expectsReply || incoming.id !== requestId || !this.assistants.claimReply(taskId, requestId, text, undefined, files))
      throw new ServiceError(409, "Reply unavailable for retry");
    return this.sendClaimedReply({ agentId, conversationId }, taskId, incoming, text, files);
  }

  private sendClaimedReply(run: Pick<TaskRun, "agentId" | "conversationId">, taskId: string, incoming: Incoming, text: string, files: string[] = []): Promise<ReplyReceipt> | ReplyReceipt {
    const sql = this.database.sqlite;
    const requestId = incoming.id;
    const botId = workspaceItemId(incoming.hostId, incoming.sourceAgentId);
    const scope = { owner: run.agentId, thread: run.conversationId };
    const deliveryDeadline = Date.now() + botDeliveryTimeoutMs;
    const prior = sql.prepare("SELECT status, deadline FROM workspace_reply_log WHERE task=? AND origin=task").get(taskId) as
      | { status: string; deadline: number }
      | undefined;
    if (prior?.status === "delivered") {
      const existing = this.receipts.latest(scope, requestId, botId);
      return {
        ...this.replyStatusMessage("duplicate", botId, requestId),
        ...(existing && { deliveryId: existing.deliveryId }),
      };
    }
    if (prior?.status === "pending" && Number(prior.deadline) > Date.now()) {
      const pending = this.receipts.exposePending(scope, requestId, botId, Number(prior.deadline), 0);
      return { ...pending, botId };
    }
    if (prior?.status === "cancelled") {
      return this.replyStatusMessage("cancelled", botId, requestId);
    }
    if (prior?.status === "rejected") {
      return this.replyStatusMessage("rejected", botId, requestId);
    }
    const reserved = this.receipts.open(scope, requestId, botId, deliveryDeadline, randomUUID(), true);
    let exposed = false;
    sql.prepare(`INSERT INTO workspace_reply_log VALUES (?,?,?,?,?,?)
      ON CONFLICT(task,origin) DO UPDATE SET status=excluded.status, deadline=excluded.deadline`)
      .run(taskId, taskId, text, "pending", new Date().toISOString(), deliveryDeadline);
    const finish = (status: DeliveryStatus): ReplyReceipt => {
      const result = this.replyStatusMessage(status, botId, requestId);
      if (sql.isOpen) {
        sql.prepare(`UPDATE workspace_reply_log SET status=? WHERE task=? AND origin=task AND deadline=?`)
          .run(result.delivered ? "delivered" : status === "timeout" ? "unknown" : status, taskId, deliveryDeadline);
        const row = sql.prepare("SELECT notify FROM bot_receipts WHERE kind='internal' AND id=?").get(reserved.deliveryId) as
          | { notify: number }
          | undefined;
        const wasExposed = exposed || (row !== undefined && row.notify !== -2);
        if (result.delivered) {
          sql.prepare(`UPDATE bot_receipts SET status='delivered', notify=CASE WHEN notify=-2 THEN -1 ELSE notify END
            WHERE kind='internal' AND id=?`).run(reserved.deliveryId);
          return { ...result, deliveryId: reserved.deliveryId };
        }
        if (wasExposed) {
          this.receipts.finish(reserved.deliveryId, status);
          return result;
        }
        this.receipts.confirmReservation(reserved.deliveryId, false);
        return result;
      }
      return result;
    };
    const work = (async (): Promise<ReplyReceipt> => {
      try {
        const status = await this.mail.queue(incoming.hostId, "bot_reply", requestId, {
          id: requestId,
          text,
          ...(files.length ? { attachments: this.exportArtifacts(files) } : {}),
        });
        const parsed = z.enum(["delivered", "duplicate", "pending", "cancelled", "offline", "rejected"]).parse(status);
        if (parsed === "pending") {
          exposed = true;
          if (sql.isOpen) this.receipts.confirmReservation(reserved.deliveryId, true);
          return { ...this.receipts.get(scope, reserved.deliveryId), botId };
        }
        return finish(parsed);
      } catch (error) {
        // A dropped connection can also mean the acknowledgement was lost.
        return finish(
          error instanceof ServiceError && error.statusCode === 503 && error.message === "The target host is offline"
            ? "offline"
            : "timeout",
        );
      }
    })();
    return this.receipts.waitReserved(reserved, work, () => { exposed = true; });
  }

  private acknowledgeOutcome(entry: Outgoing, id: string, status: Snapshot["status"], hasReply: boolean) {
    // Successful execution alone cannot confirm a requested response.
    const confirmed = terminal.has(status) && (status !== "COMPLETED" || !entry.expectsReply || hasReply);
    this.mail.mark(entry.targetHostId, id, "out", status, confirmed ? "confirmed" : "pending");
    if (confirmed) this.mail.commitAck(entry.targetHostId, "result_ack", id, { id });
  }

  private recordReply(entry: Outgoing, replyMessageId: string, item?: FollowUp, explicitReply?: string) {
    // Keep the latest page for task_result, but consume each response independently.
    if (item) {
      entry.originalReply ??= { replyMessageId: entry.replyMessageId, deliveredRunId: entry.deliveredRunId, explicitReply: entry.explicitReply };
      Object.assign(item, { replyMessageId, deliveredRunId: undefined, explicitReply });
    } else {
      entry.explicitReply = explicitReply;
      if (entry.originalReply) entry.originalReply = { replyMessageId, explicitReply };
    }
    entry.replyMessageId = replyMessageId;
    entry.deliveredRunId = undefined;
    entry.updatedAt = new Date().toISOString();
  }

  private acceptReply(host: string, input: unknown) {
    const {
      id: requestId,
      text,
      deliveryDeadline, attachments = [],
    } = parse(z.object({ id, text: message, attachments:z.array(attachment).max(4).default([]), deliveryDeadline: z.number().int().positive().optional() }).strict(), input);
    if (deliveryDeadline && Date.now() >= deliveryDeadline) throw new ServiceError(504, "timeout");
    return this.journal.commit(append => {
      // A follow-up has its own wire ID. Never substitute the parent's reply
      // or choose between ambiguous origins, even for the same host.
      const matches = this.database.sqlite.prepare(`
        SELECT o.state FROM workspace_outgoing o
        WHERE json_extract(o.state,'$.targetHostId')=? AND (o.id=? OR EXISTS (
          SELECT 1 FROM json_each(o.state,'$.followUps') f WHERE json_extract(f.value,'$.actionId')=?
        )) LIMIT 2`).all(host, requestId, requestId);
      if (matches.length !== 1) return "rejected";
      const entry = JSON.parse(String(matches[0].state)) as Outgoing;
      const item = entry.followUps.find(f => f.actionId === requestId);
      if (!entry.expectsReply || item?.failure || (item && entry.id === requestId)) return "rejected";
      const slot = item ?? entry.originalReply ?? entry;
      if (entry.cancellationPending || entry.status === "CANCELLED") return "cancelled";
      const fingerprint = createHash("sha256").update(attachments.length ? JSON.stringify([text,attachments]) : text).digest("hex");
      if (slot.replyMessageId) return slot.explicitReply === fingerprint ? "duplicate" : "rejected";
      const origin = this.database.getConversation(entry.conversationId);
      if (
        !origin ||
        origin.agentId !== entry.agentId ||
        (!item && entry.status === "FAILED") ||
        this.database.getThread(origin.id)?.archivedAt
      )
        return "rejected";
      if (this.presence.local(entry.agentId) !== "online") return "offline";
      const reply = this.assistants.publishMessage(
        append,
        origin,
        { ...this.interaction(entry, "reply"), requestId },
        text,
        new Date().toISOString(),
        { artifacts:this.importArtifacts(attachments).map(file=>this.artifacts.read(file).artifact) },
      );
      this.recordReply(entry, reply.id, item, fingerprint);
      const status = item ? item.outcome : entry.status;
      if (status === "COMPLETED") this.acknowledgeOutcome(entry, requestId, status, true);
      this.save(entry);
      if (entry.respondToReply) this.tasks.respondToAssistantReply(reply,entry.manual ? entry.originRunId : undefined);
      return "delivered";
    });
  }

  async sendMessage(
    run: TaskRun,
    input: SendAssistantMessage,
    floor: number,
    authorize: () => boolean,
    local: () => { requestId: string; duplicate?: boolean },
  ) {
    const target = input.targetAgentId;
    const status = await this.presence.status(target);
    if (!authorize()) return delivery("cancelled");
    const remote = parseWorkspaceItemId(target);
    if (remote && input.manual && input.message.length>4000) {
      if (status !== "online") return {...delivery(status==="offline"?"offline":"rejected"),accepted:false,botId:target,requestId:input.requestId};
      await this.requireCapacity(remote.hostId,remote.id,input.message);
      if (!authorize()) return delivery("cancelled");
    }
    const offline = remote && status==="offline" && this.hosts.connectorDirectory().peers.some(p=>p.id===remote.hostId&&!p.online);
    if (status !== "online" && !offline)
      return {
        ...delivery(status === "offline" ? "offline" : "rejected"),
        botId: target,
        requestId: input.requestId,
        accepted: false,
      };
    try {
      if (!parseWorkspaceItemId(target)) {
        const receipt = local();
        const existing = receipt.duplicate && this.database.getAssistantMessage(receipt.requestId);
        if (existing && existing.taskId && this.database.getTask(existing.taskId)?.status === "CANCELLED")
          return { ...receipt, ...delivery("cancelled"), accepted: false, botId: target };
        const deadline = Date.now() + botDeliveryTimeoutMs;
        const dot = this.dot?.();
        const ack =
          input.priority && this.database.getAgent(target)?.providerId === "external-dot-mcp"
            ? await this.receipts.wait(
                { owner: run.agentId, thread: run.conversationId },
                receipt.requestId,
                target,
                deadline,
                dot?.deliveryStatus(receipt.requestId) ?? Promise.resolve(delivery("offline")),
              )
            : delivery("delivered");
        const outcome = ack.delivered && receipt.duplicate ? delivery("duplicate") : ack;
        return { ...receipt, ...outcome, accepted: outcome.delivered, botId: target };
      }
      if(input.manual && !input.priority) {
        const sender=this.database.getAgent(run.agentId)!;
        const address=parseWorkspaceItemId(target)!;
        const requestId=stableFollowUpId(run.id,{...input,taskId:target});
        const assets=this.selectArtifacts(run.conversationId,input.artifactIds??[],floor);
        const status = await this.mail.queue(address.hostId,"bot_note",requestId,{id:requestId,recipient:address.id,sender:sender.id,name:sender.name,
          message:input.message,attachments:this.exportArtifacts(assets.map(a=>a.id))});
        const result=status==="pending" ? this.receipts.pending({owner:run.agentId,thread:run.conversationId},requestId,target,Date.now()+botDeliveryTimeoutMs) : delivery(z.enum(["delivered","duplicate","rejected","cancelled"]).parse(status));
        return {...result,accepted:status!=="rejected" && status!=="cancelled",requestId};
      }
      const sent = await this.send(run, input, floor, authorize);
      const current = this.requireOutgoing(sent.requestId);
      const actionId = input.taskId ? stableFollowUpId(run.id, input) : undefined;
      const requestId = actionId ?? sent.requestId;
      const deadline =
        (actionId ? current.followUps.find((f) => f.actionId === actionId)?.deliveryDeadline : current.deliveryDeadline) ??
        Date.now() + botDeliveryTimeoutMs;
      if (offline) return { ...sent, ...this.receipts.pending({owner:run.agentId,thread:run.conversationId},requestId,target,deadline), accepted:true };
      const result = await this.receipts.wait(
        { owner: run.agentId, thread: run.conversationId },
        requestId,
        target,
        deadline,
        (async () => {
          const confirmed = (entry: Outgoing) =>
            actionId ? entry.followUps.some((item) => item.actionId === actionId && item.delivered) : !!entry.targetTaskId;
          if (!confirmed(current) && (!terminal.has(current.status) || actionId)) {
            await this.deliver(current);
            const latest = this.requireOutgoing(sent.requestId);
            if (actionId && latest.followUps.some((f) => f.actionId === actionId && !f.finished && !f.delivered))
              await this.deliver(latest);
          }
          let saved = this.requireOutgoing(sent.requestId);
          while(!this.stopped && !confirmed(saved) && Date.now()<deadline &&
              (actionId?saved.followUps.some(f=>f.actionId===actionId&&!f.finished):!terminal.has(saved.status))){
            await delay(150,undefined,{ref:false});
            if(this.stopped)return {...sent,...delivery("timeout"),accepted:false,botId:target};
            await this.deliver(saved);
            saved=this.requireOutgoing(sent.requestId);
          }
          const failure = actionId && saved.followUps.find((f) => f.actionId === actionId)?.failure;
          const outcome = delivery(
            failure || (!confirmed(saved) && Date.now()>=deadline && "timeout") ||
              (saved.status === "CANCELLED"
                ? "cancelled"
                : confirmed(saved)
                  ? sent.duplicate
                    ? "duplicate"
                    : "delivered"
                  : saved.errorMessage === "timeout"
                    ? "timeout"
                    : saved.errorMessage === "offline"
                      ? "offline"
                      : "rejected"),
          );
          return { ...sent, ...outcome, requestId: actionId ?? sent.requestId, accepted: outcome.delivered, botId: target };
        })(),
      );
      return { ...sent, ...result, accepted: result.delivered || result.status==="pending" };
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return {
        ...delivery(error.statusCode === 503 ? "offline" : error.statusCode === 504 ? "timeout" : "rejected"),
        botId: target,
        reason: error.message,
      };
    }
  }

  async send(run: TaskRun, input: SendAssistantMessage, historyAfterSeq: number, authorize: () => boolean) {
    const origin = this.database.getConversation(run.conversationId);
    if (!origin || origin.activeRunId !== run.id || origin.agentId !== run.agentId)
      throw new ServiceError(409, "This run is no longer active");
    if (input.taskId) {
      const record = this.get(input.taskId);
      if (
        !record ||
        record.conversationId !== origin.id ||
        workspaceItemId(record.targetHostId, record.targetAgentId) !== input.targetAgentId
      ) {
        throw new ServiceError(404, "The delegation is outside this conversation");
      }
      if (!this.taskStatus(run, input.taskId, historyAfterSeq))
        throw new ServiceError(404, "The delegation is outside this run's history");
      const actionId = stableFollowUpId(run.id, input);
      const existing = record.followUps.find(f => f.actionId === actionId);
      if (
        existing &&
        (existing.message !== input.message ||
          JSON.stringify(existing.artifactIds) !== JSON.stringify([...new Set(input.artifactIds)]))
      )
        throw new ServiceError(409, "Conflicting follow-up ID");
      if (existing?.failure === "offline" || existing?.failure === "timeout") {
        this.save({
          ...record,
          followUps: record.followUps.map(f =>
            f.actionId === actionId
              ? { ...f, finished: false, failure: undefined, deliveryDeadline: Date.now() + botDeliveryTimeoutMs }
              : f,
          ),
        });
      } else this.followUp(record.id, input.message, input.artifactIds, actionId, historyAfterSeq);
      return this.receipt(record, !!existing?.delivered);
    }
    if (input.requestId) {
      const existing = this.get(input.requestId);
      if (existing) {
        if (
          existing.conversationId !== origin.id ||
          existing.agentId !== origin.agentId ||
          workspaceItemId(existing.targetHostId, existing.targetAgentId) !== input.targetAgentId ||
          existing.message !== input.message || (existing.dispatch?.urgency==="immediate") !== (input.urgency==="immediate") ||
          !!existing.manual!==!!input.manual || existing.expectsReply !== (input.expectsReply ?? true) ||
          JSON.stringify([...existing.artifactIds].sort()) !== JSON.stringify([...new Set(input.artifactIds)].sort())
        )
          throw new ServiceError(409, "Conflicting Bot request ID");
        if (
          !existing.targetTaskId &&
          existing.status === "FAILED" &&
          ["offline", "timeout"].includes(existing.errorMessage ?? "")
        ) {
          this.change(existing.id, "retry");
          return this.receipt(this.requireOutgoing(existing.id));
        }
        return this.receipt(existing, true);
      }
    }
    if (!input.manual) throw new ServiceError(410, "Automatic delegations are retired");
    return this.submit(
      origin,
      input.targetAgentId,
      input.message,
      input.artifactIds ?? [],
      input.expectsReply ?? true,
      this.ancestors(run),
      run.id,
      authorize,
      input.requestId ?? randomUUID(),
      historyAfterSeq,
      input.sourceTaskId,
      input.requestId,input.manual,input.urgency==="immediate",
    );
  }

  async userDelegate(conversationId: string, target: string, brief: string, artifactIds: string[], requestId: string) {
    const origin = this.database.getConversation(conversationId);
    if (!origin) throw new ServiceError(404, "Conversation not found");
    const saved = this.get(requestId);
    if (saved) {
      if (saved.conversationId !== conversationId || target !== workspaceItemId(saved.targetHostId, saved.targetAgentId)
        || brief !== saved.message || saved.manual || JSON.stringify([...artifactIds].sort()) !== JSON.stringify([...saved.artifactIds].sort())) throw new ServiceError(409, "This request has already been used");
      return WorkspaceDelegationSchema.parse(saved);
    }
    throw new ServiceError(410, "Automatic delegation retired. Send a private Bot request instead.");
  }

  private async submit(origin: Origin, target: string, brief: string, artifactIds: string[], expectsReply: boolean,
    ancestors: string[], originRunId: string | undefined, authorize: () => boolean, requestId: string, historyAfterSeq = 0, sourceTaskId?: string, clientId?:string,manual?:boolean,immediate=false) {
    const address = parseWorkspaceItemId(target);
    if (!address || address.hostId === this.hosts.id) throw new ServiceError(400, "Choose a Bot on another workspace host");
    if (ancestors.length >= 8 || ancestors.includes(target)) throw new ServiceError(409, "The recipient is already in the delegation chain");
    const { hosts } = await this.hosts.overview();
    const host = hosts.find(({ id }) => id === address.hostId);
    const recipient = host?.agents.find(({ id, status }) => id === address.id && status !== "paused");
    if (!host || !recipient) throw new ServiceError(404, "The recipient Bot is unavailable");
    if (!authorize()) throw new ServiceError(409, "This run is no longer active");
    // Only send the extended envelope to a peer that advertised support. Its
    // previous strict schema rejects unknown keys before accepting delivery.
    const caps = host.online ? await this.hosts.call(host.id,"bot_presence",{id:recipient.id,limits:true}).catch(()=>null) : null;
    const versioned=z.object({wakePolicy:z.literal(1)}).safeParse(caps).success;
    const wakeSync=z.object({wakeSync:z.literal(true)}).safeParse(caps).success;
    const extended=z.object({dispatchVersion:z.literal(1)}).safeParse(caps).success;
    if (immediate && !extended) throw new ServiceError(409,"Immediate delivery requires an online, compatible host");
    if (!authorize()) throw new ServiceError(409,"The source run ended");
    const dedupe = createHash("sha256").update(JSON.stringify([...(immediate?["immediate"]:[]),clientId ? [origin.id,clientId] : originRunId ?? requestId, target, brief, [...artifactIds].sort(), expectsReply, ...(manual?["manual"]:[]), ...(sourceTaskId ? [sourceTaskId] : [])])).digest("hex");
    return this.journal.commit((append) => {
      const row = this.database.sqlite.prepare("SELECT state FROM workspace_outgoing WHERE dedupe_key = ?").get(dedupe);
      if (typeof row?.state === "string") {
        const previous=JSON.parse(row.state) as Outgoing;
        if(!previous.targetTaskId && previous.status==="FAILED" && ["offline","timeout"].includes(previous.errorMessage??"")) {
          const retry={...previous,status:"PENDING_DELIVERY" as const,errorMessage:undefined,deliveryDeadline:Date.now()+botDeliveryTimeoutMs};
          this.save(retry);
          return this.receipt(retry);
        }
        return this.receipt(previous,true);
      }
      const sender = this.database.getAgent(origin.agentId);
      const conversation = this.database.getConversation(origin.id);
      if (!sender || conversation?.agentId !== sender.id || this.database.getThread(origin.id)?.archivedAt) {
        throw new ServiceError(409, "The source conversation is unavailable");
      }
      const assets = this.selectArtifacts(origin.id, artifactIds, historyAfterSeq);
      const now = new Date().toISOString();
      const source=originRunId && this.database.getTaskRun(originRunId);
      const parent=source ? this.chain.runParent(source) : requestId;
      this.chain.rememberRequest(origin.id,requestId,parent);
      const chain=this.chain.lineage(parent);
      const root=this.hosts.id+":"+createHash("sha256").update(chain).digest("hex");
      const record: Outgoing = {
        dispatch:extended && source ? {dispatchId:requestId,parentEventId:source.id,causalChainId:wakeSync?root:chain,
          ...(wakeSync && {originHostId:this.hosts.id,cycle:this.chain.cycle(parent),wakes:this.chain.snapshot(chain,this.hosts.id,versioned,false)}),
          urgency:immediate?"immediate":"normal"}:undefined,
        id: requestId, conversationId: origin.id, agentId: sender.id, targetHostId: host.id, targetAgentId: recipient.id,
        sourceName: sender.name.slice(0, 256), targetName: recipient.name, message: brief, status: "PENDING_DELIVERY",
        attemptCount: 0, cancellationPending: false, followUps: [], artifactIds: assets.map(({ id }) => id),

        ancestors, expectsReply, manual, sourceTaskId, originRunId, respondToReply: !!originRunId, updatedAt: now,
      };
      this.database.sqlite.prepare(`
        INSERT INTO workspace_outgoing (id, conversation_id, agent_id, dedupe_key, state) VALUES (?, ?, ?, ?, ?)
      `).run(requestId, origin.id, sender.id, dedupe, JSON.stringify(record));
      this.mail.append({peer:host.id,target:recipient.id,scope:"chat:"+origin.id},
        {id:requestId,author:sender.id,content:brief,request:true},record.artifactIds);
      this.assistants.publishMessage(append, conversation, this.interaction(record, "sent"), brief, now, { artifacts: assets });
      this.database.afterCommit(() => this.wake());
      return this.receipt(record);
    });
  }

  list(conversationId: string): WorkspaceDelegation[] {
    return this.records(conversationId).filter(entry=>!entry.manual).map((record) => WorkspaceDelegationSchema.parse(record));
  }

  readChat(conversationId: string, messageId: string): AssistantChat {
    const conversation = this.database.getConversation(conversationId);
    const clicked = this.database.getMessage(messageId);
    const peer = clicked?.assistantInteraction;
    const address = peer && parseWorkspaceItemId(peer.peerAgentId);
    const missing = () => new ServiceError(404, "The assistant chat was not found for this message.");
    if (!conversation || clicked?.conversationId !== conversationId || !peer?.workspaceDelegationId || !address) throw missing();
    const messages = this.database.listMessages(conversationId).flatMap((message): AssistantChatMessage[] => {
      const interaction = message.assistantInteraction;
      if (!interaction?.workspaceDelegationId || interaction.peerAgentId !== peer.peerAgentId) return [];
      const prefix = `${interaction.kind === "sent" ? "→" : "←"} ${interaction.peerName}\n`;
      const content = message.content.startsWith(prefix) ? message.content.slice(prefix.length) : message.content;
      const item: AssistantChatMessage = {
        id: message.id, requestId: interaction.requestId, createdAt: message.createdAt, content,
        authorAgentId: interaction.kind === "sent" ? conversation.agentId : peer.peerAgentId,
        kind: interaction.kind === "reply" ? "reply" : "sent", artifacts: message.artifacts,
      };
      if (interaction.kind !== "received") return [item];
      const received = this.database.sqlite.prepare("SELECT task_id FROM workspace_incoming WHERE host_id = ? AND id = ?")
        .get(address.hostId, interaction.requestId);
      const task = typeof received?.task_id === "string" ? this.database.getTask(received.task_id) : undefined;
      if (task?.conversationId !== conversationId) return [];
      const log = this.database.sqlite.prepare("SELECT * FROM workspace_reply_log WHERE task=? ORDER BY rowid").all(task.id);
      if (log.length) return [item, ...log.map((row): AssistantChatMessage => ({
        id: message.id + "-" + row.origin, requestId: item.requestId, authorAgentId: conversation.agentId,
        kind: "reply", content: String(row.body), createdAt: String(row.created), artifacts: [],
        deliveryStatus: row.status === "pending" && Number(row.deadline) <= Date.now()
          ? "unknown" : row.status as AssistantChatMessage["deliveryStatus"],
      }))];
      const state = this.state(task);
      if (state.manualReply || state.status !== "COMPLETED" || (!state.content?.trim() && !state.artifacts.length)) return [item];
      return [item, {
        id: state.resultMessageId ?? `${message.id}-result`, requestId: item.requestId,
        authorAgentId: conversation.agentId, kind: "reply", content: this.resultText(state), deliveryStatus: "unknown",
        createdAt: this.assistants.taskOutcome(task).run?.finishedAt ?? task.updatedAt,
        artifacts: state.artifacts,
      }];
    }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!messages.some(({ id }) => id === messageId)) throw missing();
    return {
      participants: [
        { id: conversation.agentId, name: this.database.getAgent(conversation.agentId)?.name ?? "Bot" },
        { id: peer.peerAgentId, name: peer.peerName },
      ],
      messages, focusMessageId: messageId,
    };
  }

  taskStatus(run: TaskRun, taskId: string, floor: number, messageId?: string, offset = 0) {
    const entry = this.get(taskId);
    const receipt = entry && this.database.sqlite.prepare(`
      SELECT seq FROM messages WHERE conversation_id = ? AND json_extract(assistant_interaction, '$.requestId') = ?
        AND json_extract(assistant_interaction, '$.kind') = 'sent' ORDER BY seq LIMIT 1
    `).get(run.conversationId, taskId);
    if (!entry || entry.agentId !== run.agentId || entry.conversationId !== run.conversationId || !receipt || Number(receipt.seq) <= floor) return;
    const task = WorkspaceDelegationSchema.parse(entry);
    const key = messageId ?? entry.replyMessageId;
    const reply = key && this.database.getMessage(key);
    if (messageId && !reply) return;
    let page, result;
    if (reply) {
      const link = reply.assistantInteraction;
      if (reply.conversationId !== run.conversationId || reply.seq <= Math.max(floor,Number(receipt.seq)) ||
          link?.kind !== "reply" || link.workspaceDelegationId !== taskId ||
          link.peerAgentId !== workspaceItemId(entry.targetHostId,entry.targetAgentId)) return;
      const text = reply.content;
      const splitsPair = (index:number) => index > 0 && index < text.length &&
        text.charCodeAt(index-1)>=0xd800 && text.charCodeAt(index-1)<=0xdbff &&
        text.charCodeAt(index)>=0xdc00 && text.charCodeAt(index)<=0xdfff;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>text.length || splitsPair(offset)) return;
      let end = Math.min(offset+4000,text.length);
      if (splitsPair(end)) end--;
      result = text.slice(offset,end);
      page = { messageId:reply.id, offset, total:text.length, unit:"UTF-16", truncated:end<text.length,
        nextOffset:end<text.length?end:null, continuation:"task_result(taskId, messageId, offset=nextOffset)" };
    }
    return { task: { ...task, sourceTaskId: entry.sourceTaskId, agentId: workspaceItemId(task.targetHostId, task.targetAgentId), title: task.message.slice(0, 160) }, result, page, unavailable: key && !reply ? true : undefined };
  }

  tasksFor(run: TaskRun, floor: number) {
    return this.records(run.conversationId).filter(entry=>!entry.manual).flatMap(({ id }) => this.taskStatus(run, id, floor)?.task ?? []);
  }

  followUp(id: string, brief: string, artifactIds: string[] = [], actionId: string = randomUUID(), floor = 0): WorkspaceDelegation {
    const entry = this.requireOutgoing(id);
    if (!entry.targetTaskId && terminal.has(entry.status) || entry.cancellationPending || entry.status === "CANCELLED") {
      throw new ServiceError(409, "This delegation cannot accept a follow-up");
    }
    const assets = this.selectArtifacts(entry.conversationId, artifactIds, floor);
    if (!entry.followUps.some((item) => item.actionId === actionId)) {
      this.journal.commit((append) => {
        this.mail.append({peer:entry.targetHostId,target:entry.targetAgentId,scope:"chat:"+entry.conversationId},
          {id:actionId,author:entry.agentId,content:brief,request:true,quote:id},artifactIds);
        this.save({ ...entry, followUps: [...entry.followUps, { id, actionId, message: brief, artifactIds: assets.map(({ id }) => id) }] });
        const origin = this.database.getConversation(entry.conversationId);
        if (origin) this.assistants.publishMessage(append, origin,
          { ...this.interaction(entry, "sent"), requestId: actionId }, brief, new Date().toISOString(), { artifacts: assets });
      });
    }
    this.wake();
    return WorkspaceDelegationSchema.parse(this.requireOutgoing(id));
  }

  change(id: string, action: "cancel" | "retry"): WorkspaceDelegation {
    const record = this.requireOutgoing(id);
    if (action === "cancel" && !terminal.has(record.status)) this.save({ ...record, cancellationPending: true,
      followUps: record.followUps.map((item) => item.delivered ? item : { ...item, finished: true }) });
    if (action === "retry") {
      if (!["FAILED", "CANCELLED"].includes(record.status) || record.cancellationPending ||
        record.maxAttempts !== undefined && record.attemptCount >= record.maxAttempts) {
        throw new ServiceError(409, "This delegation cannot be retried");
      }
      this.save(record.targetTaskId ? { ...record, retryAttempt: record.attemptCount } :
        { ...record, status: "PENDING_DELIVERY", deliveryDeadline:record.deliveryDeadline ? Date.now()+botDeliveryTimeoutMs : undefined, errorMessage: undefined });
    }
    this.wake();
    return WorkspaceDelegationSchema.parse(this.requireOutgoing(id));
  }

  incomingInteraction(run: TaskRun): AssistantInteraction | undefined {
    const incoming = this.incomingForRun(run);
    return incoming && this.receivedInteraction(incoming);
  }

  private receivedInteraction(incoming: Incoming): AssistantInteraction {
    return {
      requestId: incoming.id, workspaceDelegationId: incoming.id, kind: "received", peerName: incoming.sourceName,
      peerAgentId: workspaceItemId(incoming.hostId, incoming.sourceAgentId),
      peerConversationId: workspaceItemId(incoming.hostId, incoming.sourceConversationId),
      peerMessageId: workspaceItemId(incoming.hostId, interactionMessageId(incoming.sourceConversationId, incoming.id, "sent")),
    };
  }

  inbox(run: TaskRun, historyAfterSeq: number): { request?: AssistantInboxItem; replies: AssistantInboxItem[] } {
    // A review consumes only its own request. Do not claim notes or replies
    // destined for unrelated turns when the owner is reviewing a peer result.
    if (this.database.unified) {
      const scope = this.database.sqlite.prepare(`SELECT json_extract(w.result,'$.peerTask') task
        FROM workspace_inbox w WHERE w.wake_id=? AND json_extract(w.result,'$.peerTask') IS NOT NULL`).get(run.taskId);
      if (scope) {
        const taskId = String(scope.task);
        const task = this.database.getTask(taskId);
        if (!task || task.conversationId !== run.conversationId || task.agentId !== run.agentId || task.status === "CANCELLED")
          throw new ServiceError(409, "Private review is no longer authorized");
        const remote = this.incomingForRun({ ...run, taskId });
        const mail = !remote && this.database.findAssistantMessage({taskId});
        const sender = mail && this.database.getTaskRun(mail.senderRunId);
        const requestId = remote?.id || (mail && mail.id);
        const botId = remote ? workspaceItemId(remote.hostId, remote.sourceAgentId) : sender && sender.agentId;
        const visible = requestId && this.database.sqlite.prepare(`SELECT 1 FROM messages
          WHERE conversation_id=? AND seq>? AND json_extract(assistant_interaction,'$.requestId')=?
          AND json_extract(assistant_interaction,'$.kind')='received' AND json_extract(assistant_interaction,'$.peerAgentId')=?`)
          .get(run.conversationId,historyAfterSeq,requestId,botId || null);
        if (!visible || !botId || !requestId || (remote && (!remote.manual || !remote.expectsReply)) ||
            (mail && (mail.recipientAgentId !== run.agentId || !mail.expectsReply)))
          throw new ServiceError(403, "Private review is outside the visible conversation");
        return {request:{manual:true,requestId,botId,kind:"request",from:remote?.sourceName ?? botId,
          body:remote ? remote.message : mail ? mail.body : "",artifactIds:[]}, replies:[]};
      }
    }
    const incoming = this.incomingForRun(run);
    const request = incoming && {
      manual:incoming.manual,requestId: incoming.id, botId:workspaceItemId(incoming.hostId,incoming.sourceAgentId), from: incoming.sourceName, body: incoming.review ? incoming.message+"\n"+incoming.review : incoming.message,
      artifactIds: incoming.artifactIds, kind: "request" as const,
    };
    const replies = this.database.transaction(() => this.records(run.conversationId).flatMap((record) => {
      return [record.originalReply ?? record, ...(record.followUps ?? [])].flatMap(slot => {
        if (!slot.replyMessageId || slot.deliveredRunId && slot.deliveredRunId !== run.id) return [];
        if (slot.replyMessageId !== run.taskId && this.database.getTask(slot.replyMessageId)?.status === "QUEUED") return [];
        const reply = this.database.getMessage(slot.replyMessageId);
        if (!reply || reply.seq <= historyAfterSeq) return [];
        const status = this.taskStatus(run, record.id, historyAfterSeq, reply.id);
        if (!status?.page) return [];
        return [{ record, slot, reply, status }];
      });
    }).slice(0, 8).map(({ record, slot, reply, status }): AssistantInboxItem => {
      slot.deliveredRunId = run.id;
      this.save(record);
      return { requestId: reply.assistantInteraction!.requestId, from: record.targetName, body: slot.explicitReply ? reply.content : status.result!, page:slot.explicitReply ? {...status.page!,total:reply.content.length,truncated:false,nextOffset:null} : status.page,
        kind: "reply", artifactIds: reply.artifacts.map(a=>a.id), messageId: reply.id };
    }));
    const recipient = this.database.getAgent(run.agentId);
    if (recipient && !incoming && this.database.defaultConversation(run.agentId)?.id === run.conversationId) {
      const sql=this.database.sqlite;
      const peers=this.hosts.connectorDirectory().peers.map(p=>p.id);
      const notes=sql.prepare(`SELECT * FROM workspace_notes WHERE host IN (SELECT value FROM json_each(?)) AND recipient=? AND workspace_path=? AND project_id IS ?
        AND (delivered IS NULL OR delivered=? OR
        EXISTS(SELECT 1 FROM task_runs WHERE id=delivered AND status IN ('FAILED','CANCELLED'))) ORDER BY rowid LIMIT 8`)
        .all(JSON.stringify(peers),run.agentId, recipient.workspacePath, recipient.projectId ?? null, run.id);
      for(const n of notes) {
        replies.push({kind:"note",requestId:String(n.id),botId:workspaceItemId(String(n.host),String(n.sender)),from:String(n.name),
          body:String(n.body),artifactIds:JSON.parse(String(n.artifacts))});
        sql.prepare("UPDATE workspace_notes SET delivered=? WHERE host=? AND id=?").run(run.id,n.host,n.id);
      }
    }
    const notice = this.assistants.workspaceNoticeForTask(run.taskId);
    const child = notice?.assistantInteraction?.taskId;
    if (!request && child && notice?.conversationId === run.conversationId) {
      const row = this.database.sqlite.prepare(`SELECT l.task FROM workspace_reply_log l
        JOIN tasks t ON t.id=l.task JOIN workspace_incoming i ON i.task_id=l.task
        JOIN messages m ON m.conversation_id=t.conversation_id AND json_extract(m.assistant_interaction,'$.requestId')=i.id
        WHERE l.origin=? AND l.status='original_chat' AND t.agent_id=? AND t.conversation_id=? AND m.seq>?
        AND t.status!='CANCELLED' AND NOT EXISTS(SELECT 1 FROM bot_reply_attempts b WHERE b.task=l.task)`)
        .get(child, run.agentId, run.conversationId, historyAfterSeq);
      const pending = row && this.incomingForRun({ ...run, taskId: String(row.task) });
      if (pending) return { request: { manual:true, requestId: pending.id, kind:"request", from:pending.sourceName,
        botId:workspaceItemId(pending.hostId,pending.sourceAgentId), body:pending.message, artifactIds:[] }, replies };
    }
    return { request, replies };
  }

  receiveEvent(originHostId:string,kind:"bot_note"|"bot_reply"|"result_ack",data:unknown){
    switch(kind){
      case "bot_reply": return this.acceptReply(originHostId,data);
      case "result_ack": {
        const {id}=parse(taskRead,data);
        const task=this.incomingTask(originHostId,id);
        if(!terminal.has(this.assistants.taskOutcome(task).status))throw new ServiceError(409,"Task is still running");
        this.mail.mark(originHostId,id,"in",task.status,"confirmed");
        return true;
      }
      case "bot_note": {
        const note=parse(noteBody,data);
        const agent=this.database.getAgent(note.recipient);
        if(!agent || agent.status==="paused" || agent.providerId==="external-dot-mcp") throw new ServiceError(403,"Unavailable recipient");
        const sql=this.database.sqlite;
        const prior=sql.prepare("SELECT * FROM workspace_notes WHERE host=? AND id=?").get(originHostId,note.id);
        if(prior) {
          if(prior.sender!==note.sender || prior.recipient!==note.recipient || prior.body!==note.message ||
              !this.sameAttachments(JSON.parse(String(prior.artifacts)), note.attachments) ||
              prior.workspace_path !== agent.workspacePath || prior.project_id !== (agent.projectId ?? null))
            throw new ServiceError(409,"Conflicting note ID");
          return "duplicate";
        }
        sql.prepare(`INSERT INTO workspace_notes
          (host, id, recipient, sender, name, body, artifacts, workspace_path, project_id) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(originHostId, note.id, note.recipient, note.sender, note.name, note.message,
            JSON.stringify(this.importArtifacts(note.attachments)), agent.workspacePath, agent.projectId ?? null);
        return "delivered";
      }
    }
  }

  async verifyOrigin(run: Pick<TaskRun,"taskId">, depth = 0): Promise<void> {
    const origins = this.database.sqlite.prepare(`WITH RECURSIVE lineage(task) AS (
      SELECT ?
      UNION SELECT json_extract(w.result,'$.peerTask') FROM workspace_inbox w JOIN lineage l ON w.wake_id=l.task
        WHERE json_extract(w.result,'$.peerTask') IS NOT NULL
      UNION SELECT r.task_id FROM task_plans p JOIN task_runs r ON r.id=p.origin_run_id JOIN lineage l ON l.task=p.task_id
      UNION SELECT r.task_id FROM background_waits w JOIN task_runs r ON r.id=w.run_id JOIN lineage l ON w.id=l.task
      UNION SELECT r.task_id FROM assistant_messages m JOIN task_runs r ON r.id=m.sender_run_id JOIN lineage l ON m.task_id=l.task
    ) SELECT request FROM workspace_incoming WHERE task_id IN lineage`).all(run.taskId);
    for (const row of origins) {
      const incoming: Incoming = JSON.parse(String(row.request));
      this.requirePeer(incoming.hostId);
      const result = depth < 8 && await this.hosts.call(incoming.hostId,"status",{
        id: incoming.parentRequestId ?? incoming.id, checkWrite:true, depth:depth+1
      }).catch(()=>null);
      if (!z.object({allowed:z.literal(true)}).strict().safeParse(result).success)
        throw new ServiceError(409,"Origin write authority unavailable or outdated");
    }
  }

  private async checkWrite(host: string, id: string, depth: number) {
    this.requirePeer(host);
    const authorizedSource = () => {
      const entry = this.get(id);
      if (!entry?.dispatch || entry.targetHostId !== host || entry.cancellationPending ||
          terminal.has(entry.status) || !entry.originRunId) return;
      const run = this.database.getTaskRun(entry.originRunId);
      if (run && this.inputs.permits(run.taskId,inputScope(this.database,run.conversationId))) return run;
    };
    const source = authorizedSource();
    if (!source) return {allowed:false};
    await this.verifyOrigin(source, depth);
    return {allowed:!!authorizedSource()};
  }

  handle(call: WorkspaceCall, originHostId: string): unknown {
    if (originHostId === this.hosts.id) throw new ServiceError(403, "Cross-host origin required");
    switch (call.action) {
      case "result_file": {
        const page = taskRead.extend({answer:answerRef,offset:z.number().int().nonnegative()}).safeParse(call.data);
        if(page.success){
          const {id,answer,offset}=page.data;
          const task=this.incomingTask(originHostId,id);
          const current=this.state(task).answer;
          if(!current || current.hash!==answer.hash || current.size!==answer.size || offset>=current.size)
            throw new ServiceError(403,"Result unavailable");
          const bytes=Buffer.from(this.assistants.taskOutcome(task).content);
          return {bytes:bytes.subarray(offset,offset+answerChunk).toString("base64")};
        }
        const {id,file}=parse(taskRead.extend({file:WorkspaceItemIdSchema}),call.data);
        const state=this.state(this.incomingTask(originHostId,id));
        if(!state.artifacts.some(a=>a.id===file))throw new ServiceError(403,"Result file unavailable");
        const {content}=this.artifacts.read(file);
        return {bytes:content.toString("base64"),hash:createHash("sha256").update(content).digest("hex")};
      }
      case "wake_sync": {
        this.requirePeer(originHostId);
        const input=parse(taskRead.extend({wakes:WakeSnapshotSchema}),call.data);
        const task=this.incomingTask(originHostId,input.id);
        const inspected=this.inspectIncoming({taskId:task.id,agentId:task.agentId});
        const dispatch=inspected?.incoming.dispatch;
        const chain=this.chain.lineage(task.id);
        if(inspected?.authError || dispatch?.originHostId!==originHostId || dispatch.causalChainId!==chain)
          throw new ServiceError(403,"Unknown wake origin");
        if(task.status==="CANCELLED"){
          // Stopping the chain can cancel the very task used for reconciliation.
          const saved=this.chain.snapshot(chain,this.hosts.id,!!input.wakes.policy,input.wakes.controls ? chain : false);
          if(saved.state==="stopped")return saved;
          throw new ServiceError(409,"Cancelled delegation");
        }
        return this.tasks.syncWakeOrigin(chain,this.hosts.id,originHostId,input.wakes);
      }
      case "bot_presence": {
        const query=parse(z.object({id:WorkspaceItemIdSchema,limits:z.literal(true).optional()}).strict(),call.data);
        const status=this.presence.local(query.id);
        return query.limits && status!=="rejected" ? {status,dispatchVersion:1,wakeSync:true,wakePolicy:1,wakeJournal:1,messageUnits:inputLimits.agentMessage[1]} : status;
      }
      case "status": {
        const check = taskRead.extend({checkWrite:z.literal(true),depth:z.number().int().min(1).max(8)}).safeParse(call.data);
        if (check.success) return this.checkWrite(originHostId,check.data.id,check.data.depth);
        return this.state(this.incomingTask(originHostId, parse(taskRead, call.data).id));
      }
      case "cancel": return this.cancelIncoming(this.incomingTask(originHostId, parse(taskRead, call.data).id));
      case "retry": {
        const input = parse(retryBody, call.data);
        const task = this.incomingTask(originHostId, input.id);
        const outcome = this.assistants.taskOutcome(task);
        if (outcome.attemptCount === input.attemptCount && ["FAILED", "CANCELLED"].includes(outcome.status)) {
          this.journal.commit(() => {
            const work = task.status === "COMPLETED" ? this.assistants.backgroundTasks(task) : [task];
            for (const item of work) {
              if (!["FAILED", "CANCELLED"].includes(item.status) || item.attemptCount >= item.maxAttempts) continue;
              if (item.conversationId && this.database.getThread(item.conversationId)?.archivedAt) {
                this.conversations.setThreadArchive(item.conversationId, { archived: false });
              }
              this.tasks.retryTask(item.id);
            }
          });
        }
        return this.state(this.tasks.getTask(task.id));
      }
      default: throw new ServiceError(404, "Unknown workspace delegation action");
    }
  }

  acceptMail(peer:string,source:string,target:string,body:import("./peer-mail.js").Letter,bound:number,data:Record<string,unknown>){
    if(body.quote){
      const parent=this.incomingTask(peer,body.quote);
      const original=this.incomingForRun({taskId:parent.id,agentId:parent.agentId});
      if(parent.agentId!==target || original?.sourceConversationId!==source || original.sourceAgentId!==body.author)
        throw new ServiceError(403,"Invalid reply scope");
      return this.acceptFollowUp(peer,parse(followUpBody,{id:body.quote,actionId:body.id,message:body.content,bound}));
    }
    return this.accept(peer,parse(dispatchBody,{...data,bound,id:body.id,targetAgentId:target,sourceAgentId:body.author,
      sourceConversationId:source,message:body.content}));
  }
  private async accept(originHostId: string, input: Dispatch): Promise<Snapshot> {
    this.requirePeer(originHostId);
    if (input.dispatch && input.dispatch.dispatchId!==input.id) throw new ServiceError(409,"Inconsistent dispatch identity");
    const task = this.journal.commit((append) => {
      const existing = this.database.sqlite.prepare("SELECT task_id, request FROM workspace_incoming WHERE host_id = ? AND id = ?")
        .get(originHostId, input.id);
      if (typeof existing?.task_id === "string") {
        const prior = JSON.parse(String(existing.request)) as Incoming;
        const task = this.tasks.getTask(existing.task_id);
        if (JSON.stringify(prior.dispatch)!==JSON.stringify(input.dispatch) || prior.parentRequestId || task.agentId !== input.targetAgentId || prior.sourceAgentId !== input.sourceAgentId ||
            prior.sourceConversationId !== input.sourceConversationId || prior.message !== input.message ||
            !!prior.manual !== !!input.manual || prior.expectsReply !== (input.expectsReply ?? true))
          throw new ServiceError(409, "Conflicting delegation ID");
        return task;
      }
      if(input.deliveryDeadline && input.deliveryDeadline<=Date.now()) throw new ServiceError(504,"timeout");
      const source = workspaceItemId(originHostId, input.sourceAgentId);
      if (input.ancestors.at(-1) !== source || input.ancestors.includes(workspaceItemId(this.hosts.id, input.targetAgentId))) {
        throw new ServiceError(409, "The recipient is already in the delegation chain");
      }
      const agent = this.database.getAgent(input.targetAgentId);
      if (!agent || agent.status === "paused") throw new ServiceError(404, "The recipient Bot is unavailable");
      const main = this.database.defaultConversation(agent.id) ?? this.conversations.createConversation(agent.id, agent.name);
      const reviewed=this.mail.consume({peer:originHostId,scope:"chat:"+input.sourceConversationId,target:agent.id},input.id,input.bound,input.message);
      const title = input.message.replace(/\s+/gu, " ").slice(0, 120);
      const task = this.tasks.createTask({ agentId: agent.id, title, description: input.message,
        conversationId: main.id, autoStart: !input.cancel && !reviewed.skip }, { deferStart: true, origin: "peer" });
      if(input.dispatch){
        const dispatch=input.dispatch;
        if(dispatch.wakes){
          if(dispatch.originHostId!==originHostId || !dispatch.causalChainId.startsWith(originHostId+":") || dispatch.cycle!==dispatch.wakes.cycle)
            throw new ServiceError(409,"Invalid wake origin or cycle");
          this.chain.merge(dispatch.causalChainId,this.hosts.id,dispatch.wakes,originHostId,"dispatch");
        }
        if(!dispatch.wakes && (dispatch.cycle || dispatch.originHostId))
          throw new ServiceError(409,"Incomplete wake identity");
        this.chain.acceptRemote(task.id,dispatch.wakes?dispatch:{...dispatch,causalChainId:"legacy:"+originHostId+":"+dispatch.causalChainId});
      } else {
        // A legacy peer cannot prove independent roots. Keep one local guard per source thread.
        const legacy=createHash("sha256").update(JSON.stringify([originHostId,input.sourceConversationId])).digest("hex");
        this.chain.link(task.id,"legacy:"+legacy,"normal");
      }
      this.mail.bind(reviewed.key,input.id,task.id);
      const request: Incoming = {
        review:reviewed.choice.action==="ask"?"Ask for clarification only. "+reviewed.choice.summary:
          reviewed.choice.summary===input.message?undefined:"Latest scope: "+reviewed.choice.summary,
        dispatch:input.dispatch,id: input.id, manual:input.manual, expectsReply: input.expectsReply ?? true, hostId: originHostId, sourceAgentId: input.sourceAgentId, sourceName: input.sourceName,
        sourceConversationId: input.sourceConversationId, message: input.message, ancestors: input.ancestors,
        artifactIds: reviewed.refs, projectId: agent.projectId ?? null, workspacePath: agent.workspacePath,
      };
      this.database.sqlite.prepare("INSERT INTO workspace_incoming (host_id, id, task_id, request) VALUES (?, ?, ?, ?)")
        .run(originHostId, input.id, task.id, JSON.stringify(request));
      this.assistants.publishMessage(append, main, this.receivedInteraction(request), input.message, task.createdAt,
        { artifacts: request.artifactIds.map((id) => this.artifacts.read(id).artifact) });
      if (!input.cancel && !reviewed.skip) this.database.afterCommit(() => this.tasks.drainQueued(main.id));
      return task;
    });
    return input.cancel || task.status==="CREATED" ? this.cancelIncoming(task) : this.state(this.tasks.getTask(task.id));
  }

  private acceptFollowUp(originHostId: string, input: z.infer<typeof followUpBody>): boolean {
    return this.journal.commit((append) => {
      const original = this.incomingTask(originHostId, input.id);
      const previous = this.database.sqlite.prepare("SELECT task_id FROM workspace_follow_ups WHERE host_id = ? AND id = ?")
        .get(originHostId, input.actionId);
      if (previous) {
        const task = this.incomingTask(originHostId, input.actionId);
        const prior = this.incomingForRun({ agentId: task.agentId, taskId: task.id });
        if (!prior || (prior.parentRequestId && prior.parentRequestId !== input.id) || prior.message !== input.message)
          throw new ServiceError(409, "Conflicting follow-up ID");
        return true;
      }
      if(input.deliveryDeadline && input.deliveryDeadline<=Date.now()) throw new ServiceError(504,"timeout");
      if (!original.conversationId || original.status === "CANCELLED") throw new ServiceError(409, "This task cannot accept a follow-up");
      const row = this.database.sqlite.prepare("SELECT request FROM workspace_incoming WHERE task_id = ?").get(original.id);
      const request = JSON.parse(String(row?.request)) as Incoming;
      const reviewed=this.mail.consume({peer:originHostId,scope:"chat:"+request.sourceConversationId,target:original.agentId},
        input.actionId,input.bound,input.message);
      const thread = this.database.getThread(original.conversationId);
      if (thread?.kind === "task" && thread.archivedAt) this.conversations.setThreadArchive(original.conversationId, { archived: false });
      const task = this.tasks.createTask({
        agentId: original.agentId, conversationId: original.conversationId, title: original.title,
        description: input.message, autoStart: !reviewed.skip,
      }, { deferStart: true, origin: "peer" });
      this.chain.link(task.id,original.id,"normal");
      this.mail.bind(reviewed.key,input.actionId,task.id);
      const followUp: Incoming = { ...request, review:reviewed.choice.summary, id: input.actionId, parentRequestId: input.id, message: input.message, artifactIds: reviewed.refs };
      this.database.sqlite.prepare("INSERT INTO workspace_incoming (host_id, id, task_id, request) VALUES (?, ?, ?, ?)")
        .run(originHostId, input.actionId, task.id, JSON.stringify(followUp));
      this.database.sqlite.prepare("INSERT INTO workspace_follow_ups (host_id, id, task_id) VALUES (?, ?, ?)")
        .run(originHostId, input.actionId, task.id);
      const conversation = this.database.getConversation(original.conversationId);
      if (conversation) this.assistants.publishMessage(append, conversation, this.receivedInteraction(followUp), input.message,
        task.createdAt, { artifacts: followUp.artifactIds.map((id) => this.artifacts.read(id).artifact) });
      if(reviewed.skip)this.database.afterCommit(()=>void this.tasks.cancelTask(task.id));
      else this.database.afterCommit(() => this.tasks.drainQueued(original.conversationId!));
      return true;
    });
  }

  private async cancelIncoming(task: Task) {
    const cancel = async (item: Task) => {
      if (terminal.has(item.status)) return;
      try {
        await this.tasks.cancelTask(item.id);
      } catch (error) {
        if (!terminal.has(this.tasks.getTask(item.id).status)) throw error;
      }
    };
    try {
      await cancel(task);
      for (const child of this.assistants.backgroundTasks(this.tasks.getTask(task.id))) await cancel(child);
    } catch (error) {
      if (!terminal.has(this.state(this.tasks.getTask(task.id)).status)) throw error;
    }
    return this.state(this.tasks.getTask(task.id));
  }

  usageFor(source: string, hidden: (id:string)=>boolean) {
    return peerTaskLedger(this.database.sqlite,source,this.hosts.connectorDirectory().peers,hidden);
  }

  private usageSamples(task:Task) {
    // Only the dispatch and its spawned work, never unrelated runs from
    // the destination conversation. No trace text crosses the peer link.
    const rows=this.database.sqlite.prepare(`WITH RECURSIVE work(id) AS (
      SELECT ? UNION SELECT p.task_id FROM task_plans p JOIN task_runs r ON p.origin_run_id=r.id JOIN work w ON r.task_id=w.id
    ) SELECT id FROM task_runs WHERE task_id IN work ORDER BY started_at DESC,id LIMIT 128`).all(task.id);
    return rows.flatMap(row=>{
      const run=this.database.getTaskRun(String(row.id));
      if(!run)return [];
      const {id,providerId,agentId,attempt,status,startedAt,traceMetrics}=run;
      const parsed=peerSample.safeParse({id,providerId,agentId,attempt,status,startedAt,traceMetrics:traceMetrics??null});
      return parsed.success?[parsed.data]:[];
    });
  }

  private state(task: Task): Snapshot {
    const verification=this.database.sqlite.prepare("SELECT verification,evidence FROM mail_execution WHERE task=?").get(task.id);
    const { status, attemptCount, maxAttempts, conversationId, messageId, errorMessage, content, artifacts, run } =
      this.assistants.taskOutcome(task);
    // An explicit-reply conversation can also contain private user input.
    // Polling for delivery must never return that conversation's whole answer.
    const manual = this.incomingForRun({ taskId: task.id, agentId: task.agentId })?.manual;
    const manualReply = manual || !!this.assistants.explicitReply(task.id);
    const size=!manualReply && content.length>16000 ? Buffer.byteLength(content) : 0;
    return {
      usage:manual?undefined:this.usageSamples(task),
      answer:!manualReply && status==="COMPLETED" && !verification?.verification && size>0 && size<=maxAnswerBytes
        ? {hash:createHash("sha256").update(content).digest("hex"),size} : undefined,
      taskId: task.id, conversationId: task.conversationId, status:verification?.verification==="unknown"?"WAITING_USER":status, attemptCount, maxAttempts, manualReply,
      resultConversationId: conversationId, resultMessageId: manual ? undefined : messageId,
      errorMessage, content: manualReply ? undefined : verification?.verification==="completed"?String(verification.evidence):answerPreview(content,size>maxAnswerBytes) || undefined, artifacts: !manualReply && status === "COMPLETED" ? artifacts.slice(0, 16) : [],
      approvals: run && !manual ? this.database.listApprovals(run.id).filter(({ status }) => status === "pending").slice(0, 32)
        .map((item) => WorkspaceApprovalSchema.parse(item)) : [],
    };
  }

  private incomingTask(hostId: string, id: string): Task {
    const row = this.database.sqlite.prepare("SELECT task_id FROM workspace_incoming WHERE host_id = ? AND id = ?").get(hostId, id);
    if (typeof row?.task_id !== "string") throw new ServiceError(404, "The host has not accepted this delegation");
    return this.tasks.getTask(row.task_id);
  }

  private requirePeer(host: string) {
    const directory = this.hosts.connectorDirectory();
    if (!directory.peers.some(p => p.id === host)) throw new ServiceError(403, "Pairing revoked");
    return directory.workspace;
  }

  private inspectIncoming(
    run: Pick<TaskRun, "agentId" | "taskId">,
  ): { incoming: Incoming; authError: "pairing_revoked" | "workspace_changed" | "agent_paused" | null } | undefined {
    const row = this.database.sqlite.prepare("SELECT request FROM workspace_incoming WHERE task_id = ?").get(run.taskId);
    if (typeof row?.request !== "string") return;
    const incoming = JSON.parse(row.request) as Incoming;
    const directory = this.hosts.connectorDirectory();
    if (!directory.peers.some(p => p.id === incoming.hostId)) return { incoming, authError: "pairing_revoked" };
    const agent = this.database.getAgent(run.agentId);
    if (!agent || agent.workspacePath !== incoming.workspacePath || (agent.projectId ?? null) !== incoming.projectId) {
      return { incoming, authError: "workspace_changed" };
    }
    if (agent.status === "paused") return { incoming, authError: "agent_paused" };
    return { incoming, authError: null };
  }

  private incomingForRun(run: Pick<TaskRun, "agentId" | "taskId">): Incoming | undefined {
    const inspected = this.inspectIncoming(run);
    if (!inspected) return;
    if (inspected.authError === "pairing_revoked") throw new ServiceError(403, "Pairing revoked");
    if (inspected.authError === "workspace_changed") {
      throw new ServiceError(409, "The recipient Bot's workspace changed after delegation");
    }
    return inspected.incoming;
  }

  private ancestors(run: TaskRun): string[] {
    const visited = new Set<string>(), lineage: string[] = [];
    let parent: TaskRun | undefined = run;
    while (parent && !visited.has(parent.id)) {
      visited.add(parent.id);
      lineage.unshift(workspaceItemId(this.hosts.id, parent.agentId));
      const incoming = this.incomingForRun(parent);
      if (incoming) return [...incoming.ancestors, ...lineage];
      const mail = this.database.findAssistantMessage({ taskId: parent.taskId });
      parent = mail ? this.database.getTaskRun(mail.senderRunId) : undefined;
    }
    return lineage;
  }

  private syncing?:Promise<void>;
  private reconcileRound = 0;
  private readonly journalPeers = new Map<string, {journal:boolean; until:number; round:number; checkedGap:boolean}>();
  private readonly rejectedBots = new Map<string,number>();
  private readonly journalProbes = new Map<string, Promise<boolean | undefined>>();

  private async journalSupport(peer:string, agent:string, round:number, gap=false): Promise<boolean | undefined> {
    const bot = workspaceItemId(peer,agent);
    const rejectedUntil = this.rejectedBots.get(bot);
    if (rejectedUntil && rejectedUntil > Date.now()) return undefined;
    const cached = this.journalPeers.get(peer);
    if (cached && !rejectedUntil) {
      const renew = !cached.journal && (round - cached.round >= 4 || (gap && !cached.checkedGap));
      if (round === cached.round || (!renew && Date.now() < cached.until)) return cached.journal;
    }
    const pending = this.journalProbes.get(peer);
    if (pending) return pending;
    const probe = this.hosts.call(peer, "bot_presence", {id:agent, limits:true}).then(raw => {
      // A missing Bot says nothing about the host protocol. Leave negotiation
      // open for another delegation on this host in the same pass.
      if (this.stopped || this.journalProbes.get(peer) !== probe) return undefined;
      this.requirePeer(peer);
      if (raw === "rejected" || z.object({status:z.literal("rejected")}).safeParse(raw).success) {
        this.rejectedBots.set(bot,Date.now()+30000);
        return undefined;
      }
      const caps = z.object({
        status:z.enum(["online","offline"]).optional(),
        wakeSync:z.literal(true).optional(), wakePolicy:z.literal(1).optional(),
        wakeJournal:z.literal(1).optional(),
      }).safeParse(raw);
      if (!caps.success || !(caps.data.wakeSync || caps.data.wakePolicy || caps.data.wakeJournal)) return undefined;
      this.rejectedBots.delete(bot);
      const journal = caps.data.wakeJournal === 1;
      // Upgrades may not produce an observed disconnect. Bound negative
      // answers by both elapsed time and passes, independent of mail volume.
      this.journalPeers.set(peer,{journal,round,checkedGap:gap,until:Date.now()+(journal ? 60000 : 5000)});
      return journal;
    }).catch(()=>undefined);
    this.journalProbes.set(peer,probe);
    try { return await probe; }
    finally { if (this.journalProbes.get(peer) === probe) this.journalProbes.delete(peer); }
  }
  private readonly synced=new Map<string,{digest:string;until:number}>();

  private canSyncWake(entry: Outgoing) {
    const origin = this.database.getConversation(entry.conversationId);
    const agent = this.database.getAgent(entry.agentId);
    return !!origin && !!agent && origin.agentId === agent.id && agent.status !== "paused" &&
      origin.workspacePath === agent.workspacePath && (origin.projectId ?? null) === (agent.projectId ?? null) &&
      !this.database.getThread(origin.id)?.archivedAt;
  }

  private validWakeReply(entry:Outgoing, chain:string, stopped:boolean) {
    this.requirePeer(entry.targetHostId);
    const current=this.get(entry.id);
    if(!current || current.cancellationPending || current.targetHostId!==entry.targetHostId ||
        current.targetTaskId!==entry.targetTaskId || current.originRunId!==entry.originRunId ||
        current.dispatch?.causalChainId!==entry.dispatch?.causalChainId ||
        (current.status==="CANCELLED" && !stopped))return false;
    if(current.agentId!==entry.agentId || current.conversationId!==entry.conversationId ||
        current.targetAgentId!==entry.targetAgentId || !this.canSyncWake(current))return false;
    const run=current.originRunId && this.database.getTaskRun(current.originRunId);
    return !!run && run.agentId===current.agentId && run.conversationId===current.conversationId &&
      this.chain.lineage(this.chain.requestParent(current.conversationId,current.id) ?? run.taskId)===chain;
  }

  // Reconcile even terminal deliveries after reconnect. Never send message bodies or task IDs.
  private async reconcile(records:Outgoing[]){
    const round = ++this.reconcileRound;
    const online=new Set(this.hosts.connectorDirectory().peers.filter(p=>p.online).map(p=>p.id));
    for(const entry of records){
      if(this.stopped)return;
      const peer=entry.targetHostId;
      if(!entry.dispatch?.wakes || !entry.originRunId || !entry.targetTaskId || entry.cancellationPending)continue;
      if(!online.has(peer)){
        this.synced.delete(entry.id);
        this.journalPeers.delete(peer);
        this.journalProbes.delete(peer);
        this.rejectedBots.delete(workspaceItemId(peer,entry.targetAgentId));
        continue;
      }
      const source=this.database.getTaskRun(entry.originRunId);
      if(!source || source.agentId!==entry.agentId || source.conversationId!==entry.conversationId || !this.canSyncWake(entry))continue;
      const chain=this.chain.lineage(this.chain.requestParent(entry.conversationId,entry.id) ?? source.taskId);
      // Negotiate separately from the persisted mail. Delegations created
      // before either host upgraded must also recover after a reconnect.
      let journal=await this.journalSupport(peer,entry.targetAgentId,round);
      if(journal===undefined || this.stopped)continue;
      const scope=entry.dispatch.causalChainId;
      const wakes=this.chain.snapshot(chain,this.hosts.id,!!entry.dispatch.wakes.policy || !!journal,journal ? scope : false);
      const digest=createHash("sha256").update(JSON.stringify(wakes)).digest("hex");
      const cached=this.synced.get(entry.id);
      if(cached?.digest===digest && cached.until>Date.now())continue;
      try{
        let reply=WakeSnapshotSchema.parse(await this.hosts.call(peer,"wake_sync",{id:entry.id,wakes}));
        if(this.stopped)return;
        if(!this.validWakeReply(entry,chain,reply.state==="stopped"))continue;
        // A stop from this authenticated delegation must commit before any
        // further network await. Missing receipts cannot authorize a continue.
        const fenced=reply.state==="stopped";
        if(fenced)this.tasks.syncWakeOrigin(chain,this.hosts.id,peer,reply,"receiver",scope);
        if(!journal && !reply.controls && reply.cycle>wakes.cycle &&
            await this.journalSupport(peer,entry.targetAgentId,round,true)){
          if(this.stopped || !this.validWakeReply(entry,chain,fenced))continue;
          journal=true;
          const refreshed=this.chain.snapshot(chain,this.hosts.id,true,scope);
          reply=WakeSnapshotSchema.parse(await this.hosts.call(peer,"wake_sync",{id:entry.id,wakes:refreshed}));
          if(this.stopped || !this.validWakeReply(entry,chain,reply.state==="stopped"))continue;
        } else if(fenced) {
          if(terminal.has(entry.status) && wakes.state==="stopped")this.synced.set(entry.id,{digest,until:Date.now()+30000});
          continue;
        }
        if(journal && !reply.controls && reply.state!=="stopped")continue;
        this.tasks.syncWakeOrigin(chain,this.hosts.id,peer,reply,"receiver",scope);
        if(terminal.has(entry.status) && wakes.state!=="paused" && reply.state!=="paused")this.synced.set(entry.id,{digest,until:Date.now()+30000});
      }catch{ /* The next online pass uses the durable dispatch. */ }
    }
  }

  private wake(): void {
    if(this.stopped) return;
    this.assistants.publishPeerReviews();
    this.receipts.tick();
    this.mail.notifyPending((conversationId,agentId,text)=>{
      this.tasks.createTask({agentId,conversationId,source:"automation",autoStart:true,title:"Bot delivery",
        description:"Delivery status only. Never infer failure from timeout. Do not reassign or resend without explicit user direction. Tell the user only if a decision or change of plan is necessary.\n"+text});
    });
    this.presence.tick();
    if (this.polling) return;
    const records=this.records();
    if(!this.syncing && records.some(r=>r.dispatch?.wakes))
      this.syncing=this.reconcile(records).catch(()=>{}).finally(()=>{this.syncing=undefined});
    const pending = records.filter((entry) =>
      !terminal.has(entry.status) || entry.cancellationPending || entry.retryAttempt !== undefined || entry.followUps.some(({ finished }) => !finished));
    if (!pending.length) return;
    this.polling = this.deliverBatch(pending).finally(() => { this.polling = undefined; });
  }

  private async deliverBatch(pending: Outgoing[]): Promise<void> {
    for (let offset = 0; offset < pending.length && !this.stopped; offset += 16) {
      await Promise.allSettled(pending.slice(offset, offset + 16).map((entry) => this.deliver(entry)));
    }
  }

  private deliver(entry:Outgoing) {
    const pending=this.delivering.get(entry.id);
    if(pending) return pending;
    const job=this.attempt(this.requireOutgoing(entry.id)).finally(()=>this.delivering.delete(entry.id));
    this.delivering.set(entry.id,job);
    return job;
  }

  private async attempt(entry: Outgoing): Promise<void> {
    const { id, targetHostId } = entry;
    const call = (action: WorkspaceCall["action"], data: unknown) => this.hosts.call(targetHostId, action, data);
    try {
      this.requirePeer(targetHostId);
      let result: unknown;
      if (!entry.targetTaskId) {
        if(entry.deliveryDeadline && !entry.cancellationPending && Date.now()>=entry.deliveryDeadline) throw new ServiceError(504,"timeout");
        const route={peer:targetHostId,target:entry.targetAgentId,scope:"chat:"+entry.conversationId};
        this.mail.append(route,{id,author:entry.agentId,content:entry.message,request:true},entry.artifactIds);
        await this.mail.ready(route,id,{sourceName:entry.sourceName,ancestors:entry.ancestors,
          dispatch:entry.dispatch,manual:entry.manual,expectsReply:entry.expectsReply,cancel:entry.cancellationPending});
        result=await call(entry.cancellationPending?"cancel":"status",{id});
      } else if (entry.cancellationPending) {
        for (const item of entry.followUps) if (item.delivered && !item.finished) {
          const outcome = snapshot.parse(await call("cancel", { id: item.actionId }));
          if (terminal.has(outcome.status)) this.settleFollowUp(id, item.actionId, await this.localResult(entry,item.actionId,outcome));
        }
        result = await call("cancel", { id });
      } else if (entry.retryAttempt !== undefined) result = await call("retry", { id, attemptCount: entry.retryAttempt });
      else {
        const item = entry.followUps.find(f=>!f.finished && !f.delivered) ?? entry.followUps.find(({ finished }) => !finished);
        if (item) {
          if (!item.delivered) {
            try {
              if(item.deliveryDeadline && item.deliveryDeadline<=Date.now()) throw new ServiceError(504,"timeout");
              await this.mail.ready({peer:targetHostId,target:entry.targetAgentId,scope:"chat:"+entry.conversationId},item.actionId,{});
            } catch (e) {
              if(!item.deliveryDeadline) throw e;
              const current=this.requireOutgoing(id);
              const failure=e instanceof ServiceError && e.statusCode===504 ? "timeout" : e instanceof ServiceError && e.statusCode===503 ? "offline" : "rejected";
              this.save({...current,followUps:current.followUps.map(f=>f.actionId===item.actionId?{...f,finished:true,failure}:f)});
              return;
            }
            const current = this.get(id);
            if (current) this.save({ ...current, followUps: current.followUps.map((followUp) => followUp.actionId === item.actionId
              ? { ...followUp, delivered: true, finished: false } : followUp) });
          }
          const outcome = snapshot.parse(await call("status", { id: item.actionId }));
          if (terminal.has(outcome.status)) this.settleFollowUp(id, item.actionId, await this.localResult(entry,item.actionId,outcome));
        }
        if (!terminal.has(entry.status)) result = await call("status", { id });
      }
      if (result !== undefined) this.applySnapshot(entry, await this.localResult(entry,id,snapshot.parse(result)));
    } catch (error) {
      const unconfirmed=entry.deliveryDeadline && !entry.targetTaskId && !entry.cancellationPending;
      if (error instanceof ServiceError && (unconfirmed || [400, 403, 404, 409, 413].includes(error.statusCode))) {
        this.journal.commit((append) => {
          const current = this.get(id);
          if (!current) return;
          const now = new Date().toISOString();
          this.save({ ...current, status: terminal.has(current.status) ? current.status : "FAILED", updatedAt: now,
            errorMessage: error.statusCode===504?"timeout":error.statusCode===503?"offline":error.message, approvals: [], cancellationPending: false, retryAttempt: undefined,
            followUps: current.followUps.map((item) => ({ ...item, finished: true })) });
          append({ id: randomUUID(), type: "workspace_updated", conversationId: current.conversationId, payload: {}, createdAt: now });
        });
      }
    }
  }

  private async localResult(entry:Outgoing,request:string,state:Snapshot):Promise<Snapshot>{
    const peer=entry.targetHostId;
    const workspace=this.requirePeer(peer);
    if(state.answer){
      const answer=answerRef.parse(state.answer);
      const chunks:Buffer[]=[];
      for(let offset=0;offset<answer.size;offset+=answerChunk){
        const packet=z.object({bytes:z.string().max(21848)}).parse(
          await this.hosts.call(peer,"result_file",{id:request,answer,offset}));
        const directory=this.hosts.connectorDirectory();
        if(directory.workspace!==workspace || !directory.peers.some(p=>p.id===peer))
          throw new ServiceError(403,"Pairing revoked");
        const bytes=Buffer.from(packet.bytes,"base64");
        if(bytes.length!==Math.min(answer.size-offset,answerChunk))throw new ServiceError(409,"Incomplete answer");
        chunks.push(bytes);
      }
      const content=Buffer.concat(chunks);
      if(createHash("sha256").update(content).digest("hex")!==answer.hash)
        throw new ServiceError(409,"Answer changed during transfer");
      state={...state,content:content.toString("utf8")};
    }
    const artifacts=[];
    for(const file of state.artifacts){
      const key=[workspace,peer,request,file.id];
      const prior=this.database.sqlite.prepare("SELECT local FROM mail_result_files WHERE workspace=? AND peer=? AND request=? AND remote=?").get(...key);
      if(prior){
        artifacts.push(this.artifacts.read(String(prior.local)).artifact);
        continue;
      }
      const packet=z.object({bytes:z.string().max(5592408),hash:z.string().length(64)}).parse(
        await this.hosts.call(peer,"result_file",{id:request,file:file.id}));
      const directory=this.hosts.connectorDirectory();
      if(workspace!==directory.workspace || !directory.peers.some(p=>p.id===peer))throw new ServiceError(403,"Pairing revoked");
      const bytes=Buffer.from(packet.bytes,"base64");
      if(bytes.length!==file.sizeBytes || createHash("sha256").update(bytes).digest("hex")!==packet.hash)
        throw new ServiceError(422,"Damaged result");
      artifacts.push(this.database.transaction(()=>{
        const local=this.artifacts.importArtifact(file.name,file.kind,bytes,file.mimeType,maxChatAttachmentBytes);
        this.database.sqlite.prepare("INSERT INTO mail_result_files VALUES(?,?,?,?,?)").run(...key,local.id);
        return local;
      }));
    }
    return {...state,artifacts};
  }

  private applySnapshot(sent: Outgoing, snapshot: Snapshot): void {
    this.journal.commit((append) => {
      const current = this.get(sent.id);
      if (!current) return;
      if (snapshot.attemptCount < current.attemptCount || (current.targetTaskId && current.targetTaskId!==snapshot.taskId)) return;
      const source=current.sourceTaskId ?? (current.originRunId && this.database.getTaskRun(current.originRunId)?.taskId);
      if(source && snapshot.usage && !current.manual) {
        savePeerUsage(this.database.sqlite,current.id,source,current.targetHostId,snapshot.usage);
      }
      const status = snapshot.status;
      const entry: Outgoing = {
        ...current, targetTaskId: snapshot.taskId, targetConversationId: snapshot.conversationId ?? undefined,
        status, attemptCount: snapshot.attemptCount, maxAttempts: snapshot.maxAttempts, errorMessage: snapshot.errorMessage ?? undefined,
        approvals: snapshot.approvals,
        retryAttempt: sent.retryAttempt === current.retryAttempt ? undefined : current.retryAttempt,
        cancellationPending: terminal.has(status) ? false : current.cancellationPending,
      };
      const origin = this.database.getConversation(entry.conversationId);
      if (origin?.agentId === entry.agentId && status === "COMPLETED" && (snapshot.content?.trim() || snapshot.artifacts.length) &&
          !entry.manual && entry.expectsReply && !entry.explicitReply && !snapshot.manualReply &&
          (entry.repliedAttempt !== entry.attemptCount || current.status !== status)) {
        const reply = this.publishResult(append, origin, entry, snapshot);
        entry.repliedAttempt = entry.attemptCount;
        this.recordReply(entry, reply.id);
        if (entry.respondToReply && status === "COMPLETED") this.tasks.respondToAssistantReply(reply,entry.manual ? entry.originRunId : undefined);
      }
      this.acknowledgeOutcome(entry, entry.id, status, !!entry.explicitReply || entry.repliedAttempt === entry.attemptCount);
      if (JSON.stringify(entry) !== JSON.stringify(current)) {
        const now = new Date().toISOString();
        this.save({ ...entry, updatedAt: now });
        append({ id: randomUUID(), type: "workspace_updated", conversationId: origin?.id, payload: {}, createdAt: now });
      }
    });
  }

  private settleFollowUp(id: string, actionId: string, outcome: Snapshot): void {
    this.journal.commit((append) => {
      const current = this.get(id);
      const item = current?.followUps.find(item => item.actionId === actionId);
      if (!current || !item || item.finished) return;
      const origin = this.database.getConversation(current.conversationId);
      // Terminal status acknowledges execution only. An explicit reply can
      // arrive on either side of the status poll and owns its own receipt.
      const result = origin?.agentId === current.agentId && !this.database.getThread(origin.id)?.archivedAt &&
        !current.manual && !item.replyMessageId && !outcome.manualReply && outcome.status === "COMPLETED" &&
        (outcome.content?.trim() || outcome.artifacts.length)
        ? this.publishResult(append, origin, current, outcome, actionId) : undefined;
      item.finished = true;
      item.outcome = outcome.status;
      current.updatedAt = new Date().toISOString();
      if (result) this.recordReply(current, result.id, item);
      this.save(current);
      append({ id: randomUUID(), type: "workspace_updated", conversationId: origin?.id, payload: {}, createdAt: current.updatedAt });
      this.acknowledgeOutcome(current, actionId, outcome.status, !!item.replyMessageId);
      if (current.respondToReply && outcome.status === "COMPLETED" && result) this.tasks.respondToAssistantReply(result,current.manual ? current.originRunId : undefined);
    });
  }

  private resultText(snapshot: Snapshot) {
    return snapshot.content?.trim() || snapshot.errorMessage || {
      COMPLETED: "The Bot finished this task.", FAILED: "The Bot could not complete this task.", CANCELLED: "The task was cancelled.",
    }[snapshot.status as "COMPLETED" | "FAILED" | "CANCELLED"];
  }

  private publishResult(append: Parameters<AssistantMessaging["publishMessage"]>[0], origin: Conversation, entry: Outgoing, snapshot: Snapshot, requestId = entry.id) {
    const target = snapshot.resultConversationId ?? snapshot.conversationId;
    return this.assistants.publishMessage(append, origin, {
      ...this.interaction(entry, "reply"), requestId,
      peerConversationId: target ? workspaceItemId(entry.targetHostId, target) : undefined,
      peerMessageId: snapshot.resultMessageId && workspaceItemId(entry.targetHostId, snapshot.resultMessageId),
    }, this.resultText(snapshot),
      new Date().toISOString(), { artifacts: snapshot.artifacts });
  }

  private interaction(entry: Outgoing, kind: "sent" | "reply"): AssistantInteraction {
    return {
      requestId: entry.id, workspaceDelegationId: entry.id, kind,
      peerName: entry.targetName, peerAgentId: workspaceItemId(entry.targetHostId, entry.targetAgentId),
      peerConversationId: entry.targetConversationId && workspaceItemId(entry.targetHostId, entry.targetConversationId),
    };
  }

  private receipt(entry: Outgoing, duplicate=false) {
    return { accepted: true, requestId: entry.id, taskId: entry.id, priority: true, status: entry.status, ...(duplicate && {duplicate}) };
  }

  private selectArtifacts(conversationId: string, ids: string[], floor: number) {
    if (ids.length === 0) return [];
    const selected = [...new Set(ids)];
    if (this.database.conversationArtifactIds(conversationId, floor, selected).size !== selected.length) {
      throw new ServiceError(404, "An attachment is outside the source conversation");
    }
    return selected.map((id) => this.artifacts.read(id).artifact);
  }

  private sameAttachments(ids: string[], incoming: z.infer<typeof attachment>[]) {
    return ids.length === incoming.length && ids.every((id, index) => {
      const { artifact, content } = this.artifacts.read(id);
      const file = incoming[index];
      return file.name === artifact.name && file.kind === artifact.kind && file.mimeType === artifact.mimeType &&
        content.equals(Buffer.from(file.bytes, "base64"));
    });
  }

  private exportArtifacts(ids: string[]): z.infer<typeof attachment>[] {
    const encoded=ids.map((id) => {
      const { artifact, content } = this.artifacts.read(id);
      return { name: artifact.name, mimeType: artifact.mimeType, kind: artifact.kind, bytes: content.toString("base64") };
    });
    // Reserve space for the bounded UTF-8 message, route and RPC envelope.
    if(Buffer.byteLength(JSON.stringify(encoded))+65536>workspacePayloadLimit)
      throw new ServiceError(413,"Attachments exceed the workspace payload limit");
    return encoded;
  }

  private importArtifacts(attachments: z.infer<typeof attachment>[]): string[] {
    return attachments.map(({ name, kind, mimeType, bytes }) =>
      this.artifacts.importArtifact(name, kind, Buffer.from(bytes, "base64"), mimeType, maxChatAttachmentBytes).id);
  }

  private records(conversationId?: string): Outgoing[] {
    const query = conversationId ? this.database.sqlite.prepare("SELECT state FROM workspace_outgoing WHERE conversation_id = ? ORDER BY rowid DESC")
      .all(conversationId) : this.database.sqlite.prepare("SELECT state FROM workspace_outgoing ORDER BY rowid").all();
    return query.map(({ state }) => JSON.parse(String(state)) as Outgoing);
  }

  private get(id: string): Outgoing | undefined {
    const row = this.database.sqlite.prepare("SELECT state FROM workspace_outgoing WHERE id = ?").get(id);
    return typeof row?.state === "string" ? JSON.parse(row.state) as Outgoing : undefined;
  }

  private requireOutgoing(id: string): Outgoing {
    const result = this.get(id);
    if (!result) throw new ServiceError(404, "Workspace delegation not found");
    return result;
  }

  private save(entry: Outgoing): void {
    this.database.sqlite.prepare("UPDATE workspace_outgoing SET state = ? WHERE id = ?").run(JSON.stringify(entry), entry.id);
  }
}

function stableFollowUpId(runId: string, input: SendAssistantMessage): string {
  if(input.requestId) return input.requestId;
  const hex = createHash("sha256").update(JSON.stringify([runId, input.taskId, input.message, input.artifactIds])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
