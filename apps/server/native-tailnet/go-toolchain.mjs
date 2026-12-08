import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const version = "1.27.4";
const digests = {
  "linux-amd64": "7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840",
  "linux-arm64": "3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92",
  "darwin-amd64": "2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43",
  "darwin-arm64": "91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4",
};
const exec = promisify(execFile);
const executable = (path) => access(path, constants.X_OK).then(() => true, () => false);

export async function compiler(cache, signal) {
  if (process.env.ENTRA_TAILNET_GO) return process.env.ENTRA_TAILNET_GO;
  const run = (file, args) => exec(file, args, { signal, maxBuffer: 2 * 1024 * 1024 });
  const local = await run("go", ["version"]).catch(() => undefined);
  const found = /\bgo(\d+)\.(\d+)\.(\d+)\b/u.exec(local?.stdout ?? "");
  if (found && Number(found[1]) * 1_000_000 + Number(found[2]) * 1_000 + Number(found[3]) >= 1_027_004) return "go";
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const platform = process.platform + "-" + arch;
  const digest = digests[platform];
  if (!digest) throw new Error("Unsupported Tailnet compiler platform");
  const directory = join(cache, "go" + version + "-" + platform);
  const command = join(directory, "bin", "go");
  if (await executable(command)) return command;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(cache, ".go-"));
  try {
    const filename = "go" + version + "." + platform + ".tar.gz";
    const archive = join(staging, filename);
    const response = await fetch("https://dl.google.com/go/" + filename, { redirect: "error", signal: signal });
    if (!response.ok || !response.body) throw new Error("Official Go compiler download failed");
    let bytes = 0;
    const hash = createHash("sha256");
    const verify = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > 90 * 1024 * 1024) return done(new Error("Go compiler download is larger than expected"));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(response.body, verify, createWriteStream(archive, { mode: 0o600, flags: "wx" }), { signal: signal });
    if (hash.digest("hex") !== digest) throw new Error("Official Go compiler checksum did not match");
    await run("tar", ["-xzf", archive, "-C", staging]);
    try {
      await rename(join(staging, "go"), directory);
    } catch (error) {
      if (!await executable(command)) throw error;
    }
    return command;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
