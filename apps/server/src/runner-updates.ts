import { ManagedRunnerIdSchema, type ManagedRunnerId, type ProviderProfile, type RunnerUpdate } from "@entra/contracts";
import { ServiceError, type AgentService } from "@entra/core";
import type { LocalFileStore } from "@entra/storage";
import { z } from "zod";
import { installRunner, maxRunnerArchiveBytes, type RunnerRelease } from "./runner-install.js";

const metadataLimit = 2 * 1024 * 1024;
const releaseLifetime = 15 * 60_000;
const failureLifetime = 30_000;
const registry = "https://registry.npmjs.org";
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u);
const npmRelease = z.object({ name: z.string(), version, optionalDependencies: z.record(z.string()) });
const npmArtifact = z.object({
  name: z.string(), version,
  dist: z.object({ tarball: z.string(), integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u) }),
});
const githubRelease = z.object({
  tag_name: z.string(),
  assets: z.array(z.object({ name: z.string(), digest: z.string().nullish(), size: z.number().int().positive() })),
});

type Target = { platform: "darwin" | "linux"; arch: "arm64" | "x64" } | { platform: "win32"; arch: "x64" };
type Activity = Pick<RunnerUpdate, "phase" | "downloadedBytes" | "totalBytes" | "error">;

function localTarget(): Target | undefined {
  const { platform, arch } = process;
  if (platform === "win32" && arch === "x64") return { platform, arch };
  if ((platform === "darwin" || platform === "linux") && (arch === "arm64" || arch === "x64")) return { platform, arch };
}

async function metadata(url: string, request: typeof fetch, signal: AbortSignal): Promise<unknown> {
  const response = await request(url, {
    signal, redirect: "error", headers: { "User-Agent": "ENTRA-runtime", Accept: "application/json" },
  });
  if (!response.ok || !response.body) throw new Error("Official release metadata is unavailable");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > metadataLimit) {
      await reader.cancel();
      throw new Error("Release metadata exceeded the size limit");
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export async function latestRunnerRelease(id: ManagedRunnerId, target: Target, request: typeof fetch, signal: AbortSignal): Promise<RunnerRelease> {
  const { platform, arch } = target;
  if (id === "codex-app-server" || id === "antigravity-acp") {
    const agy = id === "antigravity-acp";
    const repo = agy ? "google-antigravity/antigravity-cli" : "openai/codex";
    const release = githubRelease.parse(await metadata(`https://api.github.com/repos/${repo}/releases/latest`, request, signal));
    const tag = release.tag_name;
    const prefix = agy ? "" : "rust-v";
    if (!tag.startsWith(prefix)) throw new Error("Unexpected release tag");
    const releaseVersion = version.parse(tag.slice(prefix.length));
    const os = { darwin: "apple-darwin", linux: "unknown-linux-musl", win32: "pc-windows-msvc" }[platform];
    const triple = `${arch === "arm64" ? "aarch64" : "x86_64"}-${os}`;
    const agyAsset = platform === "win32" ? "agy_cli_windows_x64.zip" : `agy_cli_${platform === "darwin" ? "mac" : "linux"}_${arch}.tar.gz`;
    const filename = agy ? agyAsset : `codex-package-${triple}.tar.gz`;
    const asset = release.assets.find(({ name }) => name === filename);
    if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest) || asset.size > maxRunnerArchiveBytes) {
      throw new Error("No verified runner package for this platform");
    }
    return { id, version: releaseVersion, size: asset.size, integrity: asset.digest,
      url: `https://github.com/${repo}/releases/download/${tag}/${asset.name}` };
  }
  const umbrella = id === "grok-acp" ? "@xai-official/grok" : "@opencode/cli";
  const baseline = id === "opencode-acp" && arch === "x64" ? "-baseline" : "";
  const npmPlatform = platform === "win32" && id === "opencode-acp" ? "windows" : platform;
  const npmPackage = `${umbrella}-${npmPlatform}-${arch}${baseline}`;
  const release = npmRelease.parse(await metadata(`${registry}/${encodeURIComponent(umbrella)}/latest`, request, signal));
  if (release.name !== umbrella || release.optionalDependencies[npmPackage] !== release.version) {
    throw new Error("The official package does not publish this platform");
  }
  const artifact = npmArtifact.parse(await metadata(`${registry}/${encodeURIComponent(npmPackage)}/${release.version}`, request, signal));
  const url = `${registry}/${npmPackage}/-/${npmPackage.split("/")[1]}-${release.version}.tgz`;
  if (artifact.name !== npmPackage || artifact.version !== release.version || artifact.dist.tarball !== url) {
    throw new Error("The official platform package does not match the release");
  }
  return { id, version: release.version, url, npmPackage, integrity: artifact.dist.integrity.replace("sha512-", "sha512:") };
}

