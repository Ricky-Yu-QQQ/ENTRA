import { execFile, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { canonicalPath, isWithin, protectedHostPaths } from "./paths.js";

const exec = promisify(execFile);
const defaultTimeoutMs = 30_000;
const maxTimeoutMs = 2_147_483_647;

export interface DockerSandboxOptions {
  dockerCommand?: string;
}

export interface DockerRunOptions {
  image: string;
  command: string;
  args?: readonly string[];
  workspacePath: string;
  /** Explicit values to forward. Missing values are skipped and never read from the host. */
  env?: Readonly<Record<string, string | undefined>>;
  allowNetwork?: boolean;
  network?: string;
  pidsLimit?: number;
  memoryMb?: number;
  cpus?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function mountDirectory(path: string, destination: string): string {
  if (!path.trim() || !isAbsolute(path)) throw new Error("Docker mount path must be an absolute directory");
  const absolute = realpathSync(path);
  const hostHome = canonicalPath(homedir());
  const protectedPaths = [
    ...protectedHostPaths(hostHome), join(hostHome, ".docker"), "/etc", "/dev", "/proc", "/run", "/sys", "/var/run",
  ].map(canonicalPath);
  if (dirname(absolute) === absolute || isWithin(hostHome, absolute) ||
      protectedPaths.some((entry) => isWithin(absolute, entry) || isWithin(entry, absolute)) ||
      !statSync(absolute).isDirectory()) {
    throw new Error("Docker mount path must be a non-root workspace or isolated home directory");
  }
  if (/[,\x00-\x1f\x7f"]/u.test(absolute)) throw new Error("Docker mount path contains unsupported characters");
  return `type=bind,src=${absolute},dst=${destination}`;
}

function buildArgs(options: DockerRunOptions, isolatedHomeDir?: string): string[] {
  const { image, command, args = [], workspacePath, env = {}, network, allowNetwork = false,
    pidsLimit = 128, memoryMb = 512, cpus = 1 } = options;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/u.test(image)) throw new Error("Invalid Docker image reference");
  if (!command.trim() || [command, ...args].some((argument) => argument.includes("\0"))) {
    throw new Error("Invalid Docker command or argument");
  }
  if (!Number.isSafeInteger(pidsLimit) || pidsLimit <= 0 || !Number.isSafeInteger(memoryMb) || memoryMb < 6 ||
      !Number.isFinite(cpus) || cpus <= 0) {
    throw new Error("Docker resource limits must be positive and memory must be at least 6 MiB");
  }
  if (network !== undefined && (!allowNetwork || network === "host" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(network))) {
    throw new Error("Custom Docker networking requires an explicitly enabled isolated network");
  }

  const uid = process.getuid?.() || 65534;
  const gid = process.getgid?.() || 65534;
  const argv = [
    "run", "--rm", "--init", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m",
    `--network=${allowNetwork ? network ?? "bridge" : "none"}`, "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true", "--user", `${uid}:${gid}`,
    "--pids-limit", String(pidsLimit), "--memory", `${memoryMb}m`, "--cpus", String(cpus),
    "--mount", mountDirectory(workspacePath, dockerWorkspace), "-w", dockerWorkspace,
  ];
  if (isolatedHomeDir) argv.push("-i", "--mount", mountDirectory(isolatedHomeDir, dockerIsolatedHome));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || value.includes("\0")) {
      throw new Error(`Invalid Docker environment variable: ${key}`);
    }
    argv.push("-e", `${key}=${value}`);
  }
  return [...argv, "--", image, command, ...args];
}

export const dockerIsolatedHome = "/entra-home";
export const dockerWorkspace = "/workspace";
const containerIdPattern = /^[a-f0-9]{12,64}$/u;
const sandboxLabel = "entra.sandbox=1";
const ownerLabel = "entra.sandbox.pid";

function ownerIsRunning(owner: string | undefined): boolean {
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class DockerSandboxExecutor {
  private readonly command: string;

  constructor(options: DockerSandboxOptions = {}) {
    this.command = options.dockerCommand ?? "docker";
  }

  async isAvailable(signal?:AbortSignal): Promise<boolean> {
    try {
      await exec(this.command, ["info"], { signal,env: this.cliEnv(), timeout: 3_000, killSignal: "SIGKILL" });
      return true;
    } catch {
      return false;
    }
  }

  buildRunArgs(options: DockerRunOptions): string[] {
    return buildArgs(options);
  }

  async runCommand(options: DockerRunOptions): Promise<{ stdout: string; stderr: string }> {
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs) {
      throw new Error("Invalid Docker command timeout");
    }
    options.signal?.throwIfAborted();
    const container = this.container(buildArgs(options));
    try {
      return await exec(this.command, container.args, {
        env: this.cliEnv(), signal: options.signal, timeout: timeoutMs, killSignal: "SIGKILL",
      });
    } catch (error) {
      const failure = error as ExecFileException;
      if (options.signal?.aborted || failure.killed || failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        await container.cleanup();
      }
      if (options.signal?.aborted) options.signal.throwIfAborted();
      if (failure.killed) throw new Error(`Docker command timed out after ${timeoutMs} ms`);
      // execFile's error message includes argv, which may contain explicit environment values.
      throw Object.assign(new Error(`Docker command failed (${failure.code ?? failure.signal ?? "unknown status"})`), {
        code: failure.code,
      });
    } finally {
      await container.forget();
    }
  }

  /** Prepare an attached container for a long-lived stdio provider. */
  prepareStdio(options: Omit<DockerRunOptions, "signal" | "timeoutMs">, isolatedHomeDir: string) {
    const container = this.container(buildArgs(options, isolatedHomeDir));
    return {
      command: this.command, args: container.args, env: this.cliEnv(), cleanup: container.cleanup,
    };
  }

  async reconcileContainers(signal?:AbortSignal): Promise<void> {
    if (!await this.isAvailable(signal)) return;
    signal?.throwIfAborted();
    const output = await this.docker(["ps", "-a", "--no-trunc", "--filter", `label=${sandboxLabel}`,
      "--format", `{{.ID}} {{.Label "${ownerLabel}"}}`], signal);
    const stale = output.trim().split("\n").map((line) => line.trim().split(/\s+/u))
      .filter(([id, owner]) => containerIdPattern.test(id) && !ownerIsRunning(owner));
    const results = await Promise.allSettled(stale.map(([id]) => this.remove(id, true,signal)));
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Could not reconcile Docker sandbox containers");
  }

  private container(args: string[]) {
    const name = `entra-sbx-${randomUUID()}`;
    const directory = mkdtempSync(join(tmpdir(), "entra-docker-"));
    const cidfile = join(directory, "cid");
    const forget = () => rm(directory, { recursive: true, force: true });
    args.splice(1, 0, "--name", name, "--label", sandboxLabel, "--label", `${ownerLabel}=${process.pid}`, "--cidfile", cidfile);
    return {
      args, forget,
      cleanup: async () => {
        try {
          const id = (await readFile(cidfile, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return "";
          })).trim();
          await this.remove(containerIdPattern.test(id) ? id : name, containerIdPattern.test(id));
        } finally {
          await forget();
        }
      },
    };
  }

  private async remove(target: string, knownId: boolean,signal?:AbortSignal): Promise<void> {
    const filter = knownId ? `id=${target}` : `name=^/${target}$`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        signal?.throwIfAborted();
        const removed = await this.docker(["rm", "-f", target],signal).then(() => true, () => false);
        const remaining = await this.docker(["ps", "-aq", "--filter", `label=${sandboxLabel}`, "--filter", filter],signal);
        // A killed docker run may have submitted a create request before writing its cidfile.
        if (!remaining.trim() && (removed || knownId || attempt === 2)) return;
      } catch {
        // A failed listing cannot establish that the container is gone.
      }
      signal?.throwIfAborted();
      if (attempt < 2) await delay(100 * (attempt + 1),undefined,{signal});
    }
    throw new Error(`Could not verify removal of Docker sandbox container ${target}`);
  }

  private async docker(args: string[],signal?:AbortSignal): Promise<string> {
    return (await exec(this.command, args, { signal,
      env: this.cliEnv(), timeout: 3_000, killSignal: "SIGKILL",
    })).stdout;
  }

  private cliEnv(): NodeJS.ProcessEnv {
    const { PATH, HOME, USERPROFILE, SystemRoot } = process.env;
    return { PATH, HOME, USERPROFILE, SystemRoot };
  }
}
