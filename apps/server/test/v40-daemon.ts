import { DotBridge } from "../src/dot-mcp/bridge.js";
import { loadLocalToken } from "../src/local-auth.js";
import { createHash } from "node:crypto";
import { ExecutionDirectory } from "../src/execution-directory.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { backupExecutionSource, EntraDatabase, LocalFileStore } from "@entra/storage";
import { createFixtureServer } from "./v40-app.js";

// Never fall through to the legacy daemon when a dedicated copy is unusable.
export function startExecutionCopy(
  directory: string | undefined,
  host: string,
  webDir?: string,
  activate = false,
) {
  if (!directory || host !== "127.0.0.1")
    throw Error("Dedicated loopback directory required");
  const root = realpathSync(directory);
  const path = join(root, "execution.sqlite");
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    existsSync(join(root, "entra.sqlite")) ||
    ["-wal", "-shm", "-journal"].some(
      (s) => existsSync(path + s) && lstatSync(path + s).isSymbolicLink(),
    )
  )
    throw Error("Unsafe execution copy");
  const files = new LocalFileStore(root);
  files.acquireDaemonLock();
  let storage: EntraDatabase | undefined;
  const close = () => {
    try {
      storage?.close();
    } finally {
      files.releaseDaemonLock();
    }
  };
  try {
    const port = process.env.ENTRA_EXECUTION_DOT_PORT;
    const runner = process.env.ENTRA_EXECUTION_RUNNER;
    const main = process.env.ENTRA_EXECUTION_MAIN;
    if (runner !== undefined || main !== undefined) {
      if (
        !runner ||
        !main ||
        process.env.ENTRA_NATIVE_UI_TESTS ||
        process.env.ENTRA_EXECUTION_CODEX ||
        !isAbsolute(runner) ||
        realpathSync(runner) !== runner ||
        !lstatSync(runner).isFile() ||
        (lstatSync(runner).mode & 0o022) !== 0
      )
        throw Error("Invalid execution runner binding");
    }
    const dot = port === undefined ? undefined : dotBinding(root, port);
    if (
      dot &&
      (runner ||
        process.env.ENTRA_EXECUTION_CODEX ||
        process.env.ENTRA_NATIVE_UI_TESTS)
    )
      throw Error("Mixed execution roots");
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      const version = probe.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 39 && !activate)
        throw Error("Explicit activation required");
      if (version !== 39 && version !== 40)
        throw Error("Unsupported execution copy");
      if (main) {
        if (
          version !== 40 ||
          !probe
            .prepare(
              `SELECT 1 FROM conversations c JOIN agents a ON a.id=c.agent_id JOIN providers p ON p.id=a.provider_id
          JOIN conversation_threads t ON t.id=c.id WHERE c.id=? AND t.kind='main' AND t.archived_at IS NULL AND a.status='active'
          AND p.kind='codex-app-server' AND p.command=?`,
            )
            .get(main, runner!)
        )
          throw Error("Missing provisioned main conversation");
      } else if (dot) {
        if (version !== 40 || !dot.current(probe))
          throw Error("Dot owner not bound");
      } else simulatedScope(probe);
      if (version === 39) backupExecutionSource(probe, files);
    } finally {
      probe.close();
    }
    storage = new EntraDatabase(path, { execution: true });
    const db = storage.sqlite;
    const command = process.env.ENTRA_EXECUTION_CODEX;
    const registry = runner
      ? new ExecutionDirectory(storage, root, runner)
      : command &&
          process.env.ENTRA_NATIVE_UI_TESTS === "1" &&
          realpathSync(command) === join(root, "..", "bin", "codex") &&
          lstatSync(command).isFile()
        ? new ExecutionDirectory(storage, root, command)
        : undefined;
    const scope = main
      ? registry
          ?.scopes()
          .find((s) => s.conversationId === main && registry.canDispatch(s))
      : dot
        ? dot.current(db)
        : simulatedScope(db);
    if (!scope) throw Error("Unbound execution main");
    const routineId = main ? process.env.ENTRA_EXECUTION_ROUTINE : undefined;
    const app = createFixtureServer({
      routinePollIntervalMs: main
        ? Number(process.env.ENTRA_ROUTINE_INTERVAL_MS ?? 60_000)
        : 0,
      webDir,
      execution: {
        storage,
        routineId,
        dot,
        copy: files,
        directory: registry,
        reconcile:
          main && registry ? (runId) => registry.reconcile(runId) : undefined,
        allowDevice: (id) =>
          !dot &&
          (!main || process.env.ENTRA_EXECUTION_DEVICE_MAIN === main) &&
          id === process.env.ENTRA_EXECUTION_DEVICE,
        scope,
        authorize: (s) =>
          dot
            ? s.conversationId === scope.conversationId &&
              s.agentId === scope.agentId &&
              s.scopeId === "private" &&
              s.generation === 1 &&
              dot.current(db)?.agentId === s.agentId &&
              dot.current(db)?.conversationId === s.conversationId
            : registry?.allows(s) === true ||
              (!main &&
                s.conversationId === scope.conversationId &&
                s.agentId === scope.agentId &&
                !!db
                  .prepare(
                    "SELECT 1 FROM agents WHERE id=? AND status='active'",
                  )
                  .get(s.agentId)),
        classify: (origin) =>
          registry?.allows(origin) && origin.source === "chat"
            ? "work"
            : "question",
        runner: async (ctx) =>
          registry &&
          (main || ctx.wakes[0].conversationId !== scope.conversationId)
            ? registry.run(ctx, routineId)
            : {
                type: "answer",
                body: "Isolated execution completed",
              },
      },
    });
    app.addHook("onClose", async () => close());
    return app;
  } catch (error) {
    close();
    throw error;
  }
}

