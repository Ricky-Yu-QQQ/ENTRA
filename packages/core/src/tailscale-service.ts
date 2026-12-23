import { execFile, spawn, type ChildProcess } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";
import type { WorkspaceTailnetLink } from "@entra/contracts";
import { ServiceError } from "./service-error.js";

const exec = promisify(execFile);
const macCli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const cliTimeout = 5000;
const maxOutput = 1024 * 1024;

interface CliOutput {
  stdout: string;
  stderr?: string;
}

export interface TailscaleServiceOptions {
  platform?: NodeJS.Platform;
  exec?: (file: string, args: string[], signal?:AbortSignal) => Promise<CliOutput>;
}

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  tailnetIp: string | null;
  magicDns: string | null;
  serveTcpActive: boolean | null;
  port: number;
  commandHint: string;
}

interface StatusJson {
  BackendState?: string;
  TailscaleIPs?: unknown[];
  Self?: { DNSName?: string; TailscaleIPs?: unknown[] };
  CurrentTailnet?: { MagicDNSEnabled?: boolean };
}

interface TcpForward {
  listenPort: string;
  target: string;
  targetPort: number;
  raw: boolean;
}

interface TcpServeResult {
  active: boolean;
  command: string;
  output: string;
}

function tcpServeArgs(port: number): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ServiceError(400, "Invalid TCP port");
  // The Android tsnet loopback proxy sends Host: 127.0.0.1:<localPort>.
  // Raw TCP preserves the header and avoids a 404 from Serve's HTTP mode.
  return ["serve", `--tcp=${port}`, `tcp://127.0.0.1:${port}`];
}

function outputForError(error: unknown): string {
  const cliError = error as Partial<CliOutput> | null | undefined;
  return [cliError?.stdout, cliError?.stderr].filter(Boolean).join("\n").trim() || String(error);
}

function isMissingCli(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function readPing(stdout: string): WorkspaceTailnetLink | null {
  // The CLI rounds to milliseconds and uses Go's duration format (including 0s).
  const pong = /^pong from [^\r\n]+ via (\S+) in (?:(\d+)m)?(?:(\d+)s)?(?:(\d+)ms)?\r?$/mu.exec(stdout);
  if (!pong) return null;
  const [, via, minutes, seconds, milliseconds] = pong;
  const latencyMs = Number(minutes ?? 0) * 60_000 + Number(seconds ?? 0) * 1_000 + Number(milliseconds ?? 0);
  if (!(minutes || seconds || milliseconds) || !Number.isSafeInteger(latencyMs)) return null;
  if (/^DERP\([^)]+\)$/u.test(via)) return { path: "derp", latencyMs };
  if (/^peer-relay\([^)]+\)$/u.test(via)) return { path: "peer-relay", latencyMs };
  const endpoint = /^(?:\[([^\]]+)\]|([^:]+)):\d+$/u.exec(via);
  return endpoint && isIP(endpoint[1] ?? endpoint[2]) ? { path: "direct", latencyMs } : null;
}

function serveObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Tailscale Serve status");
  }
  return value as Record<string, unknown>;
}

function* serveConfigs(value: unknown): Generator<Record<string, unknown>> {
  const config = serveObject(value);
  yield config;
  for (const nested of [...Object.values(serveObject(config.Foreground ?? {})), ...Object.values(serveObject(config.Services ?? {}))]) {
    yield* serveConfigs(nested);
  }
}

function tcpForwards(value: unknown): TcpForward[] {
  return [...serveConfigs(value)].flatMap((config) => Object.entries(serveObject(config.TCP ?? {})).flatMap(([listenPort, entry]) => {
    const { TCPForward, TerminateTLS, ProxyProtocol } = serveObject(entry);
    if (TCPForward === undefined || (typeof TCPForward === "string" && TCPForward.startsWith("unix:"))) return [];
    const port = typeof TCPForward === "string" ? /:(\d+)$/u.exec(TCPForward)?.[1] : undefined;
    const targetPort = Number(port);
    if (typeof TCPForward !== "string" || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new Error("Invalid Tailscale TCP forward");
    }
    return [{ listenPort, target: TCPForward, targetPort, raw: !TerminateTLS && !ProxyProtocol }];
  }));
}

