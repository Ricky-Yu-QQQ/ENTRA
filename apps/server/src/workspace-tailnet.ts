import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { request } from "node:http";
import { isIP, type Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WorkspaceTailnetLinkSchema, WorkspaceTailnetLoginUrlSchema, type WorkspaceJoinAttempt, type WorkspaceTailnetLink } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { LocalFileStore } from "@entra/storage";
import { Agent, buildConnector, type Dispatcher } from "undici";
import { z } from "zod";
import { formatAuthority } from "./local-auth.js";
import { isTailnetHost } from "./workspace-wire.js";

type Architecture = "x64" | "arm64";
const localApiHost = "local-tailscaled.sock";
const localStatus = z.object({
  BackendState: z.string(), AuthURL: z.string().nullish(),
  Self: z.object({ DNSName: z.string().nullish(), TailscaleIPs: z.array(z.string()).nullish() }).nullish(),
  CurrentTailnet: z.object({ MagicDNSEnabled: z.boolean().nullish() }).nullish(),
});
const execute = promisify(execFile);

// The supervisor reaps the private daemon when ENTRA closes or loses its stdin pipe on a crash.
const supervise = `
const { spawn } = require('node:child_process');
const { rmSync } = require('node:fs');
const [directory, binary, ...args] = process.argv.slice(1);
const child = spawn(binary, args, { stdio: 'ignore' });
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 2500).unref();
}
function finish(code) {
  rmSync(directory, { recursive: true, force: true });
  process.exit(code);
}
process.stdin.on('end', stop).resume();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('error', () => finish(1));
child.on('exit', (code) => finish(code ?? 0));
`;

type PhaseUpdate = Pick<WorkspaceJoinAttempt, "phase" | "loginUrl" | "step">;
export class WorkspaceTailnetError extends ServiceError {
  constructor(readonly code: "WORKSPACE_TAILNET_DOWNLOAD" | "WORKSPACE_TAILNET_START" | "WORKSPACE_TAILNET_LOGIN" | "WORKSPACE_TAILNET_SERVE",
    status: number, message: string, cause?: unknown) {
    super(status, message, { cause });
  }
}

export interface WorkspaceTailnet {
  readonly dispatcher: Dispatcher;
  authorize(signal: AbortSignal, publish: (progress: PhaseUpdate) => void, switchTailnet: boolean): Promise<void>;
  readonly waitingFor?: "control" | "login" | "approval" | "startup";
  ready?(): Promise<boolean>;
  expose?(port: number): Promise<string | undefined>;
  ping?(host: string): Promise<WorkspaceTailnetLink | null>;
  close(): Promise<void>;
}

type Runtime = { socket: string; stop(): Promise<void> };

export function createWorkspaceTailnet(files: LocalFileStore): WorkspaceTailnet | undefined {
  const { platform, arch } = process;
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return;
  return new UserspaceTailnet(() => files.ensureDirectory("homes", ".workspace-tailnet"), arch);
}

export class UserspaceTailnet implements WorkspaceTailnet {
  readonly dispatcher: Agent;
  private readonly shutdown = new AbortController();
  private running?: Promise<Runtime>;
  private forwarding?: { runtime: Runtime; port: number };

