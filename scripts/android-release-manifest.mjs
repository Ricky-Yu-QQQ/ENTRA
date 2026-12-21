import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const RELEASE_APPLICATION_ID = "dev.entra.entra_client";
export const MAX_ANDROID_VERSION_CODE = 2_100_000_000;
export const MAX_ANDROID_APK_SIZE = 150 * 1024 * 1024;
export const ANDROID_MANIFEST_NAME = "android-latest.json";

export const ANDROID_INPUT_PATTERNS = [
  "apps/android/",
  "apps/server/native-tailnet/",
  "packages/contracts/workbench.json",
  "apps/desktop/tools/bot-motion/",
  "apps/desktop/tools/bot-avatar-studio/src/shapes.js",
  "apps/desktop/tools/bot-avatar-studio/src/springs.js",
  "apps/desktop/src/launch/",
  "apps/desktop/src/wordmark.ts",
  "apps/desktop/src/assets/entra-wordmark-dark.jpeg",
  "apps/desktop/src/assets/entra-wordmark-light.jpeg",
  "apps/desktop/src/assets/workspace-icon.jpeg",
  "apps/desktop/src-tauri/icons/icon.png",
  "apps/desktop/public/THIRD-PARTY-ICONS.txt",
  "apps/desktop/public/THIRD-PARTY-AVATARS.txt",
  "apps/client/assets/fonts/",
];

const sha256Pattern = /^[0-9a-f]{64}$/u;
const tagPattern = /^v(\d+)\.(\d+)\.(\d+)$/u;
const repoPattern = /^[\w.-]+\/[\w.-]+$/u;
const assetNamePattern = /^[A-Za-z0-9._%-]+\.apk$/u;

export function hasAndroidChanges(changedPaths) {
  return changedPaths.some((raw) => {
    const file = raw.replaceAll("\\", "/").replace(/^\.\//u, "");
    return ANDROID_INPUT_PATTERNS.some((pattern) =>
      pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern);
  });
}

export function computeAndroidVersionCode(tag, previousCode = 0) {
  const match = tagPattern.exec(tag ?? "");
  if (!match) throw new Error(`Expected a stable version tag vX.Y.Z, got ${tag}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const computed = major * 10000 + minor * 100 + patch;
  const code = Math.max(computed, (Number.isInteger(previousCode) && previousCode > 0 ? previousCode : 0) + 1);
  if (!Number.isSafeInteger(code) || code <= 0 || code > MAX_ANDROID_VERSION_CODE) {
    throw new Error(`Computed Android versionCode ${code} is out of range`);
  }
  return code;
}

export function parseAaptAndCerts(badgingOutput, apksignerOutput) {
  const pkg = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/mu.exec(badgingOutput);
  const minSdk = /^sdkVersion:'(\d+)'/mu.exec(badgingOutput);
  const fingerprints = apksignerOutput.matchAll(/^(?:Signer #\d+|V\d+ Signer(?: #\d+)?:) certificate SHA-256 digest: ([0-9a-f]{64})\r?$/gmu);
  const certificates = [...new Set(Array.from(fingerprints, (match) => match[1]))];
  if (!pkg || !minSdk || certificates.length !== 1) {
    throw new Error("Expected a signed ENTRA APK with a single certificate");
  }
  return {
    applicationId: pkg[1],
    versionCode: Number(pkg[2]),
    versionName: pkg[3],
    minSdk: Number(minSdk[1]),
    certificateSha256: certificates[0],
  };
}

export function validateAndroidManifest(manifest, repository) {
  if (!repoPattern.test(repository ?? "")) throw new Error(`Invalid repository: ${repository}`);
  if (!manifest || typeof manifest !== "object") throw new Error("Android update manifest must be a JSON object");
  const { applicationId, versionCode, versionName, minSdk, size, sha256, certificateSha256, url } = manifest;
  if (applicationId !== RELEASE_APPLICATION_ID) {
    throw new Error(`Expected applicationId ${RELEASE_APPLICATION_ID}, got ${applicationId}`);
  }
  if (!Number.isInteger(versionCode) || versionCode <= 0 || versionCode > MAX_ANDROID_VERSION_CODE) {
    throw new Error(`Invalid versionCode: ${versionCode}`);
  }
  if (typeof versionName !== "string" || !versionName.trim() || versionName.length > 64 || /[\x00-\x1f\x7f]/u.test(versionName)) {
    throw new Error(`Invalid versionName: ${versionName}`);
  }
  if (!Number.isInteger(minSdk) || minSdk <= 0) {
    throw new Error(`Invalid minSdk: ${minSdk}`);
  }
  if (!Number.isInteger(size) || size <= 0 || size > MAX_ANDROID_APK_SIZE) {
    throw new Error(`Invalid APK size: ${size}`);
  }
  if (typeof sha256 !== "string" || !sha256Pattern.test(sha256)) {
    throw new Error(`Invalid APK sha256: ${sha256}`);
  }
  if (typeof certificateSha256 !== "string" || !sha256Pattern.test(certificateSha256)) {
    throw new Error(`Invalid certificateSha256: ${certificateSha256}`);
  }
  const escapedRepo = repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const urlPattern = new RegExp(`^https://github\\.com/${escapedRepo}/releases/download/v\\d+\\.\\d+\\.\\d+/[A-Za-z0-9._%-]+\\.apk$`, "u");
  if (typeof url !== "string" || !urlPattern.test(url)) {
    throw new Error(`Invalid Android release APK URL: ${url}`);
  }
  return manifest;
}

function findAndroidBuildTools() {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("ANDROID_HOME or ANDROID_SDK_ROOT must be set");
  const directory = join(sdk, "build-tools");
  const version = readdirSync(directory)
    .filter((name) => /^\d+(?:\.\d+){2}$/u.test(name))
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))
    .find((name) => ["aapt", "apksigner"].every((tool) => existsSync(join(directory, name, tool))));
  if (!version) throw new Error("Android SDK build-tools with aapt and apksigner are required");
  return join(directory, version);
}

