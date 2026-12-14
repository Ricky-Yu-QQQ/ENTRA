import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createBrotliDecompress } from "node:zlib";
import type { ManagedRunnerId } from "@entra/contracts";
import { ServiceError } from "@entra/core";

export interface RunnerRelease {
  id: ManagedRunnerId;
  version: string;
  url: string;
  integrity: string;
  size?: number;
  npmPackage?: string;
}

export const maxRunnerArchiveBytes = 384 * 1024 * 1024;
const maxRunnerFileBytes = 512 * 1024 * 1024;
const windows = process.platform === "win32";
const tar = windows ? join(process.env.SystemRoot!, "System32", "tar.exe") : "/usr/bin/tar";
const tarEnv = windows ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin", LANG: "C" };
const execute = promisify(execFile);
const githubAssets = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);

export function archiveByteLimit(max: number, receive: (chunk: Buffer) => void) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
    if (size > max) return callback(new ServiceError(502, "The download exceeded its expected size."));
      receive(chunk);
      callback(null, chunk);
    },
  });
}

async function fetchArchive(release: RunnerRelease, request: typeof fetch, signal: AbortSignal): Promise<Response> {
  let url = new URL(release.url);
  const allowed = release.npmPackage ? new Set(["registry.npmjs.org"]) : githubAssets;
  for (let redirects = 0; redirects < 5; redirects++) {
    if (url.protocol !== "https:" || url.port || !allowed.has(url.hostname) || url.username || url.password) break;
    const response = await request(url.href, { signal, redirect: "manual", headers: { "User-Agent": "ENTRA-runtime" } });
    if (response.ok && response.body) return response;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || response.status < 300 || response.status >= 400) break;
    url = new URL(location, url);
  }
  throw new ServiceError(502, "The official runner download is unavailable.");
}

export async function extractArchiveMember(archive: string, member: string, output: string, signal: AbortSignal, compressed = false) {
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const child = spawn(tar, ["-xOf", archive, member], { windowsHide: true, env: tarEnv, signal, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Invalid runner archive member")));
  });
  let bytes = 0;
  const bound = archiveByteLimit(maxRunnerFileBytes, (chunk) => { bytes += chunk.length; });
  const file = createWriteStream(output, { flags: "wx", mode: 0o700 });
  try {
    await Promise.all([exited, compressed ? pipeline(child.stdout, createBrotliDecompress(), bound, file, { signal })
      : pipeline(child.stdout, bound, file, { signal })]);
    if (!bytes) throw new Error("Empty runner archive member");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => undefined);
  }
}