  constructor(private readonly directory: () => string, private readonly arch: Architecture,
    private readonly install = installRuntime) {
    const tls = buildConnector({ timeout: 8_000 });
    this.dispatcher = new Agent({ connect: (options, callback) => {
      const host = options.hostname.replace(/^\[|\]$/gu, "");
      if (!isTailnetHost(host)) return callback(new Error("The embedded Tailnet only connects to Tailnet hosts"), null);
      const port = Number(options.port || (options.protocol === "https:" ? 443 : 80));
      void this.start().then(({ socket }) => dial(socket, host, port,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(8_000)]))).then((stream) => {
        if (options.protocol === "https:") tls({ ...options, httpSocket: stream }, (...result) => {
          if (result[0]) stream.destroy();
          callback(...result);
        });
        else callback(null, stream);
      }, (error: Error) => callback(error, null));
    } });
  }

  async authorize(signal: AbortSignal, publish: (progress: PhaseUpdate) => void, switchTailnet: boolean): Promise<void> {
    publish({ phase: "preparing_tailnet", step: "starting" });
    const runtime = await this.start(signal);
    signal.throwIfAborted();
    const initial = await status(runtime.socket, signal);
    if (initial.BackendState === "Running" && !switchTailnet) return;

    publish({ phase: "preparing_tailnet", step: "connecting" });
    const loginSignal = AbortSignal.any([signal, this.shutdown.signal]);
    try {
      await command(runtime.socket, "/entra/login?switch=" + switchTailnet, loginSignal);
    } catch (error) {
      loginSignal.throwIfAborted();
      throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 502, "The embedded Tailscale sign-in could not start.", error);
    }
    const startupDeadline = Date.now() + 30_000;
    let waitingForAccount = false;
    for (;;) {
      loginSignal.throwIfAborted();
      const current = await status(runtime.socket, loginSignal);
      if (current.BackendState === "Running") return;
      if (current.BackendState === "NeedsMachineAuth") {
        waitingForAccount = true;
        publish({ phase: "approval" });
      } else if (current.AuthURL) {
        const url = WorkspaceTailnetLoginUrlSchema.safeParse(current.AuthURL);
        if (!url.success) throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 502, "Tailscale returned an invalid sign-in address.");
        waitingForAccount = true;
        publish({ phase: "login", loginUrl: url.data });
      } else if (!waitingForAccount && Date.now() >= startupDeadline) {
        throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 504, "The embedded Tailscale node did not become ready.");
      } else publish({ phase: "preparing_tailnet", step: "connecting" });
      await delay(750, undefined, { signal: loginSignal });
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    const runtime = await this.running?.catch(() => undefined);
    await Promise.all([runtime?.stop(), this.dispatcher.destroy()]);
  }

  waitingFor?: WorkspaceTailnet["waitingFor"];

  private async backend(socket: string, signal: AbortSignal) {
    const current = await status(socket, signal);
    this.waitingFor = current.BackendState === "Running" ? undefined
      : current.BackendState === "NeedsLogin" ? "login"
      : current.BackendState === "NeedsMachineAuth" ? "approval"
      : current.BackendState === "NoState" ? "control" : "startup";
    return current;
  }

  async ready(): Promise<boolean> {
    const runtime = await this.start();
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(8_000)]);
    return (await this.backend(runtime.socket, signal)).BackendState === "Running";
  }

  async ping(host: string): Promise<WorkspaceTailnetLink | null> {
    const runtime = this.forwarding?.runtime;
    if (!runtime || !isTailnetHost(host)) return null;
    try {
      const result = await requestJson(runtime.socket, "POST", "/entra/ping?host=" + encodeURIComponent(host),
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(3_000)]));
      return WorkspaceTailnetLinkSchema.parse(result);
    } catch {
      return null;
    }
  }

  async expose(port: number): Promise<string | undefined> {
    const runtime = await this.start();
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]);
    const current = await this.backend(runtime.socket, signal);
    if (current.BackendState !== "Running") return;
    const dns = current.Self?.DNSName?.replace(/\.$/u, "");
    const ips = current.Self?.TailscaleIPs ?? [];
    const address = current.CurrentTailnet?.MagicDNSEnabled !== false && dns && isTailnetHost(dns)
      ? dns : ips.find((ip) => isIP(ip) === 4 && isTailnetHost(ip)) ?? ips.find((ip) => isIP(ip) === 6 && isTailnetHost(ip));
    if (!address) throw new WorkspaceTailnetError("WORKSPACE_TAILNET_SERVE", 502, "The embedded Tailnet has no reachable address.");
    if (this.forwarding?.runtime !== runtime || this.forwarding.port !== port) {
      try {
        await command(runtime.socket, "/entra/listen?port=" + port, signal);
      } catch (error) {
        throw new WorkspaceTailnetError("WORKSPACE_TAILNET_SERVE", 502, "The embedded Tailnet could not share the ENTRA port.", error);
      }
      this.forwarding = { runtime, port };
    }
    return "http://" + formatAuthority(address, port);
  }

  private start(signal = this.shutdown.signal): Promise<Runtime> {
    if (this.shutdown.signal.aborted) return Promise.reject(this.shutdown.signal.reason);
    if (this.running) return this.running;
    const launchSignal = AbortSignal.any([this.shutdown.signal, signal, AbortSignal.timeout(270_000)]);
    const starting = this.launch(launchSignal, () => { if (this.running === starting) this.running = undefined; });
    this.running = starting;
    void starting.catch(() => { if (this.running === starting) this.running = undefined; });
    return starting;
  }

  private async launch(signal: AbortSignal, exited: () => void): Promise<Runtime> {
    const directory = this.directory();
    const state = join(directory, "state");
    const binary = await this.install(directory, this.arch, signal);
    await mkdir(state, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    // Linux Unix socket addresses have a short path limit. The temporary directory restricts it to this user.
    const temp = await mkdtemp("/tmp/entra-tailnet-");
    const socket = join(temp, "tailnet.sock");
    const name = hostname().toLowerCase().replace(/[^a-z0-9-]+/gu, "-").slice(0, 52).replace(/^-+|-+$/gu, "");
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", supervise, temp, binary,
      "--state=" + state, "--socket=" + socket, "--hostname=entra-" + (name || "desktop")],
    { stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.on("error", () => undefined);
    let stopped = false;
    const done = new Promise<void>((resolve) => {
      const finish = () => { stopped = true; exited(); resolve(); };
      child.once("error", finish);
      child.once("exit", finish);
    });
    const stop = async () => {
      child.stdin.end();
      await done;
      await rm(temp, { recursive: true, force: true });
    };
    try {
      const ready = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      while (!stopped) {
        ready.throwIfAborted();
        if (await status(socket, ready).catch(() => undefined)) {
          return { socket, stop };
        }
        await delay(150, undefined, { signal: ready });
      }
      throw new Error("Tailscale daemon exited");
    } catch (error) {
      await stop();
      signal.throwIfAborted();
      throw new WorkspaceTailnetError("WORKSPACE_TAILNET_START", 502, "The embedded Tailscale daemon could not start.", error);
    }
  }
}