async function sha256File(path) {
  const content = await readFile(path);
  return createHash("sha256").update(content).digest("hex");
}

function readPreviousManifest(path, repository) {
  if (!path || !existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return validateAndroidManifest(parsed, repository);
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === "version-code") {
    const [tag, prevPath] = args;
    const prevCode = prevPath && existsSync(prevPath) ? Number(JSON.parse(readFileSync(prevPath, "utf8")).versionCode ?? 0) : 0;
    console.log(computeAndroidVersionCode(tag, prevCode));
    return;
  }
  if (command === "should-build") {
    const [prevTag, headRef = "HEAD"] = args;
    if (!prevTag) {
      console.log("true");
      return;
    }
    const output = execFileSync("git", ["diff", "--name-only", `${prevTag}..${headRef}`], { encoding: "utf8" });
    const changed = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    console.log(hasAndroidChanges(changed) ? "true" : "false");
    return;
  }
  if (command === "validate-manifest") {
    const [repository, manifestPath] = args;
    if (!repository || !manifestPath) throw new Error("Usage: validate-manifest REPO MANIFEST_PATH");
    const parsed = JSON.parse(await readFile(manifestPath, "utf8"));
    validateAndroidManifest(parsed, repository);
    console.log(`Validated ${manifestPath} (v${parsed.versionName}, code ${parsed.versionCode})`);
    return;
  }
  if (command === "build-manifest") {
    const [repository, tag, apkPath, assetName, outDir, prevPath] = args;
    if (!repoPattern.test(repository ?? "") || !tagPattern.test(tag ?? "") ||
        !apkPath || !assetNamePattern.test(assetName ?? "") || !outDir) {
      throw new Error("Usage: build-manifest REPO TAG APK_PATH ASSET_NAME OUT_DIR [PREV_MANIFEST_JSON]");
    }
    const tools = findAndroidBuildTools();
    const badging = execFileSync(join(tools, "aapt"), ["dump", "badging", apkPath], { encoding: "utf8" });
    const signatures = execFileSync(join(tools, "apksigner"), ["verify", "--print-certs", apkPath], { encoding: "utf8" });
    const meta = parseAaptAndCerts(badging, signatures);
    if (meta.applicationId !== RELEASE_APPLICATION_ID) {
      throw new Error(`Expected release APK ${RELEASE_APPLICATION_ID}, got ${meta.applicationId}`);
    }
    if (meta.versionName !== tag.slice(1)) {
      throw new Error(`APK versionName ${meta.versionName} does not match tag ${tag}`);
    }
    const prev = readPreviousManifest(prevPath, repository);
    if (prev) {
      if (meta.certificateSha256 !== prev.certificateSha256) {
        throw new Error("Android signing certificate changed compared to previous release");
      }
      if (meta.versionCode <= prev.versionCode) {
        throw new Error(`Android versionCode ${meta.versionCode} must exceed previous ${prev.versionCode}`);
      }
    }
    const { size } = await stat(apkPath);
    const sha256 = await sha256File(apkPath);
    const manifest = validateAndroidManifest({
      applicationId: meta.applicationId,
      versionCode: meta.versionCode,
      versionName: meta.versionName,
      minSdk: meta.minSdk,
      size,
      sha256,
      certificateSha256: meta.certificateSha256,
      url: `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(assetName)}`,
    }, repository);
    await mkdir(outDir, { recursive: true });
    const targetApk = join(outDir, assetName);
    await copyFile(apkPath, targetApk, constants.COPYFILE_EXCL);
    await writeFile(join(outDir, `${assetName}.sha256`), `${sha256}  ${assetName}\n`);
    await writeFile(join(outDir, ANDROID_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`Built ${ANDROID_MANIFEST_NAME} for ${tag} (code ${manifest.versionCode}, ${size} bytes)`);
    return;
  }
  if (command === "verify") {
    const [repository, tag, manifestPath] = args;
    if (!repoPattern.test(repository ?? "") || !tagPattern.test(tag ?? "")) {
      throw new Error("Usage: verify REPO TAG [MANIFEST_PATH]");
    }
    const manifestUrl = `https://github.com/${repository}/releases/download/${tag}/${ANDROID_MANIFEST_NAME}`;
    const raw = manifestPath
      ? await readFile(manifestPath, "utf8")
      : await fetch(manifestUrl, { signal: AbortSignal.timeout(30_000) }).then(async (res) => {
          if (!res.ok) throw new Error(`${manifestUrl} returned HTTP ${res.status}`);
          return res.text();
        });
    const manifest = validateAndroidManifest(JSON.parse(raw), repository);
    const response = await fetch(manifest.url, {
      headers: { Range: "bytes=0-4095", Accept: "application/octet-stream" },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes 0-4095/${manifest.size}`) {
      await response.body?.cancel();
      throw new Error(`${manifest.url} returned unexpected range response (${response.status}, ${response.headers.get("content-range")})`);
    }
    const chunk = await response.arrayBuffer();
    if (chunk.byteLength !== 4096) {
      throw new Error(`Incomplete range response for ${manifest.url}`);
    }
    console.log(`Verified anonymous Android release manifest and download range for ${manifest.url}`);
    return;
  }
  throw new Error("Usage: android-release-manifest.mjs version-code | should-build | validate-manifest | build-manifest | verify");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
