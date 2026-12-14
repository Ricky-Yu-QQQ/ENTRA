import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageWindows } from "./scripts/windows-package.mjs";

const env = { ...process.env };
const args = process.argv.slice(2);
for (const name of ["APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_SIGNING_IDENTITY",
  "APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"]) {
  if (env[name] === "") delete env[name];
}
const cargo = join(homedir(), ".cargo", "bin");
// The Windows environment often spells PATH as Path. Keep a single key after spreading it.
const pathKey = process.platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH" : "PATH";
if (existsSync(cargo)) env[pathKey] = [env[pathKey], cargo].filter(Boolean).join(delimiter);
const workspace = resolve(import.meta.dirname, "../../.entra-data");
if (args[0] === "dev") {
  env.ENTRA_DESKTOP_DEV_NODE = process.execPath;
  if (!env.ENTRA_DATA_DIR && existsSync(join(workspace, "server-identity.json"))) env.ENTRA_DATA_DIR = workspace;
}
if (env.ENTRA_DATA_DIR) env.ENTRA_DATA_DIR = resolve(env.INIT_CWD || process.cwd(), env.ENTRA_DATA_DIR);
const target = args.includes("--target") ? args[args.indexOf("--target") + 1] : undefined;
const windows = args[0] === "build" && (target ? target.includes("-windows-") : process.platform === "win32");
let daemonStage;
try {
  if (args[0] === "build" && (windows || ["darwin", "linux"].includes(process.platform))) {
    daemonStage = mkdtempSync(join(tmpdir(), "entra-desktop-build-"));
    env.ENTRA_DESKTOP_DAEMON_STAGE = daemonStage;
    if (windows) {
      if (target ? !target.startsWith("x86_64-") : process.arch !== "x64") throw new Error("Use a Windows x64 target.");
      if (process.platform !== "win32" && !env.ENTRA_WINDOWS_NODE_DIR) throw new Error("Set ENTRA_WINDOWS_NODE_DIR to a Windows x64 Node 24 distribution.");
      env.ENTRA_WINDOWS_NODE_DIR ??= dirname(process.execPath);
      if (!args.includes("--no-bundle")) args.splice(1, 0, "--no-bundle");
    }
    if (!windows) delete env.ENTRA_WINDOWS_NODE_DIR;
    const publicKey = env.ENTRA_UPDATER_PUBLIC_KEY?.trim();
    const config = {
      build: { beforeBuildCommand: "npm run build:web && node bundle-daemon.mjs" },
      bundle: windows ? {} : { resources: { [daemonStage + "/"]: "daemon/" } },
    };
    if (!windows && publicKey) {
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
  if (windows && process.exitCode === 0) await packageWindows(daemonStage, target);
} finally {
  if (daemonStage) rmSync(daemonStage, { recursive: true, force: true });
}
