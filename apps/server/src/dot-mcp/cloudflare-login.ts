import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ServiceError } from "@entra/core";
import { deployment } from "./personal-worker.js";

const account = z.object({ id: deployment.shape.account, name: z.string().max(512) });
const wrangler = "wrangler@4.173.1";
export const loginRequest = z.object({ account: deployment.shape.account, login: z.string().uuid() }).strict();

// Run the official device grant in a disposable profile, independent of the user's CLI login.
export function deviceLogin(workspace: string) {
  const id = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "entra-cloudflare-"));
  const controller = new AbortController();
  const { PATH, SystemRoot, ComSpec, HTTPS_PROXY, HTTP_PROXY, NO_PROXY, NODE_EXTRA_CA_CERTS } = process.env;
  const env = { PATH, SystemRoot, ComSpec, HTTPS_PROXY, HTTP_PROXY, NO_PROXY, NODE_EXTRA_CA_CERTS,
    npm_config_cache: join(homedir(), ".npm"), npm_config_registry: "https://registry.npmjs.org/",
    HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir, APPDATA: dir, LOCALAPPDATA: dir,
    WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", NO_COLOR: "1", CI: "true" };
  let challenge: { url: string; code: string } | undefined;
  let accounts: z.infer<typeof account>[] = [];
  let token = "";
  let failed = false;
  let finished = false;
  const cancel = () => {
    controller.abort();
    clearTimeout(timer);
    accounts = [];
    token = "";
    challenge = undefined;
    failed = true;
  };
  const timer = setTimeout(cancel, 600000).unref();
  function run(args: string[], progress?: (out: string) => void) {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["--yes", "--prefer-offline", wrangler, ...args], {
        env, cwd: dir, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
        detached: process.platform !== "win32", shell: process.platform === "win32",
      });
      const stop = () => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
          else child.kill();
        } catch { /* Already exited. */ }
      };
      controller.signal.addEventListener("abort", stop, { once: true });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        out += data;
        if (out.length > 131072) stop();
        else progress?.(out);
      });
      child.once("error", reject);
      child.once("close", code => {
        controller.signal.removeEventListener("abort", stop);
        if (code !== 0 || controller.signal.aborted) reject(new Error("Cloudflare login failed"));
        else resolve(out);
      });
    });
  }
  const done = (async () => {
    try {
      await run(["login", "--device", "--browser=false", "--use-keyring=false", "--scopes", "account:read", "user:read", "workers_scripts:write"], out => {
        const match = /please visit:\s+(https:\/\/dash\.cloudflare\.com\/[^\s]+)\s+and enter the code:\s+([A-Za-z0-9-]{4,32})/i.exec(out);
        if (match && match[1] === "https://dash.cloudflare.com/oauth2/device/verify") challenge = { url: match[1] + "?user_code=" + encodeURIComponent(match[2]), code: match[2] };
      });
      challenge = undefined;
      const who = JSON.parse(await run(["whoami", "--json"]));
      const list = z.array(account).min(1).parse(who.accounts);
      const result = JSON.parse(await run(["auth", "token", "--json"]));
      if (controller.signal.aborted) return;
      token = deployment.shape.token.parse(result.token);
      accounts = list;
    } catch { cancel(); }
    finally {
      finished = true;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  })().catch(() => cancel());
  return {
    id, workspace,
    status: () => ({ id, challenge, accounts, failed, finished }),
    consume(input: z.infer<typeof loginRequest>, scope: string) {
      if (scope !== workspace || input.login !== id || !token || !accounts.some(a => a.id === input.account))
        throw new ServiceError(409, "Cloudflare 授权已失效，请重新连接");
      const result = { account: input.account, token };
      cancel();
      return result;
    },
    async close() { cancel(); await done; },
  };
}
