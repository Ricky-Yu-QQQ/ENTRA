import { z } from "zod";
const id = z.string().min(1);
const positive = z.number().int().positive();
const source = z.enum([
  "chat",
  "automation",
  "channel",
  "peer",
  "resume",
  "workspace",
  "task",
]);
export const TurnSchema = z
  .object({
    id,
    agentId: id,
    conversationId: id,
    source,
    state: z.enum([
      "QUEUED",
      "RUNNING",
      "WAITING",
      "RETRYING",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
    ]),
    priority: z.enum(["low", "medium", "high", "urgent"]),
    attemptCount: z.number().int().nonnegative(),
    maxAttempts: positive,
    leaseOwner: id.nullish(),
    leaseExpiresAt: z.string().datetime().nullish(),
    createdAt: id,
    finishedAt: id.nullish(),
  })
  .strict();
export type Turn = z.infer<typeof TurnSchema>;
export const ExecutionRunSchema = z
  .object({
    id,
    turnId: id,
    attempt: positive,
    providerId: id,
    sessionId: id.nullish(),
    startedAt: id,
    finishedAt: id.nullish(),
    state: z.enum([
      "RUNNING",
      "WAITING_APPROVAL",
      "WAITING",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
    ]),
    endReason: id.nullish(),
  })
  .strict();
export type ExecutionRun = z.infer<typeof ExecutionRunSchema>;
export const TurnInputSchema = z
  .object({
    turnId: id,
    eventId: id,
    sourceKind: source,
    sourceId: id,
    ordinal: z.number().int().nonnegative(),
    generation: z.number().int().nonnegative(),
    scopeId: id,
  })
  .strict();
export const AutomationRunSchema = z
  .object({ ruleId: id, triggerId: id, turnId: id })
  .strict();
export const BusinessTaskSchema = z
  .object({
    id,
    ownerAgentId: id,
    originMessageId: id.nullish(),
    originConversationId: id.nullish(),
    workspaceId: id.nullish(),
    revision: positive,
    status: z.enum([
      "DRAFT",
      "QUEUED",
      "IN_PROGRESS",
      "WAITING_USER",
      "WAITING_EXTERNAL",
      "FOR_REVIEW",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
    ]),
    title: id,
    description: z.string(),
  })
  .strict();
export const TaskTurnSchema = z
  .object({
    taskId: id,
    turnId: id,
    role: z.enum(["create", "execute", "supplement", "review", "deliver"]),
    revision: positive,
  })
  .strict();
export const ExecutionEventSchema = z
  .object({
    type: z.literal("execution.changed"),
    turn: TurnSchema,
    run: ExecutionRunSchema.nullish(),
  })
  .strict()
  .refine(({ turn, run }) =>
    run
      ? run.turnId === turn.id &&
        run.attempt === turn.attemptCount &&
        (turn.state === run.state ||
          (["RETRYING", "CANCELLED"].includes(turn.state) &&
            run.state === "FAILED") ||
          (turn.state === "WAITING" && run.state === "WAITING_APPROVAL"))
      : turn.attemptCount === 0 && ["QUEUED", "CANCELLED"].includes(turn.state),
  );

export const ExecutionCapabilitiesSchema = z.object({
  version: z.literal(2),
  turns: z.literal(true),
  completeResults: z.literal(true),
  messageUnits: z.number().int().min(8000),
});
export function acceptExecution(input: unknown) {
  const peer = ExecutionCapabilitiesSchema.safeParse(input);
  if (!peer.success)
    throw Error(
      "Upgrade the client or paired host before sending execution v2 messages",
    );
  return peer.data;
}

export const ExecutionSnapshotSchema = z
  .object({
    version: z.literal(2),
    turns: z.array(TurnSchema),
    runs: z.array(ExecutionRunSchema),
    tasks: z.array(BusinessTaskSchema),
    links: z.array(TaskTurnSchema),
  })
  .strict()
  .refine(({ turns, runs, tasks, links }) => {
    const ids = new Map(turns.map((t) => [t.id, t.attemptCount]));
    const revisions = new Map(tasks.map((t) => [t.id, t.revision]));
    return (
      ids.size === turns.length &&
      revisions.size === tasks.length &&
      new Set(runs.map((r) => r.id)).size === runs.length &&
      new Set(runs.map((r) => JSON.stringify([r.turnId, r.attempt]))).size ===
        runs.length &&
      runs.length === turns.reduce((sum, t) => sum + t.attemptCount, 0) &&
      runs.every((r) => r.attempt <= (ids.get(r.turnId) ?? 0)) &&
      links.every(
        (l) =>
          ids.has(l.turnId) && l.revision <= (revisions.get(l.taskId) ?? 0),
      )
    );
  }, "Incomplete execution snapshot");
