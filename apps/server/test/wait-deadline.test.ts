import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vitest";
import { runMigrations } from "@entra/storage";
import { BackgroundWaits } from "../src/background-waits.js";
it.each(["reply", "timeout", "notify"])(
  "resolves durable message wait at deadline: %s",
  (mode) => {
    const sqlite = new DatabaseSync(":memory:");
    runMigrations(sqlite);
    sqlite.exec("PRAGMA foreign_keys=OFF");
    const spec = {
      condition: "message",
      requestId: "source",
      timeout: 60,
      onComplete: mode === "notify" ? "notify" : "resume",
      floor: 0,
      project: null,
      workspace: "w",
    };
    sqlite
      .prepare(
        "INSERT INTO background_waits(id,conversation_id,run_id,spec,deadline,next_check,state) VALUES('wait','c','r',?,0,0,'waiting')",
      )
      .run(JSON.stringify(spec));
    if (mode === "reply")
      sqlite.exec(
        `INSERT INTO messages(id,seq,conversation_id,role,content,created_at,assistant_interaction) VALUES('result',1,'c','system','done','now','{"requestId":"source","kind":"reply"}')`,
      );
    const publishMessage = vi.fn(),
      createTask = vi.fn();
    const waits = new BackgroundWaits(
      {
        sqlite,
        getTaskRun: () => ({ agentId: "a" }),
        getConversation: () => ({ id: "c", agentId: "a", workspacePath: "w" }),
        getAgent: () => ({ id: "a", workspacePath: "w" }),
        getThread: () => ({}),
        getTask: () => undefined,
        getProvider: () => ({ status: "ready" }),
      } as never,
      { commit: (fn: () => void) => fn() } as never,
      { publishMessage } as never,
      { createTask } as never,
      {} as never,
      {} as never,
    );
    try {
      waits.start();
      expect(
        sqlite.prepare("SELECT result FROM background_waits").get()?.result,
      ).toBe(mode === "reply" ? "REPLY · result" : "TIMEOUT");
      if (mode === "notify")
        expect(publishMessage.mock.calls[0][3]).toMatch(/source.*60.*上游/);
      else expect(publishMessage).not.toHaveBeenCalled();
      expect(createTask).toHaveBeenCalledTimes(mode === "notify" ? 0 : 1);
    } finally {
      waits.stop();
      sqlite.close();
    }
  },
);
