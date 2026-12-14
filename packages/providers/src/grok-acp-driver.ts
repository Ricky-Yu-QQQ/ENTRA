import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { grokQuota } from "./quota.js";
import { record } from "./stdio-rpc.js";
import { AcpDriver } from "./acp-driver.js";
import { deviceLoginTimeoutMs, deviceLoginUrl, isDeviceUserCode } from "./device-login.js";
import type { DeviceLogin, InitializeResult, NativeForkPoint, SessionConfig, StdioProviderOptions } from "./types.js";

export class GrokAcpDriver extends AcpDriver {
  constructor(options: StdioProviderOptions) {
    super({
      ...options,
      command: options.command ?? "grok",
      name: "Grok ACP",
      // ENTRA supplies the authorized workspace rules and skill references for these sessions.
      providerEnv: {
        ...options.providerEnv,
        GROK_CLAUDE_AGENTS_ENABLED: "0",
        GROK_CURSOR_AGENTS_ENABLED: "0",
        GROK_CLAUDE_RULES_ENABLED: "0",
        GROK_CURSOR_RULES_ENABLED: "0",
        GROK_CODEX_RULES_ENABLED: "0",
        GROK_CLAUDE_SKILLS_ENABLED: "0",
        GROK_CURSOR_SKILLS_ENABLED: "0",
        GROK_CODEX_SKILLS_ENABLED: "0",
      },
      buildArgs: options.args === undefined
        ? (home) => ["agent", "stdio", "--leader-socket", join(home, "leader.sock")]
        : undefined,
    }, true);
  }

  readQuota() {
    return this.withClient(async (rpc) => {
      if ((await this.probe(rpc)).authStatus !== "ready") return { status: "auth_required" as const, windows: [] };
      const info = await rpc.request("_x.ai/auth/info", {}, 5_000).catch(() => undefined);
      return grokQuota(await rpc.request("_x.ai/billing", {}, 30_000), record(info).email);
    });
  }

  forkSession(point: NativeForkPoint, config: SessionConfig) {
    return this.openForkedSession(point, config);
  }

  protected override sessionLaunch(config: SessionConfig) {
    if (!config.disableRuntimeConnectors) return {};
    if (this.options.args) throw new Error("Disabling Grok managed connectors requires the standard Grok launch configuration.");
    return {
      providerEnv: { GROK_MANAGED_MCPS_ENABLED: "0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "0" },
      // An existing leader can still have the previous account's managed servers loaded.
      buildArgs: (home: string) => ["agent", "stdio", "--leader-socket", join(home, "noapps.sock")],
    };
  }

  override async initialize(deadline?: AbortSignal): Promise<InitializeResult> {
    const result = await super.initialize(deadline);
    if (result.version) return result;
    const version = await this.cliVersion().catch(() => undefined);
    return { ...result, version };
  }

  private async cliVersion(): Promise<string | undefined> {
    const { target, hostCwd, env, cleanup } = await this.prepareProcess(undefined, () => ["--version"]);
    try {
      return await new Promise((resolve) => {
        const child = execFile(target.command, target.args, {
          windowsHide: true, cwd: hostCwd, env, timeout: 2_000, maxBuffer: 4096,
        }, (error, stdout) => resolve(error ? undefined : /^grok\s+(\d+\.\d+\.\d+(?:-[\w.-]+)?)/imu.exec(stdout)?.[1]));
        child.stdin?.end();
      });
    } finally {
      await cleanup?.();
    }
  }

  async startDeviceLogin(): Promise<DeviceLogin> {
    const { target, hostCwd, env, cleanup } = await this.prepareProcess(undefined,
      (home) => ["login", "--device-auth", "--leader-socket", join(home, "leader.sock")]);
    const child = spawn(target.command, target.args, {
      windowsHide: true,
      cwd: hostCwd, env: { ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let settle!: (verified: boolean) => void;
    const completion = new Promise<boolean>((resolve) => { settle = resolve; });
    let killTimer: NodeJS.Timeout | undefined;
    const cancel = async () => {
      if (!killTimer && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      }
      await completion;
    };
    return new Promise<DeviceLogin>((resolve, reject) => {
      const noChallenge = () => reject(new Error("Grok did not return a device login challenge"));
      const startTimer = setTimeout(() => { void cancel(); }, this.options.requestTimeoutMs ?? 30_000);
      const loginTimer = setTimeout(() => { void cancel(); }, deviceLoginTimeoutMs);
      child.on("error", noChallenge);
      child.once("close", (code) => {
        clearTimeout(startTimer);
        clearTimeout(loginTimer);
        clearTimeout(killTimer);
        Promise.resolve().then(() => cleanup?.()).then(
          () => settle(code === 0),
          () => settle(false),
        ).finally(noChallenge);
      });
      let verification: URL | undefined;
      let issued = false;
      const readLine = (text: string) => {
        if (issued) return;
        const line = stripVTControlCharacters(text).trim();
        verification ??= deviceLoginUrl(line, "accounts.x.ai");
        if (!verification) return;
        const userCode = verification.searchParams.get("user_code")
          ?? (/^[A-Z0-9]+-[A-Z0-9]+$/u.test(line) ? line : undefined);
        if (!isDeviceUserCode(userCode)) return;
        issued = true;
        clearTimeout(startTimer);
        resolve({ verificationUrl: verification.href, userCode, completion, cancel });
      };
      for (const input of [child.stderr, child.stdout]) {
        input.on("error", noChallenge);
        createInterface({ input, crlfDelay: Infinity }).on("line", readLine);
      }
    });
  }
}
