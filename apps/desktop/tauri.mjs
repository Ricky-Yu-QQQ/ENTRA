import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const env = { ...process.env };
const cargo = join(homedir(), ".cargo", "bin");
if (existsSync(cargo)) env.PATH = [env.PATH, cargo].filter(Boolean).join(delimiter);
const workspace = resolve(import.meta.dirname, "../../.entra-data");
if (process.argv[2] === "dev" && !env.ENTRA_DATA_DIR && existsSync(join(workspace, "server-identity.json")))
  env.ENTRA_DATA_DIR = workspace;
if (env.ENTRA_DATA_DIR) env.ENTRA_DATA_DIR = resolve(env.INIT_CWD || process.cwd(), env.ENTRA_DATA_DIR);
const cli = fileURLToPath(import.meta.resolve("@tauri-apps/cli/tauri.js"));
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], { env, stdio: "inherit" });
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
