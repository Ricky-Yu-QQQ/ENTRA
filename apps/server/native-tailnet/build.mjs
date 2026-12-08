import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compiler } from "./go-toolchain.mjs";
import { writeNotices } from "./notices.mjs";

const [output, cache, target = process.arch === "x64" ? "amd64" : process.arch, licenses] = process.argv.slice(2);
if (!output || !cache || !["amd64", "arm64"].includes(target)) throw new Error("Invalid ENTRA Tailnet build target");
const source = fileURLToPath(new URL("./", import.meta.url));
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
const exec = promisify(execFile);
const run = (file, args, options) => exec(file, args, { signal: stop.signal, maxBuffer: 4 * 1024 * 1024, ...options });

const go = await compiler(cache, stop.signal);
const options = {
  cwd: source,
  env: { ...process.env, GOTOOLCHAIN: "local", GOWORK: "off", CGO_ENABLED: "0", GOOS: "linux", GOARCH: target },
};
await mkdir(dirname(resolve(output)), { recursive: true });
await run(go, ["build", "-mod=readonly", "-trimpath", "-ldflags=-s -w", "-o", resolve(output), "."], options);

if (licenses) await writeNotices((args) => run(go, args, options), ".", source, licenses);
