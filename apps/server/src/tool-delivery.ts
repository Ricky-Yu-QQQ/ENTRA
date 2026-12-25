import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ServiceError } from "@entra/core";

type Scope = {
  conversation: string;
  run: string;
  call: string | number | undefined;
};
const active = new WeakMap<DatabaseSync, Map<string, Promise<unknown>>>();

// The MCP listener is scoped to a single run. Persist the protocol mapping
// before provider I/O so a restart can recover the same business key.
export async function deliverOnce<T extends { status?: string }>(
  db: DatabaseSync,
  scope: Scope,
  key: string | undefined,
  payload: unknown,
  send: (requestId: string) => Promise<T>,
  validate?: (receipt: T) => void,
): Promise<T> {
  if (scope.call == null && !key)
    throw new ServiceError(400, "MISSING_DELIVERY_ID");
  db.exec(`CREATE TABLE IF NOT EXISTS bot_tool_calls(
    thread TEXT NOT NULL,call TEXT NOT NULL,request TEXT NOT NULL,fingerprint TEXT NOT NULL,receipt TEXT,
    PRIMARY KEY(thread,call),UNIQUE(thread,request))`);
  const call = JSON.stringify([scope.run, scope.call ?? key]);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  const thread = scope.conversation;
  const prior = db
    .prepare("SELECT * FROM bot_tool_calls WHERE thread=? AND call=?")
    .get(thread, call);
  const request = key ?? (prior ? String(prior.request) : randomUUID());
  db.prepare("INSERT OR IGNORE INTO bot_tool_calls VALUES(?,?,?,?,NULL)").run(
    thread,
    call,
    request,
    fingerprint,
  );
  const row = db
    .prepare("SELECT * FROM bot_tool_calls WHERE thread=? AND request=?")
    .get(thread, request);
  if (
    !row ||
    row.fingerprint !== fingerprint ||
    (prior && prior.request !== request)
  )
    throw new ServiceError(409, "REQUEST_ID_CONFLICT " + request);
  const saved: T | undefined = row.receipt
    ? JSON.parse(String(row.receipt))
    : undefined;
  if (saved) validate?.(saved);
  if (row.call !== call)
    throw new ServiceError(
      409,
      `DUPLICATE_DELIVERY ${request} ${saved?.status ?? "pending"}`,
    );
  if (saved) return saved;
  let running = active.get(db);
  if (!running) active.set(db, (running = new Map()));
  const id = JSON.stringify([thread, request]);
  const pending = running.get(id);
  if (pending) return pending as Promise<T>;
  const work = Promise.resolve()
    .then(() => send(request))
    .then((result) => {
      db.prepare(
        "UPDATE bot_tool_calls SET receipt=? WHERE thread=? AND request=?",
      ).run(JSON.stringify(result), thread, request);
      return result;
    })
    .finally(() => running.delete(id));
  running.set(id, work);
  return work;
}
