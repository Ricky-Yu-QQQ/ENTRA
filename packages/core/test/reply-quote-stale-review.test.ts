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
  ConversationService,
  EventJournal,
  ExecutionCoordinator,
  TaskEngine,
} from "../src/index.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupMainChat() {
  const directory = mkdtempSync(join(tmpdir(), "entra-reply-quote-"));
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
  let engine!: TaskEngine;
  const assistantMessaging = new AssistantMessaging(db, journal, files, (reply) => engine.respondToAssistantReply(reply));
  const execution = new ExecutionCoordinator(db, agents, journal, {
    assistantMessaging,
    worktrees: false,
    onConversationReleased: (id) => engine.drainQueued(id),
  });
  await agents.initialize();
  const conversations = new ConversationService(db, agents, execution);
  engine = new TaskEngine(db, journal, conversations, undefined, assistantMessaging);
  cleanups.push(async () => {
    await execution.shutdown();
    engine.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const bot = agents.createAgent({ name: "Builder", providerId: "simulated", workspacePath: workspace });
  const main = conversations.createConversation(bot.id, "Main");
  return { db, driver, conversations, engine, journal, assistantMessaging, execution, bot, main };
}

function waitForStatus(engine: TaskEngine, id: string, status: Task["status"]) {
  return vi.waitFor(
    () => {
      const task = engine.getTask(id);
      expect(task.status, `task ${id} error=${task.errorMessage}`).toBe(status);
      return task;
    },
    { interval: 5, timeout: 5000 },
  );
}

function waitForIdle(db: EntraDatabase, conversationId: string) {
  return vi.waitFor(
    () => expect(db.getConversation(conversationId)?.activeRunId).toBeNull(),
    { interval: 5, timeout: 5000 },
  );
}

type PublishUserFn = (
  exec: unknown,
  content: string,
  kind: "ack" | "progress" | "final",
  to?: "dm",
  reviews?: { taskId: string; revision: number; messageId: string }[],
) => { messageId: string };

function callPublishUser(
  execution: ExecutionCoordinator,
  runId: string,
  content: string,
  kind: "ack" | "progress" | "final",
  reviews?: { taskId: string; revision: number; messageId: string }[],
) {
  const internal = execution as unknown as { active: Map<string, unknown>; publishUser: PublishUserFn };
  const active = internal.active.get(runId);
  if (!active) throw new Error(`Missing active execution for run ${runId}`);
  return internal.publishUser(active, content, kind, undefined, reviews);
}

describe("Issue #378 main chat reply quote binding with stale unaccepted reviews", () => {
  it("does not bind new user-turn ordinary or ack replies to stale FOR_REVIEW notices and preserves explicit review acceptance", async () => {
    const ctx = await setupMainChat();
    const { db, driver, conversations, engine, assistantMessaging, execution, main } = ctx;
    const prompts = new Map<string, string>();
    const wakeRunIds: string[] = [];
    let taskOne = "";
    let taskTwo = "";
    const workGate = Promise.withResolvers<void>();
    let mode: "dispatch" | "wake-no-review" | "user-ordinary" | "user-ack" | "user-accept-second" | "user-accept-first" | "follow-up-fail" = "dispatch";

    const origPrompt = driver.prompt.bind(driver);
    vi.spyOn(driver, "prompt").mockImplementation(async (sessionId, input) => {
      prompts.set(input.runId!, input.text);
      const run = db.getTaskRun(input.runId!)!;
      if (mode === "dispatch" && run.conversationId === main.id) {
        const ws = assistantMessaging.tools(run, 0, conversations, engine)!;
        taskOne = (await ws.startTask!({ title: "First job", description: "Work one", newWorkspace: "First" })).taskId;
        taskTwo = (await ws.startTask!({ title: "Second job", description: "Work two", newWorkspace: "Second" })).taskId;
        return origPrompt(sessionId, { ...input, text: "dispatched both" });
      }
      if (run.conversationId !== main.id && (input.text.includes("Work one") || input.text.includes("Work two"))) {
        await workGate.promise;
        return origPrompt(sessionId, { ...input, text: input.text.includes("Work one") ? "Result one" : "Result two" });
      }
      if (mode === "wake-no-review" && run.conversationId === main.id) {
        wakeRunIds.push(run.id);
        return origPrompt(sessionId, { ...input, text: "Wake replied without reviews" });
      }
      if (mode === "user-ordinary" && run.conversationId === main.id) {
        return origPrompt(sessionId, { ...input, text: "Ordinary answer for new request" });
      }
      if (mode === "user-ack" && run.conversationId === main.id) {
        callPublishUser(execution, run.id, "Ack dispatch note for unrelated task", "ack");
        return origPrompt(sessionId, { ...input, text: "ack finished" });
      }
      if (mode === "user-accept-second" && run.conversationId === main.id) {
        const match = /<workspace_results>\n([^\n]+)\n<\/workspace_results>/u.exec(input.text)!;
        const rows = JSON.parse(match[1]) as { taskId: string; revision: number; messageId: string }[];
        const second = rows.find((row) => row.taskId === taskTwo)!;
        callPublishUser(execution, run.id, "Accepted second result", "final", [
          { taskId: second.taskId, revision: second.revision, messageId: second.messageId },
        ]);
        return origPrompt(sessionId, { ...input, text: "accepted second" });
      }
      if (mode === "user-accept-first" && run.conversationId === main.id) {
        const match = /<workspace_results>\n([^\n]+)\n<\/workspace_results>/u.exec(input.text)!;
        const rows = JSON.parse(match[1]) as { taskId: string; revision: number; messageId: string }[];
        const first = rows.find((row) => row.taskId === taskOne)!;
        callPublishUser(execution, run.id, "Accepted first result", "final", [
          { taskId: first.taskId, revision: first.revision, messageId: first.messageId },
        ]);
        return origPrompt(sessionId, { ...input, text: "accepted first" });
      }
      if (mode === "follow-up-fail" && run.conversationId === main.id) {
        return origPrompt(sessionId, { ...input, text: "Handled failed update" });
      }
      return origPrompt(sessionId, { ...input, text: "ok" });
    });

    // 1. Dispatch two opt-in workspace tasks and let automatic wakes end without reviews.
    const dispatchRun = conversations.startPromptRun(main.id, "Start two jobs");
    await vi.waitFor(() => expect(taskOne && taskTwo).toBeTruthy(), { timeout: 5000 });
    await waitForStatus(engine, dispatchRun.taskId, "COMPLETED");
    mode = "wake-no-review";
    workGate.resolve();
    await vi.waitFor(() => {
      const notices = db.sqlite.prepare("SELECT task_id, notice_id FROM review_notices ORDER BY task_id").all();
      expect(notices).toHaveLength(2);
    }, { timeout: 5000 });
    await vi.waitFor(() => {
      expect(wakeRunIds.length).toBeGreaterThan(0);
      expect(wakeRunIds.every((id) => db.getTaskRun(id)?.status === "COMPLETED")).toBe(true);
    }, { timeout: 5000 });
    await waitForIdle(db, main.id);

    const noticeOne = String(db.sqlite.prepare("SELECT notice_id FROM review_notices WHERE task_id=?").get(taskOne)!.notice_id);
    const noticeTwo = String(db.sqlite.prepare("SELECT notice_id FROM review_notices WHERE task_id=?").get(taskTwo)!.notice_id);
    const origWakeOne = String(db.sqlite.prepare("SELECT wake_id FROM workspace_inbox WHERE message_id=?").get(noticeOne)!.wake_id);
    const origWakeTwo = String(db.sqlite.prepare("SELECT wake_id FROM workspace_inbox WHERE message_id=?").get(noticeTwo)!.wake_id);

    // Unaccepted wake reply must not bind replyToMessageId to the FOR_REVIEW notice.
    const wakeReplies = db.listMessages(main.id).filter((m) => m.role === "assistant" && m.runId !== null && wakeRunIds.includes(m.runId));
    expect(wakeReplies.length).toBeGreaterThan(0);
    for (const reply of wakeReplies) {
      expect(reply.replyToMessageId).toBeNull();
    }
    expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(taskOne)?.status).toBe("FOR_REVIEW");
    expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(taskTwo)?.status).toBe("FOR_REVIEW");

    // 2. New unrelated user message -> ordinary streamed reply (no reviews).
    mode = "user-ordinary";
    const ordinaryRun = conversations.startPromptRun(main.id, "Unrelated new question");
    await waitForStatus(engine, ordinaryRun.taskId, "COMPLETED");
    const ordinaryPrompt = prompts.get(ordinaryRun.runId)!;
    expect(ordinaryPrompt).toContain("Unrelated new question");
    expect(ordinaryPrompt).not.toContain("All related tasks in this workspace have ended");
    expect(ordinaryPrompt).toContain("Pending workspace results from earlier tasks are still awaiting review");
    const ordinaryReply = db.listMessages(main.id).find((m) => m.runId === ordinaryRun.runId && m.role === "assistant")!;
    expect(ordinaryReply.replyToMessageId).toBeNull();
    // Unaccepted reclaimed reviews must be restored to their previous wake_id.
    expect(db.sqlite.prepare("SELECT wake_id FROM workspace_inbox WHERE message_id=?").get(noticeOne)?.wake_id).toBe(origWakeOne);
    expect(db.sqlite.prepare("SELECT wake_id FROM workspace_inbox WHERE message_id=?").get(noticeTwo)?.wake_id).toBe(origWakeTwo);

    // 3. New user message -> send_to_user(kind="ack") without reviews; finish() must not overwrite replyToMessageId.
    mode = "user-ack";
    const ackRun = conversations.startPromptRun(main.id, "Dispatch something new");
    await waitForStatus(engine, ackRun.taskId, "COMPLETED");
    const ackReply = db.listMessages(main.id).find((m) => m.runId === ackRun.runId && m.role === "assistant" && m.content.includes("Ack dispatch note"))!;
    expect(ackReply.replyToMessageId).toBeNull();

    // 4. Multi-pending acceptance: explicitly accepting the 2nd task binds replyToMessageId to noticeTwo and restores noticeOne.
    mode = "user-accept-second";
    const acceptTwoRun = conversations.startPromptRun(main.id, "Please verify the second job");
    await waitForStatus(engine, acceptTwoRun.taskId, "COMPLETED");
    const acceptTwoMsg = db.listMessages(main.id).find((m) => m.runId === acceptTwoRun.runId && m.role === "assistant" && m.content.includes("Accepted second result"))!;
    expect(acceptTwoMsg.replyToMessageId).toBe(noticeTwo);
    expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(taskTwo)?.status).toBe("COMPLETED");
    expect(db.sqlite.prepare("SELECT handled FROM review_inbox WHERE task_id=?").get(taskTwo)?.handled).toBe(1);
    expect(db.getMessage(noticeTwo)?.assistantInteraction?.workspaceDelivery).toBe("reported");
    const threadTwo = db.getTask(taskTwo)!.conversationId!;
    expect(db.getThread(threadTwo)?.archivedAt).toBeTruthy();
    // First remains pending and restored.
    expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(taskOne)?.status).toBe("FOR_REVIEW");
    expect(db.sqlite.prepare("SELECT wake_id FROM workspace_inbox WHERE message_id=?").get(noticeOne)?.wake_id).toBe(origWakeOne);

    // 5. Accept the 1st task explicitly and verify auto-archive and binding.
    mode = "user-accept-first";
    const acceptOneRun = conversations.startPromptRun(main.id, "Now verify the first job");
    await waitForStatus(engine, acceptOneRun.taskId, "COMPLETED");
    const acceptOneMsg = db.listMessages(main.id).find((m) => m.runId === acceptOneRun.runId && m.role === "assistant" && m.content.includes("Accepted first result"))!;
    expect(acceptOneMsg.replyToMessageId).toBe(noticeOne);
    expect(db.sqlite.prepare("SELECT status FROM business_tasks WHERE id=?").get(taskOne)?.status).toBe("COMPLETED");
    expect(db.sqlite.prepare("SELECT handled FROM review_inbox WHERE task_id=?").get(taskOne)?.handled).toBe(1);
    expect(db.getMessage(noticeOne)?.assistantInteraction?.workspaceDelivery).toBe("reported");
    const threadOne = db.getTask(taskOne)!.conversationId!;
    expect(db.getThread(threadOne)?.archivedAt).toBeTruthy();

    // 6. Control case: non-review automatic wake (failed workspace task) still binds replyToMessageId and marks reported.
    mode = "follow-up-fail";
    const failWork = engine.createTask({
      agentId: ctx.bot.id,
      conversationId: threadOne,
      title: "Failing follow-up",
      description: "fail",
      source: "task",
      autoStart: false,
    });
    const senderTurn = conversations.startPromptRun(main.id, "Dispatch fail control");
    await waitForStatus(engine, senderTurn.taskId, "COMPLETED");
    const senderRun = db.getTaskRun(senderTurn.runId)!;
    const reqMail = db.createAssistantMessage({
      id: "fail-req",
      dedupeKey: "fail-req-key",
      senderRunId: senderRun.id,
      recipientAgentId: ctx.bot.id,
      recipientProjectId: ctx.bot.projectId ?? null,
      recipientWorkspacePath: ctx.bot.workspacePath,
      body: "Failing follow-up work",
      artifactIds: [],
      taskId: failWork.id,
      route: "task",
      expectsReply: true,
      createdAt: new Date().toISOString(),
    });
    db.upsertTask({ ...failWork, status: "FAILED", errorMessage: "boom", updatedAt: new Date().toISOString() });
    ctx.journal.commit((append) => {
      assistantMessaging.settle(db.getTask(failWork.id)!, append);
    });
    const failNotice = db.listMessages(main.id).find((m) => m.assistantInteraction?.requestId === reqMail.id && m.assistantInteraction.kind === "reply")!;
    expect(failNotice).toBeTruthy();
    await vi.waitFor(() => {
      const report = db.listMessages(main.id).find((m) => m.role === "assistant" && m.replyToMessageId === failNotice.id);
      expect(report).toBeTruthy();
      expect(db.getMessage(failNotice.id)?.assistantInteraction?.workspaceDelivery).toBe("reported");
    }, { timeout: 5000 });
  });
});
