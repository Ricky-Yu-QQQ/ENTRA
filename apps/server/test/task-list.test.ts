import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { workspaceInputMessageId } from "../../../packages/core/src/conversation-threads.js";
import { createEntraServer } from "../src/app.js";

it("batches task summaries without exposing private work or losing follow-up state", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-task-list-"));
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  const api = async (path: string, payload?: object) => {
    const response = await app.inject({ method: payload ? "POST" : "GET", url: "/api/" + path, payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(payload ? 201 : 200);
    return response.json();
  };
  let storage: EntraDatabase | undefined;
  try {
    await app.ready();
    const { agent } = await api("agents", { name: "Bot", providerId: "simulated" });
    const { conversation } = await api("conversations", { agentId: agent.id, title: "Main" });
    const side = (await api(`conversations/${conversation.id}/side-threads`, { title: "Private" })).conversation;
    const db = storage = new EntraDatabase(join(dataDir, "entra.sqlite"));
    const agentId = agent.id, conversationId = conversation.id;
    let seq = 0;
    const seed = (source: "task" | "chat" = "task", room = conversationId) => {
      const createdAt = new Date(Date.UTC(2026, 0, 1) + ++seq * 1000).toISOString();
      const task = db.upsertTask({ id: randomUUID(), agentId, conversationId: room, source, title: "Task",
        description: "Original", status: "COMPLETED", attemptCount: 1, createdAt, updatedAt: createdAt });
      return db.upsertTaskRun({ id: randomUUID(), taskId: task.id, agentId, conversationId: room, attempt: 1,
        providerId: agent.providerId, status: "COMPLETED", startedAt: createdAt, finishedAt: createdAt });
    };
    const root = seed(), review = seed(), privateRun = seed("task", side.id), child = seed("chat");
    const requestId = randomUUID();
    db.createAssistantMessage({ id: requestId, dedupeKey: requestId, senderRunId: root.id, recipientAgentId: agentId,
      recipientWorkspacePath: agent.workspacePath, body: "Follow up", taskId: child.taskId, createdAt: child.startedAt,
      route: "task", targetTaskId: root.taskId });
    db.upsertMessage({ id: randomUUID(), role: "assistant", runId: child.id, content: "Earlier", conversationId, createdAt: child.startedAt });
    db.upsertMessage({ id: workspaceInputMessageId(child.id), role: "system", content: "Update\nPlease confirm", conversationId,
      createdAt: child.startedAt, assistantInteraction: { kind: "reply", peerName: "Bot", peerAgentId: agentId,
        requestId, workspaceActivity: "progress", taskId: root.taskId, taskNeedsUserInput: true } });
    db.sqlite.prepare("INSERT INTO workspace_incoming (host_id,id,task_id,request) VALUES (?,?,?,?)")
      .run("a".repeat(64), randomUUID(), privateRun.taskId, JSON.stringify({ manual: 1 }));
    db.sqlite.prepare("UPDATE business_tasks SET status='FOR_REVIEW' WHERE id IN (?,?)").run(review.taskId, privateRun.taskId);
    const list = async (query = "") => (await api("tasks" + query)).tasks;
    expect(await list()).toMatchObject([
      { id: root.taskId, status: "WAITING_USER", updatedAt: child.startedAt, preview: "Please confirm" },
      { id: review.taskId, reviewPending: true },
    ]);
    expect(await list("?status=FOR_REVIEW")).toMatchObject([{ id: review.taskId }]);
    expect(await list("?status=COMPLETED")).toEqual([]);
    expect(await list("?view=executions")).toHaveLength(3);
    expect((await api("conversations?threads=1")).waitingConversationIds).toContain(conversationId);
    db.sqlite.prepare("UPDATE business_tasks SET status='WAITING_EXTERNAL' WHERE id=?").run(root.taskId);
    expect(await list("?status=WAITING_EXTERNAL")).toMatchObject([{ id: root.taskId }]);
    db.sqlite.prepare("UPDATE business_tasks SET status='CANCELLED' WHERE id=?").run(root.taskId);
    expect(await list("?status=CANCELLED")).toMatchObject([{ id: root.taskId }]);
    expect((await api("conversations?threads=1")).waitingConversationIds).not.toContain(conversationId);

    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      await list();
      const small = prepare.mock.calls.length;
      db.transaction(() => { for (let i = 0; i < 40; i++) seed(); });
      prepare.mockClear();
      expect(await list()).toHaveLength(42);
      expect(prepare.mock.calls.length).toBeLessThanOrEqual(small);
    } finally {
      prepare.mockRestore();
    }
  } finally {
    storage?.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
