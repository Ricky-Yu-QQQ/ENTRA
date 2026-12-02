import { randomUUID } from "node:crypto";
import { OutcomeSchema, RoutineSchema, type Outcome, type Routine, type Task } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import { CognitionServiceError } from "./cognition-error.js";

export type CreateOutcomeInput = Pick<Outcome, "title" | "aim"> & Partial<Pick<Outcome, "ownerId" | "needs" | "results">>;
export type UpdateOutcomeInput = Partial<Pick<Outcome, "title" | "aim" | "status" | "needs" | "results" | "routineIds" | "taskIds">>
  & { actor?: string };

export class OutcomeManager {
  constructor(
    private readonly database: EntraDatabase,
    private readonly onUpdated?: (outcome: Outcome) => void,
  ) {}

  listOutcomes(ownerId?: string): Outcome[] {
    return this.database.listOutcomes(ownerId);
  }

  getOutcome(id: string): Outcome {
    return requireOutcome(this.database, id);
  }

  createOutcome(input: CreateOutcomeInput): Outcome {
    return this.database.transaction(() => {
      const outcome = this.database.upsertOutcome(OutcomeSchema.parse({
        ...input, ownerId: input.ownerId ?? "user", needs: input.needs ?? [], results: input.results ?? [],
        id: randomUUID(), status: "active", routineIds: [], taskIds: [], updatedAt: new Date().toISOString(),
      }));
      this.onUpdated?.(outcome);
      return outcome;
    });
  }

  updateOutcome(id: string, { actor, ...changes }: UpdateOutcomeInput): Outcome {
    return this.database.transaction(() => {
      const current = this.getOutcome(id);
      for (const taskId of changes.taskIds ?? []) {
        if (!this.database.getTask(taskId)) throw new CognitionServiceError(404, `Task ${taskId} was not found`);
      }
      for (const routineId of changes.routineIds ?? []) {
        if (!this.database.getRoutine(routineId)) throw new CognitionServiceError(404, `Routine ${routineId} was not found`);
      }
      const outcome = this.database.upsertOutcome(OutcomeSchema.parse({
        ...current, updatedAt: new Date().toISOString(),
        title: changes.title ?? current.title, aim: changes.aim ?? current.aim, status: changes.status ?? current.status,
        needs: changes.needs ?? current.needs, results: changes.results ?? current.results,
        routineIds: changes.routineIds ?? current.routineIds, taskIds: changes.taskIds ?? current.taskIds,
      }));
      if (actor !== undefined) this.audit(current, outcome, actor);
      this.onUpdated?.(outcome);
      return outcome;
    });
  }

  linkTask(id: string, taskId: string, actor: string): Outcome {
    return this.database.transaction(() => {
      const current = this.getOutcome(id);
      if (!this.database.getTask(taskId)) throw new CognitionServiceError(404, `Task ${taskId} was not found`);
      if (current.taskIds.includes(taskId)) return current;
      return this.saveLink(current, { taskIds: [...current.taskIds, taskId] }, actor);
    });
  }

  linkRoutine(id: string, routineId: string): Outcome {
    return this.database.transaction(() => {
      const current = this.getOutcome(id);
      return this.saveLink(current, { routineIds: withId(current.routineIds, routineId) }, "scheduler");
    });
  }

  private saveLink(previous: Outcome, link: Partial<Pick<Outcome, "taskIds" | "routineIds">>, actor: string): Outcome {
    const outcome = this.database.upsertOutcome({ ...previous, ...link, updatedAt: new Date().toISOString() });
    this.audit(previous, outcome, actor);
    this.onUpdated?.(outcome);
    return outcome;
  }

