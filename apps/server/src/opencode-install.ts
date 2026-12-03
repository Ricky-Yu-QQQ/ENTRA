import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ServiceError } from "@entra/core";
import { z } from "zod";

const releaseUrl = "https://api.github.com/repos/anomalyco/opencode/releases/latest";
const maxArchiveBytes = 192 * 1024 * 1024;
const maxExecutableBytes = 256 * 1024 * 1024;
const releaseSchema = z.object({
  tag_name: z.string().regex(/^v1\.\d+\.\d+$/u),
  assets: z.array(z.object({
    name: z.string(), digest: z.string().nullable().optional(), size: z.number().int().positive(),
  })),
});

function byteLimit(max: number, read?: (chunk: Buffer) => void) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > max) return callback(new Error("OpenCode download exceeded the expected size"));
      read?.(chunk);
      callback(null, chunk);
    },
  });
}

async function extractExecutable(archive: string, destination: string, zip: boolean, signal: AbortSignal) {
  const child = spawn(zip ? "/usr/bin/unzip" : "/usr/bin/tar",
    zip ? ["-p", archive, "opencode"] : ["-xOf", archive, "opencode"], {
      env: { PATH: "/usr/bin:/bin", LANG: "C" }, signal, stdio: ["ignore", "pipe", "ignore"],
    });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("OpenCode archive could not be extracted"));
    });
  });
  try {
    await Promise.all([exited, pipeline(child.stdout, byteLimit(maxExecutableBytes),
      createWriteStream(destination, { flags: "wx", mode: 0o700 }), { signal })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => undefined);
  }
}

export async function installOpenCode(directory: string, fetchRelease = fetch): Promise<string> {
  const { platform, arch } = process;
  if ((platform !== "darwin" && platform !== "linux") || (arch !== "x64" && arch !== "arm64")) {
    throw new ServiceError(422, "Automatic OpenCode installation is unavailable on this platform");
  }
  const zip = platform === "darwin";
  const assetName = `opencode-${platform}-${arch}${arch === "x64" ? "-baseline" : ""}.${zip ? "zip" : "tar.gz"}`;
  const staging = await mkdtemp(join(directory, ".install-"));
  const signal = AbortSignal.timeout(45_000);
  try {
    const manifest = await fetchRelease(releaseUrl, { signal, headers: { Accept: "application/vnd.github+json" } });
    if (!manifest.ok) throw new Error("OpenCode release metadata is unavailable");
    const release = releaseSchema.parse(await manifest.json());
    const asset = release.assets.find((entry) => entry.name === assetName);
    if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest) || asset.size > maxArchiveBytes) {
      throw new Error("The OpenCode release has no verifiable asset for this platform");
    }
    const url = `https://github.com/anomalyco/opencode/releases/download/${release.tag_name}/${assetName}`;
    const response = await fetchRelease(url, { signal });
    if (!response.ok || !response.body) throw new Error("OpenCode download failed");
    const archive = join(staging, assetName);
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(response.body, byteLimit(asset.size, (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    }), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest) {
      throw new Error("OpenCode download failed its integrity check");
    }
    const executable = join(staging, "opencode");
    await extractExecutable(archive, executable, zip, signal);
    const installed = join(directory, `opencode-${release.tag_name}`);
    await rename(executable, installed);
    return installed;
  } catch {
    throw new ServiceError(502, "OpenCode could not be downloaded and verified. You can choose an installed executable.");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
