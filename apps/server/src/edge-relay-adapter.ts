import type { RoutineScheduler } from "@entra/cognition";
import type { TaskEngine } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";

const relayPage = z.object({
  events: z.array(z.object({
    id: z.string().min(1),
    source: z.string().min(1),
    payload: z.unknown(),
    receivedAt: z.string().datetime(),
  }).transform(({ id, source, payload, receivedAt }) => ({ id, source, payload, receivedAt }))),
  nextCursor: z.string().min(1).max(512),
});

export type EdgeRelayEvent = z.infer<typeof relayPage>["events"][number];

export interface EdgeRelayStatus {
  enabled: boolean;
  relayUrl: string | null;
  lastSyncAt: string | null;
  status: "connected" | "error" | "disabled";
}

export interface EdgeRelayAdapterOptions {
  relayUrl?: string;
  secret?: string;
  pollIntervalMs?: number;
  onEvents?: (events: readonly EdgeRelayEvent[], signal: AbortSignal) => void | Promise<void>;
}

const taskMap = z.record(z.union([
  z.string().min(1),
  z.object({ taskId: z.string().min(1) }).strict(),
  z.object({ routineId: z.string().min(1) }).strict(),
]));
export type EdgeRelayTaskMap = z.infer<typeof taskMap>;

export function readEdgeRelayTaskMap(value = process.env.ENTRA_EDGE_RELAY_TASK_MAP): EdgeRelayTaskMap {
  return value ? taskMap.parse(JSON.parse(value)) : {};
}

export class EdgeRelayDispatcher {
  private readonly targets;

  constructor(private readonly database: EntraDatabase, private readonly tasks: TaskEngine,
    private readonly routines: RoutineScheduler, mapping: EdgeRelayTaskMap) {
    this.targets = new Map(Object.entries(mapping));
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS edge_relay_cursor (
        relay_url TEXT PRIMARY KEY, cursor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edge_relay_events (
        relay_url TEXT NOT NULL, relay_event_id TEXT NOT NULL, cursor TEXT NOT NULL,
        source TEXT NOT NULL, payload TEXT NOT NULL, received_at TEXT NOT NULL,
        disposition TEXT NOT NULL, task_id TEXT, routine_id TEXT, detail TEXT,
        PRIMARY KEY (relay_url, relay_event_id)
      );
    `);
  }

  cursor(url: string): string | undefined {
    return this.database.sqlite.prepare("SELECT cursor FROM edge_relay_cursor WHERE relay_url = ?")
      .get(url)?.cursor as string | undefined;
  }

  commitPage(url: string, { events, nextCursor }: z.infer<typeof relayPage>): void {
    this.database.transaction(() => {
      const seen = this.database.sqlite.prepare("SELECT 1 FROM edge_relay_events WHERE relay_url = ? AND relay_event_id = ?");
      const record = this.database.sqlite.prepare(`
        INSERT INTO edge_relay_events (relay_url, relay_event_id, cursor, source, payload, received_at,
          disposition, task_id, routine_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const position = /^(.*:)([1-9][0-9]*)$/u.exec(nextCursor);
      for (const [index, event] of events.entries()) {
        if (seen.get(url, event.id)) continue;
        const cursor = position ? position[1] + (Number(position[2]) - events.length + index + 1) : nextCursor;
        const { taskId, routineId, detail } = this.dispatch(event.source);
        record.run(url, event.id, cursor, event.source, JSON.stringify(event.payload ?? null), event.receivedAt,
          detail ? "audited" : "dispatched", taskId ?? null, routineId ?? null, detail ?? null);
      }
      this.database.sqlite.prepare(`
        INSERT INTO edge_relay_cursor (relay_url, cursor) VALUES (?, ?)
        ON CONFLICT (relay_url) DO UPDATE SET cursor = excluded.cursor
      `).run(url, nextCursor);
    });
  }

