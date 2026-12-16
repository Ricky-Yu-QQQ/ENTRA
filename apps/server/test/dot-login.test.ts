import { mkdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { deviceLogin } from "../src/dot-mcp/cloudflare-login.js";

const windows = process.platform === "win32";

function installNpx(bin: string, script: string) {
  const file = windows ? join(bin, "node_modules", "npm", "bin", "npx-cli.js") : join(bin, "npx");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, (windows ? "" : "#!/usr/bin/env node\n") + script, { mode: 0o700 });
}

it("reports missing npx without searching the working directory", async () => {
  const flow = deviceLogin("workspace", []);
  try {
    await vi.waitFor(() => expect(flow.status()).toMatchObject({ failed: true, reason: "missing_npx", finished: true }));
  } finally {
    await flow.close();
  }
});

it("isolates the device grant and consumes it once for a listed account in the original workspace", async () => {
  const bin = mkdtempSync(join(tmpdir(), "entra-test-npx-"));
  const account = "b".repeat(32);
  const token = "test-only".repeat(4);
  installNpx(
    bin,
    `
    const args = process.argv.slice(2);
    if (process.env.CLOUDFLARE_API_TOKEN || process.env.HOME !== process.env.XDG_CONFIG_HOME) process.exit(1);
    if (args.includes("login")) {
      if (!args.includes("--device") || !args.includes("workers_scripts:write")) process.exit(1);
      require('node:fs').writeFileSync('fixture', 'login');
      console.log("please visit: https://dash.cloudflare.com/oauth2/device/verify and enter the code: TEST-ONLY");
      const wait = setInterval(() => {
        if (require('node:fs').existsSync(${JSON.stringify(join(bin, "approved"))})) clearInterval(wait);
      }, 20);
    } else if (!require('node:fs').existsSync('fixture')) process.exit(1);
    else if (args.includes("whoami")) console.log(JSON.stringify({accounts:[{id:"${account}",name:"Personal"}]}));
    else if (args.includes("token")) console.log(JSON.stringify({token:"${token}"}));
  `,
  );
  vi.stubEnv("PATH", windows ? `;"${bin}"` : bin);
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

it("finds npx outside a GUI launch PATH without exposing the real HOME to Wrangler", async () => {
  const home = mkdtempSync(join(tmpdir(), "entra-gui-login-"));
  const bin = windows ? join(home, "Program Files", "nodejs") : join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const path = join(home, "system");
  vi.stubEnv(windows ? "USERPROFILE" : "HOME", home);
  if (windows) {
    vi.stubEnv("NVM_SYMLINK", undefined);
    vi.stubEnv("ProgramFiles", join(home, "Program Files"));
  }
  vi.stubEnv("PATH", path);
  installNpx(
    bin,
    `
    if (process.env.HOME === ${JSON.stringify(home)} || process.env.USERPROFILE !== process.env.HOME) process.exit(1);
    console.log("please visit: https://dash.cloudflare.com/oauth2/device/verify and enter the code: TEST-ONLY");
    setInterval(() => {}, 1000);
  `,
  );
  const flow = deviceLogin("workspace");
  try {
    await vi.waitFor(() => expect(flow.status().challenge?.code).toBe("TEST-ONLY"), { timeout: 5000 });
    expect(process.env.PATH).toBe(path);
    await flow.close();
    expect(flow.status()).toMatchObject({ failed: true, finished: true, challenge: undefined });
  } finally {
    await flow.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("reports a failed launch without returning the CLI error or credentials", async () => {
  const bin = mkdtempSync(join(tmpdir(), "entra-login-failed-"));
  installNpx(
    bin,
    `
    console.error("private fixture output");
    process.exit(1);
  `,
  );
  vi.stubEnv("PATH", bin);
  const flow = deviceLogin("workspace");
  try {
    await vi.waitFor(() => expect(flow.status().finished).toBe(true), { timeout: 5000 });
    expect(flow.status()).toMatchObject({ failed: true, reason: "launch_failed", accounts: [] });
    expect(JSON.stringify(flow.status())).not.toContain("private fixture output");
  } finally {
    await flow.close();
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  }
});

it.skipIf(windows)("discovers nvm from a graphical session and prefers the newest installed version", async () => {
  const home = mkdtempSync(join(tmpdir(), "entra nvm-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("NVM_DIR", join(home, ".nvm"));
  vi.stubEnv("PATH", join(home, "empty"));
  for (const version of ["v24.9.0", "v24.10.0"]) {
    installNpx(
      join(home, ".nvm", "versions", "node", version, "bin"),
      `
      console.log("please visit: https://dash.cloudflare.com/oauth2/device/verify and enter the code: TEST-${version.split(".")[1]}");
      setInterval(() => {}, 1000);
    `,
    );
  }
  const flow = deviceLogin("workspace");
  try {
    await vi.waitFor(() => expect(flow.status().challenge?.code).toBe("TEST-10"), { timeout: 5000 });
  } finally {
    await flow.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it.skipIf(!windows)(
  "runs a Windows cmd shim in a directory with spaces",
  async () => {
    const bin = mkdtempSync(join(tmpdir(), "entra cli-"));
    writeFileSync(
      join(bin, "npx.cmd"),
      '@echo off\r\necho please visit: https://dash.cloudflare.com/oauth2/device/verify and enter the code: TEST-CMD\r\nnode -e "setInterval(function(){},1000)"\r\n',
    );
    vi.stubEnv("PATH", bin);
    const flow = deviceLogin("workspace");
    try {
      await vi.waitFor(() => expect(flow.status().challenge?.code).toBe("TEST-CMD"), { timeout: 5000 });
    } finally {
      await flow.close();
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    }
  },
  15000,
);
