import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { EntraDatabase } from "@entra/storage";
import type { TaskRun } from "@entra/contracts";
import { WorkspaceDelegations } from "../src/workspace-delegations.js";
import { BackgroundWaits } from "../src/background-waits.js";

it.each([
  "status-first",
  "reply-first",
  "empty",
  "automatic",
  "background",
  "parent-empty",
])(
  "keeps follow-up identity and separates terminal snapshots from replies: %s",
  (mode) => {
    const db = new EntraDatabase();
    const sql = db.sqlite;
    const id = randomUUID(),
      action = randomUUID(),
      host = "b".repeat(64);
    const run = {
      id: "run",
      conversationId: "main",
      agentId: "a",
      taskId: "other",
    } as TaskRun;
    const conversation = { id: "main", agentId: "a", workspacePath: "w" };
    const entry = {
      id,
      conversationId: "main",
      agentId: "a",
      targetHostId: host,
      targetAgentId: "b",
      targetName: "B",
      message: "request",
      status: "COMPLETED",
      attemptCount: 1,
      cancellationPending: false,
      updatedAt: "before",
      expectsReply: true,
      replyMessageId: mode === "parent-empty" ? undefined : "prior",
      deliveredRunId: "old",
      followUps: [
        {
          id,
          actionId: action,
          delivered: true,
          message: "supplement",
          artifactIds: [],
        },
      ],
    };
    sql.exec("PRAGMA foreign_keys=OFF");
    sql
      .prepare("INSERT INTO workspace_outgoing VALUES(?,'main','a','key',?)")
      .run(id, JSON.stringify(entry));
    Object.assign(db, {
      getConversation: () => conversation,
      getAgent: () => ({ id: "a", workspacePath: "w" }),
      getTaskRun: () => run,
      getProvider: () => ({ status: "ready" }),
    });
    const journal = {
      commit: (f: Function) => db.transaction(() => f(vi.fn())),
    };
    const publishMessage = (
      _: unknown,
      _origin: unknown,
      link: any,
      body: string,
    ) =>
      db.upsertMessage({
        id: randomUUID(),
        role: "system",
        conversationId: "main",
        content: body,
        createdAt: "now",
        assistantInteraction: link,
      });
    const commitAck = vi.fn();
    const service = new WorkspaceDelegations(
      db,
      journal as never,
      {} as never,
      {} as never,
      { publishMessage, workspaceNoticeForTask: () => undefined } as never,
      {} as never,
      {} as never,
      { mark: vi.fn(), commitAck } as never,
    );
    const link = {
      workspaceDelegationId: id,
      peerAgentId: host + "~b",
      peerName: "B",
    };
    for (const [requestId, kind] of [
      [id, "sent"],
      [action, "sent"],
      [id, "reply"],
    ])
      publishMessage(null, null, { ...link, kind, requestId }, "original");
    const spec = {
      condition: "message",
      requestId: action,
      timeout: 60,
      onComplete: "silent",
      floor: 0,
      workspace: "w",
      project: null,
    };
    sql
      .prepare(
        "INSERT INTO background_waits(id,conversation_id,run_id,spec,deadline,next_check,state) VALUES('wait','main','run',?,?,0,'waiting')",
      )
      .run(JSON.stringify(spec), Date.now() + 60000);
    const waits = new BackgroundWaits(
      db,
      journal as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const check = () => {
      sql.exec("UPDATE background_waits SET next_check=0");
      waits.tick();
      return sql.prepare("SELECT state,result FROM background_waits").get();
    };
    const send = (peer = host, text = "evidence") =>
      service.receiveEvent(peer, "bot_reply", { id: action, text });
    const settle = () =>
      service["settleFollowUp"](id, action, {
        taskId: "remote",
        status: "COMPLETED",
        attemptCount: 1,
        maxAttempts: 1,
        artifacts: [],
        approvals: [],
        manualReply: mode !== "automatic" && mode !== "empty",
        content: mode === "automatic" ? "evidence" : undefined,
      });
    try {
      waits.start();
      expect(check()?.state).toBe("waiting");
      if (mode === "background") {
        publishMessage(
          null,
          null,
          { ...link, kind: "reply", requestId: action, backgroundNotice: true },
          "notice",
        );
        expect(check()?.state).toBe("waiting");
        return;
      }
      if (mode === "parent-empty") {
        service["applySnapshot"](entry as never, {
          taskId: "parent",
          status: "COMPLETED",
          attemptCount: 1,
          maxAttempts: 1,
          artifacts: [],
          approvals: [],
        });
        expect(db.listMessages("main")).toHaveLength(3);
        expect(commitAck).not.toHaveBeenCalled();
        return;
      }
      expect(send("c".repeat(64))).toBe("rejected");
      if (mode === "reply-first") expect(send()).toBe("delivered");
      settle();
      settle();
      if (mode === "empty" || mode === "status-first") {
        expect(check()?.state).toBe("waiting");
        expect(db.listMessages("main")).toHaveLength(3);
        expect(commitAck).not.toHaveBeenCalled();
        if (mode === "empty") return;
        expect(send()).toBe("delivered");
      }
      if (mode !== "automatic") expect(send()).toBe("duplicate");
      expect(send(host, "conflict")).toBe("rejected");
      expect(commitAck.mock.calls).toEqual([
        [host, "result_ack", action, { id: action }],
      ]);
      const rows = db.listMessages("main");
      expect(rows).toHaveLength(4);
      const reply = rows.at(-1)!;
      expect(reply.content).toBe("evidence");
      expect(check()).toEqual({
        state: "finished",
        result: "REPLY · " + reply.id,
      });
      expect(service.inbox(run, 0).replies).toMatchObject([
        { requestId: action, body: "evidence" },
      ]);
      expect(service.taskStatus(run, id, 0)?.task.updatedAt).not.toBe("before");
    } finally {
      waits.stop();
      db.close();
    }
  },
);