async function installRuntime(directory: string, arch: Architecture, signal: AbortSignal): Promise<string> {
  const bundled = fileURLToPath(new URL("./entra-tailnet", import.meta.url));
  const executable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);
  if (await executable(bundled)) return bundled;
  const source = new URL("../native-tailnet/", import.meta.url);
  const hash = createHash("sha256");
  let staging: string | undefined;
  try {
    for (const file of ["main.go", "go.mod", "go.sum", "build.mjs", "go-toolchain.mjs", "internal/stream/proxy.go"]) {
      hash.update(await readFile(new URL(file, source)));
    }
    const target = join(directory, "entra-tailnet-" + arch + "-" + hash.digest("hex").slice(0, 16));
    if (await executable(target)) return target;
    staging = await mkdtemp(join(directory, ".build-"));
    const binary = join(staging, "entra-tailnet");
    await execute(process.execPath, [fileURLToPath(new URL("build.mjs", source)), binary, join(directory, "toolchain")],
      { signal, maxBuffer: 4 * 1024 * 1024 });
    await rename(binary, target);
    return target;
  } catch (error) {
    signal.throwIfAborted();
    throw new WorkspaceTailnetError("WORKSPACE_TAILNET_DOWNLOAD", 502, "ENTRA could not prepare the embedded Tailnet component.", error);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

function command(socketPath: string, path: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { Host: localApiHost },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }, (response) => {
      response.resume();
      if (response.statusCode === 204) resolve();
      else reject(new Error("The embedded Tailnet operation did not complete"));
    });
    req.once("error", reject);
    req.end();
  });
}

async function status(socketPath: string, signal: AbortSignal): Promise<z.infer<typeof localStatus>> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  return localStatus.parse(await requestJson(socketPath, "GET", "/localapi/v0/status?peers=false", requestSignal));
}

function requestJson(socketPath: string, method: "GET" | "POST", path: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { Host: localApiHost }, signal }, (res) => {
      void (async () => {
        if (res.statusCode !== 200) throw new Error("Tailnet operation unavailable");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 256 * 1024) throw new Error("Tailnet response was too large");
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      })().then(resolve, (error) => { res.destroy(); reject(error); });
    });
    req.once("error", reject);
    req.end();
  });
}

function dial(socketPath: string, host: string, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/localapi/v0/dial", method: "POST", signal, headers: {
      Host: localApiHost, Connection: "upgrade", Upgrade: "ts-dial", "Dial-Host": host, "Dial-Port": String(port),
    } });
    req.once("upgrade", (response, socket, head) => {
      if (response.statusCode !== 101 || response.headers.upgrade !== "ts-dial") {
        socket.destroy();
        reject(new Error("Tailscale did not establish a tunnel to the workspace host"));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once("response", (response) => {
      response.destroy();
      reject(new Error("The workspace host is not reachable on the signed-in Tailnet"));
    });
    req.once("error", reject);
    req.end();
  });
}
