import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

interface Candidate {
  conversationId: string;
  agentId: string;
  purpose: "memory" | "compact";
  throughSeq: number;
  dueAt: number;
}
export type IdleJob = Candidate & {
  token: string;
  signal: AbortSignal;
  afterSeq: number;
};

// A lease protects the frozen range. New arrivals can extend the pending
// range while an earlier batch is still in flight.
export class IdleJobScheduler {
  private active = new Map<
    string,
    { conversation: string; purpose:string; controller: AbortController }
  >();
  private stopped = false;
  constructor(
    private db: DatabaseSync,
    private allowCompaction = () => false,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS idle_jobs(
 conversation TEXT NOT NULL,agent TEXT NOT NULL,purpose TEXT NOT NULL,
 processed INTEGER NOT NULL DEFAULT 0, through_seq INTEGER NOT NULL,due INTEGER,
 token TEXT,expires INTEGER,PRIMARY KEY(conversation,agent,purpose))`);
    // Never resume a possibly dispatched paid operation after a crash.
    db.exec("DELETE FROM idle_jobs WHERE purpose='compact'");
    if (!db.prepare("PRAGMA table_info(idle_jobs)").all().some(row=>row.name==="failures"))
      db.exec("ALTER TABLE idle_jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0");
  }
  scheduleCompaction(input:{conversationId:string;agentId:string;throughSeq:number;used:number;window:number;alreadyCompacted:boolean},now:number) {
    if (!this.allowCompaction() || input.alreadyCompacted || !(input.window>0 && input.used>0) ||
        (input.used/input.window<0.7 && input.used<100_000)) return false;
    this.register({...input,purpose:"compact",dueAt:now+600_000});
    return true;
  }
  establishBaseline(agent: string | null = null) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idle_jobs(conversation,agent,purpose,processed,through_seq)
      SELECT c.id,c.agent_id,'memory',coalesce(max(m.seq),0),coalesce(max(m.seq),0)
      FROM conversations c LEFT JOIN messages m ON m.conversation_id=c.id WHERE (? IS NULL OR c.agent_id=?) GROUP BY c.id`,
      )
      .run(agent, agent);
  }
  resetMemoryBaseline(agent: string) {
    const rows = this.db
      .prepare("SELECT id FROM conversations WHERE agent_id=?")
      .all(agent);
    for (const { id } of rows) this.cancel(String(id),"memory");
    this.db
      .prepare("DELETE FROM idle_jobs WHERE agent=? AND purpose='memory'")
      .run(agent);
    this.establishBaseline(agent);
  }
  register(c: Candidate) {
    if (this.stopped || (c.purpose === "compact" && !this.allowCompaction()))
      return;
    this.db
      .prepare(
        `INSERT INTO idle_jobs(conversation,agent,purpose,through_seq,due) VALUES(?,?,?,?,?)
 ON CONFLICT(conversation,agent,purpose) DO UPDATE SET through_seq=max(through_seq,excluded.through_seq),due=excluded.due,failures=CASE WHEN excluded.through_seq>through_seq THEN 0 ELSE failures END
 WHERE excluded.through_seq > processed`,
      )
      .run(c.conversationId, c.agentId, c.purpose, c.throughSeq, c.dueAt);
  }
  claimDue(now: number): IdleJob | undefined {
    if (this.stopped) return;
    const token = randomUUID();
    const row = this.db
      .prepare(
        `UPDATE idle_jobs SET token=?,expires=? WHERE rowid=(
 SELECT rowid FROM idle_jobs j WHERE due<=? AND through_seq>processed AND (purpose='memory' OR ?)
 AND NOT EXISTS(SELECT 1 FROM idle_jobs busy WHERE busy.agent=j.agent AND busy.expires>?)
 ORDER BY due,rowid LIMIT 1) RETURNING conversation AS conversationId,agent AS agentId,
 purpose,through_seq AS throughSeq,processed AS afterSeq,due AS dueAt`,
      )
      .get(token, now + 120000, now, Number(this.allowCompaction()), now);
    if (!row) return;
    const controller = new AbortController();
    this.active.set(token, {
      conversation: String(row.conversationId),purpose:String(row.purpose),
      controller,
    });
    return {
      ...(row as unknown as Candidate & { afterSeq: number }),
      token,
      signal: controller.signal,
    };
  }
  cancel(conversation: string,purpose?:Candidate["purpose"]) {
    if (this.stopped) return;
    this.db
      .prepare(
        "UPDATE idle_jobs SET token=NULL,expires=NULL,due=NULL WHERE conversation=? AND (? IS NULL OR purpose=?)",
      )
      .run(conversation,purpose??null,purpose??null);
    for (const [token, entry] of this.active)
      if (entry.conversation === conversation && (!purpose || purpose===entry.purpose)) {
        entry.controller.abort();
        this.active.delete(token);
      }
  }
  fail(job:IdleJob,now:number,baseMs:number) {
    if (this.stopped || job.signal.aborted || !this.active.delete(job.token)) return;
    this.db.prepare(`UPDATE idle_jobs SET token=NULL, expires=NULL,
      failures=failures+1,due=CASE WHEN failures<4 THEN ? + ?*(1<<failures) ELSE NULL END
      WHERE token=?`).run(now,baseMs,job.token);
  }
  finish(job: IdleJob, retryAt?: number) {
    if (!this.active.delete(job.token) || this.stopped || job.signal.aborted)
      return false;
    if (
      retryAt !== undefined ||
      (job.purpose === "compact" && !this.allowCompaction())
    ) {
      this.db
        .prepare(
          "UPDATE idle_jobs SET token=NULL,expires=NULL,due=? WHERE token=?",
        )
        .run(retryAt ?? null, job.token);
      return false;
    }
    return (
      this.db
        .prepare(
          "UPDATE idle_jobs SET token=NULL,expires=NULL,failures=0,processed=? WHERE token=?",
        )
        .run(job.throughSeq, job.token).changes === 1
    );
  }
  stop() {
    this.stopped = true;
    for (const [token, { controller }] of this.active) {
      controller.abort();
      this.db
        .prepare("UPDATE idle_jobs SET token=NULL,expires=NULL WHERE token=?")
        .run(token);
    }
    this.active.clear();
  }
}
