import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const env = { ...process.env };
const args = process.argv.slice(2);
for (const name of ["APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_SIGNING_IDENTITY",
  "APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"]) {
  if (env[name] === "") delete env[name];
}
const cargo = join(homedir(), ".cargo", "bin");
if (existsSync(cargo)) env.PATH = [env.PATH, cargo].filter(Boolean).join(delimiter);
const workspace = resolve(import.meta.dirname, "../../.entra-data");
if (args[0] === "dev") {
  env.ENTRA_DESKTOP_DEV_NODE = process.execPath;
  if (!env.ENTRA_DATA_DIR && existsSync(join(workspace, "server-identity.json"))) env.ENTRA_DATA_DIR = workspace;
}
if (env.ENTRA_DATA_DIR) env.ENTRA_DATA_DIR = resolve(env.INIT_CWD || process.cwd(), env.ENTRA_DATA_DIR);
let daemonStage;
try {
  if (args[0] === "build" && ["darwin", "linux"].includes(process.platform)) {
    daemonStage = mkdtempSync(join(tmpdir(), "entra-desktop-build-"));
    env.ENTRA_DESKTOP_DAEMON_STAGE = daemonStage;
    const publicKey = env.ENTRA_UPDATER_PUBLIC_KEY?.trim();
    const config = {
      build: { beforeBuildCommand: "npm run build:web && node bundle-daemon.mjs" },
      bundle: { resources: { [daemonStage + "/"]: "daemon/" } },
    };
    if (publicKey) {
      config.bundle.createUpdaterArtifacts = true;
      config.plugins = { updater: { pubkey: publicKey } };
    }
    args.splice(1, 0, "--config", JSON.stringify(config));
  }
  const cli = fileURLToPath(import.meta.resolve("@tauri-apps/cli/tauri.js"));
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: "inherit" });
  const forwardSignal = (signal) => child.kill(signal);
  if (daemonStage) {
    process.once("SIGINT", forwardSignal);
    process.once("SIGTERM", forwardSignal);
  }
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
  }
} finally {
  if (daemonStage) rmSync(daemonStage, { recursive: true, force: true });
}
