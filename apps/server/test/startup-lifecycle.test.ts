import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi, afterEach } from "vitest";
import { AgentService } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { createEntraServer } from "../src/app.js";
import { PeerMail } from "../src/peer-mail.js";

const dirs: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "entra-lifecycle-"));
  dirs.push(path);
  return path;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it("survives a migration beyond Fastify's hook deadline and reopens the same database", async () => {
  const dataDir = directory(),
    path = join(dataDir, "entra.sqlite");
  new EntraDatabase(path).close();
  const original = DatabaseSync.prototype.exec;
  let delayed = false;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    if (!delayed && sql.includes("ALTER TABLE tasks RENAME TO turn_metadata")) {
      delayed = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20500);
    }
    return original.call(this, sql);
  });
  for (let i = 0; i < 2; i++) {
    const app = createEntraServer({ dataDir, simulatedProviders: true });
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      expect((await app.inject("/health")).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }
  expect(delayed).toBe(true);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(41);
  } finally {
    db.close();
  }
}, 35000);

it("a cancelled initialize cannot start mail after shutdown", async () => {
  const dataDir = directory(),
    controller = new AbortController();
  const init = AgentService.prototype.initialize;
  const start = vi.spyOn(PeerMail.prototype, "start");
  vi.spyOn(AgentService.prototype, "initialize").mockImplementationOnce(
    async function (this: AgentService, ...args) {
      await init.apply(this, args);
      controller.abort(new Error("desktop stopped"));
    },
  );
  const app = createEntraServer({
    dataDir,
    simulatedProviders: true,
    startupSignal: controller.signal,
  });
  try {
    await expect(app.ready().then(() => undefined)).rejects.toThrow(
      "desktop stopped",
    );
  } finally {
    await app.close();
  }
  expect(start).not.toHaveBeenCalled();
  const retry = createEntraServer({ dataDir, simulatedProviders: true });
  try {
    await retry.ready();
  } finally {
    await retry.close();
  }
});

it("releases the lock without waiting for a hung probe and ignores its late result", async () => {
  const dataDir = directory();
  const probe = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  vi.spyOn(AgentService.prototype, "initialize").mockImplementationOnce(
    async () => {
      entered.resolve();
      await probe.promise;
    },
  );
  const start = vi.spyOn(PeerMail.prototype, "start");
  const app = createEntraServer({
    dataDir,
    simulatedProviders: true,
    startupSignal: controller.signal,
  });
  const ready = app.ready().then(() => undefined);
  await entered.promise;
  controller.abort(new Error("cancel probe"));
  await expect(ready).rejects.toThrow("cancel probe");
  await app.close();
  probe.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(start).not.toHaveBeenCalled();
  const retry = createEntraServer({ dataDir, simulatedProviders: true });
  try {
    await retry.ready();
  } finally {
    await retry.close();
  }
});

it("continues cleanup when one ingress service fails during shutdown", async () => {
  const dataDir = directory();
  const app = createEntraServer({ dataDir, simulatedProviders: true });
  const { WorkspaceDelegations } = await import(
    "../src/workspace-delegations.js"
  );
  const stop = vi.spyOn(WorkspaceDelegations.prototype, "stop");
  await app.ready();
  const original = PeerMail.prototype.stop;
  vi.spyOn(PeerMail.prototype, "stop").mockImplementationOnce(function (
    this: PeerMail,
  ) {
    original.call(this);
    throw new Error("ingress shutdown failed");
  });
  await expect(app.close()).rejects.toThrow("ingress shutdown failed");
  expect(stop).toHaveBeenCalledOnce();
  const retry = createEntraServer({ dataDir, simulatedProviders: true });
  await retry.ready();
  await retry.close();
});

it("cancels both startup subprocess probes with the daemon lifecycle",async()=>{
 const {TailscaleService}=await import("@entra/core");
 const {DockerSandboxExecutor}=await import("@entra/providers");
 const docker=vi.spyOn(DockerSandboxExecutor.prototype,"reconcileContainers").mockResolvedValue(undefined);
 const tail=vi.spyOn(TailscaleService.prototype,"getStatus");
 const app=createEntraServer({dataDir:directory(),simulatedProviders:true});
 try {await app.ready()} finally {await app.close()}
 expect(docker.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
 expect(tail.mock.calls[0][1]).toBe(docker.mock.calls[0][0]);
 expect(tail.mock.calls[0][1]?.aborted).toBe(true);
});
