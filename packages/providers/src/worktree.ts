import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const gitOverrides = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
  "-c", "core.attributesfile=/dev/null", "-c", "diff.external=", "-c", "core.autocrlf=false",
];
const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"];
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export async function isolatedGit(cwd: string, args: string[], maxBuffer = 1024 * 1024, allowDiffExit = false): Promise<Buffer> {
  const { PATH, SystemRoot } = process.env;
  try {
    return (await exec("git", [...gitOverrides, ...args], {
      cwd, encoding: "buffer", maxBuffer, timeout: 30_000,
      env: { PATH, SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    })).stdout;
  } catch (error) {
    const failure = error as { code?: number; stdout?: Buffer };
    if (allowDiffExit && failure.code === 1 && failure.stdout !== undefined) return failure.stdout;
    throw error;
  }
}

export class WorktreeManager {
  readonly repositoryPath: string;
  private readonly bases = new Map<string, string>();

  constructor(repositoryPath: string, private readonly scratchRoot = tmpdir()) {
    this.repositoryPath = resolve(repositoryPath);
  }

  async add(worktreePath: string, ref = "HEAD"): Promise<string> {
    const path = resolve(worktreePath);
    const commit = await this.resolveCommit(ref);
    await mkdir(path, { mode: 0o700 });
    try {
      await this.withGitDirectory(commit, async (gitDir) => {
        // Import only Git objects through the trusted seed. The checkout has its own
        // objects and config, so it also works when mounted alone in Docker.
        await isolatedGit(gitDir, ["clone", "--template=", "--no-local", "--no-tags", "--no-checkout", "--", gitDir, path]);
        await isolatedGit(path, ["-c", "submodule.recurse=false", "checkout", "--detach", commit, "--"]);
        await isolatedGit(path, ["remote", "remove", "origin"]);
      });
      this.bases.set(path, commit);
      return path;
    } catch (error) {
      await rm(path, { force: true, recursive: true });
      throw error;
    }
  }

  /** Reopen a workspace whose provenance was saved in daemon-owned storage. */
  adopt(worktreePath: string, base: string): void {
    if (!objectId.test(base)) throw new Error("Invalid worktree base commit");
    this.bases.set(resolve(worktreePath), base);
  }

  async remove(worktreePath: string, options: { force?: boolean } = {}): Promise<void> {
    const path = resolve(worktreePath);
    if (!this.bases.has(path)) throw new Error("Worktree is not managed by this instance");
    if (!options.force && await this.diff(path)) {
      throw Object.assign(new Error("The workspace has uncommitted changes"), { code: 1 });
    }
    await rm(path, { force: true, recursive: true });
    this.bases.delete(path);
  }

  async diff(worktreePath: string, ref = "HEAD"): Promise<string> {
    const path = resolve(worktreePath);
    const commit = ref === "HEAD" ? this.bases.get(path) ?? await this.resolveCommit(ref) : await this.resolveCommit(ref);
    return this.inspect(path, commit, async (git) => {
      const tracked = await git([...diffArgs, "--binary", commit, "--"]);
      const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
      const patches = [tracked];
      for (const file of untracked.toString("utf8").split("\0").filter(Boolean)) {
        const target = join(path, file);
        const stat = await lstat(target).catch(() => undefined);
        if (!stat?.isFile() || stat.nlink !== 1 || await realpath(target).catch(() => undefined) !== target) continue;
        patches.push(await git([...diffArgs, "--binary", "--no-index", "--", "/dev/null", "./" + file], undefined, true));
      }
      return Buffer.concat(patches).toString("utf8");
    });
  }

  async collectChanges(path: string, base: string, maxBuffer: number) {
    return this.inspect(path, base, async (git) => {
      const [diff, tracked, untracked] = await Promise.all([
        git([...diffArgs, "--binary", base, "--"], maxBuffer).catch(() => undefined),
        git([...diffArgs, "--name-only", "-z", base, "--"], maxBuffer).catch(() => undefined),
        git(["ls-files", "--others", "--exclude-standard", "-z"], maxBuffer).catch(() => undefined),
      ]);
      return { diff, tracked, untracked };
    });
  }

  private async resolveCommit(ref: string): Promise<string> {
    const result = await isolatedGit(this.repositoryPath, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    return result.toString("utf8").trim();
  }

  private async inspect<T>(path: string, base: string, read: (
    git: (args: string[], maxBuffer?: number, allowDiffExit?: boolean) => Promise<Buffer>,
  ) => Promise<T>): Promise<T> {
    if (await realpath(path) !== path) throw new Error("Unsafe worktree path");
    return this.withGitDirectory(base, async (gitDir) => {
      const git = (args: string[], maxBuffer = 32 * 1024 * 1024, allowDiffExit = false) =>
        isolatedGit(path, [`--git-dir=${gitDir}`, `--work-tree=${path}`, ...args], maxBuffer, allowDiffExit);
      // Use the base index and clean config. Provider .git metadata is never opened,
      // and attributes cannot activate a filter without a configured driver.
      await git(["read-tree", base]);
      return read(git);
    });
  }

  private async withGitDirectory<T>(base: string, use: (gitDir: string) => Promise<T>): Promise<T> {
    if (!objectId.test(base)) throw new Error("Invalid worktree base commit");
    const objects = (await isolatedGit(this.repositoryPath,
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).toString("utf8").trimEnd();
    if (/[\r\n]/u.test(objects)) throw new Error("Invalid Git objects path");
    const gitDir = await mkdtemp(join(this.scratchRoot, "entra-git-"));
    try {
      await isolatedGit(gitDir, ["init", "--bare", "--template=", `--object-format=${base.length === 64 ? "sha256" : "sha1"}`]);
      await writeFile(join(gitDir, "objects", "info", "alternates"), objects + "\n");
      await isolatedGit(gitDir, ["update-ref", "HEAD", base]);
      return await use(gitDir);
    } finally {
      await rm(gitDir, { force: true, recursive: true });
    }
  }
}
