import type { DatabaseSync } from "node:sqlite";
import { atomic } from "./atomic.js";

export class DispatchChain {
  constructor(
    private db: DatabaseSync,
    private limit = 32,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS automatic_dispatches(
    dispatch_id TEXT PRIMARY KEY, causal_chain_id TEXT NOT NULL, parent_event_id TEXT NOT NULL,
    immediate INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS dispatch_chain_idx ON automatic_dispatches(causal_chain_id,claimed)`);
  }
  link(dispatch: string, parent: string, urgency: "normal" | "immediate") {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO automatic_dispatches(dispatch_id,causal_chain_id,parent_event_id,immediate)
    VALUES(?,coalesce((SELECT causal_chain_id FROM automatic_dispatches WHERE dispatch_id=?),?),?,?)`,
      )
      .run(dispatch, parent, parent, parent, Number(urgency === "immediate"));
  }
  lineage(id:string) {
    const row=this.db.prepare("SELECT causal_chain_id FROM automatic_dispatches WHERE dispatch_id=?").get(id);
    return String(row?.causal_chain_id ?? id);
  }
  acceptRemote(task:string, origin:{causalChainId:string;parentEventId:string;urgency:string}) {
    this.db.prepare(`INSERT INTO automatic_dispatches(dispatch_id,causal_chain_id,parent_event_id,immediate)
      VALUES(?,?,?,?)`).run(task,origin.causalChainId,origin.parentEventId,Number(origin.urgency==="immediate"));
  }
  priority(id: string) {
    return Number(
      this.db
        .prepare(
          "SELECT immediate FROM automatic_dispatches WHERE dispatch_id=? AND paused=0",
        )
        .get(id)?.immediate ?? 0,
    );
  }
  available(id:string) {
    const row=this.db.prepare(`SELECT claimed,paused,
      (SELECT COUNT(*) FROM automatic_dispatches b WHERE b.causal_chain_id=a.causal_chain_id AND b.claimed=1) n
      FROM automatic_dispatches a WHERE dispatch_id=?`).get(id);
    return !!row && !row.paused && (!!row.claimed || Number(row.n)<this.limit);
  }
  claim(id: string) {
    return atomic(this.db, () => {
      const row = this.db
        .prepare("SELECT * FROM automatic_dispatches WHERE dispatch_id=?")
        .get(id);
      if (!row || row.claimed) return true;
      const count = this.db
        .prepare(
          "SELECT COUNT(*) n FROM automatic_dispatches WHERE causal_chain_id=? AND claimed=1",
        )
        .get(row.causal_chain_id);
      const pause = Number(count?.n) >= this.limit;
      this.db
        .prepare(
          "UPDATE automatic_dispatches SET paused=?,claimed=? WHERE dispatch_id=?",
        )
        .run(Number(pause), Number(!pause), id);
      return !pause;
    });
  }
}
