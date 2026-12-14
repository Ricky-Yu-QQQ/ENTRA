import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { canonicalPath, isWithin, protectedHostPaths } from "./paths.js";

const PROVIDER_DIRS = [".codex", ".grok"];
const HOME_DIRS = [...PROVIDER_DIRS, ".config", ".cache", ".data", ".state", "tmp"];
const CONFIG_FILES = ["config.toml", "managed_config.toml"];
const CONFIG_NAMES = [...CONFIG_FILES, "hooks", "skills"];
const HOST_ENV = ["PATH", "LANG", "TERM"];
const RESERVED_ENV = new Set([...HOST_ENV, "HOME", "CODEX_HOME", "GROK_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR"]);

export interface IsolatedEnvOptions {
  provider?: "codex" | "grok";
  providerEnv?: Readonly<Record<string, string | undefined>>;
  hostEnv?: NodeJS.ProcessEnv;
}

export async function ensureRunnerStateDirectory(homeDir: string): Promise<string> {
  if (!homeDir.trim()) throw new Error("An isolated home directory is required");
  const path = resolve(homeDir);
  checkHome(path, resolve(homedir()));
  checkHome(canonicalPath(path), canonicalPath(homedir()));
  await mkdir(path, { recursive: true, mode: 0o700 });
  const home = await realpath(path);
  checkHome(home, canonicalPath(homedir()));
  if (home !== path && (await lstat(path)).isSymbolicLink()) {
    throw new Error(`Isolated home cannot be a symbolic link: ${path}`);
  }
  return home;
}

export async function ensureIsolatedHome(homeDir: string): Promise<string> {
  const home = await ensureRunnerStateDirectory(homeDir);
  await Promise.all(HOME_DIRS.map(async (name) => {
    const directory = join(home, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected an isolated directory: ${directory}`);
  }));
  // Windows inherits the private parent ACL and cannot open a directory for fchmod.
  if (process.platform === "win32") return home;
  const tmp = await open(join(home, "tmp"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await tmp.chmod(0o700);
  } finally {
    await tmp.close();
  }
  return home;
}

function checkHome(path: string, hostHome: string): void {
  const sensitive = protectedHostPaths(hostHome).flatMap((secret) => [secret, canonicalPath(secret)]);
  if (isWithin(hostHome, path) || sensitive.some((secret) => isWithin(path, secret) || isWithin(secret, path))) {
    throw new Error(`Isolated home overlaps the host home: ${path}`);
  }
}

export function buildIsolatedEnv(homeDir: string, options: IsolatedEnvOptions = {}): NodeJS.ProcessEnv {
  const home = resolve(homeDir);
  const host = options.hostEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const key of HOST_ENV) {
    if (host[key] !== undefined) env[key] = host[key];
  }
  return {
    ...env,
    ...providerOverrides(options.providerEnv),
    HOME: home,
    CODEX_HOME: options.provider === "codex" ? home : join(home, ".codex"),
    GROK_HOME: options.provider === "grok" ? home : join(home, ".grok"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".data"),
    XDG_STATE_HOME: join(home, ".state"),
    TMPDIR: join(home, "tmp"),
  };
}

export function buildHostRunnerEnv(options: IsolatedEnvOptions = {}): NodeJS.ProcessEnv {
  const host = options.hostEnv ?? process.env;
  // Keep daemon-specific credentials out of CLI processes.
  const env = Object.fromEntries(Object.entries(host).filter(([key]) => !/^ENTRA_/iu.test(key)));
  return { ...env, ...providerOverrides(options.providerEnv) };
}

function providerOverrides(providerEnv: IsolatedEnvOptions["providerEnv"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(providerEnv ?? {})) {
    // Loader and shell startup overrides would also affect a sandbox launcher.
    if (value === undefined || RESERVED_ENV.has(key) || /^ENTRA_/iu.test(key)
      || /^(?:LD_|DYLD_|BASH_ENV$|ENV$|NODE_OPTIONS$)/u.test(key)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || value.includes("\0") || key === "__proto__") {
      throw new Error(`Invalid provider environment variable: ${key}`);
    }
    env[key] = value;
  }
  return env;
}

export function configPaths(homeDir: string): string[] {
  return [homeDir, ...PROVIDER_DIRS.map((name) => join(homeDir, name))]
    .flatMap((directory) => CONFIG_NAMES.map((name) => join(directory, name)));
}

export async function protectConfigPaths(homeDir: string): Promise<void> {
  const root = await realpath(homeDir);
  checkHome(root, canonicalPath(homedir()));
  for (const name of PROVIDER_DIRS) {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected an isolated directory: ${directory}`);
  }
  await Promise.all(configPaths(root).map((path) =>
    CONFIG_FILES.includes(basename(path)) ? protectConfigFile(path) : makeReadOnly(path)));
}

async function protectConfigFile(path: string): Promise<void> {
  let file;
  try {
    file = await open(path, "wx", 0o444);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Protected configuration must be a regular file: ${path}`);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Protected configuration must be a regular file: ${path}`);
    await file.chmod(0o444);
  } finally {
    await file.close();
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function makeReadOnly(path: string): Promise<void> {
  const info = await statIfPresent(path);
  if (!info) return;
  if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) {
    throw new Error(`Protected configuration must be a regular file or directory: ${path}`);
  }
  if (info.isDirectory()) {
    await Promise.all((await readdir(path)).map((name) => makeReadOnly(join(path, name))));
  }
  await chmod(path, info.mode & 0o7555);
}
