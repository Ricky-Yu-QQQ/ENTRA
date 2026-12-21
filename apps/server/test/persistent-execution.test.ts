import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { candidate } from "../../../packages/core/test/turn-runtime-fixture.js";

it("boots the daemon with a durable execution copy and survives a hard stop without duplicate replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-accept-"));
  const path = join(root, "execution.sqlite");
  const seed = candidate(path);
  seed.exec("DELETE FROM conversations WHERE id!='main'");
  seed.close();
  const runId = randomUUID();
  try {
    for (const restart of [false, true]) {
      const socket = createServer();
      socket.listen(0, "127.0.0.1");
      await once(socket, "listening");
      const { port } = socket.address() as { port: number };
      socket.close();
      await once(socket, "close");
      const url = "http://127.0.0.1:" + port;
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "apps/server/src/index.ts"],
        {
          env: {
            HOME: root,
            PATH: root,
            ENTRA_DATA_DIR: root,
            ...(!restart ? { ENTRA_EXECUTION_SANDBOX: "1" } : {}),
            ENTRA_SIMULATED_PROVIDERS: "1",
            PORT: String(port),
          },
          stdio: "ignore",
        },
      );
      const done = once(child, "exit");
      try {
        await expect
          .poll(
            async () =>
              fetch(url + "/health")
                .then((r) => r.json())
                .catch(() => null),
            { timeout: 5000 },
          )
          .toMatchObject({ execution: 2 });
        const headers = {
          authorization:
            "Bearer " + readFileSync(join(root, "local-token"), "utf8").trim(),
          "content-type": "application/json",
        };
        const route = url + "/api/conversations/main/";
        const send = () =>
          fetch(route + "prompt", {
            method: "POST",
            headers,
            body: JSON.stringify({ runId, content: "verify" }),
          });
        expect((await send()).status).toBe(202);
        const cli = spawnSync(
          process.execPath,
          ["--import", "tsx", "apps/server/src/index.ts", "--execution-submit"],
          {
            input: JSON.stringify({
              port,
              conversationId: "main",
              token: headers.authorization.slice(7),
              runId,
              content: "verify",
            }),
            encoding: "utf8",
            timeout: 5000,
            env: {
              HOME: root,
              PATH: root,
              PORT: "0",
              ENTRA_DATA_DIR: join(root, "unused-cli"),
              ENTRA_SIMULATED_PROVIDERS: "1",
            },
          },
        );
        expect(existsSync(join(root, "unused-cli"))).toBe(false);
        expect(cli.status).toBe(0);
        expect(JSON.parse(cli.stdout).requestId).toBe(runId);
        await expect
          .poll(
            async () =>
              (await (await fetch(route + "messages", { headers })).json())
                .messages.length,
          )
          .toBe(2);
        expect(existsSync(join(root, "entra.sqlite"))).toBe(false);
      } finally {
        child.kill(restart ? "SIGTERM" : "SIGKILL");
        await done;
      }
    }
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      expect(check.prepare("SELECT COUNT(*) n FROM runs").get()?.n).toBe(1);
      expect(
        check.prepare("PRAGMA integrity_check").get()?.integrity_check,
      ).toBe("ok");
    } finally {
      check.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 16000);

it("rejects an unbound v39 copy before any schema change", async () => {
  const { startExecutionCopy } = await import("../src/execution-daemon.js");
  const { EntraDatabase } = await import("@entra/storage");
  const root = mkdtempSync(join(tmpdir(), "entra-unbound-"));
  const path = join(root, "execution.sqlite");
  try {
    new EntraDatabase(path).close();
    expect(() => startExecutionCopy(root, "127.0.0.1")).toThrow(
      /Explicit activation/,
    );
    expect(() =>
      startExecutionCopy(root, "127.0.0.1", undefined, true),
    ).toThrow(/isolated simulated/);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(39);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reports paused recovery and refuses new work when a persisted attempt lacks evidence", async () => {
  const { startExecutionCopy } = await import("../src/execution-daemon.js");
  const { TurnScheduler } = await import("@entra/core");
  const { input, scope } = await import(
    "../../../packages/core/test/turn-runtime-fixture.js"
  );
  const root = mkdtempSync(join(tmpdir(), "entra-unsettled-"));
  const path = join(root, "execution.sqlite");
  try {
    const seed = candidate(path);
    seed.exec("DELETE FROM conversations WHERE id!='main'");
    const queue = new TurnScheduler(seed, () => true);
    queue.enqueue(input);
    const attempt = queue.claim(scope, "interrupted", "p")!;
    seed.exec("UPDATE turns SET lease_expires_at='2001-01-01T00:00:00.000Z'");
    seed.close();
    const app = startExecutionCopy(root, "127.0.0.1");
    try {
      await app.ready();
      const headers = { authorization: "Bearer " + app.authToken };
      const response = await app.inject({
        method: "POST",
        url: "/api/conversations/main/prompt",
        headers,
        payload: { runId: randomUUID(), content: "new" },
      });
      expect(response.statusCode).toBe(503);
      expect((await app.inject({ url: "/health" })).json()).toMatchObject({
        execution: 2,
        executionPaused: true,
      });
    } finally {
      await app.close();
    }
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      expect(check.prepare("SELECT id,state FROM runs").all()).toEqual([
        { id: attempt.run.id, state: "RUNNING" },
      ]);
    } finally {
      check.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
