import { steerEnabled } from "./steer-policy.js";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify, stripVTControlCharacters } from "node:util";
import { antigravityQuota } from "./quota.js";
import { deviceLoginTimeoutMs, deviceLoginUrl } from "./device-login.js";
import { AcpDriver } from "./acp-driver.js";
import { record, RpcError, type RpcRecord, type StdioRpc } from "./stdio-rpc.js";
import type { AgentInput, DeviceLogin, InitializeResult, SessionConfig, StdioProviderOptions } from "./types.js";

export interface AntigravityLogin extends Omit<DeviceLogin, "userCode"> {
  submit(code: string): void;
}

export class AntigravityAcpDriver extends AcpDriver {
  static readonly defaults = {
    id: "antigravity-acp", name: "Antigravity", command: "agy", args: ["acp", "--include-default-customizations=false"],
  };

  constructor(options: StdioProviderOptions) {
    const defaults = AntigravityAcpDriver.defaults;
    super({ ...options, providerEnv: { ...options.providerEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      id: options.id ?? defaults.id, name: defaults.name,
      command: options.command ?? defaults.command, args: options.args ?? defaults.args });
  }

  protected override steerEnabled(capability: "active" | "deferred", version?: string) {
    return steerEnabled("antigravity-acp", capability, version);
  }

  steer(sessionId: string, input: AgentInput) {
    return this.appendPrompt(sessionId, input);
  }

  protected override sessionLaunch(config: SessionConfig) {
    const flag = config.permissionMode === "allow" ? "--dangerously-skip-permissions"
      : config.permissionMode === "sandbox" ? "--sandbox" : undefined;
    if (!flag) return {};
    const args = this.options.args ?? AntigravityAcpDriver.defaults.args;
    return { buildArgs: () => [...args, flag] };
  }

  async readQuota() {
    const { target, hostCwd, env, cleanup } = await this.prepareProcess(undefined, () => ["usage", "--json"]);
    try {
      const { stdout } = await promisify(execFile)(target.command, target.args, {
        cwd: hostCwd, env, timeout: 35_000, maxBuffer: 128 * 1024, killSignal: "SIGKILL",
      });
      return antigravityQuota(JSON.parse(stdout));
    } finally {
      await cleanup?.();
    }
  }

  async startLogin(): Promise<AntigravityLogin> {
    const { target, hostCwd, env, cleanup } = await this.prepareProcess(undefined, () => ["acp", "--login"]);
    // Select the CLI's remote terminal flow so the daemon never opens a browser on the host.
    const child = spawn(target.command, target.args, {
      windowsHide: true,
      cwd: hostCwd, env: { ...env, SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", NO_COLOR: "1" }, stdio: "pipe",
    });
    let settle!: (success: boolean) => void;
    const completion = new Promise<boolean>((resolve) => { settle = resolve; });
    let issue!: (login: AntigravityLogin) => void;
    let fail!: (error: Error) => void;
    const challenge = new Promise<AntigravityLogin>((resolve, reject) => { issue = resolve; fail = reject; });
    let issued = false;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    const cancel = async () => {
      if (!stopped && child.exitCode === null && child.signalCode === null) {
        stopped = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      }
      await completion;
    };
    const startTimer = setTimeout(() => void cancel(), this.options.requestTimeoutMs ?? 30_000);
    const expiry = setTimeout(() => void cancel(), deviceLoginTimeoutMs);
    child.on("error", () => { stopped = true; });
    child.stdin.on("error", () => void cancel());
    child.once("close", (code) => {
      clearTimeout(startTimer);
      clearTimeout(expiry);
      clearTimeout(killTimer);
      fail(new Error("Antigravity did not return a Google sign-in URL"));
      Promise.resolve().then(() => cleanup?.()).then(
        () => settle(!stopped && code === 0), () => settle(false));
    });
    for (const input of [child.stderr, child.stdout]) {
      const lines = createInterface({ input, crlfDelay: Infinity });
      lines.on("error", () => void cancel());
      lines.on("line", (text) => {
        if (issued || stopped) return;
        const url = deviceLoginUrl(stripVTControlCharacters(text).trim(), "accounts.google.com");
        if (!url || url.pathname !== "/o/oauth2/auth" ||
          url.searchParams.get("redirect_uri") !== "https://antigravity.google/oauth-callback" ||
          url.searchParams.get("code_challenge_method") !== "S256" || !url.searchParams.get("code_challenge")) return;
        issued = true;
        clearTimeout(startTimer);
        issue({ verificationUrl: url.href, completion, cancel,
          submit: (code) => child.stdin.end(code + "\n") });
      });
    }
    return challenge;
  }

  protected override async probe(rpc: StdioRpc): Promise<Pick<InitializeResult, "authStatus" | "authMethods" | "version">> {
    const info = await super.probe(rpc);
    // agy advertises interactive login methods even when the host account is already connected.
    try {
      await rpc.request("session/list", {});
      return { ...info, authStatus: "ready" };
    } catch (error) {
      if (error instanceof RpcError && error.code === -32000) return { ...info, authStatus: "auth_required" };
      throw error;
    }
  }

  protected override systemPromptParams(caps: RpcRecord, instructions: string) {
    const extension = record(record(caps._meta).antigravity);
    if (record(extension.systemPrompt).append === true) {
      return { _meta: { antigravity: { systemPrompt: { append: instructions } } } };
    }
    return super.systemPromptParams(caps, instructions);
  }
}
