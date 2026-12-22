import type { DatabaseSync } from "node:sqlite";

// Nested operations join the caller's transaction. All callbacks here are
// synchronous. Provider I/O always happens outside the write transaction.
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
