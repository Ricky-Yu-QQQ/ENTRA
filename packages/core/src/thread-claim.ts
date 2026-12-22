import type { Conversation, Task, TaskRun, Turn } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import { ServiceError } from "./service-error.js";
import { startAttempt } from "./turn.js";

// Called under the journal write lock. An interactive turn is owned by the
// foreground session, while queued work needs a renewable background lease.
export function claimThread(
  db: EntraDatabase,
  task: Task,
  conversation: Conversation,
  providerId: string,
  now: string,
  runId: string,
  lease?: { owner: string; expiresAt: string },
  resumed?: TaskRun,
) {
  if (!db.sqlite.isTransaction)
    throw Error("Claim outside journal transaction");
  const current = db.getConversation(conversation.id);
  if (
    !current ||
    current.agentId !== task.agentId ||
    (task.conversationId && task.conversationId !== current.id) ||
    (current.activeRunId && current.activeRunId !== resumed?.id)
  )
    throw new ServiceError(409, "Unavailable conversation");
  const previous = db.getTaskRun(runId);
  if (
    resumed
      ? !previous ||
        previous.taskId !== task.id ||
        previous.finishedAt ||
        previous.attempt !== task.attemptCount ||
        previous.conversationId !== current.id
      : previous
  )
    throw new ServiceError(409, "Run is unavailable");
  const saved = db.getTask(task.id);
  if (
    saved &&
    (saved.attemptCount !== task.attemptCount ||
      saved.status !== task.status ||
      saved.leaseOwner !== task.leaseOwner)
  )
    throw new ServiceError(409, "Stale turn claim");
  const turn: Turn = {
    id: "turn:" + task.id,
    conversationId: current.id,
    agentId: task.agentId,
    source: db.turnSource(task.id) ?? task.source ?? "task",
    priority: task.priority,
    attemptCount: task.attemptCount,
    maxAttempts: task.maxAttempts,
    createdAt: task.createdAt,
    state: task.attemptCount ? "RETRYING" : "QUEUED",
  };
  const attempt = resumed
    ? resumed.attempt
    : startAttempt(turn, runId, providerId, now, lease).attempt;
  const running = db.upsertTask({
    ...task,
    status: "RUNNING",
    conversationId: current.id,
    attemptCount: attempt,
    errorMessage: null,
    leaseOwner: lease?.owner ?? null,
    leaseExpiresAt: lease?.expiresAt ?? null,
    updatedAt: now,
  });
  const run = db.upsertTaskRun(
    resumed
      ? {
          ...resumed,
          status: "RUNNING",
          providerId,
          sessionId:
            resumed.providerId === providerId ? resumed.sessionId : null,
        }
      : {
          id: runId,
          taskId: task.id,
          agentId: task.agentId,
          providerId,
          conversationId: current.id,
          attempt,
          status: "RUNNING",
          startedAt: now,
        },
  );
  const linked = db.upsertConversation({
    ...current,
    activeRunId: run.id,
    updatedAt: now,
  });
  return { running, run, linked };
}
