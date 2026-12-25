import type { DatabaseSync } from "node:sqlite";
import { atomic } from "./atomic.js";
import { ServiceError } from "./service-error.js";

export class DispatchChain {
  constructor(
    private db: DatabaseSync,
    private override?: number,
  ) {
    atomic(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS automatic_dispatches(
        dispatch_id TEXT PRIMARY KEY, causal_chain_id TEXT NOT NULL, parent_event_id TEXT NOT NULL,
        immediate INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS wake_settings(id INTEGER PRIMARY KEY CHECK(id=1),cap INTEGER NOT NULL CHECK(cap BETWEEN 1 AND 1024));
        INSERT OR IGNORE INTO wake_settings VALUES(1,128);
        CREATE TABLE IF NOT EXISTS wake_fairness(thread TEXT PRIMARY KEY, streak INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS wake_cycles(chain TEXT PRIMARY KEY, cycle INTEGER NOT NULL, state TEXT NOT NULL, cap INTEGER);
        CREATE TABLE IF NOT EXISTS wake_controls(request TEXT PRIMARY KEY, chain TEXT NOT NULL, cycle INTEGER NOT NULL, action TEXT NOT NULL, result INTEGER NOT NULL);`);
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('automatic_dispatches') WHERE name='cycle'",
          )
          .get()
      ) {
        // Legacy claims are evidence of usage, but their exact order and reminder are unknown.
        db.exec(`ALTER TABLE automatic_dispatches ADD COLUMN cycle INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE automatic_dispatches ADD COLUMN ordinal INTEGER;
          ALTER TABLE automatic_dispatches ADD COLUMN cap INTEGER;
          ALTER TABLE automatic_dispatches ADD COLUMN reminder TEXT;
          ALTER TABLE automatic_dispatches ADD COLUMN merged_into TEXT;
          INSERT INTO wake_cycles SELECT causal_chain_id,1,CASE WHEN max(paused) THEN 'paused' ELSE 'active' END,
            CASE WHEN max(paused) THEN 32 END FROM automatic_dispatches GROUP BY causal_chain_id;
          UPDATE automatic_dispatches SET paused=1 WHERE claimed=0 AND causal_chain_id IN (SELECT chain FROM wake_cycles WHERE state='paused');
          CREATE INDEX wake_count ON automatic_dispatches(causal_chain_id,cycle,claimed);
          CREATE UNIQUE INDEX wake_sequence ON automatic_dispatches(causal_chain_id,cycle,ordinal)`);
      }
    });
  }
  get limit() {
    return (
      this.override ??
      Number(this.db.prepare("SELECT cap FROM wake_settings").get()!.cap)
    );
  }
  setLimit(limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1024)
      throw new ServiceError(400, "Invalid automatic wake limit");
    this.db.prepare("UPDATE wake_settings SET cap=?").run(limit);
  }
  private record(id: string) {
    return this.db
      .prepare("SELECT rowid,* FROM automatic_dispatches WHERE dispatch_id=?")
      .get(id);
  }
  link(id: string, parent: string, urgency: "normal" | "immediate") {
    const source = this.record(parent);
    this.acceptRemote(id, {
      causalChainId: String(source?.causal_chain_id ?? parent),
      parentEventId: parent,
      urgency,
      cycle: Number(source?.cycle ?? 1),
    });
  }
  lineage(id: string) {
    return String(this.record(id)?.causal_chain_id ?? id);
  }
  acceptRemote(
    id: string,
    origin: {
      causalChainId: string;
      parentEventId: string;
      urgency: string;
      cycle?: number;
    },
  ) {
    atomic(this.db, () => {
      this.db
        .prepare("INSERT OR IGNORE INTO wake_cycles VALUES(?,1,'active',NULL)")
        .run(origin.causalChainId);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO automatic_dispatches(dispatch_id,causal_chain_id,parent_event_id,immediate,cycle,paused)
        SELECT ?,chain,?,?,?,state!='active' OR cycle!=? FROM wake_cycles WHERE chain=?`,
        )
        .run(
          id,
          origin.parentEventId,
          Number(origin.urgency === "immediate"),
          origin.cycle ?? 1,
          origin.cycle ?? 1,
          origin.causalChainId,
        );
    });
  }
  priority(id: string) {
    return Number(this.record(id)?.immediate ?? 0);
  }
  paused(id: string) {
    return !!this.record(id)?.paused;
  }
  reminder(id: string) {
    const value = this.record(id)?.reminder;
    return value ? String(value) : undefined;
  }
  order(id: string, thread: string) {
    const row = this.record(id);
    if (!row) return 0;
    const owes =
      Number(
        this.db
          .prepare("SELECT streak FROM wake_fairness WHERE thread=?")
          .get(thread)?.streak ?? 0,
      ) >= 3;
    return (
      Number(row.rowid) +
      (!!row.immediate === owes ? 0 : -Number.MAX_SAFE_INTEGER)
    );
  }
  pending() {
    return this.db
      .prepare(
        `SELECT chain, c.cycle,c.cap, sum(d.claimed) used,sum(d.claimed=0 AND d.merged_into IS NULL) pending
      FROM wake_cycles c JOIN automatic_dispatches d ON d.causal_chain_id=c.chain AND d.cycle=c.cycle
      WHERE state='paused' GROUP BY chain`,
      )
      .all();
  }
  control(
    chain: string,
    cycle: number,
    action: "continue" | "stop",
    request: string,
  ) {
    return atomic(this.db, () => {
      const prior = this.db
        .prepare("SELECT * FROM wake_controls WHERE request=?")
        .get(request);
      if (
        prior &&
        prior.chain === chain &&
        prior.cycle === cycle &&
        prior.action === action
      )
        return Number(prior.result);
      const next = cycle + Number(action === "continue");
      if (
        prior ||
        !this.db
          .prepare(
            `UPDATE wake_cycles SET cycle=?,state=?,cap=NULL WHERE chain=? AND cycle=? AND (state='paused' OR (state='active' AND ?='stop'))`,
          )
          .run(
            next,
            action === "continue" ? "active" : "stopped",
            chain,
            cycle,
            action,
          ).changes
      )
        throw new ServiceError(409, "Stale automatic chain control");
      if (action === "continue")
        this.db
          .prepare(
            "UPDATE automatic_dispatches SET cycle=?,paused=0 WHERE causal_chain_id=? AND cycle=? AND claimed=0",
          )
          .run(next, chain, cycle);
      else
        this.db
          .prepare(
            "UPDATE automatic_dispatches SET paused=1 WHERE causal_chain_id=? AND cycle=? AND claimed=0",
          )
          .run(chain, cycle);
      this.db
        .prepare("INSERT INTO wake_controls VALUES(?,?,?,?,?)")
        .run(request, chain, cycle, action, next);
      return next;
    });
  }
  claim(id: string, thread?: string) {
    return atomic(this.db, () => {
      const row = this.record(id);
      if (!row || row.claimed) return true;
      if (row.paused || row.merged_into) return false;
      const limit = this.limit;
      const n =
        1 +
        Number(
          this.db
            .prepare(
              "SELECT count(*) n FROM automatic_dispatches WHERE causal_chain_id=? AND cycle=? AND claimed=1",
            )
            .get(row.causal_chain_id, row.cycle)!.n,
        );
      if (n > limit) {
        this.db
          .prepare("UPDATE wake_cycles SET state='paused',cap=? WHERE chain=?")
          .run(limit, row.causal_chain_id);
        this.db
          .prepare(
            "UPDATE automatic_dispatches SET paused=1 WHERE causal_chain_id=? AND cycle=? AND claimed=0",
          )
          .run(row.causal_chain_id, row.cycle);
        return false;
      }
      const reminder =
        n > limit - 2
          ? `本周期第 ${n}/${limit} 次，本次后还可自动唤醒 ${limit - n} 次，请保存进度`
          : null;
      this.db
        .prepare(
          "UPDATE automatic_dispatches SET claimed=1,ordinal=?,cap=?,reminder=? WHERE dispatch_id=?",
        )
        .run(n, limit, reminder, id);
      if (thread)
        this.db
          .prepare(
            `INSERT INTO wake_fairness VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET
        streak=CASE WHEN excluded.streak THEN min(3,streak+1) ELSE 0 END`,
          )
          .run(thread, row.immediate);
      return true;
    });
  }
}
