import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { configPaths } from "./env-isolation.js";
import { canonicalPath, isWithin, protectedHostPaths } from "./paths.js";

export interface SandboxPaths {
  workspacePath: string;
  isolatedHomeDir: string;
  hostHomeDir?: string;
}

export interface SpawnCommand {
  command: string;
  args: readonly string[];
}

const LINUX_RUNTIME_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/pki", "/etc/alternatives"];
const LINUX_RUNTIME_FILES = ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache",
  "/etc/localtime", "/etc/passwd", "/etc/group"];
const GROK_STATE = ["auth.json", "config.toml", "managed_config.toml", "sessions", "leader.sock"];

function sandboxPaths(paths: SandboxPaths) {
  const workspace = canonicalPath(paths.workspacePath);
  const home = canonicalPath(paths.isolatedHomeDir);
  const host = resolve(paths.hostHomeDir ?? homedir());
  const hostAliases = [...new Set([host, canonicalPath(host)])];
  const grokHomes = [...new Set(hostAliases.flatMap((path) => {
    const grokHome = join(path, ".grok");
    return [grokHome, canonicalPath(grokHome)];
  }))];
  const personalPaths = [...hostAliases.flatMap(protectedHostPaths),
    ...grokHomes.flatMap((path) => GROK_STATE.map((name) => join(path, name)))];
  const sensitive = [...new Set(personalPaths.flatMap((path) => [path, canonicalPath(path)]))];
  for (const root of [workspace, home]) {
    if (hostAliases.some((path) => isWithin(path, root)) ||
      sensitive.some((path) => isWithin(path, root) || isWithin(root, path))) {
      throw new Error(`Sandbox path overlaps the host home or its protected paths: ${root}`);
    }
  }
  const tmpDir = join(home, "tmp");
  if (canonicalPath(tmpDir) !== tmpDir) throw new Error(`Isolated temporary directory cannot be a symbolic link: ${tmpDir}`);
  const protectedConfig = configPaths(home).filter(existsSync);
  return { workspace, home, tmpDir, sensitive, protectedConfig, hostAliases, grokHomes };
}

function executablePaths(paths: ReturnType<typeof sandboxPaths>, executable?: string) {
  const files = executable && isAbsolute(executable) ? [...new Set([resolve(executable), canonicalPath(executable)])] : [];
  const binary = files.at(-1);
  const grokBin = binary && paths.grokHomes.map((path) => join(path, "bin"))
    .find((path) => binary !== path && isWithin(binary, path));
  const allowedGrokBins = grokBin ? paths.grokHomes.map((path) => join(path, "bin"))
    .filter((path) => canonicalPath(path) === grokBin) : [];
  for (const file of files) {
    if (paths.sensitive.some((path) => isWithin(file, path) &&
      !(paths.grokHomes.includes(path) && allowedGrokBins.some((bin) => isWithin(file, bin))))) {
      throw new Error(`Executable is inside a protected host directory: ${file}`);
    }
  }
  const parent = binary && dirname(binary);
  const libraryInstall = parent && paths.hostAliases.some((host) => {
    const library = join(host, "Library");
    return parent !== library && isWithin(parent, library);
  });
  const installDirs = grokBin ? [grokBin] : libraryInstall && parent ? [parent] : [];
  return { files, installDirs, allowedGrokBins };
}

function filters(paths: readonly string[]): string {
  return paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");
}

export function buildSeatbeltProfile(paths: SandboxPaths, executable?: string): string {
  const resolved = sandboxPaths(paths);
  const { workspace, home, tmpDir, sensitive, protectedConfig, grokHomes } = resolved;
  const { files, installDirs, allowedGrokBins } = executablePaths(resolved, executable);
  const writable = filters([...new Set([workspace, home, tmpDir])]);
  const runtime = filters(["/System", "/usr", "/bin", "/sbin", "/Library/Apple", "/opt/homebrew",
    "/private/etc", "/dev/fd", "/private/var/db/dyld", "/private/var/db/timezone"]);
  const devices = '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")';
  const command = files.map((path) => `(literal ${JSON.stringify(path)})`).join(" ");
  const readDenied = sensitive.map((path) => {
    const bin = join(path, "bin");
    return grokHomes.includes(path) && allowedGrokBins.includes(bin)
      ? `(require-all ${filters([path])} (require-not ${filters([bin])}))`
      : filters([path]);
  }).join(" ");
  return [
    "(version 1)",
    "(deny default)",
    "(allow process* signal sysctl-read mach-lookup ipc-posix-shm* network*)",
    "(allow file-read-metadata)",
    `(allow file-read* ${runtime} ${writable} ${devices} ${filters(installDirs)} ${command})`,
    `(allow file-write* ${writable} (literal "/dev/null"))`,
    `(deny file-read* process-exec ${readDenied})`,
    `(deny file-write* ${filters(sensitive)})`,
    ...(protectedConfig.length ? [`(deny file-write* ${filters(protectedConfig)})`] : []),
    "",
  ].join("\n");
}

export function buildBwrapArgs(paths: SandboxPaths, target: SpawnCommand): string[] {
  const resolved = sandboxPaths(paths);
  const { workspace, home, tmpDir, sensitive, protectedConfig, grokHomes } = resolved;
  const { files, installDirs, allowedGrokBins } = executablePaths(resolved, target.command);
  const args = ["--die-with-parent", "--new-session", "--unshare-all", "--share-net", "--cap-drop", "ALL",
    "--proc", "/proc", "--dev", "/dev"];
  for (const path of [...LINUX_RUNTIME_DIRS, ...LINUX_RUNTIME_FILES]) {
    args.push("--ro-bind-try", path, path);
  }
  for (const path of new Set([workspace, home, tmpDir])) {
    args.push("--bind", path, path);
  }
  for (const path of installDirs) args.push("--ro-bind", path, path);
  for (const path of files) {
    if (![workspace, home, ...LINUX_RUNTIME_DIRS, ...installDirs].some((root) => isWithin(path, root))) {
      args.push("--ro-bind", path, path);
    }
  }
  for (const path of protectedConfig) args.push("--ro-bind", path, path);
  const readableDirs = [...LINUX_RUNTIME_DIRS, ...installDirs];
  for (const path of sensitive) {
    if (!readableDirs.some((root) => isWithin(path, root)) || !existsSync(path)) continue;
    if (grokHomes.includes(path) && allowedGrokBins.includes(join(path, "bin"))) {
      args.push("--tmpfs", path, "--ro-bind", canonicalPath(join(path, "bin")), join(path, "bin"));
    } else if (statSync(path).isDirectory()) {
      args.push("--tmpfs", path);
    } else {
      args.push("--ro-bind", "/dev/null", path);
    }
  }
  return [...args, "--chdir", workspace, "--", target.command, ...target.args];
}

export function buildSandboxCommand(
  paths: SandboxPaths,
  target: SpawnCommand,
  platform: NodeJS.Platform = process.platform,
): SpawnCommand {
  if (platform === "darwin") {
    return { command: "/usr/bin/sandbox-exec", args: ["-p", buildSeatbeltProfile(paths, target.command),
      target.command, ...target.args] };
  }
  if (platform === "linux") return { command: "bwrap", args: buildBwrapArgs(paths, target) };
  throw new Error(`L2 isolation is unavailable on ${platform}`);
}
