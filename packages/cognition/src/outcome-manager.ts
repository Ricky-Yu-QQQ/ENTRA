import { randomUUID } from "node:crypto";
import { OutcomeSchema, RoutineSchema, type Outcome, type Routine, type Task } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import { CognitionServiceError } from "./cognition-error.js";

export type CreateOutcomeInput = Pick<Outcome, "title" | "aim"> & Partial<Pick<Outcome, "ownerId" | "agentId" | "needs" | "results">>;
export type UpdateOutcomeInput = Partial<Pick<Outcome, "title" | "aim" | "status" | "needs" | "results" | "routineIds" | "taskIds">>
  & { actor?: string };

export class OutcomeManager {
  constructor(
    private readonly database: EntraDatabase,
    private readonly onUpdated?: (outcome: Outcome) => void,
  ) {}

  listOutcomes(ownerId?: string, agentId?: string): Outcome[] {
    const outcomes = this.database.listOutcomes(ownerId);
    if (agentId === undefined) return outcomes;
    return outcomes.filter((outcome) => outcome.agentId != null ? outcome.agentId === agentId :
      outcome.taskIds.some((id) => this.database.getTask(id)?.agentId === agentId) ||
      outcome.routineIds.some((id) => this.database.getRoutine(id)?.agentId === agentId));
  }

  getOutcome(id: string): Outcome {
    return requireOutcome(this.database, id);
  }

  createOutcome(input: CreateOutcomeInput, id: string = randomUUID()): Outcome {
    return this.database.transaction(() => {
      if (input.agentId && !this.database.getAgent(input.agentId)) {
        throw new CognitionServiceError(404, "Agent was not found");
      }
      const outcome = this.database.upsertOutcome(OutcomeSchema.parse({
        ...input, ownerId: input.ownerId ?? "user", needs: input.needs ?? [], results: input.results ?? [],
        id, status: "active", routineIds: [], taskIds: [], updatedAt: new Date().toISOString(),
      }));
      this.onUpdated?.(outcome);
      return outcome;
    });
  }