async function stageRunner(release: RunnerRelease, archive: string, destination: string, signal: AbortSignal) {
  const { stdout } = await execute(tar, ["-tf", archive], { windowsHide: true, env: tarEnv, signal, maxBuffer: 256 * 1024 });
  const entries = new Map<string, string>();
  for (const entry of stdout.trim().split(/\r?\n/u)) {
    const path = entry.replace(/^\.\//u, "");
    if (entries.has(path)) throw new Error("Duplicate runner archive entry");
    entries.set(path, entry);
  }
  if (release.id === "antigravity-acp") {
    const member = windows ? entries.get("antigravity.exe") ?? entries.get("agy.exe") : entries.get("antigravity");
    if (!member || entries.size !== 1) throw new Error("Unexpected Antigravity CLI archive layout");
    await extractArchiveMember(archive, member, join(destination, "bin", executableName(release.id)), signal);
    return;
  }
  const manifestPath = release.npmPackage ? "package/package.json" : "codex-package.json";
  const manifestEntry = entries.get(manifestPath);
  if (!manifestEntry) throw new Error("Missing runner archive manifest");
  const manifest = JSON.parse((await execute(tar, ["-xOf", archive, manifestEntry], { windowsHide: true, env: tarEnv, signal, maxBuffer: 64 * 1024 })).stdout);
  if (manifest.version !== release.version || release.npmPackage && manifest.name !== release.npmPackage) {
    throw new Error("Runner archive manifest does not match the release");
  }
  if (release.npmPackage) {
    const name = executableName(release.id);
    const member = entries.get(`package/bin/${name}.br`) ?? entries.get(`package/bin/${name}`);
    if (!member) throw new Error("Missing runner executable");
    await extractArchiveMember(archive, member, join(destination, "bin", name), signal, member.endsWith(".br"));
    return;
  }
  const roots = new Set(["bin", "codex-package.json", "codex-path", "codex-resources"]);
  if (!entries.has(`bin/${executableName(release.id)}`) || [...entries.keys()].some((path) => {
    const parts = path.replace(/\/$/u, "").split("/");
    return !roots.has(parts[0]!) || parts.some((part) => !/^[\w.+-]+$/u.test(part) || part === "." || part === "..");
  })) throw new Error("Unexpected Codex package layout");
  const details = await execute(tar, ["-tvf", archive], { windowsHide: true, env: tarEnv, signal, maxBuffer: 256 * 1024 });
  const sizes = details.stdout.trim().split(/\r?\n/u).map((line) =>
    Number(/^[d-][rwxSTst-]{9}\s+(?:\d+\s+\S+\s+\S+|\S+\/\S+)\s+(\d+)\s/u.exec(line)?.[1]));
  if (sizes.length !== entries.size || sizes.some((size) => !Number.isSafeInteger(size) || size > maxRunnerFileBytes) ||
      sizes.reduce((total, size) => total + size, 0) > 1024 * 1024 * 1024) {
    throw new Error("Codex package includes an unsupported file or size");
  }
  await mkdir(destination, { mode: 0o700 });
  await execute(tar, ["--no-same-owner", "--no-same-permissions", "-xf", archive, "-C", destination], { windowsHide: true, env: tarEnv, signal });
}

function executableName(id: ManagedRunnerId): string {
  const name = { "codex-app-server": "codex", "grok-acp": "grok", "opencode-acp": "opencode", "antigravity-acp": "agy" }[id];
  return windows ? name + ".exe" : name;
}

export async function installRunner(directory: string, release: RunnerRelease, request: typeof fetch, signal: AbortSignal,
  progress: (downloaded: number, total?: number) => void): Promise<string> {
  const archiveKey = createHash("sha256").update(release.integrity).digest("hex").slice(0, 16);
  const installed = join(directory, `${release.version}-${archiveKey}`);
  const executable = join(installed, "bin", executableName(release.id));
  const marker = ".release-integrity";
  if (await readFile(join(installed, marker), "utf8").catch(() => "") === release.integrity &&
      await access(executable, constants.X_OK).then(() => true, () => false)) return executable;

  const staging = await mkdtemp(join(directory, ".install-"));
  let unpacking = false;
  try {
    const response = await fetchArchive(release, request, signal);
    const [algorithm, expected] = release.integrity.split(":", 2);
    const hash = createHash(algorithm);
    const encoding = algorithm === "sha512" ? "base64" : "hex";
    const declared = Number(response.headers.get("content-length"));
    const total = release.size ?? (declared > 0 && declared <= maxRunnerArchiveBytes ? declared : undefined);
    const archive = join(staging, "release.tgz");
    let bytes = 0;
    await pipeline(response.body!, archiveByteLimit(release.size ?? maxRunnerArchiveBytes, (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
      progress(bytes, total);
    }), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
    if (release.size && release.size !== bytes || hash.digest(encoding) !== expected) {
      throw new ServiceError(502, "The runner download failed its integrity check.");
    }
    const payload = join(staging, "payload");
    unpacking = true;
    await stageRunner(release, archive, payload, signal);
    await writeFile(join(payload, marker), release.integrity, { mode: 0o600 });
    await rename(payload, installed);
    return executable;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    const stage = unpacking ? "Runner unpacking" : "Runner download";
    const reason = signal.aborted ? (signal.reason?.name === "TimeoutError" ? "timed out" : "was cancelled")
      : unpacking ? "failed" : "was interrupted";
    throw new ServiceError(502, `${stage} ${reason}. Retry from Runtime settings.`, { cause: error });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