  private audit(previous: Outcome, outcome: Outcome, actor: string): void {
    this.database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cognition_outcome_audit (
        id TEXT PRIMARY KEY,
        outcome_id TEXT NOT NULL REFERENCES outcomes(id) ON DELETE CASCADE,
        actor TEXT NOT NULL,
        previous TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.database.sqlite.prepare(`
      INSERT INTO cognition_outcome_audit (id, outcome_id, actor, previous, outcome, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), outcome.id, actor, JSON.stringify(previous), JSON.stringify(outcome), outcome.updatedAt);
  }
}

export type CreateRoutineInput = Pick<Routine, "agentId" | "title" | "prompt" | "intervalMinutes">
  & Partial<Pick<Routine, "outcomeId" | "enabled">>;
export type UpdateRoutineInput = Partial<Pick<Routine, "title" | "prompt" | "intervalMinutes" | "enabled">>;
export type RoutineTaskInput = Pick<Routine, "agentId" | "title" | "prompt"> & { outcomeId?: string; routineId: string };

export type TriggerRoutineTask = (input: RoutineTaskInput) => Task;

function activeRoutineTask(database: EntraDatabase, routineId: string, exceptTaskId: string | null = null): boolean {
  return !!database.sqlite.prepare(`
    SELECT 1 FROM cognition_routine_tasks AS claim
    JOIN tasks ON tasks.id = claim.task_id
    WHERE claim.routine_id = ? AND tasks.id IS NOT ? AND tasks.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
    LIMIT 1
  `).get(routineId, exceptTaskId);
}

export function routineIdForTask(database: EntraDatabase, taskId: string): string | undefined {
  if (!database.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'cognition_routine_tasks'").get()) return;
  const claim = database.sqlite.prepare("SELECT routine_id FROM cognition_routine_tasks WHERE task_id = ?").get(taskId);
  return typeof claim?.routine_id === "string" ? claim.routine_id : undefined;
}

/** A manual retry must respect the same claim as a scheduled trigger. */
export function checkRoutineTaskRetry(database: EntraDatabase, taskId: string): void {
  const routineId = routineIdForTask(database, taskId);
  if (routineId && activeRoutineTask(database, routineId, taskId)) {
    throw new CognitionServiceError(409, `Routine ${routineId} already has an active task`);
  }
}

export class RoutineScheduler {
  private readonly outcomes: OutcomeManager;
  private activeTick?: Promise<PromiseSettledResult<Routine>[]>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly database: EntraDatabase,
    private readonly createTask: TriggerRoutineTask,
    private readonly options: {
      outcomes?: OutcomeManager;
      startTask?: (id: string) => void;
      onUpdated?: (routine: Routine) => void;
      onDispatchError?: (error: unknown) => void;
    } = {},
  ) {
    this.outcomes = options.outcomes ?? new OutcomeManager(database);
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cognition_routine_tasks (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS cognition_routine_tasks_routine ON cognition_routine_tasks(routine_id);
    `);
  }

  listRoutines(agentId?: string): Routine[] {
    return this.database.listRoutines(agentId);
  }

  getRoutine(id: string): Routine {
    const routine = this.database.getRoutine(id);
    if (!routine) throw new CognitionServiceError(404, `Routine ${id} was not found`);
    return routine;
  }

  createRoutine({ enabled = true, ...input }: CreateRoutineInput): Routine {
    return this.database.transaction(() => {
      this.requireAgent(input.agentId);
      if (input.outcomeId != null) requireOutcome(this.database, input.outcomeId);
      const now = new Date();
      const next = nextRun(now, input.intervalMinutes);
      const routine = this.database.upsertRoutine(RoutineSchema.parse({
        ...input, enabled, id: randomUUID(), nextRunAt: enabled ? next : null, lastRunAt: null, createdAt: now.toISOString(),
      }));
      if (routine.outcomeId != null) {
        this.outcomes.linkRoutine(routine.outcomeId, routine.id);
      }
      this.options.onUpdated?.(routine);
      return routine;
    });
  }

  updateRoutine(id: string, input: UpdateRoutineInput): Routine {
    return this.database.transaction(() => {
      const current = this.getRoutine(id);
      const enabled = input.enabled ?? current.enabled;
      const intervalMinutes = input.intervalMinutes ?? current.intervalMinutes;
      const next = nextRun(new Date(), intervalMinutes);
      const reschedule = enabled && (!current.enabled || intervalMinutes !== current.intervalMinutes || !current.nextRunAt);
      const routine = this.database.upsertRoutine(RoutineSchema.parse({
        ...current, title: input.title ?? current.title, prompt: input.prompt ?? current.prompt, enabled, intervalMinutes,
        nextRunAt: enabled ? (reschedule ? next : current.nextRunAt) : null,
      }));
      this.options.onUpdated?.(routine);
      return routine;
    });
  }

  triggerRoutine(id: string): { routine: Routine; task: Task } {
    return this.runRoutine(id);
  }

  private runRoutine(id: string, dueBy?: string): { routine: Routine; task: Task } {
    return this.database.transaction(() => {
      const current = this.getRoutine(id);
      if (dueBy && (!current.enabled || !current.nextRunAt || current.nextRunAt > dueBy)) {
        throw new CognitionServiceError(409, `Routine ${id} is no longer due`);
      }
      if (activeRoutineTask(this.database, id)) {
        throw new CognitionServiceError(409, `Routine ${id} already has an active task`);
      }
      this.requireAgent(current.agentId);
      const { agentId, outcomeId, title, prompt } = current;
      const task = this.createTask({ agentId, outcomeId: outcomeId ?? undefined, title, prompt, routineId: id });
      this.database.sqlite.prepare("INSERT INTO cognition_routine_tasks (task_id, routine_id) VALUES (?, ?)").run(task.id, id);
      if (outcomeId != null) this.outcomes.linkTask(outcomeId, task.id, "scheduler");
      const now = new Date();
      const routine = this.database.upsertRoutine({
        ...current, lastRunAt: now.toISOString(), nextRunAt: current.enabled ? nextRun(now, current.intervalMinutes) : null,
      });
      this.options.onUpdated?.(routine);
      this.database.afterCommit(() => {
        try {
          this.options.startTask?.(task.id);
        } catch (error) {
          this.options.onDispatchError?.(error);
        }
      });
      return { routine, task };
    });
  }

  start(pollIntervalMs: number): void {
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 2_147_483_647) {
      throw new CognitionServiceError(400, "Polling interval must be a positive timer interval in milliseconds");
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Trigger failures remain due and are available in tick's settled results.
      void this.tick().catch((error: unknown) => console.error("Could not poll scheduled routines", error));
    }, pollIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.activeTick;
  }

  tick(): Promise<PromiseSettledResult<Routine>[]> {
    return this.activeTick ??= Promise.resolve().then(() => {
      const now = new Date().toISOString();
      const due = this.database.listDueRoutines(now);
      return Promise.allSettled(due.map(({ id }) => Promise.resolve().then(() => this.runRoutine(id, now).routine)));
    }).finally(() => {
      this.activeTick = undefined;
    });
  }

  private requireAgent(id: string): void {
    if (!this.database.getAgent(id)) throw new CognitionServiceError(404, `Agent ${id} was not found`);
  }
}

function requireOutcome(database: EntraDatabase, id: string): Outcome {
  const outcome = database.getOutcome(id);
  if (!outcome) throw new CognitionServiceError(404, `Outcome ${id} was not found`);
  return outcome;
}

function nextRun(now: Date, intervalMinutes: number): string {
  const next = new Date(now.getTime() + intervalMinutes * 60_000);
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 ||
      !Number.isFinite(next.getTime()) || next.getUTCFullYear() > 9999) {
    throw new CognitionServiceError(400, "Routine interval must be a positive number of whole minutes within the scheduling range");
  }
  return next.toISOString();
}

function withId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids : [...ids, id];
}