  private dispatch(source: string): { taskId?: string; routineId?: string; detail?: string } {
    const target = this.targets.get(source);
    if (!target) return { detail: "No trigger configured for this source" };
    const entry = typeof target === "string"
      ? (target.startsWith("routine:") ? { routineId: target.slice(8) }
        : target.startsWith("task:") ? { taskId: target.slice(5) }
        : this.database.getRoutine(target) ? { routineId: target } : { taskId: target })
      : target;
    try {
      if ("routineId" in entry) {
        return { ...entry, taskId: this.routines.triggerEventRoutine(entry.routineId).task.id };
      }
      const id = entry.taskId;
      const task = this.tasks.getTask(id);
      switch (task.status) {
        case "CREATED":
        case "QUEUED":
        case "RETRYING":
          this.tasks.startTask(id);
          break;
        case "WAITING_USER":
        case "WAITING_APPROVAL":
        case "WAITING_EXTERNAL":
          this.tasks.resumeTask(id);
          break;
        case "FAILED":
        case "CANCELLED":
          this.tasks.retryTask(id);
          break;
        default:
          return { taskId: id, detail: `Task status ${task.status} did not accept a trigger` };
      }
      return { taskId: id };
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && [404, 409].includes(Number(error.statusCode))) {
        return { ...entry, detail: error.message };
      }
      throw error;
    }
  }
}

function relayUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return;
    if (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) {
      return url;
    }
  } catch {
    return;
  }
}

export class EdgeRelayAdapter {
  private state: EdgeRelayStatus;
  private readonly endpoint?: URL;
  private readonly secret?: string;
  private readonly pollIntervalMs: number;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;

  constructor(private readonly options: EdgeRelayAdapterOptions = {}) {
    const value = options.relayUrl ?? process.env.ENTRA_EDGE_RELAY_URL;
    this.secret = options.secret ?? process.env.ENTRA_EDGE_RELAY_SECRET;
    const enabled = !!(value && this.secret);
    const url = enabled ? relayUrl(value) : undefined;
    const normalized = url?.href.replace(/\/$/u, "");
    this.endpoint = normalized ? new URL(`${normalized}/relay/poll`) : undefined;
    const interval = options.pollIntervalMs ?? 5_000;
    this.pollIntervalMs = Number.isSafeInteger(interval) && interval > 0 && interval <= 2_147_483_647 ? interval : 5_000;
    this.state = { enabled, relayUrl: normalized ?? null, lastSyncAt: null, status: enabled ? "error" : "disabled" };
  }

  getStatus(): EdgeRelayStatus {
    return { ...this.state };
  }

  start(dispatcher: EdgeRelayDispatcher): void {
    if (!this.endpoint || this.controller) return;
    this.controller = new AbortController();
    this.polling = this.poll(this.controller.signal, dispatcher);
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    await this.polling;
  }

  private async poll(lifecycle: AbortSignal, dispatcher: EdgeRelayDispatcher): Promise<void> {
    const url = new URL(this.endpoint!);
    const relay = this.state.relayUrl!;
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(10_000)]);
    try {
      const cursor = dispatcher.cursor(relay);
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await fetch(url, { headers: { Authorization: `Bearer ${this.secret}` }, signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Edge relay poll failed");
      }
      const { events, nextCursor } = relayPage.parse(await response.json());
      signal.throwIfAborted();
      if (events.length > 0) await this.options.onEvents?.(events, signal);
      signal.throwIfAborted();
      if (events.length && nextCursor === cursor) throw new Error("Edge relay returned events without advancing the cursor");
      if (cursor !== nextCursor || events.length) dispatcher.commitPage(relay, { events, nextCursor });
      this.state = { ...this.state, lastSyncAt: new Date().toISOString(), status: "connected" };
    } catch {
      if (!lifecycle.aborted) this.state = { ...this.state, status: "error" };
    } finally {
      if (!lifecycle.aborted) {
        this.timer = setTimeout(() => {
          this.polling = this.poll(lifecycle, dispatcher);
        }, this.pollIntervalMs).unref();
      }
    }
  }
}
