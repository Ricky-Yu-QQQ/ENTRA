import { describe, expect, it } from "vitest";
import {
  computeAndroidVersionCode,
  hasAndroidChanges,
  parseAaptAndCerts,
  validateAndroidManifest,
} from "../../../scripts/android-release-manifest.mjs";

const repo = "Ricky-Yu-QQQ/ENTRA";
const digest = "a".repeat(64);
const cert = "b".repeat(64);

describe("android-release-manifest", () => {
  it("detects only changes affecting the Android APK", () => {
    expect(hasAndroidChanges(["apps/desktop/src/App.tsx", "apps/server/src/app.ts", "README.md"])).toBe(false);
    expect(hasAndroidChanges(["apps/android/app/src/main/kotlin/Main.kt"])).toBe(true);
    expect(hasAndroidChanges(["apps/android/app/src/main/assets/fonts/Inter-Regular.ttf"])).toBe(true);
    expect(hasAndroidChanges(["apps/server/native-tailnet/mobile/client.go"])).toBe(true);
    expect(hasAndroidChanges(["packages/contracts/workbench.json"])).toBe(true);
    expect(hasAndroidChanges(["apps/desktop/tools/bot-motion/build.mjs"])).toBe(true);
    expect(hasAndroidChanges(["apps/desktop/src/launch/logo.ts"])).toBe(true);
    expect(hasAndroidChanges(["apps/desktop/src-tauri/icons/icon.png"])).toBe(true);
  });

  it("computes monotonic Android versionCodes from stable tags", () => {
    expect(computeAndroidVersionCode("v1.3.23")).toBe(10323);
    expect(computeAndroidVersionCode("v1.3.23", 10322)).toBe(10323);
    expect(computeAndroidVersionCode("v1.3.23", 10500)).toBe(10501);
    expect(() => computeAndroidVersionCode("1.3.23")).toThrow();
    expect(() => computeAndroidVersionCode("v1.3.23-beta.1")).toThrow();
  });

  it("parses aapt badging and apksigner certificate digests", () => {
    const badging = "package: name='dev.entra.entra_client' versionCode='10323' versionName='1.3.23'\nsdkVersion:'24'\n";
    const certs = `Signer #1 certificate SHA-256 digest: ${cert}\n`;
    expect(parseAaptAndCerts(badging, certs)).toEqual({
      applicationId: "dev.entra.entra_client",
      versionCode: 10323,
      versionName: "1.3.23",
      minSdk: 24,
      certificateSha256: cert,
    });
    expect(() => parseAaptAndCerts(badging, "")).toThrow();
  });

  it("validates release and carry-forward manifests strictly", () => {
    const valid = {
      applicationId: "dev.entra.entra_client",
      versionCode: 10320,
      versionName: "1.3.20",
      minSdk: 24,
      size: 40_000_000,
      sha256: digest,
      certificateSha256: cert,
      url: "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.20/ENTRA-1.3.20-Android-arm64.apk",
    };
    expect(validateAndroidManifest(valid, repo)).toEqual(valid);
    expect(() => validateAndroidManifest({ ...valid, applicationId: "dev.entra.entra_client.nativepreview" }, repo)).toThrow();
    expect(() => validateAndroidManifest({ ...valid, url: "http://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.20/a.apk" }, repo)).toThrow();
    expect(() => validateAndroidManifest({ ...valid, url: "https://github.com/other/ENTRA/releases/download/v1.3.20/a.apk" }, repo)).toThrow();
    expect(() => validateAndroidManifest({ ...valid, url: "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.20/../a.apk" }, repo)).toThrow();
    expect(() => validateAndroidManifest({ ...valid, size: 151 * 1024 * 1024 }, repo)).toThrow();
    expect(() => validateAndroidManifest({ ...valid, sha256: "ABCDEF" }, repo)).toThrow();
  });
});
