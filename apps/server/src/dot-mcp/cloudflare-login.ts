import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { ServiceError } from "@entra/core";
import { deployment } from "./personal-worker.js";

const account = z.object({ id: deployment.shape.account, name: z.string().max(512) });
const wrangler = "wrangler@4.173.1";
export const loginRequest = z.object({ account: deployment.shape.account, login: z.string().uuid() }).strict();

// Finder and desktop launchers often supply only system directories. Resolve
// tools for this child only, before replacing HOME with the disposable profile.
const windows = process.platform === "win32";

function loginDirectories() {
  const home = homedir();
  const { PATH, ProgramFiles, LOCALAPPDATA, APPDATA, NVM_SYMLINK, NVM_DIR } = process.env;
  const dirs = (PATH ?? "").split(delimiter).map((dir) => (windows ? dir.replace(/^"(.*)"$/, "$1") : dir));
  if (windows) {
    if (NVM_SYMLINK) dirs.push(NVM_SYMLINK);
    if (ProgramFiles) dirs.push(join(ProgramFiles, "nodejs"));
    if (LOCALAPPDATA) dirs.push(join(LOCALAPPDATA, "Programs", "nodejs"), join(LOCALAPPDATA, "Volta", "bin"));
    if (APPDATA) dirs.push(join(APPDATA, "npm"));
  } else {
    dirs.push(join(home, ".local", "bin"), join(home, ".local", "node", "bin"), join(home, ".npm-global", "bin"));
    const versions = join(NVM_DIR || join(home, ".nvm"), "versions", "node");
    try {
      const installed = readdirSync(versions).filter((name) => /^v\d+\.\d+\.\d+$/.test(name));
      installed.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const version of installed) dirs.push(join(versions, version, "bin"));
    } catch {
      /* nvm is optional. */
    }
    // Keep user-installed Node versions ahead of machine-wide fallbacks.
    if (process.platform === "darwin") dirs.push("/opt/homebrew/bin");
    dirs.push("/usr/local/bin", "/usr/bin");
  }
  return [...new Set(dirs.filter((dir) => isAbsolute(dir) && !dir.includes(delimiter)))];
}

