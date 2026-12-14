import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { RunnerExecutableSource } from "@entra/contracts";
import { isWithin } from "./paths.js";
import { RunnerStartupError } from "./runner-startup.js";

type NativeRunner = "codex" | "grok" | "acp";

export interface RunnerExecutable {
  command: string;
  source: RunnerExecutableSource;
  packageFiles?: string[];
}

export function isExecutable(path: string): boolean {
  if (process.platform === "win32" && !/\.exe$/iu.test(path)) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function desktopCodex(applications: readonly string[]): string | undefined {
  const entries = [
    "Codex.app/Contents/Resources/codex",
    "Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  ];
  return applications.flatMap((directory) =>
    entries.map((entry) => join(directory, entry))).find(isExecutable);
}

function packageNamed(root: string, ...names: string[]): boolean {
  try {
    const manifest = join(root, "package.json");
    const info = statSync(manifest);
    return info.isFile() && info.size <= 64 * 1024 && names.includes(JSON.parse(readFileSync(manifest, "utf8")).name);
  } catch {
    return false;
  }
}

function nativeCodexFromNpm(command: string, arch: string): RunnerExecutable | undefined {
  const launcher = realpathSync(command);
  const root = dirname(dirname(launcher));
  if (launcher !== join(root, "bin", "codex.js") || !packageNamed(root, "@openai/codex")) return;
  if (arch !== "x64" && arch !== "arm64") throw new RunnerStartupError("launcher_dependency_missing");
  const triple = arch === "x64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-musl";
  const platformPackage = `@openai/codex-linux-${arch}`;
  const resolver = createRequire(launcher);
  const nativeRoot = resolver.resolve.paths(platformPackage)?.map((directory) => join(directory, platformPackage))
    .find((directory) => packageNamed(directory, "@openai/codex", platformPackage));
  // Official npm packages ship a native binary under vendor. Older npm bundles ship it with the launcher.
  const target = join(nativeRoot ?? root, "vendor", triple);
  const binary = join(target, "bin", "codex");
  if (!isExecutable(binary)) throw new RunnerStartupError("launcher_dependency_missing");
  const canonicalTarget = realpathSync(target);
  const packageFiles = [
    "codex-package.json", "codex-path/rg", "path/rg", "codex-resources/bwrap",
    "bin/codex-code-mode-host", "bin/codex-exec-server",
  ].map((file) => join(target, file)).filter((file) => {
    try {
      return statSync(file).isFile() && isWithin(realpathSync(file), canonicalTarget);
    } catch {
      return false;
    }
  });
  return { command: binary, source: "codex_npm", packageFiles };
}

export function resolveRunnerExecutable(command: string, cwd: string, path: string | undefined,
  runner: NativeRunner, linuxSandbox: boolean, platform: NodeJS.Platform = process.platform,
  arch: string = process.arch, applications: readonly string[] = ["/Applications", join(homedir(), "Applications")]): RunnerExecutable {
  const windows = platform === "win32";
  const configured = isAbsolute(command) || command.includes(sep) || (windows && command.includes("/"));
  const candidates = configured ? [resolve(cwd, command)]
    : windows ? (path ?? "").split(";").map((entry) => entry.replace(/^"(.*)"$/u, "$1"))
      .filter(isAbsolute).map((directory) => join(directory, /\.exe$/iu.test(command) ? command : command + ".exe"))
    : (path ?? "/usr/bin:/bin").split(delimiter).map((directory) => resolve(cwd, directory, command));
  const executable = candidates.find((file) => (!windows || /\.exe$/iu.test(file)) && isExecutable(file));
  if (executable) {
    const native = runner === "codex" && linuxSandbox && platform === "linux" ? nativeCodexFromNpm(executable, arch) : undefined;
    return native ?? { command: executable, source: configured ? "configured" : "path" };
  }
  if (runner === "codex" && command === "codex" && platform === "darwin") {
    const bundled = desktopCodex(applications);
    if (bundled) return { command: bundled, source: "codex_desktop" };
  }
  const inaccessible = candidates.some((candidate) => {
    try {
      return statSync(candidate).isFile() || configured;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EACCES";
    }
  });
  throw new RunnerStartupError(inaccessible ? "executable_unusable" : "executable_missing");
}