function simulatedScope(db: DatabaseSync) {
  const rows = db
    .prepare(
      `SELECT c.id conversationId,a.id agentId FROM conversations c JOIN agents a ON c.agent_id=a.id
 JOIN providers p ON a.provider_id=p.id WHERE p.kind='simulated' AND p.id!='external-dot-mcp' AND a.status='active'`,
    )
    .all();
  if (rows.length !== 1)
    throw Error("Expected one isolated simulated conversation");
  return {
    agentId: String(rows[0].agentId),
    conversationId: String(rows[0].conversationId),
    generation: 1,
    scopeId: "private",
  };
}

function dotBinding(root: string, raw: string) {
  const port = Number(raw);
  const dir = join(root, "dot-mcp");
  if (
    !/^\d+$/.test(raw) ||
    port > 65535 ||
    !lstatSync(dir).isDirectory() ||
    !existsSync(join(dir, "local-token"))
  )
    throw Error("Invalid Dot provisioning");
  const token = loadLocalToken(dir);
  if (token === loadLocalToken(root))
    throw Error("Dot credential must be separate");
  const owner = createHash("sha256")
    .update(JSON.stringify([token, null]))
    .digest("hex");
  return {
    bridge: new DotBridge(token),
    port,
    current(db: DatabaseSync) {
      const row = db
        .prepare(
          `SELECT c.id, c.agent_id FROM dot_binding d JOIN conversations c ON c.id=d.thread
    JOIN agents a ON a.id=c.agent_id JOIN conversation_threads t ON t.id=c.id WHERE t.kind='main' AND t.archived_at IS NULL AND d.slot=1 AND d.owner=? AND d.subscription IS NULL
    AND a.provider_id='external-dot-mcp' AND a.status='active'`,
        )
        .get(owner);
      if (row)
        return {
          agentId: String(row.agent_id),
          conversationId: String(row.id),
          generation: 1,
          scopeId: "private",
        };
    },
  };
}

if (import.meta.main) {
  const app = startExecutionCopy(process.env.ENTRA_DATA_DIR,"127.0.0.1",process.env.ENTRA_WEB_DIR,
    process.env.ENTRA_EXECUTION_SANDBOX==="1");
  process.once("SIGTERM",()=>void app.close());
  process.once("SIGINT",()=>void app.close());
  void app.listen({port:Number(process.env.PORT),host:"127.0.0.1"});
}