function available(path: string) {
  try {
    accessSync(path, windows ? constants.R_OK : constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Resolve once per attempt. Standard Windows npm installs can run without
// cmd.exe, including when the installation directory contains spaces.
function resolveLoginCommand(dirs: string[]) {
  for (const dir of dirs) {
    if (!windows) {
      const command = join(dir, "npx");
      if (available(command)) return { command, prefix: [] };
      continue;
    }
    const cli = join(dir, "node_modules", "npm", "bin", "npx-cli.js");
    if (available(cli)) return { command: process.execPath, prefix: [cli] };
    const exe = join(dir, "npx.exe");
    if (available(exe)) return { command: exe, prefix: [] };
    if (available(join(dir, "npx.cmd"))) {
      // Only fixed arguments go to the shell. Never interpolate paths or user input.
      return { command: process.env.ComSpec || "cmd.exe", prefix: ["/d", "/c", "npx.cmd"], shimDir: dir };
    }
  }
}

// Run the official device grant in a disposable profile, independent of the user's CLI login.
export function deviceLogin(workspace: string, dirs = loginDirectories()) {
  const id = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "entra-cloudflare-"));
  const controller = new AbortController();
  const launcher = resolveLoginCommand(dirs);
  const { SystemRoot, ComSpec, PATHEXT, HTTPS_PROXY, HTTP_PROXY, NO_PROXY, NODE_EXTRA_CA_CERTS } = process.env;
  const env = {
    // A development Node installation may contain its own npx.cmd.
    PATH: [...new Set([...(launcher?.shimDir ? [launcher.shimDir] : []), dirname(process.execPath), ...dirs])].join(delimiter),
    SystemRoot,
    ComSpec,
    PATHEXT,
    HTTPS_PROXY,
    HTTP_PROXY,
    NO_PROXY,
    NODE_EXTRA_CA_CERTS,
    npm_config_cache: join(homedir(), ".npm"),
    npm_config_registry: "https://registry.npmjs.org/",
    TEMP: dir,
    TMP: dir,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_HIDE_BANNER: "true",
    NO_COLOR: "1",
    CI: "true",
  };
  let challenge: { url: string; code: string } | undefined;
  let accounts: z.infer<typeof account>[] = [];
  let token = "";
  let failed = false;
  let reason: "missing_npx" | "launch_failed" | "authorization_failed" | "account_failed" | "expired" | undefined;
  let finished = false;
  const cancel = () => {
    controller.abort();
    clearTimeout(timer);
    accounts = [];
    token = "";
    challenge = undefined;
    failed = true;
  };
  const timer = setTimeout(() => {
    reason = "expired";
    cancel();
  }, 600000).unref();
  function run(args: string[], progress?: (out: string) => void) {
    return new Promise<string>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new Error("Login cancelled"));
      if (!launcher) {
        reason = "missing_npx";
        reject(new Error("Missing npx"));
        return;
      }
      const child = spawn(launcher.command, [...launcher.prefix, "--yes", "--prefer-offline", wrangler, ...args], {
        env,
        cwd: dir,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        detached: !windows,
      });
      const stop = () => {
        try {
          if (!child.pid || child.exitCode !== null) return;
          if (!windows) process.kill(-child.pid, "SIGTERM");
          else if (SystemRoot) {
            // npx starts Wrangler as a descendant that can keep stdout open.
            const killer = spawn(join(SystemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
            });
            killer.once("error", () => child.kill());
            killer.once("close", (code) => {
              if (code !== 0) child.kill();
            });
          } else child.kill();
        } catch {
          /* Already exited. */
        }
      };
      controller.signal.addEventListener("abort", stop, { once: true });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        out += data;
        if (out.length > 131072) stop();
        else progress?.(out);
      });
      child.once("error", (error) => {
        controller.signal.removeEventListener("abort", stop);
        reason = "launch_failed";
        reject(error);
      });
      child.once("close", (code) => {
        controller.signal.removeEventListener("abort", stop);
        if (code !== 0 || controller.signal.aborted) reject(new Error("Cloudflare login failed"));
        else resolve(out);
      });
    });
  }
  const done = (async () => {
    let authorized = false;
    try {
      await run(
        [
          "login",
          "--device",
          "--browser=false",
          "--use-keyring=false",
          "--scopes",
          "account:read",
          "user:read",
          "workers_scripts:write",
        ],
        (out) => {
          const match = /please visit:\s+(https:\/\/dash\.cloudflare\.com\/[^\s]+)\s+and enter the code:\s+([A-Za-z0-9-]{4,32})/i.exec(
            out,
          );
          if (match && match[1] === "https://dash.cloudflare.com/oauth2/device/verify")
            challenge = { url: match[1] + "?user_code=" + encodeURIComponent(match[2]), code: match[2] };
        },
      );
      challenge = undefined;
      authorized = true;
      const who = JSON.parse(await run(["whoami", "--json"]));
      const list = z.array(account).min(1).parse(who.accounts);
      const result = JSON.parse(await run(["auth", "token", "--json"]));
      if (controller.signal.aborted) return;
      token = deployment.shape.token.parse(result.token);
      accounts = list;
    } catch {
      if (!controller.signal.aborted) reason ??= challenge ? "authorization_failed" : authorized ? "account_failed" : "launch_failed";
      cancel();
    } finally {
      finished = true;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  })().catch(() => cancel());
  return {
    id,
    workspace,
    status: () => ({ id, challenge, accounts, failed, finished, reason }),
    consume(input: z.infer<typeof loginRequest>, scope: string) {
      if (scope !== workspace || input.login !== id || !token || !accounts.some((a) => a.id === input.account))
        throw new ServiceError(409, "Cloudflare 授权已失效，请重新连接");
      const result = { account: input.account, token };
      cancel();
      return result;
    },
    async close() {
      cancel();
      await done;
    },
  };
}
