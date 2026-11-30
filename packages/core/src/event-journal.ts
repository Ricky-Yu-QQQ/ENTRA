import type { TaskEvent } from "@entra/contracts";
import type { EntraDatabase, EventReplayOptions } from "@entra/storage";

type AppendEvent = (event: Omit<TaskEvent, "seq">) => TaskEvent;
type EventListener = (event: TaskEvent) => void;

export class EventJournal {
  private readonly listeners = new Set<EventListener>();
  private publishedSeq: number;
  private publishing = false;

  constructor(private readonly database: EntraDatabase) {
    this.publishedSeq = this.maxSeq();
  }

  maxSeq(): number {
    const row = this.database.sqlite.prepare("SELECT max(seq) AS seq FROM task_events").get();
    return Number(row?.seq ?? 0);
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
