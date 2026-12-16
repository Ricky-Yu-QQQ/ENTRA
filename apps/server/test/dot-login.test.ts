import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deviceLogin } from "../src/dot-mcp/cloudflare-login.js";

it.skipIf(process.platform === "win32")("isolates the device grant and consumes it once for a listed account in the original workspace", async () => {
  const bin = mkdtempSync(join(tmpdir(), "entra-test-npx-"));
  const account = "b".repeat(32);
  const token = "test-only".repeat(4);
  writeFileSync(join(bin, "npx"), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (process.env.CLOUDFLARE_API_TOKEN || process.env.HOME !== process.env.XDG_CONFIG_HOME) process.exit(1);
    if (args.includes("login")) {
      if (!args.includes("--device") || !args.includes("workers_scripts:write")) process.exit(1);
      require('node:fs').writeFileSync('fixture', 'login');
      console.log("please visit: https://dash.cloudflare.com/oauth2/device/verify and enter the code: TEST-ONLY");
      const wait = setInterval(() => {
        if (require('node:fs').existsSync(require("node:path").join(process.env.PATH, "approved"))) clearInterval(wait);
      }, 20);
    } else if (!require('node:fs').existsSync('fixture')) process.exit(1);
    else if (args.includes("whoami")) console.log(JSON.stringify({accounts:[{id:"${account}",name:"Personal"}]}));
    else if (args.includes("token")) console.log(JSON.stringify({token:"${token}"}));
  `, { mode: 0o700 });
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "unrelated");
  const flow = deviceLogin("workspace");
  try {
    await vi.waitFor(() => expect(flow.status().challenge?.code).toBe("TEST-ONLY"), { timeout: 5000 });
    writeFileSync(join(bin, "approved"), "ok");
    await vi.waitFor(() => expect(flow.status().accounts).toEqual([{ id: account, name: "Personal" }]), { timeout: 5000 });
    expect(JSON.stringify(flow.status())).not.toContain(token);
    const request = { login: flow.id, account };
    expect(() => flow.consume(request, "other")).toThrow();
    expect(() => flow.consume({ ...request, account: "a".repeat(32) }, "workspace")).toThrow();
    expect(flow.consume(request, "workspace")).toEqual({ account, token });
    expect(() => flow.consume(request, "workspace")).toThrow();
  } finally {
    await flow.close();
    vi.unstubAllEnvs();
    if (existsSync(bin)) rmSync(bin, { recursive: true });
  }
}, 15000);