function webForwardsTo(value: unknown, port: number): boolean {
  for (const config of serveConfigs(value)) {
    for (const site of Object.values(serveObject(config.Web ?? {}))) {
      for (const handler of Object.values(serveObject(serveObject(site).Handlers ?? {}))) {
        const { Proxy } = serveObject(handler);
        if (Proxy === undefined) continue;
        if (typeof Proxy !== "string") throw new Error("Invalid Tailscale proxy target");
        const target = URL.parse(Proxy.replace(/^https\+insecure:/u, "https:"));
        if (target?.protocol === "unix:") continue;
        if (!target || !["http:", "https:"].includes(target.protocol)) throw new Error("Invalid Tailscale proxy target");
        if (Number(target.port || (target.protocol === "https:" ? 443 : 80)) === port) return true;
      }
    }
  }
  return false;
}

export class TailscaleService {
  private readonly platform: NodeJS.Platform;
  private readonly commands: readonly [string, string];
  private readonly run: NonNullable<TailscaleServiceOptions["exec"]>;
  private readonly injectedExec: TailscaleServiceOptions["exec"];
  private readonly serving = new Map<number, Promise<TcpServeResult>>();
  private readonly children = new Set<ChildProcess>();

  constructor(options: TailscaleServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.commands = this.platform === "darwin" ? [macCli, "tailscale"] : ["tailscale", macCli];
    this.run = options.exec ?? ((file, args, signal) => exec(file, args, { signal,
      env: this.cliEnv(), timeout: cliTimeout, maxBuffer: maxOutput,
    }));
    this.injectedExec = options.exec;
  }

  async ping(host: string): Promise<WorkspaceTailnetLink | null> {
    if (!isIP(host) && !/^(?:[a-z0-9][a-z0-9-]*\.)+ts\.net$/iu.test(host)) return null;
    try {
      const { stdout } = await this.withCli((file) =>
        this.run(file, ["ping", "--c=1", "--until-direct=false", "--timeout=2s", "--", host]));
      return readPing(stdout);
    } catch {
      return null;
    }
  }

  private probe(file:string,args:string[],signal?:AbortSignal) {
    return signal ? this.run(file,args,signal) : this.run(file,args);
  }

  async getStatus(port: number, signal?:AbortSignal): Promise<TailscaleStatus> {
    const args = tcpServeArgs(port);
    const status: TailscaleStatus = {
      installed: true, running: false, tailnetIp: null, magicDns: null, serveTcpActive: null,
      port, commandHint: [this.commands[0], ...args].join(" "),
    };
    let node: StatusJson | null;
    let cli = this.commands[0];
    try {
      node = await this.withCli(async (file) => {
        const { stdout } = await this.probe(file, ["status", "--json"],signal);
        cli = file;
        status.commandHint = [file, ...args].join(" ");
        return JSON.parse(stdout);
      });
    } catch (error) {
      status.installed = !isMissingCli(error);
      return status;
    }
    signal?.throwIfAborted();
    if (node?.BackendState !== "Running") return status;

    status.running = true;
    const addresses = [node.TailscaleIPs, node.Self?.TailscaleIPs].flatMap((ips) => Array.isArray(ips) ? ips : []);
    const ips = addresses.filter((ip): ip is string => typeof ip === "string" && isIP(ip) !== 0);
    status.tailnetIp = ips.find((ip) => isIP(ip) === 4) ?? ips[0] ?? null;
    const dns = node.Self?.DNSName;
    if (typeof dns === "string" && node.CurrentTailnet?.MagicDNSEnabled !== false) {
      status.magicDns = dns.replace(/\.$/u, "") || null;
    }
    // The automatic endpoint and its forward must belong to the same Tailscale node.
    status.serveTcpActive = await this.checkServe(cli, (config) =>
      tcpForwards(config).some(({ listenPort, target, raw }) =>
        listenPort === String(port) && target === `127.0.0.1:${port}` && raw),signal) ?? null;
    return status;
  }

