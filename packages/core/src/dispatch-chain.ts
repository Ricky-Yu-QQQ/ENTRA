import { createHash } from "node:crypto";
import type { WakeSnapshot } from "@entra/contracts";
import type { DatabaseSync } from "node:sqlite";
import { atomic } from "./atomic.js";
import { ServiceError } from "./service-error.js";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export class DispatchChain {
  constructor(
    private db: DatabaseSync,
    private override?: number,
  ) {
    atomic(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS automatic_dispatches(
        dispatch_id TEXT PRIMARY KEY, causal_chain_id TEXT NOT NULL, parent_event_id TEXT NOT NULL,
        immediate INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS remote_pending(chain TEXT,cycle INTEGER,host TEXT,pending INTEGER,PRIMARY KEY(chain,cycle,host));
        CREATE TABLE IF NOT EXISTS remote_claims(
          host TEXT NOT NULL,wake TEXT NOT NULL,chain TEXT NOT NULL,cycle INTEGER NOT NULL,PRIMARY KEY(host,wake,chain));
        CREATE INDEX IF NOT EXISTS remote_cycle ON remote_claims(chain,cycle);
        CREATE TABLE IF NOT EXISTS wake_requests(conversation TEXT,request TEXT,parent TEXT NOT NULL,PRIMARY KEY(conversation,request));
        CREATE TABLE IF NOT EXISTS wake_sources(wait_id TEXT,source TEXT,chain TEXT,cycle INTEGER,result TEXT,PRIMARY KEY(wait_id,source));
        CREATE TABLE IF NOT EXISTS wake_settings(id INTEGER PRIMARY KEY CHECK(id=1),cap INTEGER NOT NULL CHECK(cap BETWEEN 1 AND 1024));
        INSERT OR IGNORE INTO wake_settings VALUES(1,128);
        CREATE TABLE IF NOT EXISTS wake_revision(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
        INSERT OR IGNORE INTO wake_revision VALUES(1,1);
        CREATE TABLE IF NOT EXISTS wake_upstream(chain TEXT PRIMARY KEY,host TEXT NOT NULL,revision INTEGER NOT NULL,cap INTEGER NOT NULL,generation INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS wake_fairness(thread TEXT PRIMARY KEY, streak INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS wake_cycles(chain TEXT PRIMARY KEY, cycle INTEGER NOT NULL, state TEXT NOT NULL, cap INTEGER);
        CREATE TABLE IF NOT EXISTS wake_controls(request TEXT PRIMARY KEY, chain TEXT NOT NULL, cycle INTEGER NOT NULL, action TEXT NOT NULL, result INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS wake_control_order ON wake_controls(chain,cycle);`);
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
    atomic(this.db, () => {
      if (
        this.db
          .prepare("UPDATE wake_settings SET cap=? WHERE cap!=?")
          .run(limit, limit).changes
      )
        this.db.exec("UPDATE wake_revision SET revision=revision+1");
    });
  }
  private effectiveLimit(chain: string) {
    const upstream = this.db
      .prepare("SELECT cap FROM wake_upstream WHERE chain=?")
      .get(chain);
    return Math.min(this.limit, Number(upstream?.cap ?? 1024));
  }
  private record(id: string) {
    return this.db
      .prepare("SELECT rowid,* FROM automatic_dispatches WHERE dispatch_id=?")
      .get(id);
  }
  // A reservation alone does not establish delivery. Only a confirmed direct
  // user message in this run can change the parent of subsequent dispatches.
  runParent(run: { id: string; taskId: string; conversationId: string }) {
    const row = this.db
      .prepare(
        `SELECT i.request FROM messages m JOIN user_input_seq i
      ON i.conversation=m.conversation_id AND i.request=m.id
      WHERE m.conversation_id=? AND m.run_id=? AND m.role='user' AND m.id!=?
      ORDER BY m.seq DESC LIMIT 1`,
      )
      .get(run.conversationId, run.id, run.id);
    return String(row?.request ?? run.taskId);
  }
  rememberRequest(conversation: string, request: string, parent: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO wake_requests VALUES(?,?,?)")
      .run(conversation, request, parent);
  }
  requestParent(conversation: string, request: string) {
    const row = this.db
      .prepare(
        "SELECT parent FROM wake_requests WHERE conversation=? AND request=?",
      )
      .get(conversation, request);
    return row && String(row.parent);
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
  cycle(id: string) {
    return Number(this.record(id)?.cycle ?? 1);
  }
  snapshot(
    chain: string,
    host: string,
    versioned = true,
    scope: string | false = versioned ? chain : false,
  ): WakeSnapshot {
    const row = this.db
      .prepare("SELECT * FROM wake_cycles WHERE chain=?")
      .get(chain);
    const cycle = Number(row?.cycle ?? 1);
    const local = this.db
      .prepare(
        "SELECT dispatch_id FROM automatic_dispatches WHERE causal_chain_id=? AND cycle=? AND claimed=1",
      )
      .all(chain, cycle);
    const claims = local.map((r) => ({
      host,
      wake: createHash("sha256").update(String(r.dispatch_id)).digest("hex"),
    }));
    for (const r of this.db
      .prepare("SELECT host,wake FROM remote_claims WHERE chain=? AND cycle=?")
      .all(chain, cycle))
      claims.push({ host: String(r.host), wake: String(r.wake) });
    const pending = Number(
      this.db
        .prepare(
          "SELECT count(*) n FROM automatic_dispatches WHERE causal_chain_id=? AND cycle=? AND claimed=0 AND paused=1 AND merged_into IS NULL",
        )
        .get(chain, cycle)?.n,
    );
    const limit = this.effectiveLimit(chain);
    const policy = versioned
      ? {
          revision: Number(
            this.db
              .prepare(
                `SELECT revision + coalesce((SELECT generation FROM wake_upstream WHERE chain=?),0)
              AS version FROM wake_revision`,
              )
              .get(chain)!.version,
          ),
          limit,
          ...(cycle > 1 &&
          this.db
            .prepare(
              "SELECT 1 FROM wake_controls WHERE chain=? AND cycle=? AND action='continue'",
            )
            .get(chain, cycle - 1)
            ? { continuedFrom: cycle - 1 }
            : {}),
        }
      : undefined;
    // Only committed user/control receipts can bridge missed pauses. Do not
    // expose local request keys or raw chain names on the paired transport.
    const controls =
      scope === false
        ? undefined
        : {
            host,
            scope: digest(scope),
            records: this.db
              .prepare(
                `SELECT cycle,action,result,request FROM wake_controls WHERE chain=?
                 AND (action='continue' OR cycle=?) ORDER BY cycle`,
              )
              .all(chain, cycle)
              .map((r) => ({
                cycle: Number(r.cycle),
                action: r.action as "continue" | "stop",
                result: Number(r.result),
                receipt: digest(String(r.request)),
              })),
          };
    return {
      cycle,
      pending,
      ...(controls && { controls }),
      ...(policy && { policy }),
      cap: Number(row?.cap ?? limit),
      state: (row?.state ?? "active") as WakeSnapshot["state"],
      claims,
    };
  }
  merge(
    chain: string,
    self: string,
    snapshot: WakeSnapshot,
    peer?: string,
    direction: "origin" | "receiver" | "dispatch" = "origin",
    apply = (cycle: number, action: "continue" | "stop", key: string) => {
      this.control(chain, cycle, action, key);
    },
    scope = chain,
  ) {
    atomic(this.db, () => {
      this.db
        .prepare("INSERT OR IGNORE INTO wake_cycles VALUES(?,?,'active',NULL)")
        .run(
          chain,
          direction === "receiver" ||
            (direction === "origin" && snapshot.controls)
            ? 1
            : snapshot.cycle,
        );
      const current = this.db
        .prepare("SELECT cycle,state FROM wake_cycles WHERE chain=?")
        .get(chain)!;
      const cycle = Number(current.cycle);
      const upstream = this.db
        .prepare("SELECT host FROM wake_upstream WHERE chain=?")
        .get(chain);
      if (
        peer &&
        direction !== "receiver" &&
        upstream &&
        upstream.host !== peer
      )
        throw new ServiceError(403, "Unknown wake origin");
      // The workspace route authenticates the sender and binds scope to the
      // original delegation. A snapshot alone is not evidence of a transition.
      const journal =
        peer && direction !== "dispatch" ? snapshot.controls : undefined;
      if (journal) {
        if (journal.host !== peer || journal.scope !== digest(scope))
          throw new ServiceError(403, "Unrelated wake controls");
        const records = journal.records;
        const receipts = new Set<string>();
        let expected = records[0]?.cycle ?? snapshot.cycle;
        let stopped = false;
        for (const record of records) {
          if (
            stopped ||
            record.cycle !== expected ||
            receipts.has(record.receipt) ||
            record.result !== expected + Number(record.action === "continue")
          )
            throw new ServiceError(409, "Invalid wake control order");
          receipts.add(record.receipt);
          expected = record.result;
          stopped = record.action === "stop";
        }
        if (
          expected !== snapshot.cycle ||
          stopped !== (snapshot.state === "stopped") ||
          (snapshot.cycle > cycle &&
            (!records.length || records[0].cycle > cycle))
        )
          throw new ServiceError(409, "Incomplete wake control history");
        // The first legacy stop fenced the local cycle without trusting a
        // future ordinal. Complete only its verified terminal history. Never
        // reopen the chain, migrate pending work or schedule a drain here.
        if (current.state === "stopped" && stopped && snapshot.cycle > cycle) {
          const save = this.db.prepare(
            "INSERT INTO wake_controls VALUES(?,?,?,?,?)",
          );
          for (const record of records) {
            if (record.cycle < cycle) continue;
            save.run(
              "verified:" +
                chain +
                ":" +
                record.cycle +
                ":" +
                record.action +
                ":" +
                record.receipt,
              chain,
              record.cycle,
              record.action,
              record.result,
            );
          }
          this.db
            .prepare(
              "UPDATE wake_cycles SET cycle=? WHERE chain=? AND state='stopped'",
            )
            .run(snapshot.cycle, chain);
        }
      } else if (
        direction === "receiver" &&
        snapshot.state !== "stopped" &&
        snapshot.cycle > cycle &&
        (snapshot.cycle !== cycle + 1 ||
          current.state !== "paused" ||
          (snapshot.policy && snapshot.policy.continuedFrom !== cycle))
      )
        return;
      // Only the verified upstream can set a ceiling. Unversioned peers may
      // tighten their old ceiling, never undo a newer configuration.
      if (
        peer &&
        direction !== "receiver" &&
        (snapshot.policy || snapshot.cap)
      ) {
        const cap = snapshot.policy?.limit ?? snapshot.cap!;
        this.db
          .prepare(
            `INSERT INTO wake_upstream VALUES(?,?,?,?,1)
          ON CONFLICT(chain) DO UPDATE SET cap=excluded.cap,revision=excluded.revision,generation=generation+1
          WHERE host=excluded.host AND (revision<excluded.revision OR
            (revision=excluded.revision AND cap>excluded.cap))`,
          )
          .run(chain, peer, snapshot.policy?.revision ?? 0, cap);
      }
      // A dispatch is immutable evidence, never a remote control. Only the
      // authenticated sync path may advance an existing cycle.
      if (peer && direction !== "dispatch" && current.state !== "stopped") {
        const advance = (from: number) => {
          this.db
            .prepare(
              "UPDATE wake_cycles SET state='paused' WHERE chain=? AND cycle=? AND state='active'",
            )
            .run(chain, from);
          apply(from, "continue", "peer:" + chain + ":" + from);
        };
        if (journal) {
          // The whole suffix and its claims commit before TaskEngine drains.
          // A concurrent stop also wins against a locally advanced cycle.
          for (const record of journal.records) {
            if (record.action === "stop") {
              const at = Math.max(cycle, record.cycle);
              apply(at, "stop", "stop:" + chain + ":" + at);
            } else if (record.cycle >= cycle) advance(record.cycle);
          }
        } else {
          // Legacy peers can only describe one transition.
          const next =
            snapshot.cycle === cycle + 1 &&
            (!snapshot.policy || snapshot.policy.continuedFrom === cycle);
          if (snapshot.state === "stopped")
            apply(cycle, "stop", "stop:" + chain + ":" + cycle);
          else if (
            next &&
            (current.state === "paused" || direction === "origin")
          )
            advance(cycle);
        }
      }
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO remote_claims VALUES(?,?,?,?)",
      );
      for (const { host, wake } of snapshot.claims)
        if (host !== self) insert.run(host, wake, chain, snapshot.cycle);
      if (snapshot.state !== "active") {
        this.db
          .prepare("INSERT OR REPLACE INTO remote_pending VALUES(?,?,?,?)")
          .run(
            chain,
            snapshot.cycle,
            peer ?? snapshot.claims[0]?.host ?? "unknown",
            snapshot.pending ?? 0,
          );
        this.db
          .prepare(
            "UPDATE wake_cycles SET state=?,cap=? WHERE chain=? AND cycle=? AND state='active'",
          )
          .run(
            snapshot.state,
            snapshot.cap ?? this.limit,
            chain,
            snapshot.cycle,
          );
        this.db
          .prepare(
            "UPDATE automatic_dispatches SET paused=1 WHERE causal_chain_id=? AND cycle=? AND claimed=0",
          )
          .run(chain, snapshot.cycle);
      }
    });
  }
  trackSources(wait: string, ids: string[], conversation?: string) {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO wake_sources VALUES(?,?,?,?,NULL)",
    );
    for (const id of ids) {
      const parent = conversation
        ? (this.requestParent(conversation, id) ?? id)
        : id;
      insert.run(wait, id, this.lineage(parent), this.cycle(parent));
    }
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
        `SELECT chain, c.cycle,c.cap, coalesce(sum(d.claimed),0)+(SELECT count(*) FROM remote_claims r WHERE r.chain=c.chain AND r.cycle=c.cycle) used,coalesce(sum(d.claimed=0 AND d.merged_into IS NULL),0)
          +coalesce((SELECT sum(p.pending) FROM remote_pending p WHERE p.chain=c.chain AND p.cycle=c.cycle),0) pending
      FROM wake_cycles c LEFT JOIN automatic_dispatches d ON d.causal_chain_id=c.chain AND d.cycle=c.cycle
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
            "UPDATE automatic_dispatches SET cycle=?,paused=0 WHERE causal_chain_id=? AND cycle IN (?,?) AND claimed=0",
          )
          .run(next, chain, cycle, next);
      else
        this.db
          .prepare(
            "UPDATE automatic_dispatches SET paused=1 WHERE causal_chain_id=?",
          )
          .run(chain);
      this.db
        .prepare("INSERT INTO wake_controls VALUES(?,?,?,?,?)")
        .run(request, chain, cycle, action, next);
      return next;
    });
  }
  claim(id: string, thread?: string) {
    return atomic(this.db, () => {
      const row = this.record(id);
      if (!row) return true;
      // Preserve previous claims for accounting but never restart a stopped
      // chain, including claims written before stopped retries were gated.
      if (
        this.db
          .prepare(
            "SELECT 1 FROM wake_cycles WHERE chain=? AND state='stopped'",
          )
          .get(row.causal_chain_id)
      )
        return false;
      if (row.claimed) return true;
      if (row.paused || row.merged_into) return false;
      const limit = this.effectiveLimit(String(row.causal_chain_id));
      const n =
        1 +
        Number(
          this.db
            .prepare(
              "SELECT count(*)+(SELECT count(*) FROM remote_claims WHERE chain=? AND cycle=?) n FROM automatic_dispatches WHERE causal_chain_id=? AND cycle=? AND claimed=1",
            )
            .get(
              row.causal_chain_id,
              row.cycle,
              row.causal_chain_id,
              row.cycle,
            )!.n,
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
