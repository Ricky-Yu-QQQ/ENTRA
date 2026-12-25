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
      return remote.syncWakeOrigin(scope, peer, self, data.wakes);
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
    upgraded = true;
    b.setLimit(1);
    b.link("over", scope, "normal");
    expect(b.claim("over")).toBe(false);
    b.control(scope, 1, "continue", "next");
    b.control(scope, 2, "stop", "stop");
    await sync();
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
    expect(probes.length).toBeLessThanOrEqual(mode === "legacy" ? 4 : 2);
  } finally {
    await service.stop();
    await engine.stop();
    await remote.stop();
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
