import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, readFileSync, readdirSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AndroidUpdateSchema, type AndroidUpdate } from "@entra/contracts";
import { androidUpdatesDir, readAndroidUpdates, sha256File } from "../../server/src/android-updates.js";
import { writeApkDelta } from "./apk-delta.js";

const androidDir = resolve(import.meta.dirname, "..");
const previewId = "dev.entra.entra_client.nativepreview";

async function main() {
  const { values } = parseArgs({ options: {
    apk: { type: "string" }, "data-dir": { type: "string" }, port: { type: "string" }, "version-name": { type: "string" },
  } });
  if (values.apk && values["version-name"]) throw new Error("An existing APK includes its own version name");
  const port = Number(values.port ?? process.env.PORT ?? 3192);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid daemon port");
  const dataDir = resolve(values["data-dir"] ?? process.env.ENTRA_DATA_DIR ?? ".entra-data");
  const token = (process.env.ENTRA_LOCAL_TOKEN ?? readFileSync(join(dataDir, "local-token"), "utf8")).trim();
  const headers = { Authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${port}/api/android-updates`;
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), "Library", "Android", "sdk");
  const apk = values.apk ? resolve(values.apk) : join(androidDir, "app/build/outputs/apk/debug/app-debug.apk");
  let buildCode: number | undefined;
  if (!values.apk) {
    const current = (await request(`${base}/${previewId}/latest`, { headers })).update;
    const supported = current === null ? null : AndroidUpdateSchema.parse(current);
    const gradleProperties = readFileSync(join(androidDir, "gradle.properties"), "utf8");
    const defaults = Object.fromEntries(gradleProperties.split(/\r?\n/u).filter((line) => line.includes("=")).map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    }));
    buildCode = AndroidUpdateSchema.shape.versionCode.parse(Math.max(
      Number(defaults.entraAndroidVersionCode), (supported?.versionCode ?? 0) + 1,
    ));
    const suggestedName = supported && supported.versionCode >= Number(defaults.entraAndroidVersionCode)
      ? advanceDisplayVersion(supported.versionName, buildCode) : defaults.entraAndroidVersionName;
    const versionName = AndroidUpdateSchema.shape.versionName.parse(values["version-name"] ?? suggestedName);
    execFileSync(join(androidDir, "gradlew"), [":app:assembleDebug", "--console=plain",
      `-PentraAndroidVersionCode=${buildCode}`, `-PentraAndroidVersionName=${versionName}`], {
      cwd: androidDir, stdio: "inherit", env: { ...process.env, ANDROID_HOME: sdk },
    });
  }

  const tools = buildTools(sdk);
  const update = await inspectApk(apk, tools);
  if (buildCode !== undefined && (update.applicationId !== previewId || update.versionCode !== buildCode)) {
    throw new Error("The built APK does not match the requested version");
  }
  const directory = androidUpdatesDir(dataDir, update.applicationId);
  const previous = readAndroidUpdates(directory, 3);
  const current = previous[0];
  if (current && current.certificateSha256 !== update.certificateSha256) throw new Error("Android signing certificate changed");
  if (current && current.versionCode > update.versionCode) throw new Error("Android version code must increase");
  const stagingId = randomUUID();
  const staging = join(directory, `.staging-${stagingId}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  try {
    const target = join(staging, "update.apk");
    await copyFile(apk, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o600);
    if (await sha256File(target) !== update.sha256) throw new Error("APK changed while being staged");
    update.patches = await createPatches(directory, staging, previous, update);
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(update)}\n`, { mode: 0o600, flush: true });
    const result = await request(`${base}/${update.applicationId}`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ stagingId }),
    });
    const published = AndroidUpdateSchema.parse(result.update);
    if (published.sha256 !== update.sha256) throw new Error("The daemon reported a different APK checksum");
    console.log(`Published ENTRA Android ${published.versionName} (${published.versionCode}), APK ${published.size} bytes`);
    for (const patch of published.patches) console.log(`Patch from ${patch.baseVersionCode}: ${patch.size} bytes`);
    console.log(join(directory, String(published.versionCode), "update.apk"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function advanceDisplayVersion(name: string, code: number): string {
  const semver = /^(\d{1,9}\.\d{1,9}\.)((?:0|[1-9]\d{0,8}))$/u.exec(name);
  if (semver) return `${semver[1]}${Number(semver[2]) + 1}`;
  return `${name.split("+", 1)[0].slice(0, 50)}+${code}`;
}

async function inspectApk(apk: string, tools: string): Promise<AndroidUpdate> {
  const badging = execFileSync(join(tools, "aapt"), ["dump", "badging", apk], { encoding: "utf8" });
  const pkg = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/mu.exec(badging);
  const minSdk = /^sdkVersion:'(\d+)'/mu.exec(badging);
  const signatures = execFileSync(join(tools, "apksigner"), ["verify", "--print-certs", apk], { encoding: "utf8" });
  const fingerprints = signatures.matchAll(/^(?:Signer #\d+|V\d+ Signer(?: #\d+)?:) certificate SHA-256 digest: ([0-9a-f]{64})\r?$/gmu);
  const certificates = [...new Set(Array.from(fingerprints, (match) => match[1]))];
  if (!pkg || !minSdk || certificates.length !== 1) throw new Error("Expected a signed ENTRA APK with a single certificate");
  const { size } = await stat(apk);
  return AndroidUpdateSchema.parse({
    applicationId: pkg[1], versionCode: Number(pkg[2]), versionName: pkg[3], minSdk: Number(minSdk[1]),
    size, sha256: await sha256File(apk), certificateSha256: certificates[0],
  });
}

async function createPatches(directory: string, staging: string, previous: AndroidUpdate[], update: AndroidUpdate) {
  const bases = previous.filter((entry) => entry.versionCode < update.versionCode);
  if (!bases.length) return [];
  const target = await readFile(join(staging, "update.apk"));
  const patches: AndroidUpdate["patches"] = [];
  for (const base of bases) {
    const apk = join(directory, String(base.versionCode), "update.apk");
    const old = await readFile(apk);
    if (createHash("sha256").update(old).digest("hex") !== base.sha256) throw new Error(`Stored APK ${base.versionCode} failed its checksum`);
    const path = join(staging, `from-${base.versionCode}.patch`);
    await writeApkDelta(old, target, path);
    const { size } = await stat(path);
    if (size < update.size) patches.push({ baseVersionCode: base.versionCode, baseSha256: base.sha256,
      size, sha256: await sha256File(path) });
    else await rm(path);
  }
  return patches;
}

function buildTools(sdk: string): string {
  const directory = join(sdk, "build-tools");
  const version = readdirSync(directory).filter((name) => /^\d+(?:\.\d+){2}$/u.test(name))
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))
    .find((name) => ["aapt", "apksigner"].every((tool) => existsSync(join(directory, name, tool))));
  if (!version) throw new Error("Android SDK build-tools with aapt and apksigner are required");
  return join(directory, version);
}

async function request(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120_000) });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new Error(payload?.message ?? `Android update request failed (${response.status})`);
  return payload;
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Android update publication failed");
  process.exitCode = 1;
});
