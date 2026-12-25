import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { peerTaskLedger, savePeerUsage } from "../src/peer-task-ledger.js";

it("reconciles one peer review with two local chains, replay and gaps", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE task_runs(id TEXT, task_id TEXT);
      CREATE TABLE workspace_outgoing(id TEXT PRIMARY KEY, state TEXT);
      CREATE TABLE peer_usage(request TEXT PRIMARY KEY,source TEXT,host TEXT,samples TEXT)`);
    const review = {
      id: "one",
      providerId: "fixture",
      agentId: "bot",
      attempt: 1,
      startedAt: "2026",
      status: "COMPLETED",
      traceMetrics: {
        inputTokens: 100,
        cachedInputTokens: 90,
        outputTokens: 4,
      },
      host: "untrusted",
      sources: [{ taskId: "untrusted" }],
    };
    const send = (id: string, manual = false) =>
      db
        .prepare("INSERT INTO workspace_outgoing VALUES(?,?)")
        .run(
          id,
          JSON.stringify({
            id,
            sourceTaskId: "task",
            originRunId: "run-" + id,
            targetHostId: "host",
            manual,
            dispatch: { causalChainId: "chain-" + id },
          }),
        );
    for (const id of ["a", "b", "hidden", "manual"]) {
      send(id, id === "manual");
      db.prepare("INSERT INTO peer_usage VALUES(?,?,?,?)").run(
        id,
        "task",
        "host",
        JSON.stringify([review, review]),
      );
    }
    const read = (online = true, revoked = false) =>
      peerTaskLedger(
        db,
        "task",
        revoked ? [] : [{ id: "host", online }],
        (id) => id === "run-hidden",
      );
    const report = read();
    expect(report).toMatchObject({
      inputTokens: 100,
      partial: false,
      cacheRate: 0.9,
    });
    expect(report.runs).toHaveLength(1);
    expect(report.runs[0].sources).toHaveLength(2);
    expect(report.runs[0].sources).toEqual(
      expect.arrayContaining(
        ["a", "b"].map((id) => ({
          causalChainId: "chain-" + id,
          parentEventId: "run-" + id,
          dispatchId: id,
        })),
      ),
    );
    expect(JSON.stringify(report)).not.toContain("untrusted");
    expect(read(false)).toMatchObject({ partial: true, inputTokens: 100 });
    expect(read(false, true)).toMatchObject({ partial: true, runs: [] });
    send("old");
    expect(read().partial).toBe(true);
    savePeerUsage(db, "old", "task", "host", [review]);
    savePeerUsage(db, "old", "task", "host", [
      { ...review, status: "RUNNING", traceMetrics: null },
    ]);
    expect(read()).toMatchObject({ partial: false, inputTokens: 100 });
    const partial = {
      ...review,
      traceMetrics: { ...review.traceMetrics, usagePartial: true },
    };
    for (const sample of [partial, review, partial, partial]) {
      savePeerUsage(db, "old", "task", "host", [sample]);
    }
    const stored = db
      .prepare("SELECT samples FROM peer_usage WHERE request='old'")
      .get();
    const samples = JSON.parse(String(stored?.samples));
    expect(samples).toMatchObject([
      { id: review.id, traceMetrics: review.traceMetrics },
    ]);
    expect(samples[0].traceMetrics.usagePartial).not.toBe(true);
    expect(read()).toMatchObject({ partial: false, inputTokens: 100 });
    const page = Array.from({ length: 128 }, (_, i) => ({
      ...review,
      id: "run-" + i,
      startedAt: "2027",
    }));
    savePeerUsage(db, "old", "task", "host", page);
    savePeerUsage(db, "old", "task", "host", page);
    expect(read()).toMatchObject({ partial: true, inputTokens: 12900 });
    expect(read().runs).toHaveLength(129);
    db.prepare("UPDATE peer_usage SET samples=? WHERE request='old'").run("invalid");
    expect(read()).toMatchObject({partial:true,inputTokens:100});
    savePeerUsage(db,"old","task","host",[review]);
    expect(read()).toMatchObject({partial:false,inputTokens:100});
  } finally {
    db.close();
  }
});
