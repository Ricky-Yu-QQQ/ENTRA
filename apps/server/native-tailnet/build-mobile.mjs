import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { compiler } from "./go-toolchain.mjs";
import { writeNotices } from "./notices.mjs";

const [output, cache] = process.argv.slice(2).map((value) => resolve(value));
if (!output || !cache) throw new Error("Missing Android Tailnet build output");
const version = "v0.0.0-20261117202452-47699113848a";
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
const go = await compiler(cache, stop.signal);
const toolDir = join(cache, "gomobile-" + version);
await mkdir(toolDir, { recursive: true });
const source = import.meta.dirname;
const env = {
  ...process.env, GOWORK: "off", GOTOOLCHAIN: "local", GOBIN: toolDir,
  PATH: [go === "go" ? undefined : dirname(go), toolDir, process.env.PATH].filter(Boolean).join(delimiter),
};
const execute = promisify(execFile);
const run = (file, args, environment = env) =>
  execute(file, args, { cwd: source, env: environment, maxBuffer: 4 * 1024 * 1024, signal: stop.signal });
const executable = (file) => access(file, constants.X_OK).then(() => true, () => false);
if (!await executable(join(toolDir, "gomobile")) || !await executable(join(toolDir, "gobind"))) {
  await run(go, ["install", "golang.org/x/mobile/cmd/gomobile@" + version]);
  await run(go, ["install", "golang.org/x/mobile/cmd/gobind@" + version]);
}
await mkdir(dirname(output), { recursive: true });
const staging = await mkdtemp(join(dirname(output), ".tailnet-"));
try {
  const archive = join(staging, "entra-tailnet.aar");
  await run(join(toolDir, "gomobile"), [
    "bind", "-target=android/arm64", "-androidapi=24", "-javapkg=run.entropyzero.tailnet",
    "-ldflags=-extldflags=-Wl,-z,max-page-size=16384,-z,common-page-size=16384",
    "-o", archive, "./mobile",
  ]);
  const android = { ...env, GOOS: "android", GOARCH: "arm64", CGO_ENABLED: "0" };
  await writeNotices((args) => run(go, args, android), "./mobile", source, join(staging, "assets/entra-tailnet-licenses"));
  const jar = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "jar") : "jar";
  await run(jar, ["uf", archive, "-C", staging, "assets"]);
  await rename(archive, output);
} finally {
  await rm(staging, { recursive: true, force: true });
}