  async canBootstrapLocalSession(port: number): Promise<boolean> {
    if (this.serving.has(port)) return false;
    // A missing CLI has no configuration to inspect. A CLI with unreadable status is inconclusive.
    const results = await Promise.all(this.commands.map((file) =>
      this.checkServe(file, (config) =>
        tcpForwards(config).some(({ targetPort }) => targetPort === port) || webForwardsTo(config, port))));
    return results.every((result) => result === false || result === undefined) && !this.serving.has(port);
  }

  enableTcpServe(port: number): Promise<TcpServeResult> {
    const args = tcpServeArgs(port);
    const current = this.serving.get(port);
    if (current) return current;
    let command = "";
    const run = this.withCli(async (file) => {
      command = [file, ...args].join(" ");
      return this.injectedExec ? this.run(file, args) : this.startForeground(file, port, args);
    });
    const pending = run.then(
      ({ stdout, stderr }) => ({ active: true, command, output: [stdout, stderr].filter(Boolean).join("\n").trim() }),
      (error: unknown) => {
        this.serving.delete(port);
        return { active: false, command, output: outputForError(error) };
      },
    );
    this.serving.set(port, pending);
    return pending;
  }

  async close(): Promise<void> {
    await Promise.all([...this.children].map((child) => new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.kill("SIGINT");
    })));
    this.serving.clear();
  }

  private async withCli<T>(run: (file: string) => Promise<T>): Promise<T> {
    try {
      return await run(this.commands[0]);
    } catch (error) {
      if (!isMissingCli(error)) throw error;
      return run(this.commands[1]);
    }
  }

  private async checkServe(file: string, matches: (config: unknown) => boolean,signal?:AbortSignal): Promise<boolean | null | undefined> {
    try {
      const { stdout } = await this.probe(file, ["serve", "status", "--json"],signal);
      const config: unknown = JSON.parse(stdout);
      return config !== null && matches(config);
    } catch (error) {
      return isMissingCli(error) ? undefined : null;
    }
  }

  private cliEnv(): NodeJS.ProcessEnv {
    // On macOS the executable doubles as the GUI, especially when run outside a terminal.
    return this.platform === "darwin" ? { ...process.env, TAILSCALE_BE_CLI: "1" } : process.env;
  }

  private startForeground(file: string, port: number, args: string[]): Promise<CliOutput> {
    // The exact TCP command stays running in the foreground. Keep it alive after it reports readiness.
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, { env: this.cliEnv(), stdio: ["ignore", "pipe", "pipe"] });
      this.children.add(child);
      let stdout = "";
      let stderr = "";
      let ready = false;
      let startError: Error | undefined;
      const timeout = setTimeout(() => {
        startError = new Error(stderr.trim() || "Tailscale Serve startup timed out");
        child.kill("SIGKILL");
      }, cliTimeout);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (ready) return;
        stdout = (stdout + chunk).slice(-maxOutput);
        if (!startError && stdout.includes("Press Ctrl+C to exit.")) {
          ready = true;
          clearTimeout(timeout);
          resolve({ stdout, stderr });
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-maxOutput);
      });
      child.once("error", (error) => { startError = error; });
      child.once("close", () => {
        clearTimeout(timeout);
        this.children.delete(child);
        if (ready) this.serving.delete(port);
        else reject(startError ?? new Error(stderr.trim() || stdout.trim() || "Tailscale Serve stopped before it was ready"));
      });
    });
  }
}
