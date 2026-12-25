import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DispatchChain, EventJournal, TaskEngine } from "@entra/core";
import type { WakeSnapshot } from "@entra/contracts";
import { EntraDatabase } from "@entra/storage";
import { WorkspaceDelegations } from "../src/workspace-delegations.js";

it.each([
  "upgrade",
  "awaiting",
  "timeout",
  "legacy-stop",
  "wrong-origin",
  "active-gap",
  "rejected",
  "terminal",
  "legacy",
  "concurrent",
  "rejected-object",
] as const)("renegotiates wake controls on disk: %s", async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), "wake-caps-"));
  const db = new EntraDatabase(join(dir, "sender.sqlite")),
    other = new EntraDatabase(join(dir, "receiver.sqlite"));
  const journal = new EventJournal(db),
    runner = vi.fn();
  const engine = new TaskEngine(db, journal, runner),
    remote = new TaskEngine(other, new EventJournal(other), runner);
  const a = new DispatchChain(db.sqlite),
    b = new DispatchChain(other.sqlite);
  const self = "a".repeat(64),
    peer = "b".repeat(64),
    scope = self + ":" + "c".repeat(64);
  const now = new Date().toISOString();
  let upgraded = mode.startsWith("rejected"),
    online = true;
  const probing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let rejectedSyncs = 0;
  const probes: string[] = [],
    requests: boolean[] = [];
  const hosts = {
    id: self,
    connectorDirectory: () => ({
      workspace: "ws",
      peers: [{ id: peer, online }],
    }),
    async call(
      _: string,
      action: string,
      data: { id: string; wakes: WakeSnapshot },
    ) {
      if (action === "bot_presence") {
        probes.push(data.id);
        if (probes.length === 2 && mode === "awaiting") {
          probing.resolve();
          await release.promise;
        }
        if (probes.length === 2 && mode === "timeout")
          throw new Error("probe timeout");
        if (data.id === "gone")
          return mode === "rejected-object"
            ? { status: "rejected", wakeSync: true }
            : "rejected";
        return {
          status: "online",
          dispatchVersion: 1,
          wakeSync: true,
          wakePolicy: 1,
          ...(upgraded && { wakeJournal: 1 }),
        };
      }
      if (data.id === "gone") rejectedSyncs++;
      if (action !== "wake_sync" || data.id === "gone")
        throw new Error("invalid delegation");
      requests.push(!!data.wakes.controls);
      if (!upgraded && data.wakes.controls)
        throw new Error("unknown extension");
      const response = remote.syncWakeOrigin(scope, peer, self, data.wakes);
      if (mode === "wrong-origin" && response.state === "stopped")
        db.sqlite
          .prepare(
            "UPDATE workspace_outgoing SET state=json_set(state,'$.targetHostId','other') WHERE id=?",
          )
          .run(data.id);
      return response;
    },
  };
  const service = new WorkspaceDelegations(
    db,
    journal,
    {} as never,
    engine,
    {} as never,
    {} as never,
    hosts as never,
    {} as never,
  );
  try {
    db.upsertProvider({
      id: "simulated",
      kind: "simulated",
      name: "Simulated",
      command: "",
      args: [],
      isolatedHomeDir: "",
      isolationMode: "l1-home",
      status: "ready",
      updatedAt: now,
      capabilities: {
        nativeSystemPrompt: true,
        projectInstructions: false,
        supportsResume: false,
        supportsSteer: false,
        supportsMcp: false,
        supportsMediaInput: false,
        reportsCacheMetrics: false,
      },
    });
    db.upsertAgent({
      id: "bot",
      name: "Bot",
      providerId: "simulated",
      workspacePath: "/fixture",
      description: "",
      role: "",
      memoryScopes: [],
      skillScopes: [],
      toolPermissions: [],
      status: "idle",
      createdAt: now,
      updatedAt: now,
    });
    db.upsertConversation({
      id: "chat",
      agentId: "bot",
      workspacePath: "/fixture",
      title: "Main",
      compactionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    });
    const task = {
      agentId: "bot",
      conversationId: "chat",
      title: "Work",
      description: "Work",
    };
    engine.createTask(task, { id: "root" });
    db.upsertTaskRun({
      id: "run",
      taskId: "root",
      agentId: "bot",
      conversationId: "chat",
      providerId: "simulated",
      attempt: 1,
      status: "COMPLETED",
      startedAt: now,
    });
    a.link("retry", "root", "normal");
    expect(a.claim("retry")).toBe(true);
    engine.createTask(
      { ...task, autoStart: true },
      { id: "pending", deferStart: true },
    );
    a.link("pending", "root", "normal");
    const records = Array.from(
      { length: mode === "legacy" ? 12 : 1 },
      (_, i) => "valid" + i,
    );
    if (mode.startsWith("rejected")) records.unshift("gone");
    const entries = records.map((id) => {
      const entry = {
        id,
        originRunId: "run",
        agentId: "bot",
        conversationId: "chat",
        targetHostId: peer,
        targetTaskId: id,
        targetAgentId: id,
        status: mode === "terminal" ? "COMPLETED" : "RUNNING",
        dispatch: {
          causalChainId: scope,
          wakes: a.snapshot("root", self, true, false),
        },
      };
      db.sqlite
        .prepare("INSERT INTO workspace_outgoing VALUES(?,?,?,?,?)")
        .run(id, "chat", "bot", id, JSON.stringify(entry));
      return entry;
    });
    const sync = () => service["reconcile"](entries as never);
    if (mode === "concurrent") {
      await Promise.all([sync(), sync(), sync()]);
      expect(probes).toHaveLength(1);
    } else {
      await sync();
      expect(requests).toHaveLength(
        records.length - Number(mode.startsWith("rejected")),
      );
    }
    if (mode === "legacy") {
      for (let i = 0; i < 9; i++) await sync();
      expect(requests).toEqual(Array(120).fill(false));
      expect(probes).toHaveLength(3);
      online = false;
      await sync();
      online = true;
    }
    upgraded = mode !== "legacy-stop";
    b.setLimit(1);
    b.link("over", scope, "normal");
    expect(b.claim("over")).toBe(false);
    b.control(scope, 1, "continue", "next");
    if (mode !== "active-gap") {
      b.link("last", "over", "normal");
      expect(b.claim("over")).toBe(true);
      expect(b.claim("last")).toBe(false);
      b.control(scope, 2, "stop", "stop");
    }
    const reconciling = sync();
    if (mode === "awaiting") {
      await probing.promise;
      try {
        engine.drainQueued();
        expect(db.listTaskRuns("pending")).toHaveLength(0);
        expect(a.claim("retry")).toBe(false);
      } finally {
        release.resolve();
        await reconciling;
      }
    }
    await reconciling;
    if (mode === "wrong-origin" || mode === "active-gap") {
      expect(a.snapshot("root", self)).toMatchObject({
        cycle: mode === "active-gap" ? 2 : 1,
        state: "active",
      });
      engine.drainQueued();
      await vi.waitFor(() =>
        expect(db.listTaskRuns("pending")).toHaveLength(1),
      );
      return;
    }
    if (mode === "timeout" || mode === "legacy-stop") {
      if (mode === "legacy-stop") for (let n = 1; n < 10; n++) await sync();
      engine.drainQueued();
      expect(db.listTaskRuns("pending")).toHaveLength(0);
      const reopened = new EntraDatabase(join(dir, "sender.sqlite"));
      try {
        const restarted = new DispatchChain(reopened.sqlite);
        expect(restarted.claim("retry")).toBe(false);
        restarted.link("fresh", "root", "normal");
        expect(restarted.claim("fresh")).toBe(false);
        expect(restarted.snapshot("root", self).state).toBe("stopped");
      } finally {
        reopened.close();
      }
      expect(db.getTask("pending")?.status).toBe("CANCELLED");
      if (mode === "legacy-stop") return;
    }
    if (mode === "upgrade")
      expect(a.snapshot("root", self).state).toBe("stopped");
    for (let i = 1; i < 10; i++) await sync();
    expect(a.snapshot("root", self)).toMatchObject({
      cycle: 2,
      state: "stopped",
    });
    expect(a.claim("retry")).toBe(false);
    a.link("new", "root", "normal");
    expect(a.claim("new")).toBe(false);
    expect(db.getTask("pending")?.status).toBe("CANCELLED");
    expect(runner).not.toHaveBeenCalled();
    expect(rejectedSyncs).toBe(0);
    expect(requests).toContain(true);
    expect(probes.length).toBeLessThanOrEqual(
      mode === "legacy" ? 4 : mode === "timeout" ? 3 : 2,
    );
  } finally {
    await service.stop();
    await engine.stop();
    await remote.stop();
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
