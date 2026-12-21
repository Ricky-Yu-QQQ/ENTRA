import { ExecutionDirectory } from "./execution-directory.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { createEntraServer } from "./app.js";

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
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      const version = probe.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 39 && !activate)
        throw Error("Explicit activation required");
      if (version !== 39 && version !== 40)
        throw Error("Unsupported execution copy");
      binding(probe);
    } finally {
      probe.close();
    }
    storage = new EntraDatabase(path, { execution: true });
    const db = storage.sqlite;
    const rows = binding(db);
    const scope = {
      agentId: String(rows[0].agentId),
      conversationId: String(rows[0].conversationId),
      generation: 1,
      scopeId: "private",
    };
    const command = process.env.ENTRA_EXECUTION_CODEX;
    const registry =
      command &&
      process.env.ENTRA_NATIVE_UI_TESTS === "1" &&
      realpathSync(command) === join(root, "..", "bin", "codex") &&
      lstatSync(command).isFile()
        ? new ExecutionDirectory(storage, root, command)
        : undefined;
    const app = createEntraServer({
      webDir,
      execution: {
        storage,
        copy: files,
        directory: registry,
        allowDevice: (id) => id === process.env.ENTRA_EXECUTION_DEVICE,
        scope,
        authorize: (s) =>
          registry?.allows(s) === true ||
          (s.conversationId === scope.conversationId &&
            s.agentId === scope.agentId &&
            !!db
              .prepare("SELECT 1 FROM agents WHERE id=? AND status='active'")
              .get(s.agentId)),
        classify: (origin) =>
          registry?.allows(origin) && origin.source === "chat"
            ? "work"
            : "question",
        runner: async (ctx) =>
          registry && ctx.wakes[0].conversationId !== scope.conversationId
            ? registry.run(ctx)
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

function binding(db: DatabaseSync) {
  const rows = db
    .prepare(
      `SELECT c.id conversationId,a.id agentId FROM conversations c JOIN agents a ON c.agent_id=a.id
 JOIN providers p ON a.provider_id=p.id WHERE p.kind='simulated' AND a.status='active'`,
    )
    .all();
  if (rows.length !== 1)
    throw Error("Expected one isolated simulated conversation");
  return rows;
}
