import { execFileSync } from "node:child_process";
import { hasAndroidChanges } from "./android-release-manifest.mjs";

const args = process.argv.slice(2);
let baseRef;
let runAll = false;
let runUi = false;
let runAndroid = false;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--all") {
    runAll = true;
  } else if (arg === "--ui") {
    runUi = true;
  } else if (arg === "--android") {
    runAndroid = true;
  } else if (arg === "--base" && i + 1 < args.length) {
    baseRef = args[++i];
  } else if (arg.startsWith("--base=")) {
    baseRef = arg.slice("--base=".length);
  } else {
    console.error(`Unknown argument: ${arg}`);
    console.error("Usage: node scripts/check-pr.mjs [--base <ref>] [--all] [--ui] [--android]");
    process.exit(2);
  }
}

function git(commandArgs, { allowFail = false } = {}) {
  try {
    return execFileSync("git", commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (allowFail) return null;
    throw error;
  }
}

function resolveBase() {
  if (baseRef) return baseRef;
  return git(["rev-parse", "--verify", "origin/main"], { allowFail: true }) ? "origin/main" : "HEAD";
}

function collectChangedFiles(base) {
  const files = new Set();
  const mergeBase = git(["merge-base", base, "HEAD"], { allowFail: true })?.trim() || base;
  const diff = git(["diff", "--name-only", mergeBase]);
  if (diff) {
    for (const line of diff.split(/\r?\n/u)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  const status = git(["status", "--porcelain", "-uall"]);
  if (status) {
    for (const line of status.split(/\r?\n/u)) {
      if (!line) continue;
      const entry = line.slice(3).trim();
      const arrow = entry.indexOf(" -> ");
      if (arrow !== -1) {
        files.add(entry.slice(0, arrow));
        files.add(entry.slice(arrow + 4));
      } else if (entry) {
        files.add(entry);
      }
    }
  }
  return [...files].sort();
}

function isDocOrTemplateOnly(file) {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  return (
    normalized === "README.md" ||
    normalized.endsWith("/README.md") ||
    normalized === "AGENTS.md" ||
    normalized.endsWith("/AGENTS.md") ||
    normalized === "DESIGN.md" ||
    normalized === "DESIGN.light.md" ||
    normalized === "DESIGN.android.md" ||
    normalized.startsWith("docs/") ||
    normalized.startsWith(".github/ISSUE_TEMPLATE/") ||
    normalized === ".github/PULL_REQUEST_TEMPLATE.md" ||
    normalized === ".github/workflows/desktop-release.yml"
  );
}

function isCodeOrConfig(file) {
  if (isDocOrTemplateOnly(file)) return false;
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (normalized.startsWith("apps/android/")) return false;
  return (
    /\.(?:[cm]?[jt]sx?|json)$/u.test(normalized) ||
    normalized.startsWith("packages/") ||
    normalized.startsWith("apps/server/") ||
    normalized.startsWith("apps/edge-relay/") ||
    normalized.startsWith("apps/desktop/")
  );
}

function isDesktopOrContracts(file) {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  return normalized.startsWith("apps/desktop/") || normalized.startsWith("packages/contracts/");
}

function isVitestRelevant(file) {
  if (isDocOrTemplateOnly(file)) return false;
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  return !normalized.startsWith("apps/android/");
}

function isDesktopUiRelevant(file) {
  if (isDocOrTemplateOnly(file)) return false;
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  return (
    normalized.startsWith("apps/desktop/") ||
    normalized.startsWith("apps/server/") ||
    normalized.startsWith("packages/")
  );
}

function runCommand(command, commandArgs, options = {}) {
  const label = [command, ...commandArgs].join(" ");
  console.log(`\n==> ${label}`);
  execFileSync(command, commandArgs, { stdio: "inherit", ...options });
}

const base = resolveBase();
const changedFiles = runAll ? [] : collectChangedFiles(base);

if (!runAll) {
  console.log(`check:pr comparing against ${base} (${changedFiles.length} changed file(s))`);
  for (const file of changedFiles) console.log(`  - ${file}`);
} else {
  console.log("check:pr running in --all mode");
}

const needTypecheck = runAll || changedFiles.some(isCodeOrConfig);
const needUiTypecheck = runAll || changedFiles.some(isDesktopOrContracts);
const needVitest = runAll || changedFiles.some(isVitestRelevant);
const needUiReminder = runAll || changedFiles.some(isDesktopUiRelevant);
const needAndroid = runAll || hasAndroidChanges(changedFiles);

if (!needTypecheck && !needUiTypecheck && !needVitest && !needUiReminder && !needAndroid) {
  console.log("\nOnly documentation/template changes detected; no code checks required.");
  process.exit(0);
}

if (needTypecheck) {
  runCommand("npm", ["run", "typecheck"]);
}
if (needUiTypecheck) {
  runCommand("npm", ["exec", "-w", "@entra/desktop", "--", "tsc", "--project", "tsconfig.ui-tests.json"]);
}
if (needVitest) {
  runCommand("npm", ["test", "--", "--maxWorkers=1"]);
}

if (needUiReminder) {
  if (runUi) {
    runCommand("npm", ["run", "test:desktop-ui:coverage"]);
  } else {
    console.log("\nReminder: Desktop UI / server / package files changed. Run `npm run test:desktop-ui:coverage` (or pass `--ui`) to verify Chromium UI assertions and coverage gates.");
  }
}

if (needAndroid) {
  if (runAndroid) {
    runCommand("./gradlew", [":app:testDebugUnitTest", ":app:lintDebug", "-x", "buildTailnet", "--no-daemon"], {
      cwd: "apps/android",
    });
  } else {
    console.log("\nReminder: Android-relevant files changed. Run `(cd apps/android && ./gradlew :app:testDebugUnitTest :app:lintDebug -x buildTailnet --no-daemon)` (or pass `--android`).");
  }
}

console.log("\ncheck:pr completed.");
