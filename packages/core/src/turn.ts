import {
  ExecutionEventSchema,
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
    if (
      !["QUEUED", "RETRYING"].includes(turn.state) ||
      turn.attemptCount >= turn.maxAttempts ||
      runs.some((r) => r.id === action.runId) ||
      Date.parse(action.expiresAt) <= Date.parse(now)
    )
      throw Error("Cannot claim turn");
    turn.state = "RUNNING";
    turn.leaseOwner = action.owner;
    turn.leaseExpiresAt = action.expiresAt;
    runs.push({
      id: action.runId,
      turnId: turn.id,
      providerId: action.providerId,
      sessionId: action.sessionId,
      attempt: ++turn.attemptCount,
      state: "RUNNING",
      startedAt: now,
    });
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
