import { randomUUID } from "node:crypto";
import type { ConversationThread, Task } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import type { AppendEvent } from "./event-journal.js";

export function threadEvent(thread: ConversationThread) {
  return {
    id: randomUUID(), type: "thread_updated" as const, conversationId: thread.id,
    payload: { thread }, createdAt: new Date().toISOString(),
  };
}

export function archiveCompletedThread(database: EntraDatabase, task: Task, append: AppendEvent): void {
  if (!task.conversationId || (task.status !== "COMPLETED" && task.status !== "FAILED" && task.status !== "CANCELLED")) return;
  const thread = database.getThread(task.conversationId);
  if (thread?.kind !== "task" || thread.archivedAt || database.getConversation(thread.id)?.activeRunId) return;
  const pending = database.listTasks({ conversationId: thread.id }).some(({ status }) =>
    status !== "COMPLETED" && status !== "CANCELLED" && status !== "FAILED");
  if (!pending) append(threadEvent(database.archiveThread(thread.id, task.updatedAt)!));
}
