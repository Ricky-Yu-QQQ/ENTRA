import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadLocalToken } from "../local-auth.js";
import { DotBridge } from "./bridge.js";

export interface DotConfig {
  issuer: string;
  port: number;
}

export function dotConfig(env: NodeJS.ProcessEnv): DotConfig | undefined {
  if (!env.ENTRA_DOT_ORIGIN) return;
  const issuer = env.ENTRA_DOT_ORIGIN;
  const port = Number(env.ENTRA_DOT_PORT ?? 3293);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid ENTRA_DOT_PORT");
  if (!issuer.startsWith("https://") || URL.parse(issuer)?.origin !== issuer) {
    throw Error("ENTRA_DOT_ORIGIN must be an HTTPS origin without a path");
  }
  return { issuer, port };
}

export function createDotBridge(dataDir: string, { issuer }: DotConfig) {
  const dir = join(dataDir, "dot-mcp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid Dot credential directory");
  return new DotBridge(loadLocalToken(dir), undefined, { issuer });
}