  updateOutcome(id: string, { actor, ...changes }: UpdateOutcomeInput): Outcome {
    return this.database.transaction(() => {
      const current = this.getOutcome(id);
      for (const taskId of changes.taskIds ?? []) {
        const task = this.database.getTask(taskId);
        if (!task || current.agentId && current.agentId !== task.agentId) {
          throw new CognitionServiceError(404, `Task ${taskId} was not found for this outcome`);
        }
      }
      for (const routineId of changes.routineIds ?? []) {
        const routine = this.database.getRoutine(routineId);
        if (!routine || current.agentId && current.agentId !== routine.agentId) {
          throw new CognitionServiceError(404, `Routine ${routineId} was not found for this outcome`);
        }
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
  & Partial<Pick<Routine, "outcomeId" | "enabled" | "schedule">>;
export type UpdateRoutineInput = Partial<Pick<Routine, "title" | "prompt" | "intervalMinutes" | "enabled" | "schedule">>;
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

export function routineIdsForTasks(database: EntraDatabase, ids: readonly string[]): Map<string, string> {
  const db = database.sqlite;
  if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'cognition_routine_tasks'").get()) return new Map();
  const claims = db.prepare("SELECT task_id, routine_id FROM cognition_routine_tasks WHERE task_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(ids));
  return new Map(claims.map(row => [String(row.task_id), String(row.routine_id)]));
}

export function routineIdForTask(database: EntraDatabase, taskId: string): string | undefined {
  return routineIdsForTasks(database, [taskId]).get(taskId);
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
    private readonly createTask: TriggerRoutineTask | { enqueueDue: (routine: Routine, slot: string) => void },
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
        task_id TEXT PRIMARY KEY REFERENCES ${database.unified ? "turn_metadata" : "tasks"}(id) ON DELETE CASCADE,
        routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS cognition_routine_tasks_routine ON cognition_routine_tasks(routine_id);
    `);
    // A routine claim is persisted before its conversation is allocated.
    if (database.unified) database.sqlite.exec(`
      CREATE TRIGGER IF NOT EXISTS bind_automation AFTER INSERT ON turns WHEN NEW.source='automation' BEGIN
        INSERT INTO automation_runs SELECT routine_id,task_id,NEW.id
        FROM cognition_routine_tasks WHERE NEW.id='turn:'||task_id;
      END;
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

  listRunTasks(id: string, limit: number): Task[] {
    this.getRoutine(id);
    return this.database.listRoutineTasks(id, limit);
  }

  createRoutine({ enabled = true, ...input }: CreateRoutineInput, id: string = randomUUID()): Routine {
    return this.database.transaction(() => {
      this.requireAgent(input.agentId);
      if (input.outcomeId != null) {
        const outcome = requireOutcome(this.database, input.outcomeId);
        if (outcome.agentId && outcome.agentId !== input.agentId) {
          throw new CognitionServiceError(404, "The outcome was not found for this Bot");
        }
      }
      const now = new Date();
      const next = nextRun(now, input);
      const routine = this.database.upsertRoutine(RoutineSchema.parse({
        ...input, enabled, id, nextRunAt: enabled ? next : null, lastRunAt: null, createdAt: now.toISOString(),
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
      const schedule = input.schedule === undefined ? current.schedule : input.schedule;
      const next = nextRun(new Date(), { intervalMinutes, schedule });
      const reschedule = enabled && (!current.enabled || intervalMinutes !== current.intervalMinutes || !current.nextRunAt ||
        JSON.stringify(schedule) !== JSON.stringify(current.schedule));
      const routine = this.database.upsertRoutine(RoutineSchema.parse({
        ...current, title: input.title ?? current.title, prompt: input.prompt ?? current.prompt, enabled, intervalMinutes, schedule,
        nextRunAt: enabled ? (reschedule ? next : current.nextRunAt) : null,
      }));
      this.options.onUpdated?.(routine);
      return routine;
    });
  }

  triggerRoutine(id: string): { routine: Routine; task: Task } {
    return this.runRoutine(id);
  }

  triggerEventRoutine(id: string): { routine: Routine; task: Task } {
    return this.database.transaction(() => {
      const routine = this.getRoutine(id);
      if (routine.schedule?.kind === "event" && !routine.enabled) {
        throw new CognitionServiceError(409, "The event automation is paused");
      }
      return this.runRoutine(id);
    });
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
      if (typeof this.createTask !== "function") throw new CognitionServiceError(409, "Legacy routine tasks disabled");
      const task = this.createTask({ agentId, outcomeId: outcomeId ?? undefined, title, prompt, routineId: id });
      this.database.sqlite.prepare("INSERT INTO cognition_routine_tasks (task_id, routine_id) VALUES (?, ?)").run(task.id, id);
      if (outcomeId != null) this.outcomes.linkTask(outcomeId, task.id, "scheduler");
      const now = new Date();
      const routine = this.database.upsertRoutine({
        ...current, lastRunAt: now.toISOString(), nextRunAt: current.enabled ? nextRun(now, current) : null,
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

  private dispatchDue(id: string, dueBy: string): Routine {
    const target = this.createTask;
    if (typeof target === "function") return this.runRoutine(id, dueBy).routine;
    return this.database.transaction(() => {
      const current = this.getRoutine(id);
      if (!current.enabled || !current.nextRunAt || current.nextRunAt > dueBy || current.schedule?.kind === "event"
        || activeRoutineTask(this.database, id)) throw new CognitionServiceError(409, "Routine is unavailable");
      this.requireAgent(current.agentId);
      // Never consume a scheduled slot unless its durable input commits too.
      target.enqueueDue(current, current.nextRunAt);
      const now = new Date();
      const routine = this.database.upsertRoutine({ ...current, lastRunAt: now.toISOString(), nextRunAt: nextRun(now, current) });
      this.options.onUpdated?.(routine);
      return routine;
    });
  }

  tick(): Promise<PromiseSettledResult<Routine>[]> {
    return this.activeTick ??= Promise.resolve().then(() => {
      const now = new Date().toISOString();
      const due = this.database.listDueRoutines(now);
      return Promise.allSettled(due.map(({ id }) => Promise.resolve().then(() => this.dispatchDue(id, now))));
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

function nextRun(now: Date, { intervalMinutes, schedule }: Pick<Routine, "intervalMinutes" | "schedule">): string | null {
  const next = new Date(now.getTime() + intervalMinutes * 60_000);
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 ||
      !Number.isFinite(next.getTime()) || next.getUTCFullYear() > 9999) {
    throw new CognitionServiceError(400, "Routine interval must be a positive number of whole minutes within the scheduling range");
  }
  if (schedule?.kind === "event") return null;
  if (schedule?.kind === "weekly") {
    // Weekly schedules follow the daemon's wall clock, including daylight-saving transitions.
    const [hour, minute] = schedule.time.split(":").map(Number);
    const day = new Date(now);
    day.setDate(day.getDate() + (schedule.weekday + 7 - day.getDay()) % 7);
    day.setHours(hour, minute, 0, 0);
    if (day <= now) {
      day.setDate(day.getDate() + 7);
      day.setHours(hour, minute, 0, 0);
    }
    return day.toISOString();
  }
  return next.toISOString();
}

function withId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids : [...ids, id];
}