function compareVersion(current: string | null | undefined, latest: string): number | undefined {
  const parsed = current?.match(/(?:^|[^\d.])(\d{1,6}\.\d{1,6}\.\d{1,6})(?![\d.])/u)?.[1];
  if (!parsed) return;
  const installed = parsed.split(".").map(Number);
  return latest.split(".").map(Number).map((part, index) => part - installed[index]!).find((part) => part !== 0) ?? 0;
}

export class RunnerUpdates {
  private readonly target = localTarget();
  private readonly shutdown = new AbortController();
  private readonly releases = new Map<ManagedRunnerId, { expires: number; value: Promise<RunnerRelease | undefined> }>();
  private readonly downloads = new Map<ManagedRunnerId, Promise<ProviderProfile>>();
  private readonly activity = new Map<ManagedRunnerId, Activity>();

  constructor(private readonly files: LocalFileStore, private readonly agents: AgentService,
    private readonly enabled: boolean, private readonly request: typeof fetch = fetch) {}

  async snapshot(): Promise<RunnerUpdate[]> {
    const enabled = this.enabled && !!this.target;
    return Promise.all(ManagedRunnerIdSchema.options.map(async (id) => {
      const supported = enabled && this.profile(id)?.status !== "disabled";
      const release = supported ? await this.latest(id) : undefined;
      const profile = this.profile(id);
      return { id, supported, latestVersion: release?.version ?? null,
        updateAvailable: !!release && (compareVersion(profile?.version, release.version) ?? 0) > 0,
        ...(this.activity.get(id) ?? { phase: "idle" as const }) };
    }));
  }

  start(id: ManagedRunnerId): Promise<ProviderProfile> {
    if (!this.enabled || !this.target) throw new ServiceError(422, "Automatic runner installation is unavailable on this host.");
    if (this.shutdown.signal.aborted || this.profile(id)?.status === "disabled") {
      throw new ServiceError(409, "The runner is unavailable for installation.");
    }
    const running = this.downloads.get(id);
    if (running) return running;
    this.activity.set(id, { phase: "checking" });
    const operation = this.apply(id).then((provider) => {
      this.activity.delete(id);
      return provider;
    }).catch((error: unknown) => {
      const failure = error instanceof ServiceError ? error : new ServiceError(502, "Runner installation failed. Retry from Runtime settings.");
      this.activity.set(id, { ...this.activity.get(id), phase: "failed", error: failure.message });
      throw failure;
    }).finally(() => this.downloads.delete(id));
    this.downloads.set(id, operation);
    return operation;
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.downloads.values());
  }

  private profile(id: ManagedRunnerId) {
    return this.agents.listProviders().find((profile) => profile.id === id);
  }

  private latest(id: ManagedRunnerId): Promise<RunnerRelease | undefined> {
    const existing = this.releases.get(id);
    if (existing && Date.now() < existing.expires) return existing.value;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]);
    const entry = { expires: Date.now() + releaseLifetime,
      value: latestRunnerRelease(id, this.target!, this.request, signal).catch(() => {
        entry.expires = Date.now() + failureLifetime;
        return undefined;
      }) };
    this.releases.set(id, entry);
    return entry.value;
  }

  private async apply(id: ManagedRunnerId) {
    const previous = this.profile(id);
    if (!previous) throw new ServiceError(404, "The runner is unavailable for installation.");
    const release = await this.latest(id);
    if (!release) throw new ServiceError(502, "The official release is unavailable. Check the daemon host’s network and retry.");
    if ((compareVersion(previous.version, release.version) ?? 0) < 0) {
      throw new ServiceError(409, "The installed runner is newer than the latest stable release.");
    }
    this.activity.set(id, { phase: "downloading" });
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(new DOMException("Runner stalled", "TimeoutError")), 5 * 60_000).unref();
    const signal = AbortSignal.any([this.shutdown.signal, idle.signal]);
    let command: string;
    try {
      command = await installRunner(this.files.ensureDirectory("homes", `.runtimes/${id}`), release, this.request, signal,
        (downloadedBytes, totalBytes) => {
          timer.refresh();
          this.activity.set(id, { phase: "downloading", downloadedBytes, totalBytes });
        });
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
    this.activity.set(id, { phase: "applying" });
    return this.agents.configureRunnerExecutable(id, command, { version: release.version, previousCommand: previous.command });
  }
}
