import { randomUUID } from "node:crypto";
import { delivery, ServiceError, type DeliveryStatus } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";

export const deliveryEvent = "entra.delivery";
export const terminalDelivery = z.enum(["delivered", "duplicate", "offline", "timeout", "rejected", "cancelled"]);
export const pendingAfterMs = 1000;
type Scope = { owner: string; thread: string };
type Row = Scope & { id: string; request: string; target: string; deadline: number; status: DeliveryStatus };

function receipt(row: Row) {
  return {
    ...delivery(row.status),
    deliveryId: row.id,
    requestId: row.request,
    botId: row.target,
    deadline: new Date(row.deadline).toISOString(),
  };
}
export type Receipt = ReturnType<typeof receipt>;

// Receipts never contain message text or credentials. An attempt has its own ID;
// retries retain the business request ID and cannot overwrite an earlier outcome.
export class BotReceipts {
  private sending = new Set<string>();
  private stopped = false;
  constructor(
    private db: EntraDatabase,
    private kind: "internal" | "dot",
    private notify: (scope: Scope, data: Receipt) => Promise<boolean>,
  ) {}
  stop() {
    this.stopped = true;
  }
  open(scope: Scope, request: string, target: string, deadline: number, id: string = randomUUID(), provisional = false) {
    if (this.stopped || !this.db.sqlite.isOpen) throw new ServiceError(503, "Bridge stopped");
    const row = { ...scope, id, request, target, deadline, status: "pending" as const };
    this.db.sqlite
      .prepare(
        "INSERT INTO bot_receipts(id,kind,owner,thread,request,target,deadline,status,notify) VALUES(?,?,?,?,?,?,?,'pending',?)",
      )
      .run(id, this.kind, scope.owner, scope.thread, request, target, deadline, provisional ? -2 : 0);
    return receipt(row);
  }
  // -2 is a reservation. Only pending responses may expose a receipt or cause a notification.
  confirmReservation(id: string, expose: boolean) {
    const action = expose ? "UPDATE bot_receipts SET notify=0" : "DELETE FROM bot_receipts";
    this.db.sqlite.prepare(action + " WHERE kind=? AND id=? AND notify=-2").run(this.kind, id);
  }
  has(id: string) {
    return !!this.db.sqlite.prepare("SELECT 1 FROM bot_receipts WHERE notify!=-2 AND kind=? AND id=?").get(this.kind, id);
  }
  get(scope: Scope, id: string) {
    const row = this.db.sqlite
      .prepare("SELECT * FROM bot_receipts WHERE notify!=-2 AND kind=? AND owner=? AND thread=? AND id=?")
      .get(this.kind, scope.owner, scope.thread, id) as Row | undefined;
    if (!row) throw new ServiceError(404, "Unknown delivery");
    if (row.status === "pending" && row.deadline <= Date.now()) {
      this.finish(id, "timeout");
      row.status = "timeout";
    }
    return receipt(row);
  }
  pending(scope: Scope, request: string, target: string, deadline: number) {
    const row = this.db.sqlite.prepare(`SELECT * FROM bot_receipts WHERE kind=? AND owner=? AND thread=?
      AND request=? AND target=? AND status='pending' AND deadline>? AND notify!=-2 LIMIT 1`)
      .get(this.kind, scope.owner, scope.thread, request, target, Date.now()) as Row | undefined;
    return row ? receipt(row) : this.open(scope, request, target, deadline);
  }
  finish(id: string, status: DeliveryStatus) {
    if (status === "pending") return;
    if (this.stopped || !this.db.sqlite.isOpen) return;
    this.db.sqlite
      .prepare(
        "UPDATE bot_receipts SET status=CASE WHEN deadline<=? THEN 'timeout' ELSE ? END WHERE kind=? AND id=? AND status='pending'",
      )
      .run(Date.now(), terminalDelivery.parse(status), this.kind, id);
  }
  async wait<T extends { status: DeliveryStatus }>(scope: Scope, request: string, target: string, deadline: number, work: Promise<T>) {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), pendingAfterMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result?.status === "pending") return this.pending(scope, request, target, deadline);
    if (result) return result;
    const pending = this.pending(scope, request, target, deadline);
    void work.then(
      (r) => this.finish(pending.deliveryId, r.status),
      () => this.finish(pending.deliveryId, "rejected"),
    );
    return pending;
  }
  tick() {
    if (this.stopped || !this.db.sqlite.isOpen) return;
    const now = Date.now(),
      sql = this.db.sqlite;
    sql.prepare("DELETE FROM bot_receipts WHERE kind=? AND notify=-2 AND deadline<=?").run(this.kind, now);
    sql.prepare("UPDATE bot_receipts SET status='timeout' WHERE kind=? AND status='pending' AND deadline<=?").run(this.kind, now);
    sql.prepare("DELETE FROM bot_receipts WHERE kind=? AND deadline<?").run(this.kind, now - 86400000);
    const rows = sql
      .prepare(
        "SELECT * FROM bot_receipts WHERE kind=? AND notify>=0 AND notify<=? AND status!='pending' ORDER BY notify,deadline LIMIT 16",
      )
      .all(this.kind, now) as Row[];
    for (const row of rows) {
      if (this.sending.has(row.id)) continue;
      this.sending.add(row.id);
      sql.prepare("UPDATE bot_receipts SET notify=? WHERE id=?").run(now + 10000, row.id);
      void this.notify(row, receipt(row))
        .then((ok) => {
          if (ok && !this.stopped && sql.isOpen) sql.prepare("UPDATE bot_receipts SET notify=-1 WHERE id=?").run(row.id);
        })
        .catch(() => {})
        .finally(() => this.sending.delete(row.id));
    }
  }
}
