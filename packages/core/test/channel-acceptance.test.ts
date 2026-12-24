import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@entra/contracts";
import { ProviderRegistry, SimulatedProviderDriver } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentService,
  AssistantMessaging,
  ChannelService,
  ConversationService,
  EventJournal,
  ExecutionCoordinator,
  RunArtifacts,
  TaskEngine,
} from "../src/index.js";
import { acceptLocalReport } from "../src/local-review.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function parseChannelContext(text: string): { id: string; agentId: string; members: { id: string; name: string }[]; request: { content: string; seq: number } } | undefined {
  const match = /<channel_context>\n([^\n]+)\n<\/channel_context>/u.exec(text);
  return match ? JSON.parse(match[1]) : undefined;
}

async function setupUnified() {
  const directory = mkdtempSync(join(tmpdir(), "entra-channel-accept-"));
  const files = new LocalFileStore(join(directory, "data"));
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const db = new EntraDatabase(join(directory, "entra.sqlite"), { files });
  const driver = new SimulatedProviderDriver({ isolatedHomeDir: files.resolvePath("homes", "simulated"), tokenDelayMs: 0 });
  const agents = new AgentService(db, files, {
    simulatedProviders: true,
    registry: new ProviderRegistry([driver]),
    trustedWorkspaces: [directory],
  });
  const journal = new EventJournal(db);
  const artifacts = new RunArtifacts(files);
  let engine!: TaskEngine;
  const channels = new ChannelService(db, journal, () => engine, artifacts);
  const assistantMessaging = new AssistantMessaging(db, journal, files, (reply) => engine.respondToAssistantReply(reply));
  const execution = new ExecutionCoordinator(db, agents, journal, {
    channels,
    assistantMessaging,
    worktrees: false,
    onConversationReleased: (id) => engine.drainQueued(id),
  });
  await agents.initialize();
  const conversations = new ConversationService(db, agents, execution);
  engine = new TaskEngine(db, journal, conversations, undefined, assistantMessaging, channels);
  cleanups.push(async () => {
    await execution.shutdown();
    engine.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const reviewer = agents.createAgent({ name: "Reviewer", providerId: "simulated", workspacePath: workspace });
  const peer = agents.createAgent({ name: "Peer", providerId: "simulated", workspacePath: workspace });
  return { db, files, agents, driver, conversations, engine, journal, channels, assistantMessaging, execution, reviewer, peer };
}

function waitForStatus(engine: TaskEngine, id: string, status: Task["status"]) {
  return vi.waitFor(
    () => {
      const task = engine.getTask(id);
      expect(task.status, `task ${id} error=${task.errorMessage}`).toBe(status);
      return task;
    },
    { interval: 5, timeout: 4000 },
  );
}

describe("Channel acceptance decoupling and discussion controls", () => {
  it.each(["before", "simultaneous", "after"] as const)(
    "automatically wakes and accepts a workspace result arriving %s the 10th Bot reply",
    async (timing) => {
      const ctx = await setupUnified();
      const { db, channels, conversations, engine, assistantMessaging, reviewer, peer, driver } = ctx;
      const room = channels.create({ title: `Timing-${timing}`, instructions: "", memberIds: [reviewer.id, peer.id] }, conversations);
      const revThread = db.channelMemberThreads(room.id).find((m) => m.agentId === reviewer.id)!.threadId;
      const workerGate = Promise.withResolvers<void>();
      let workTaskId = "";
      let dispatchTaskId = "";
      let acceptedInfo: { taskId: string; revision: number; messageId: string; noticeId: string } | undefined;

      const origPrompt = driver.prompt.bind(driver);
      vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
        const run = input.runId ? db.getTaskRun(input.runId) : undefined;
        const delivery = run ? db.getChannelDelivery(run.taskId) : undefined;
        const channelCtx = parseChannelContext(input.text);

        if (delivery?.reviewNoticeId && run) {
          const match = /<workspace_results>\n([^\n]+)\n<\/workspace_results>/u.exec(input.text);
          expect(match, "acceptance turn must receive workspace_results").toBeTruthy();
          const [row] = JSON.parse(match![1]);
          acceptedInfo = {
            taskId: row.taskId,
            revision: row.revision,
            messageId: row.messageId,
            noticeId: delivery.reviewNoticeId,
          };
          const tools = channels.tools(run)!;
          ctx.journal.commit((append) => {
            const posted = tools.post(`Accepted rev ${row.revision}`, true);
            assistantMessaging.recordReport(
              delivery.reviewNoticeId!,
              { ...posted, role: "assistant", conversationId: revThread, replyToMessageId: delivery.reviewNoticeId!, traceSteps: [], a2uiSurfaces: [] },
              append,
              new Set([delivery.reviewNoticeId!]),
              [{ taskId: row.taskId, revision: row.revision, messageId: row.messageId }],
            );
          });
          return origPrompt(sessionId, { ...input, text: "accepted" });
        }
        if (delivery && run && channelCtx?.agentId === reviewer.id && channelCtx.request.content === "Start work" && !workTaskId) {
          dispatchTaskId = run.taskId;
          const wsTools = assistantMessaging.tools(run, 0, conversations, engine)!;
          const created = await wsTools.startTask!({ title: "Delayed check", description: "Hold worker output", newWorkspace: "Delayed" });
          workTaskId = created.taskId;
          channels.tools(run)!.post("Reply 1", true);
          return origPrompt(sessionId, { ...input, text: "dispatched" });
        }
        if (!delivery && input.text.includes("Hold worker output")) {
          await workerGate.promise;
          return origPrompt(sessionId, { ...input, text: "worker finished" });
        }
        if (delivery && run && channelCtx?.agentId === reviewer.id && channelCtx.request.content === "Send 10th") {
          if (timing === "simultaneous") {
            workerGate.resolve();
            await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM review_notices WHERE task_id=?").get(workTaskId)).toBeTruthy(), { timeout: 4000 });
          }
          channels.tools(run)!.post("Reply 10", true);
          return origPrompt(sessionId, { ...input, text: "tenth" });
        }
        return origPrompt(sessionId, { ...input, text: "ok" });
      });

      try {
        const round = channels.send(room.id, { content: "Start work", targetAgentIds: [reviewer.id] });
        await vi.waitFor(() => expect(workTaskId).toBeTruthy(), { timeout: 4000 });
        await waitForStatus(engine, dispatchTaskId, "COMPLETED");
        await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 4000 });

        const targetCount = timing === "after" ? 10 : timing === "simultaneous" ? 8 : 9;
        const currentUsed = channels.read(room.id).discussion!.used;
        ctx.journal.commit(() => {
          for (let i = currentUsed + 1; i <= targetCount; i++) {
            db.appendChannelMessage({
              id: `reply-${timing}-${i}`,
              channelId: room.id,
              authorAgentId: i % 2 === 0 ? peer.id : reviewer.id,
              content: `Reply ${i}`,
              replyToMessageId: round.message.id,
              createdAt: new Date().toISOString(),
              artifacts: [],
              audience: { kind: "open", targets: [], root: round.message.id, depth: 1 },
            });
          }
        });
        expect(channels.read(room.id).discussion!.used).toBe(targetCount);

        if (timing === "before") {
          workerGate.resolve();
          await vi.waitFor(() => expect(acceptedInfo?.taskId).toBe(workTaskId), { timeout: 4000 });
          ctx.journal.commit(() => {
            db.appendChannelMessage({
              id: "reply-before-10",
              channelId: room.id,
              authorAgentId: peer.id,
              content: "Reply 10",
              replyToMessageId: round.message.id,
              createdAt: new Date().toISOString(),
              artifacts: [],
              audience: { kind: "open", targets: [], root: round.message.id, depth: 1 },
            });
          });
        } else if (timing === "simultaneous") {
          const tenthPrompt = db.appendChannelMessage({
            id: `tenth-trigger-${timing}`,
            channelId: room.id,
            authorAgentId: peer.id,
            content: "Send 10th",
            replyToMessageId: round.message.id,
            createdAt: new Date().toISOString(),
            artifacts: [],
            audience: { kind: "direct", targets: [{ id: reviewer.id, name: "Reviewer" }], root: round.message.id, depth: 1 },
          });
          db.sqlite
            .prepare("INSERT INTO channel_wakes(thread,root,prompt,bound,depth) VALUES(?,?,?,?,1)")
            .run(revThread, round.message.id, tenthPrompt.id, tenthPrompt.seq);
          ctx.journal.commit(() => {
            (channels as unknown as { pump: (c: typeof room, a: string, t: string) => void }).pump(room, reviewer.id, revThread);
          });
          await vi.waitFor(() => expect(acceptedInfo?.taskId).toBe(workTaskId), { timeout: 4000 });
        } else {
          ctx.journal.commit(() => {
            const now = new Date().toISOString();
            db.sqlite
              .prepare(
                `INSERT INTO channel_rounds(root,channel_id,bonus_limit,paused_reason,paused_count,paused_limit,paused_at,stopped_at,loop_reset_seq,updated_at)
                 VALUES(?,?,0,'limit_reached',10,10,?,NULL,0,?)
                 ON CONFLICT(root) DO UPDATE SET paused_reason='limit_reached',paused_count=10,paused_limit=10,paused_at=excluded.paused_at,stopped_at=NULL,updated_at=excluded.updated_at`,
              )
              .run(round.message.id, room.id, now, now);
          });
          expect(channels.read(room.id).discussion).toMatchObject({
            pausedReason: "limit_reached",
            used: 10,
            effectiveLimit: 10,
          });
          workerGate.resolve();
          await vi.waitFor(() => expect(acceptedInfo?.taskId).toBe(workTaskId), { timeout: 4000 });
        }

        await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 4000 });
        const workRunId = db.listTaskRuns(workTaskId).at(-1)!.id;
        const workMsgId = db.listRunReplies(workRunId).at(-1)!.id;
        expect(acceptedInfo).toMatchObject({ taskId: workTaskId, revision: 1, messageId: workMsgId });
        expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(workTaskId)?.status).toBe("COMPLETED");
        expect(db.sqlite.prepare("SELECT handled FROM review_inbox WHERE task_id=?").get(workTaskId)?.handled).toBe(1);
        const snapshot = channels.read(room.id);
        expect(snapshot.messages.filter((m) => m.content === "Accepted rev 1")).toHaveLength(1);
        expect(snapshot.discussion?.used).toBe(10);
      } finally {
        workerGate.resolve();
      }
    },
  );

  it("handles a supplement (revision 2) during acceptance at 10/10 without user intervention", async () => {
    const ctx = await setupUnified();
    const { db, channels, conversations, engine, assistantMessaging, reviewer, peer, driver } = ctx;
    const room = channels.create({ title: "Supplement", instructions: "", memberIds: [reviewer.id, peer.id] }, conversations);
    const revThread = db.channelMemberThreads(room.id).find((m) => m.agentId === reviewer.id)!.threadId;
    const gate1 = Promise.withResolvers<void>();
    let workTaskId = "";
    let dispatchTaskId = "";
    const acceptedRevs: number[] = [];

    const origPrompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      const run = input.runId ? db.getTaskRun(input.runId) : undefined;
      const delivery = run ? db.getChannelDelivery(run.taskId) : undefined;
      const channelCtx = parseChannelContext(input.text);

      if (delivery?.reviewNoticeId && run) {
        const [row] = JSON.parse(/<workspace_results>\n([^\n]+)\n<\/workspace_results>/u.exec(input.text)![1]);
        if (row.revision === 1) {
          const wsTools = assistantMessaging.tools(run, 0, conversations, engine)!;
          await wsTools.updateTask!(row.taskId, "Run revision 2 extra check");
          channels.tools(run)!.post("Requested supplement rev 2", true);
          return origPrompt(sessionId, { ...input, text: "supplement requested" });
        }
        acceptedRevs.push(row.revision);
        ctx.journal.commit((append) => {
          const posted = channels.tools(run)!.post("Accepted revision 2", true);
          assistantMessaging.recordReport(
            delivery.reviewNoticeId!,
            { ...posted, role: "assistant", conversationId: revThread, replyToMessageId: delivery.reviewNoticeId!, traceSteps: [], a2uiSurfaces: [] },
            append,
            new Set([delivery.reviewNoticeId!]),
            [{ taskId: row.taskId, revision: row.revision, messageId: row.messageId }],
          );
        });
        return origPrompt(sessionId, { ...input, text: "accepted rev 2" });
      }
      if (delivery && run && channelCtx?.agentId === reviewer.id && channelCtx.request.content === "Dispatch supplement" && !workTaskId) {
        dispatchTaskId = run.taskId;
        const created = await assistantMessaging.tools(run, 0, conversations, engine)!.startTask!({
          title: "Initial check",
          description: "Initial worker run",
          newWorkspace: "Sup",
        });
        workTaskId = created.taskId;
        return origPrompt(sessionId, { ...input, text: "dispatched" });
      }
      if (!delivery && input.text.includes("Initial worker run")) {
        await gate1.promise;
        return origPrompt(sessionId, { ...input, text: "rev 1 result" });
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    try {
      const round = channels.send(room.id, { content: "Dispatch supplement", targetAgentIds: [reviewer.id] });
      await vi.waitFor(() => expect(workTaskId).toBeTruthy(), { timeout: 4000 });
      await waitForStatus(engine, dispatchTaskId, "COMPLETED");

      const supUsed = channels.read(room.id).discussion!.used;
      ctx.journal.commit(() => {
        for (let i = supUsed + 1; i <= 10; i++) {
          db.appendChannelMessage({
            id: `sup-fill-${i}`,
            channelId: room.id,
            authorAgentId: i % 2 === 0 ? peer.id : reviewer.id,
            content: `Fill ${i}`,
            replyToMessageId: round.message.id,
            createdAt: new Date().toISOString(),
            artifacts: [],
            audience: { kind: "open", targets: [], root: round.message.id, depth: 1 },
          });
        }
      });

      gate1.resolve();
      await vi.waitFor(() => expect(acceptedRevs).toEqual([2]), { timeout: 5000 });
      await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 4000 });
      expect(db.sqlite.prepare("SELECT status, revision FROM business_tasks WHERE id=?").get(workTaskId)).toEqual({
        status: "COMPLETED",
        revision: 2,
      });
      expect(channels.read(room.id).discussion?.used).toBe(10);
    } finally {
      gate1.resolve();
    }
  });

  it("does not mis-accept a FOR_REVIEW task on an ordinary reply in a new user round", async () => {
    const ctx = await setupUnified();
    const { db, channels, conversations, engine, assistantMessaging, reviewer, driver } = ctx;
    const room = channels.create({ title: "NoMisaccept", instructions: "", memberIds: [reviewer.id] }, conversations);
    const revThread = db.channelMemberThreads(room.id).find((m) => m.agentId === reviewer.id)!.threadId;
    const gate = Promise.withResolvers<void>();
    let workTaskId = "";
    let dispatchTaskId = "";
    let newRoundSawWorkspaceResults = false;

    const origPrompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      const run = input.runId ? db.getTaskRun(input.runId) : undefined;
      const delivery = run ? db.getChannelDelivery(run.taskId) : undefined;
      const channelCtx = parseChannelContext(input.text);
      if (delivery?.reviewNoticeId) {
        return origPrompt(sessionId, { ...input, text: "pending review not accepted yet" });
      }
      if (delivery && run && channelCtx?.request.content === "Dispatch pending" && !workTaskId) {
        dispatchTaskId = run.taskId;
        const created = await assistantMessaging.tools(run, 0, conversations, engine)!.startTask!({
          title: "Pending review",
          description: "Hold review",
          newWorkspace: "Pending",
        });
        workTaskId = created.taskId;
        return origPrompt(sessionId, { ...input, text: "dispatched" });
      }
      if (!delivery && input.text.includes("Hold review")) {
        await gate.promise;
        return origPrompt(sessionId, { ...input, text: "ready for review" });
      }
      if (delivery && run && channelCtx?.request.content === "User new round") {
        newRoundSawWorkspaceResults = input.text.includes("<workspace_results>");
        channels.tools(run)!.post("Ordinary group reply", true);
        return origPrompt(sessionId, { ...input, text: "ordinary" });
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    try {
      channels.send(room.id, { content: "Dispatch pending", targetAgentIds: [reviewer.id] });
      await vi.waitFor(() => expect(workTaskId).toBeTruthy(), { timeout: 4000 });
      await waitForStatus(engine, dispatchTaskId, "COMPLETED");

      channels.send(room.id, { content: "User new round", targetAgentIds: [reviewer.id] });
      gate.resolve();
      await vi.waitFor(() => expect(db.sqlite.prepare("SELECT notice_id FROM review_notices WHERE task_id=?").get(workTaskId)).toBeTruthy(), { timeout: 4000 });
      await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 6000 });
      expect(newRoundSawWorkspaceResults).toBe(false);

      const ordinaryMessage = channels.read(room.id).messages.find((m) => m.content === "Ordinary group reply")!;
      expect(ordinaryMessage).toBeTruthy();
      const noticeRow = db.sqlite.prepare("SELECT notice_id, revision FROM review_notices WHERE task_id=?").get(workTaskId)!;
      const workMsg = db.sqlite.prepare("SELECT message_id FROM work_results WHERE task_id=? AND revision=?").get(workTaskId, noticeRow.revision)!;
      const ordinaryRun = db.getTaskRun(ordinaryMessage.runId!)!;
      expect(() =>
        acceptLocalReport(
          db.sqlite,
          {
            id: ordinaryMessage.id,
            conversationId: revThread,
            runId: ordinaryRun.id,
            role: "assistant",
            content: ordinaryMessage.content,
            replyToMessageId: String(noticeRow.notice_id),
            traceSteps: [],
            artifacts: [],
            a2uiSurfaces: [],
            createdAt: ordinaryMessage.createdAt,
          },
          new Set([String(noticeRow.notice_id)]),
          [{ taskId: workTaskId, revision: Number(noticeRow.revision), messageId: String(workMsg.message_id) }],
        ),
      ).toThrow(/Stale or unavailable review selection/);
      expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(workTaskId)?.status).toBe("FOR_REVIEW");
      expect(db.sqlite.prepare("SELECT handled FROM review_inbox WHERE task_id=?").get(workTaskId)?.handled).toBe(0);
    } finally {
      gate.resolve();
    }
  });

  it("deduplicates same-revision replays and prevents cross-task mixing during concurrent arrivals", async () => {
    const ctx = await setupUnified();
    const { db, channels, conversations, engine, assistantMessaging, reviewer, driver } = ctx;
    const room = channels.create({ title: "Dedup", instructions: "", memberIds: [reviewer.id] }, conversations);
    const revThread = db.channelMemberThreads(room.id).find((m) => m.agentId === reviewer.id)!.threadId;
    const seenNotices: { taskId: string; noticeId: string }[] = [];
    let taskA = "";
    let taskB = "";
    let dispatchTaskId = "";

    const origPrompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      const run = input.runId ? db.getTaskRun(input.runId) : undefined;
      const delivery = run ? db.getChannelDelivery(run.taskId) : undefined;
      const channelCtx = parseChannelContext(input.text);
      if (delivery?.reviewNoticeId && run) {
        const rows = JSON.parse(/<workspace_results>\n([^\n]+)\n<\/workspace_results>/u.exec(input.text)![1]);
        expect(rows).toHaveLength(1);
        seenNotices.push({ taskId: rows[0].taskId, noticeId: delivery.reviewNoticeId });
        const otherTask = rows[0].taskId === taskA ? taskB : taskA;
        if (otherTask) {
          const otherRes = db.sqlite.prepare("SELECT revision, message_id FROM work_results WHERE task_id=?").get(otherTask);
          if (otherRes) {
            expect(() =>
              ctx.journal.commit((append) => {
                const posted = channels.tools(run)!.post(`Try cross ${otherTask}`, true);
                assistantMessaging.recordReport(
                  delivery.reviewNoticeId!,
                  { ...posted, role: "assistant", conversationId: revThread, replyToMessageId: delivery.reviewNoticeId!, traceSteps: [], a2uiSurfaces: [] },
                  append,
                  new Set([delivery.reviewNoticeId!]),
                  [{ taskId: otherTask, revision: Number(otherRes.revision), messageId: String(otherRes.message_id) }],
                );
              }),
            ).toThrow(/Stale or unavailable review selection/);
          }
        }
        ctx.journal.commit((append) => {
          const posted = channels.tools(run)!.post(`Verified ${rows[0].taskId}`, true);
          assistantMessaging.recordReport(
            delivery.reviewNoticeId!,
            { ...posted, role: "assistant", conversationId: revThread, replyToMessageId: delivery.reviewNoticeId!, traceSteps: [], a2uiSurfaces: [] },
            append,
            new Set([delivery.reviewNoticeId!]),
            [{ taskId: rows[0].taskId, revision: rows[0].revision, messageId: rows[0].messageId }],
          );
        });
        return origPrompt(sessionId, { ...input, text: "verified" });
      }
      if (delivery && run && channelCtx?.request.content === "Dispatch two" && !taskA) {
        dispatchTaskId = run.taskId;
        const ws = assistantMessaging.tools(run, 0, conversations, engine)!;
        taskA = (await ws.startTask!({ title: "Task A", description: "Work A", newWorkspace: "A" })).taskId;
        taskB = (await ws.startTask!({ title: "Task B", description: "Work B", newWorkspace: "B" })).taskId;
        return origPrompt(sessionId, { ...input, text: "dispatched" });
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    channels.send(room.id, { content: "Dispatch two", targetAgentIds: [reviewer.id] });
    await vi.waitFor(() => expect(taskA && taskB).toBeTruthy(), { timeout: 4000 });
    await waitForStatus(engine, dispatchTaskId, "COMPLETED");
    await vi.waitFor(() => expect(seenNotices).toHaveLength(2), { timeout: 5000 });

    const noticeA = db.getMessage(seenNotices.find((s) => s.taskId === taskA)!.noticeId)!;
    const noticeB = db.getMessage(seenNotices.find((s) => s.taskId === taskB)!.noticeId)!;
    engine.respondToAssistantReply(noticeA);
    engine.respondToAssistantReply(noticeA);
    engine.respondToAssistantReply(noticeB);
    channels.send(room.id, { content: "Follow-up ping", targetAgentIds: [reviewer.id] });

    await vi.waitFor(() => expect(channels.read(room.id).pending).toBe(0), { timeout: 4000 });
    expect(seenNotices.map((s) => s.taskId).sort()).toEqual([taskA, taskB].sort());
    expect(db.sqlite.prepare("SELECT count(*) n FROM channel_review_wakes WHERE channel_id=?").get(room.id)?.n).toBe(2);
    expect(channels.read(room.id).messages.filter((m) => m.content === `Verified ${taskA}`)).toHaveLength(1);
    expect(channels.read(room.id).messages.filter((m) => m.content === `Verified ${taskB}`)).toHaveLength(1);
  });

  it("supports continuous mode, raised per-channel limits, continueDiscussion, and isolation", async () => {
    const ctx = await setupUnified();
    const { db, channels, conversations, reviewer, peer, driver } = ctx;
    const limited = channels.create({ title: "Limited", instructions: "", memberIds: [reviewer.id, peer.id] }, conversations);
    const continuous = channels.create(
      { title: "Continuous", instructions: "", memberIds: [reviewer.id, peer.id], discussionMode: "continuous" },
      conversations,
    );
    const raised = channels.create(
      { title: "Raised", instructions: "", memberIds: [reviewer.id, peer.id], discussionLimit: 12 },
      conversations,
    );
    const origPrompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      const c = parseChannelContext(input.text);
      if (c && /^(?:Vary|Step )/u.test(c.request.content)) {
        const run = db.getTaskRun(input.runId!)!;
        const other = c.members.find((entry) => entry.id !== c.agentId)!;
        channels.tools(run)!.post(`Step ${c.request.seq + 1} @${other.name}`, true);
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    channels.send(continuous.id, { content: "Vary start", targetAgentIds: [reviewer.id] });
    await vi.waitFor(() => expect(channels.read(continuous.id).discussion?.pausedReason).toBe("loop_detected"), { timeout: 10000 });
    expect(channels.read(continuous.id).discussion!.used).toBeGreaterThan(10);
    expect(channels.read(continuous.id).discussion!.effectiveLimit).toBeNull();

    channels.send(raised.id, { content: "Vary start", targetAgentIds: [reviewer.id] });
    await vi.waitFor(() => expect(channels.read(raised.id).discussion?.pausedReason).toBe("limit_reached"), { timeout: 10000 });
    expect(channels.read(raised.id).discussion).toMatchObject({ used: 12, effectiveLimit: 12 });

    channels.send(limited.id, { content: "Vary start", targetAgentIds: [reviewer.id] });
    await vi.waitFor(() => expect(channels.read(limited.id).discussion?.pausedReason).toBe("limit_reached"), { timeout: 10000 });
    expect(channels.read(limited.id).discussion).toMatchObject({ used: 10, effectiveLimit: 10, canContinue: true });
    channels.continueDiscussion(limited.id);
    await vi.waitFor(() => expect(channels.read(limited.id).discussion?.used).toBeGreaterThan(10), { timeout: 10000 });
    await vi.waitFor(() => expect(channels.read(limited.id).pending).toBe(0), { timeout: 10000 });
  });

  it("stops identical mutual mentions via anti-loop and blocks continuation after manual stop", async () => {
    const ctx = await setupUnified();
    const { db, channels, conversations, reviewer, peer, driver } = ctx;
    const loopRoom = channels.create({ title: "LoopRoom", instructions: "", memberIds: [reviewer.id, peer.id] }, conversations);
    const stopRoom = channels.create(
      { title: "StopRoom", instructions: "", memberIds: [reviewer.id, peer.id], discussionMode: "continuous" },
      conversations,
    );
    const origPrompt = driver.prompt.bind(driver);
    const origCancel = driver.cancel.bind(driver);
    const stopGate = Promise.withResolvers<void>();
    const stopStarted = Promise.withResolvers<void>();
    vi.spyOn(driver, "cancel").mockImplementation(async (sessionId) => {
      stopGate.resolve();
      return origCancel(sessionId);
    });
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      const c = parseChannelContext(input.text);
      if (c?.request.content.startsWith("Identical")) {
        const run = db.getTaskRun(input.runId!)!;
        const other = c.members.find((entry) => entry.id !== c.agentId)!;
        channels.tools(run)!.post(`Identical ping @${other.name}`, true);
        return origPrompt(sessionId, { ...input, text: "ok" });
      }
      if (c?.request.content === "Hold for stop") {
        stopStarted.resolve();
        await stopGate.promise;
        return origPrompt(sessionId, { ...input, text: "ok" });
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    try {
      channels.send(loopRoom.id, { content: "Identical start", targetAgentIds: [reviewer.id] });
      await vi.waitFor(() => expect(channels.read(loopRoom.id).discussion?.pausedReason).toBe("loop_detected"), { timeout: 6000 });
      expect(channels.read(loopRoom.id).discussion?.used).toBe(3);

      channels.send(stopRoom.id, { content: "Hold for stop", targetAgentIds: [reviewer.id] });
      await stopStarted.promise;
      await channels.cancel(stopRoom.id);
      stopGate.resolve();
      const stopped = channels.read(stopRoom.id).discussion!;
      expect(stopped).toMatchObject({ pausedReason: "stopped", canContinue: false });
      expect(() => channels.continueDiscussion(stopRoom.id)).toThrow(/stopped/);
      channels.update(stopRoom.id, { discussionLimit: 50 }, conversations);
      expect(channels.read(stopRoom.id).discussion?.pausedReason).toBe("stopped");
      expect(channels.read(stopRoom.id).pending).toBe(0);
    } finally {
      stopGate.resolve();
    }
  });
});
