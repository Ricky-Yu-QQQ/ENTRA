import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { request } from "node:http";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WorkspaceTailnetLoginUrlSchema, type WorkspaceJoinAttempt } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { LocalFileStore } from "@entra/storage";
import { Agent, buildConnector, type Dispatcher } from "undici";
import { z } from "zod";
import { archiveByteLimit, extractArchiveMember } from "./runner-install.js";
import { isTailnetHost } from "./workspace-wire.js";

const version = "1.106.4";
const archiveDigest = {
  x64: "b2ed0c7b6109669d690ceef57e9112a0fc24f45c5cafacdc2ae999a91d1050f1",
  arm64: "60f9338104b1fef6cb1a9bfc2343ada46af245f31ec725851df267b8fa4d987d",
} as const;
const maxArchiveBytes = 64 * 1024 * 1024;
const tools = ["tailscale", "tailscaled"] as const;
const localApiHost = "local-tailscaled.sock";
const localStatus = z.object({ BackendState: z.string(), AuthURL: z.string().optional() });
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

type PhaseUpdate = Pick<WorkspaceJoinAttempt, "phase" | "loginUrl">;
export class WorkspaceTailnetError extends ServiceError {
  constructor(readonly code: "WORKSPACE_TAILNET_DOWNLOAD" | "WORKSPACE_TAILNET_START" | "WORKSPACE_TAILNET_LOGIN",
    status: number, message: string, cause?: unknown) {
    super(status, message, { cause });
  }
}

export interface WorkspaceTailnet {
  readonly dispatcher: Dispatcher;
  authorize(signal: AbortSignal, publish: (progress: PhaseUpdate) => void, switchTailnet: boolean): Promise<void>;
  close(): Promise<void>;
}

type Runtime = { socket: string; cli: string; stop(): Promise<void> };

export function createWorkspaceTailnet(files: LocalFileStore): WorkspaceTailnet | undefined {
  const { platform, arch } = process;
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return;
  return new UserspaceTailnet(() => files.ensureDirectory("homes", ".workspace-tailnet"), arch);
}

export class UserspaceTailnet implements WorkspaceTailnet {
  readonly dispatcher: Agent;
  private readonly shutdown = new AbortController();
  private running?: Promise<Runtime>;

