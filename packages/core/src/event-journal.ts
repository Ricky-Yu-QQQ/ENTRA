import { randomUUID } from "node:crypto";
import type { Task, TaskEvent } from "@entra/contracts";
import type { EntraDatabase, EventReplayOptions, LocalFileStore } from "@entra/storage";

export type AppendEvent = (event: Omit<TaskEvent, "seq">) => TaskEvent;
type EventListener = (event: TaskEvent) => void;

export function taskUpdatedEvent(task: Task, runId?: string): Omit<TaskEvent, "seq"> {
  return {
    id: randomUUID(), type: "task_updated", taskId: task.id, conversationId: task.conversationId, runId,
    payload: { task }, createdAt: task.updatedAt,
  };
}

const checkpointPath = ".journal-checkpoint.json";
interface JournalCheckpoint {
  generation: string;
  seq: number;
  eventId: string | null;
}

export class EventJournal {
  private readonly listeners = new Set<EventListener>();
  private publishedSeq: number;
  private publishing = false;

  readonly generation: string;
  private checkpointSeq = -1;

  constructor(private readonly database: EntraDatabase, private readonly files?: LocalFileStore) {
    this.generation = database.transaction(() => {
      database.sqlite.exec(`CREATE TABLE IF NOT EXISTS event_journal_generation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
      )`);
      const state = database.sqlite.prepare("SELECT generation FROM event_journal_generation WHERE singleton = 1").get();
      const saved = this.readCheckpoint();
      const previous = typeof state?.generation === "string" ? state.generation : undefined;
      if (previous && (saved?.generation !== previous || this.eventIdAt(saved.seq) === saved.eventId)) return previous;
      // The checkpoint sits outside SQLite so restoring an older backup of the
      // same database can still be distinguished from restarting the daemon.
      const generation = randomUUID();
      database.sqlite.prepare("INSERT OR REPLACE INTO event_journal_generation VALUES (1, ?)").run(generation);
      return generation;
    });
    this.publishedSeq = this.maxSeq();
  }

  maxSeq(): number {
    const row = this.database.sqlite.prepare("SELECT max(seq) AS seq FROM task_events").get();
    return Number(row?.seq ?? 0);
  }

  eventIdAt(seq: number): string | null {
    const row = this.database.sqlite.prepare("SELECT id FROM task_events WHERE seq = ?").get(seq);
    return typeof row?.id === "string" ? row.id : null;
  }

  snapshot() {
    const row = this.database.sqlite.prepare("SELECT seq, id FROM task_events ORDER BY seq DESC LIMIT 1").get();
    const maxSeq = Number(row?.seq ?? 0);
    this.checkpoint(maxSeq, typeof row?.id === "string" ? row.id : null);
    return { journalGeneration: this.generation, maxSeq };
  }

  checkpoint(seq: number, eventId: string | null): void {
    if (!this.files || seq <= this.checkpointSeq) return;
    this.files.write("transcripts", checkpointPath, JSON.stringify({ generation: this.generation, seq, eventId }));
    this.checkpointSeq = seq;
  }

  private readCheckpoint(): JournalCheckpoint | undefined {
    if (!this.files) return;
    try {
      const saved = JSON.parse(this.files.readText("transcripts", checkpointPath)) as JournalCheckpoint;
      if (typeof saved?.generation === "string" && Number.isSafeInteger(saved.seq) && saved.seq >= 0 &&
          (typeof saved.eventId === "string" || (saved.seq === 0 && saved.eventId === null))) return saved;
      throw new Error("Invalid event journal checkpoint");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  append(event: Omit<TaskEvent, "seq">): TaskEvent {
    return this.commit((append) => append(event));
  }

  listEventsSince(seq: number, options?: EventReplayOptions): TaskEvent[] {
    return this.database.listEventsSince(seq, options);
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Commit the state changes and their events together before notifying listeners. */
  commit<T>(write: (append: AppendEvent) => T): T {
    return this.database.transaction(() => {
      let appended = false;
      const result = write((event) => {
        appended = true;
        return this.database.appendEvent(event);
      });
      if (appended) this.database.afterCommit(() => this.publish());
      return result;
    });
  }

  private publish(): void {
    if (this.publishing) return;
    this.publishing = true;
    try {
      // Read committed rows in order across nested transactions and listener writes.
      for (;;) {
        const events = this.listEventsSince(this.publishedSeq, { limit: 500 });
        if (events.length === 0) return;
        for (const event of events) {
          this.publishedSeq = event.seq;
          for (const listener of [...this.listeners]) {
            try {
              listener(event);
            } catch {
              // A failed subscriber must leave the journal and other subscribers usable.
            }
          }
        }
      }
    } finally {
      this.publishing = false;
    }
  }
}
