import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, Task, TaskRun } from "@entra/contracts";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssistantMessaging,
  EventJournal,
  interactionMessageId,
  replyFingerprint,
} from "../src/index.js";

const now = "2026-12-24T02:40:40.000Z";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "entra-reply-core-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new EntraDatabase();
  cleanups.push(() => db.close());
  const files = new LocalFileStore(dir);
  const journal = new EventJournal(db);
  const messaging = new AssistantMessaging(db, journal, files);

  const upsertProvider = (id: string, status: "ready" | "unavailable" = "ready") =>
    db.upsertProvider({
      id,
      name: id,
      kind: "simulated",
      command: "",
      args: [],
      isolatedHomeDir: "",
      isolationMode: "l1-home",
      status,
      updatedAt: now,
      capabilities: {
        nativeSystemPrompt: true,
        projectInstructions: false,
        supportsResume: false,
        supportsSteer: false,
        supportsMcp: false,
        supportsMediaInput: false,
        reportsCacheMetrics: false,
      },
    });

  upsertProvider("ready", "ready");
  upsertProvider("offline", "unavailable");

  const makeAgent = (id: string, overrides: Partial<{ workspacePath: string; projectId: string | null; status: "idle" | "paused"; providerId: string }> = {}) =>
    db.upsertAgent({
      id,
      name: id,
      providerId: overrides.providerId ?? "ready",
      description: "",
      role: "",
      workspacePath: overrides.workspacePath ?? "/workspace",
      projectId: overrides.projectId ?? null,
      memoryScopes: [],
      skillScopes: [],
      toolPermissions: [],
      status: overrides.status ?? "idle",
      createdAt: now,
      updatedAt: now,
    });

  const sender = makeAgent("sender");
  const recipient = makeAgent("recipient");
  const bystander = makeAgent("bystander");

  const senderConv = db.upsertConversation({
    id: "sender-main",
    agentId: sender.id,
    title: "Sender Main",
    workspacePath: sender.workspacePath,
    projectId: sender.projectId,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });
  const recipientConv = db.upsertConversation({
    id: "recipient-main",
    agentId: recipient.id,
    title: "Recipient Main",
    workspacePath: recipient.workspacePath,
    projectId: recipient.projectId,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });
  const bystanderConv = db.upsertConversation({
    id: "bystander-main",
    agentId: bystander.id,
    title: "Bystander Main",
    workspacePath: bystander.workspacePath,
    projectId: bystander.projectId,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });

  const makeTaskAndRun = (
    agentId: string,
    conversationId: string,
    status: Task["status"] = "RUNNING",
  ): { task: Task; run: TaskRun } => {
    const taskId = randomUUID();
    const runId = randomUUID();
    const task = db.upsertTask({
      id: taskId,
      conversationId,
      agentId,
      title: "Fixture task",
      description: "Fixture",
      status,
      priority: "medium",
      attemptCount: 1,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    const run = db.upsertTaskRun({
      id: runId,
      taskId,
      conversationId,
      agentId,
      providerId: "ready",
      attempt: 1,
      status: status === "COMPLETED" ? "COMPLETED" : "RUNNING",
      traceMetrics: null,
      traceSteps: [],
      artifacts: [],
      startedAt: now,
    });
    if (status === "RUNNING") {
      const conv = db.getConversation(conversationId)!;
      db.upsertConversation({ ...conv, activeRunId: runId });
    }
    return { task, run };
  };

  const seedIncoming = (options: { expectsReply?: boolean; manual?: boolean; status?: Task["status"] } = {}) => {
    const requestId = randomUUID();
    const senderTurn = makeTaskAndRun(sender.id, senderConv.id, "COMPLETED");
    const requestTask = makeTaskAndRun(recipient.id, recipientConv.id, options.status ?? "RUNNING");
    const record = db.createAssistantMessage({
      id: requestId,
      dedupeKey: `dedupe-${requestId}`,
      senderRunId: senderTurn.run.id,
      recipientAgentId: recipient.id,
      recipientProjectId: recipient.projectId ?? null,
      recipientWorkspacePath: recipient.workspacePath,
      body: "Please inspect status",
      artifactIds: [],
      taskId: requestTask.task.id,
      route: "message",
      expectsReply: options.expectsReply ?? true,
      createdAt: now,
    });
    if (options.manual ?? true) {
      db.sqlite.prepare("INSERT OR IGNORE INTO manual_messages VALUES (?)").run(requestId);
    }
    const received = db.upsertMessage({
      id: interactionMessageId(recipientConv.id, requestId, "received"),
      conversationId: recipientConv.id,
      role: "system",
      content: `← ${sender.name}\nPlease inspect status`,
      createdAt: now,
      assistantInteraction: {
        requestId,
        kind: "received",
        peerAgentId: sender.id,
        peerName: sender.name,
        peerConversationId: senderConv.id,
      },
    });
    return { requestId, record, senderTurn, requestTask, received };
  };

  const artifact = (name: string): ArtifactRef => ({
    id: randomUUID(),
    name,
    kind: "file",
    mimeType: "text/plain",
    sizeBytes: 4,
    relativePath: name,
  });

  return {
    db,
    messaging,
    sender,
    recipient,
    bystander,
    senderConv,
    recipientConv,
    bystanderConv,
    makeTaskAndRun,
    seedIncoming,
    artifact,
  };
}

describe("replyFingerprint and claimReplyOutcome", () => {
  it("distinguishes claimed, duplicate (including reordered attachments), and conflict", () => {
    const { messaging, seedIncoming } = createFixture();
    const { requestId, requestTask } = seedIncoming();
    const taskId = requestTask.task.id;
    const f1 = randomUUID();
    const f2 = randomUUID();

    expect(replyFingerprint("ok", [f2, f1])).toBe(replyFingerprint("ok", [f1, f2]));
    expect(messaging.claimReplyOutcome(taskId, requestId, "ok", undefined, [f2, f1])).toBe("claimed");
    expect(messaging.claimReplyOutcome(taskId, requestId, "ok", undefined, [f1, f2])).toBe("duplicate");
    expect(messaging.claimReply(taskId, requestId, "ok", undefined, [f1, f2])).toBe(true);

    expect(messaging.claimReplyOutcome(taskId, requestId, "different", undefined, [f1, f2])).toBe("conflict");
    expect(messaging.claimReplyOutcome(taskId, requestId, "ok", undefined, [f1])).toBe("conflict");
    expect(messaging.claimReplyOutcome(taskId, randomUUID(), "ok", undefined, [f1, f2])).toBe("conflict");
    expect(messaging.claimReply(taskId, requestId, "different", undefined, [f1, f2])).toBe(false);
  });
});

describe("AssistantMessaging.replyMessage", () => {
  it("delivers from resumed main chat once, deduplicates identical retries, and reports conflicts safely", () => {
    const { db, messaging, sender, senderConv, recipient, recipientConv, makeTaskAndRun, seedIncoming, artifact } =
      createFixture();
    const { requestId } = seedIncoming({ manual: true, expectsReply: true });
    const resumed = makeTaskAndRun(recipient.id, recipientConv.id, "RUNNING");
    const a = artifact("a.txt");
    const b = artifact("b.txt");

    const first = messaging.replyMessage(resumed.run, requestId, "verified", [b, a], { target: sender.id });
    expect(first).toEqual({
      status: "delivered",
      delivered: true,
      retryable: false,
      canWatchPresence: false,
      requestId,
      botId: sender.id,
    });

    const dup = messaging.replyMessage(resumed.run, requestId, "verified", [a, b], { target: sender.id });
    expect(dup).toMatchObject({
      status: "duplicate",
      delivered: true,
      retryable: false,
      reason: "duplicate_reply",
      requestId,
      botId: sender.id,
    });
    expect(dup.deliveryId).toBeUndefined();

    const conflict = messaging.replyMessage(resumed.run, requestId, "new content", [a, b], { target: sender.id });
    expect(conflict).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      canWatchPresence: false,
      reason: "reply_content_conflict",
      existingStatus: "delivered",
      requestId,
      botId: sender.id,
    });
    expect(conflict.deliveryId).toBeUndefined();
    expect(conflict.nextStep).toMatch(/without replyTo/u);
    const replies = db.listMessages(senderConv.id).filter(m => m.assistantInteraction?.kind === "reply");
    expect(replies).toHaveLength(1);
    const notices = db.listMessages(recipientConv.id).filter(m => m.assistantInteraction?.kind === "sent");
    expect(notices).toMatchObject([{
      assistantInteraction: { requestId, peerAgentId: sender.id, peerMessageId: replies[0].id },
    }]);
    expect(notices[0].assistantInteraction?.traceRunId).toBeUndefined();
    expect(notices[0].content).not.toContain("verified");
    expect(replies[0].content).toContain("verified");
    expect(replies[0].content).not.toContain("new content");
  });

  it("reports offline conflict without losing original reply and allows original retry once online", () => {
    const { db, messaging, sender, senderConv, recipient, recipientConv, makeTaskAndRun, seedIncoming } = createFixture();
    const { requestId } = seedIncoming({ manual: true, expectsReply: true });
    const resumed = makeTaskAndRun(recipient.id, recipientConv.id, "RUNNING");
    db.upsertAgent({ ...sender, status: "paused" });

    const offline = messaging.replyMessage(resumed.run, requestId, "first answer", [], { target: sender.id });
    expect(offline).toMatchObject({
      status: "offline",
      delivered: false,
      retryable: true,
      canWatchPresence: true,
      reason: "peer_offline",
      requestId,
      botId: sender.id,
    });
    expect(offline.deliveryId).toBeUndefined();

    const conflict = messaging.replyMessage(resumed.run, requestId, "second answer", [], { target: sender.id });
    expect(conflict).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      reason: "reply_content_conflict",
      existingStatus: "offline",
      requestId,
      botId: sender.id,
    });
    expect(conflict.deliveryId).toBeUndefined();
    expect(db.listMessages(senderConv.id)).toHaveLength(0);
    expect(db.listMessages(recipientConv.id).some(m => m.assistantInteraction?.kind === "sent")).toBe(false);

    db.upsertAgent({ ...sender, status: "idle" });
    const retried = messaging.replyMessage(resumed.run, requestId, "first answer", [], { target: sender.id });
    expect(retried).toMatchObject({ status: "delivered", delivered: true, requestId, botId: sender.id });
    expect(db.listMessages(senderConv.id).filter(m => m.assistantInteraction?.kind === "reply")).toHaveLength(1);
  });

  it("returns safe rejection reasons for inactive run, unauthorized caller, target mismatch, no-reply, cancelled, and archived origin", () => {
    const { db, messaging, sender, senderConv, recipient, recipientConv, bystander, bystanderConv, makeTaskAndRun, seedIncoming } =
      createFixture();
    const { requestId, requestTask } = seedIncoming({ manual: true, expectsReply: true });
    const inactive = makeTaskAndRun(recipient.id, recipientConv.id, "COMPLETED");
    expect(messaging.replyMessage(inactive.run, requestId, "x")).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      reason: "run_inactive",
    });

    const other = makeTaskAndRun(bystander.id, bystanderConv.id, "RUNNING");
    const unauth = messaging.replyMessage(other.run, requestId, "x");
    expect(unauth).toMatchObject({ status: "rejected", retryable: false, reason: "reply_not_authorized" });
    expect(unauth.botId).toBeUndefined();
    expect(unauth.existingStatus).toBeUndefined();

    const active = makeTaskAndRun(recipient.id, recipientConv.id, "RUNNING");
    const mismatch = messaging.replyMessage(active.run, requestId, "x", [], { target: bystander.id });
    expect(mismatch).toMatchObject({ status: "rejected", retryable: false, reason: "reply_target_mismatch" });
    expect(mismatch.botId).toBeUndefined();

    const noReply = seedIncoming({ manual: true, expectsReply: false, status: "COMPLETED" });
    const noReplyRes = messaging.replyMessage(active.run, noReply.requestId, "x", [], { target: sender.id });
    expect(noReplyRes).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "reply_not_expected",
      requestId: noReply.requestId,
      botId: sender.id,
    });

    const auto = seedIncoming({ manual: false, expectsReply: true, status: "COMPLETED" });
    expect(messaging.replyMessage(active.run, auto.requestId, "x", [], { target: sender.id })).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "automatic_return",
    });

    db.upsertTask({ ...requestTask.task, status: "CANCELLED" });
    expect(messaging.replyMessage(active.run, requestId, "x", [], { target: sender.id })).toMatchObject({
      status: "cancelled",
      delivered: false,
      retryable: false,
      reason: "request_cancelled",
    });

    const archivedOrigin = seedIncoming({ manual: true, expectsReply: true, status: "COMPLETED" });
    db.archiveThread(senderConv.id, now);
    expect(messaging.replyMessage(active.run, archivedOrigin.requestId, "x", [], { target: sender.id })).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "origin_unavailable",
    });
  });

  it("hides existing reply status and blocks reply when recipient access is revoked while sender stays online", () => {
    const scenarios = ["workspacePath", "projectId", "paused", "archived", "floor"] as const;
    for (const mode of scenarios) {
      const { db, messaging, sender, recipient, recipientConv, bystander, makeTaskAndRun, seedIncoming } = createFixture();
      const { requestId, received } = seedIncoming({ manual: true, expectsReply: true });
      const active = makeTaskAndRun(recipient.id, recipientConv.id, "RUNNING");

      // Deliver a valid reply before revoking recipient access.
      expect(messaging.replyMessage(active.run, requestId, "initial", [], { target: sender.id })).toMatchObject({
        status: "delivered",
      });

      if (mode === "workspacePath") db.upsertAgent({ ...recipient, workspacePath: "/moved" });
      if (mode === "projectId") db.upsertAgent({ ...recipient, projectId: "other-project" });
      if (mode === "paused") db.upsertAgent({ ...recipient, status: "paused" });
      if (mode === "archived") db.archiveThread(recipientConv.id, now);

      const floor = mode === "floor" ? received.seq : 0;
      const expectedReason = mode === "floor" ? "reply_not_authorized" : "reply_permission_revoked";
      const res = messaging.replyMessage(active.run, requestId, "initial", [], { target: sender.id, floor });
      expect(res, mode).toMatchObject({
        status: "rejected",
        delivered: false,
        retryable: false,
        reason: expectedReason,
      });
      expect(res.existingStatus, mode).toBeUndefined();
      expect(res.deliveryId, mode).toBeUndefined();
      expect(res.existingDeliveryId, mode).toBeUndefined();

      if (mode !== "floor") {
        // Mismatched target during revocation must not confirm request existence.
        const probed = messaging.replyMessage(active.run, requestId, "initial", [], { target: bystander.id, floor });
        expect(probed, mode).toMatchObject({ status: "rejected", reason: "reply_not_authorized" });
        expect(probed.existingStatus, mode).toBeUndefined();
      }
    }
  });
});
