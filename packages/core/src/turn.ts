import {
  ExecutionEventSchema,
  TaskTurnSchema,
  TurnInputSchema,
  type BusinessTaskSchema,
  type ExecutionRun,
  type Turn,
} from "@entra/contracts";

type Action =
  | {
      type: "start";
      runId: string;
      providerId: string;
      owner: string;
      expiresAt: string;
      sessionId?: string;
    }
  | { type: "withdraw" }
  | {
      type:
        | "approve"
        | "requestApproval"
        | "retry"
        | "stop"
        | "complete"
        | "fail"
        | "handoff";
      runId: string;
    };
type Execution = { turn: Turn; runs: ExecutionRun[] };

export function startAttempt(
  turn: Turn,
  runId: string,
  providerId: string,
  now: string,
  lease?: { owner: string; expiresAt: string },
  sessionId?: string,
): ExecutionRun {
  if (
    !["QUEUED", "RETRYING"].includes(turn.state) ||
    turn.attemptCount >= turn.maxAttempts ||
    (lease && !(Date.parse(lease.expiresAt) > Date.parse(now)))
  )
    throw Error("Cannot claim turn");
  turn.state = "RUNNING";
  turn.leaseOwner = lease?.owner;
  turn.leaseExpiresAt = lease?.expiresAt;
  const run: ExecutionRun = {
    id: runId,
    turnId: turn.id,
    providerId,
    sessionId,
    attempt: ++turn.attemptCount,
    state: "RUNNING",
    startedAt: now,
  };
  ExecutionEventSchema.parse({ type: "execution.changed", turn, run });
  return run;
}

// Pure transition. The caller must compare the current attempt and lease in the write transaction.
export function transition(
  current: Execution,
  action: Action,
  now = new Date().toISOString(),
): Execution {
  const turn = { ...current.turn };
  const runs = current.runs.slice();
  const last = runs.at(-1);
  if (runs.length !== turn.attemptCount) throw Error("Missing attempts");
  ExecutionEventSchema.parse({ type: "execution.changed", turn, run: last });
  if (action.type === "withdraw") {
    if (turn.state !== "QUEUED") throw Error("Already dequeued");
    turn.state = "CANCELLED";
    turn.finishedAt = now;
  } else if (action.type === "start") {
    if (runs.some((r) => r.id === action.runId))
      throw Error("Cannot claim turn");
    runs.push(
      startAttempt(
        turn,
        action.runId,
        action.providerId,
        now,
        action,
        action.sessionId,
      ),
    );
  } else {
    if (
      !last ||
      last.id !== action.runId ||
      !["RUNNING", "WAITING"].includes(turn.state)
    )
      throw Error("Inactive attempt");
    const run = { ...last };
    runs[runs.length - 1] = run;
    if (action.type === "requestApproval" && turn.state === "RUNNING") {
      turn.state = "WAITING";
      run.state = "WAITING_APPROVAL";
    } else if (action.type === "approve" && last.state === "WAITING_APPROVAL") {
      turn.state = run.state = "RUNNING";
    } else {
      if (
        action.type === "approve" ||
        action.type === "requestApproval" ||
        (turn.state === "WAITING" && action.type !== "stop")
      )
        throw Error("Invalid approval transition");
      run.state =
        action.type === "stop"
          ? "CANCELLED"
          : action.type === "retry" || action.type === "fail"
            ? "FAILED"
            : "COMPLETED";
      run.endReason = action.type === "handoff" ? "handed_off" : action.type;
      run.finishedAt = now;
      turn.leaseOwner = turn.leaseExpiresAt = null;
      turn.state =
        action.type === "retry" && turn.attemptCount < turn.maxAttempts
          ? "RETRYING"
          : run.state;
      if (turn.state !== "RETRYING") turn.finishedAt = now;
    }
  }
  ExecutionEventSchema.parse({
    type: "execution.changed",
    turn,
    run: runs.at(-1),
  });
  return { turn, runs };
}

type TurnInput = ReturnType<typeof TurnInputSchema.parse>;
type Link = ReturnType<typeof TaskTurnSchema.parse>;
type Job = ReturnType<typeof BusinessTaskSchema.parse>;

// The caller supplies the current authorized scope and the accepted attempt,
// never a model-provided destination. Persist the result with the queue change.
export function admitInput(
  history: readonly { turn: Turn; input: TurnInput }[],
  candidate: Turn,
  event: Omit<TurnInput, "turnId" | "ordinal">,
  accepted?: Execution,
): TurnInput {
  const matches = (turn: Turn) =>
    turn.agentId === candidate.agentId &&
    turn.conversationId === candidate.conversationId;
  const prior = history.find(
    ({ turn, input }) =>
      matches(turn) &&
      input.generation === event.generation &&
      input.eventId === event.eventId,
  );
  if (prior) {
    if (
      prior.input.sourceKind !== event.sourceKind ||
      prior.input.sourceId !== event.sourceId ||
      prior.input.scopeId !== event.scopeId
    )
      throw Error("Conflicting delivery");
    return prior.input;
  }
  if (
    candidate.state !== "QUEUED" ||
    candidate.attemptCount !== 0 ||
    candidate.source !== event.sourceKind ||
    history.some(({ turn }) => turn.id === candidate.id)
  )
    throw Error("Invalid queue entry");
  if (!accepted)
    return TurnInputSchema.parse({
      ...event,
      turnId: candidate.id,
      ordinal: 0,
    });
  const { turn, runs } = accepted;
  const existing = history.filter((row) => row.turn.id === turn.id);
  if (
    !matches(turn) ||
    turn.state !== "RUNNING" ||
    !existing.length ||
    existing.some(
      ({ input, turn: current }) =>
        current.attemptCount !== turn.attemptCount ||
        current.state !== turn.state ||
        current.leaseOwner !== turn.leaseOwner ||
        input.scopeId !== event.scopeId ||
        input.generation !== event.generation,
    )
  )
    throw Error("Invalid steer scope");
  ExecutionEventSchema.parse({
    type: "execution.changed",
    turn,
    run: runs.at(-1),
  });
  return TurnInputSchema.parse({
    ...event,
    turnId: turn.id,
    ordinal: Math.max(...existing.map((row) => row.input.ordinal)) + 1,
  });
}

export function linkTask(
  links: readonly Link[],
  task: Job,
  turn: Turn,
  role: Link["role"],
  revision: number,
  authorize: (task: Job, turn: Turn) => boolean,
): readonly Link[] {
  if (task.ownerAgentId !== turn.agentId || !authorize(task, turn))
    throw Error("Unavailable task");
  if (task.revision !== revision) throw Error("Stale requirement");
  const next = TaskTurnSchema.parse({
    taskId: task.id,
    turnId: turn.id,
    role,
    revision,
  });
  return links.some(
    (l) =>
      l.taskId === task.id &&
      l.turnId === turn.id &&
      l.role === role &&
      l.revision === revision,
  )
    ? links
    : [...links, next];
}
