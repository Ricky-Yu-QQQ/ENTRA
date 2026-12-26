import { createHash, randomUUID } from "node:crypto";
import type { ConversationThread, Task } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import type { AppendEvent } from "./event-journal.js";

export function threadEvent(thread: ConversationThread) {
  return {
    id: randomUUID(), type: "thread_updated" as const, conversationId: thread.id,
    payload: { thread }, createdAt: new Date().toISOString(),
  };
}

export function workspaceInputMessageId(runId: string): string {
  return createHash("sha256").update(JSON.stringify(["workspace-user-input", runId])).digest("hex");
}

export function tasksWaitingForWorkspaceInput(database: EntraDatabase, tasks: readonly Task[]): Set<string> {
  const eligible = tasks.filter(task => task.status === "RUNNING" || task.status === "COMPLETED");
  const runs = database.latestTaskRunIds(eligible.map(task => task.id));
  const requests = [...runs].map(([id, run]) => [id, workspaceInputMessageId(run)] as const);
  const messages = database.existingMessageIds(requests.map(([, message]) => message));
  return new Set(requests.filter(([, message]) => messages.has(message)).map(([id]) => id));
}

export function taskWaitingForWorkspaceInput(database: EntraDatabase, task: Task): boolean {
  return tasksWaitingForWorkspaceInput(database, [task]).has(task.id);
}

export function archiveCompletedThread(database: EntraDatabase, task: Task, append: AppendEvent): void {
  if (!task.conversationId || (task.status !== "COMPLETED" && task.status !== "FAILED" && task.status !== "CANCELLED")) return;
  const thread = database.getThread(task.conversationId);
  if (!thread || thread.archivedAt || database.getConversation(thread.id)?.activeRunId) return;
  const botWorkspace = thread.kind === "side" && thread.workspaceOrigin === "bot" && thread.autoArchive;
  if (botWorkspace) {
    if (task.status !== "COMPLETED") return;
    // A finished run may still be waiting for its parent to accept a result.
    if (database.unified && database.sqlite.prepare(
      "SELECT 1 FROM business_tasks WHERE workspace_id=? AND status='FOR_REVIEW'"
    ).get(thread.id)) return;
    // Wait for a final success notice in the originating chat, including grouped follow-ups.
    const request = database.findAssistantMessage({ taskId: task.id });
    // User chat in an open workspace keeps it available for the next message.
    if (request?.promptMessageId) return;
    const reply = request?.replyMessageId ? database.getMessage(request.replyMessageId)?.assistantInteraction : undefined;
    if (reply?.workspaceActivity !== "completed" || reply.peerConversationId !== thread.id) return;
  } else if (thread.kind !== "task") return;
  const assignments = database.listTasks({ conversationId: thread.id });
  const pending = assignments.some(({ status }) =>
    status !== "COMPLETED" && status !== "CANCELLED" && (botWorkspace || status !== "FAILED"));
  if (pending) return;
  // An execution can finish while its assignment waits for an answer in the main chat.
  if (botWorkspace && assignments.some((root) => root.source === "task" && root.status === "COMPLETED" &&
    taskWaitingForWorkspaceInput(database, database.listWorkspaceTaskFollowUps(root).at(-1) ?? root))) return;
  append(threadEvent(database.archiveThread(thread.id, task.updatedAt)!));
}