  constructor(private readonly directory: () => string, private readonly arch: keyof typeof archiveDigest,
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
    publish({ phase: "preparing_tailnet" });
    const runtime = await this.start(signal);
    signal.throwIfAborted();
    const initial = await status(runtime.socket, signal);
    if (initial.BackendState === "Running" && !switchTailnet) return;

    const stopLogin = new AbortController();
    const loginSignal = AbortSignal.any([signal, this.shutdown.signal, stopLogin.signal]);
    const name = hostname().toLowerCase().replace(/[^a-z0-9-]+/gu, "-").slice(0, 52).replace(/^-+|-+$/gu, "");
    const flags = ["up", `--hostname=entra-${name || "desktop"}`, "--accept-dns=false", "--accept-routes=false", "--shields-up=true"];
    if (switchTailnet) flags.push("--force-reauth");
    let completed = false;
    let declined = false;
    const command = execute(runtime.cli, [`--socket=${runtime.socket}`, ...flags], { signal: loginSignal, maxBuffer: 32 * 1024 })
      .then(() => { completed = true; }, () => { declined = true; });
    const startupDeadline = Date.now() + 30_000;
    let waitingForAccount = false;
    try {
      for (;;) {
        loginSignal.throwIfAborted();
        const current = await status(runtime.socket, loginSignal);
        if (current.BackendState === "Running" && (!switchTailnet || completed)) return;
        if (declined) throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 502, "The embedded Tailscale sign-in could not start.");
        if (current.BackendState === "NeedsMachineAuth") {
          waitingForAccount = true;
          publish({ phase: "approval" });
        } else if (current.BackendState !== "Running" && current.AuthURL) {
          const url = WorkspaceTailnetLoginUrlSchema.safeParse(current.AuthURL);
          if (!url.success) throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 502, "Tailscale returned an invalid sign-in address.");
          waitingForAccount = true;
          publish({ phase: "login", loginUrl: url.data });
        } else if (!waitingForAccount && Date.now() >= startupDeadline) {
          throw new WorkspaceTailnetError("WORKSPACE_TAILNET_LOGIN", 504, "The embedded Tailscale node did not become ready.");
        } else publish({ phase: "preparing_tailnet" });
        await delay(750, undefined, { signal: loginSignal });
      }
    } finally {
      stopLogin.abort();
      await command;
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    const runtime = await this.running?.catch(() => undefined);
    await Promise.all([runtime?.stop(), this.dispatcher.destroy()]);
  }

  private start(signal = this.shutdown.signal): Promise<Runtime> {
    if (this.shutdown.signal.aborted) return Promise.reject(this.shutdown.signal.reason);
    if (this.running) return this.running;
    const launchSignal = AbortSignal.any([this.shutdown.signal, signal, AbortSignal.timeout(120_000)]);
    const starting = this.launch(launchSignal, () => { if (this.running === starting) this.running = undefined; });
    this.running = starting;
    void starting.catch(() => { if (this.running === starting) this.running = undefined; });
    return starting;
  }

  private async launch(signal: AbortSignal, exited: () => void): Promise<Runtime> {
    const directory = this.directory();
    const state = join(directory, "state");
    const runtime = await this.install(directory, this.arch, signal);
    await mkdir(state, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    // Linux Unix socket addresses have a short path limit. The temporary directory restricts it to this user.
    const temp = await mkdtemp("/tmp/entra-tailnet-");
    const socket = join(temp, "tailnet.sock");
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", supervise, temp, join(runtime, "tailscaled"),
      "--tun=userspace-networking", `--statedir=${state}`, `--socket=${socket}`, "--port=0", "--no-logs-no-support"],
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
          return { socket, cli: join(runtime, "tailscale"), stop };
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

async function installRuntime(directory: string, arch: keyof typeof archiveDigest, signal: AbortSignal): Promise<string> {
  const target = join(directory, `runtime-${version}-${arch}`);
  const targets = tools.map((name) => join(target, name));
  if ((await Promise.all(targets.map((path) => access(path, constants.X_OK).then(() => true, () => false)))).every(Boolean)) return target;

  const platform = arch === "x64" ? "amd64" : arch;
  const artifact = `tailscale_${version}_${platform}`;
  const staging = await mkdtemp(join(directory, ".download-"));
  try {
    const response = await fetch(`https://dl.tailscale.com/stable/${artifact}.tgz`, { redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Tailscale download unavailable");
    }
    const archive = join(staging, "tailscale.tgz");
    const digest = createHash("sha256");
    await pipeline(response.body, archiveByteLimit(maxArchiveBytes, (chunk) => digest.update(chunk)),
      createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
    if (digest.digest("hex") !== archiveDigest[arch]) throw new Error("Tailscale archive failed integrity verification");
    await Promise.all(tools.map((name) => extractArchiveMember(archive, `${artifact}/${name}`, join(staging, name), signal)));
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const name of tools) await rename(join(staging, name), join(target, name));
    return target;
  } catch (error) {
    signal.throwIfAborted();
    throw new WorkspaceTailnetError("WORKSPACE_TAILNET_DOWNLOAD", 502, "ENTRA could not prepare the official Tailscale component.", error);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function status(socketPath: string, signal: AbortSignal): Promise<z.infer<typeof localStatus>> {
  return new Promise((resolve, reject) => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const req = request({ socketPath, path: "/localapi/v0/status?peers=false", headers: { Host: localApiHost }, signal: requestSignal }, (res) => {
      void (async () => {
        if (res.statusCode !== 200) throw new Error("Tailscale status unavailable");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 256 * 1024) throw new Error("Tailscale status was too large");
          chunks.push(chunk);
        }
        return localStatus.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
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
