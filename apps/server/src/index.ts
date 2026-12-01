import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createEntraServer } from "./app.js";
import { readEdgeRelayTaskMap } from "./edge-relay-adapter.js";

export { createEntraServer, type EntraServerOptions } from "./app.js";

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3192);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer from 0 to 65535");
  const host = process.env.HOST ?? "127.0.0.1";
  const edgeRelay = { relayUrl: process.env.ENTRA_EDGE_RELAY_URL, secret: process.env.ENTRA_EDGE_RELAY_SECRET };
  const edgeRelayTaskMap = edgeRelay.relayUrl && edgeRelay.secret ? readEdgeRelayTaskMap() : undefined;
  const desktop = new URL("../../desktop/dist/", import.meta.url);
  const webDir = process.env.ENTRA_WEB_DIR ?? (existsSync(new URL("index.html", desktop)) ? fileURLToPath(desktop) : undefined);
  const app = createEntraServer({ logger: true, port, edgeRelay, edgeRelayTaskMap, webDir });
  const stop = () => {
    void app.close().catch((error: unknown) => {
      app.log.error(error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await app.listen({ port, host });
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (import.meta.main) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
