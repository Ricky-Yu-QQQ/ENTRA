import { submitExecution } from "./execution-cli.js";
import { existsSync } from "node:fs";
import type { Duplex } from "node:stream";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { dotConfig } from "./dot-mcp/service.js";
import { createEntraServer } from "./app.js";
import { readEdgeRelayTaskMap } from "./edge-relay-adapter.js";
import { isLoopbackAddress } from "./local-auth.js";

export { createEntraServer, type EntraServerOptions } from "./app.js";

async function main(): Promise<void> {
  if (process.argv[2] === "--execution-submit") return submitExecution();
  const port = Number(process.env.PORT ?? 3192);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer from 0 to 65535");
  const host = process.env.HOST ?? "127.0.0.1";
  const localDebug = process.argv.includes("--local");
  if (localDebug && !isLoopbackAddress(host)) throw new Error("Local debug requires HOST=127.0.0.1 or HOST=::1");
  const edgeRelay = { relayUrl: process.env.ENTRA_EDGE_RELAY_URL, secret: process.env.ENTRA_EDGE_RELAY_SECRET };
  const edgeRelayTaskMap = edgeRelay.relayUrl && edgeRelay.secret ? readEdgeRelayTaskMap() : undefined;
  const desktop = new URL("../../desktop/dist/", import.meta.url);
  const webDir = process.env.ENTRA_WEB_DIR ?? (existsSync(new URL("index.html", desktop)) ? fileURLToPath(desktop) : undefined);
  if (process.env.ENTRA_EXECUTION_SANDBOX === "1") throw Error("The isolated sandbox is no longer a daemon mode. Select the original ENTRA data directory.");
  const startup = new AbortController();
  const app = createEntraServer({ startupSignal: startup.signal, dotMcp: dotConfig(process.env), logger: true, port, localDebug, edgeRelay, edgeRelayTaskMap, webDir });
  // Node excludes upgraded sockets from closeAllConnections(), including
  // handshakes that never became WebSocket clients.
  const upgrades = new Set<Duplex>();
  app.server.on("upgrade", (_request, socket) => {
    upgrades.add(socket);
    socket.once("close", () => upgrades.delete(socket));
  });
  let control: Socket | undefined;
  app.addHook("onClose", async () => { control?.destroy(); });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    startup.abort(new Error("Daemon stopping"));
    app.log.info("Daemon shutdown started");
    const stalled = setTimeout(() => {
      app.log.warn({ resources: process.getActiveResourcesInfo() }, "Daemon shutdown is still in progress");
      // Once the grace period expires, a client that keeps its request open must not hold the workspace lock.
      app.server.closeAllConnections();
      for (const socket of upgrades) socket.destroy();
    }, 15_000).unref();
    void app.close().then(() => {
      app.log.info({ resources: process.getActiveResourcesInfo() }, "Daemon shutdown completed");
    }).catch((error: unknown) => {
      app.log.error(error);
      process.exitCode = 1;
    }).finally(() => clearTimeout(stalled));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await app.listen({ port, host });
    if (process.argv.includes("--desktop-control")) {
      // Unix keeps stdin for the runtime lease. Windows uses a private local named pipe.
      const pipe = process.env.ENTRA_DESKTOP_CONTROL_PIPE;
      delete process.env.ENTRA_DESKTOP_CONTROL_PIPE;
      if (process.platform === "win32" && !pipe) throw new Error("Missing desktop control pipe");
      const socket = control = process.platform === "win32"
        ? new Socket().connect(pipe!)
        : new Socket({ fd: 3, readable: true, writable: true });
      socket.on("data", (request) => {
        if (request.length !== 1 || request[0] !== 0) return socket.destroy();
        if (!app.beginDesktopShutdown()) return socket.write(Buffer.from([1]));
        socket.end(Buffer.from([0]));
        stop();
      });
      socket.on("error", (error) => app.log.warn({ err: error }, "Desktop control socket closed"));
      socket.once("close", function stopAfterDesktopExit() {
        if (stopping) return;
        if (app.beginDesktopShutdown()) stop();
        else setTimeout(stopAfterDesktopExit, 1_000).unref();
      });
    }
  } catch (error) {
    await app.close().catch(cause => app.log.error({err:cause},"Cleanup after listen failure"));
    throw error;
  }
}

if (import.meta.main) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
