import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export class WorktreeManager {
  readonly repositoryPath: string;

  constructor(repositoryPath: string) {
    this.repositoryPath = resolve(repositoryPath);
  }

  async add(worktreePath: string, ref = "HEAD"): Promise<string> {
    const path = resolve(worktreePath);
    const commit = (await this.git(this.repositoryPath, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
    await this.git(this.repositoryPath, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", path, commit]);
    return path;
  }

  async remove(worktreePath: string, options: { force?: boolean } = {}): Promise<void> {
    await this.git(this.repositoryPath, ["worktree", "remove", ...(options.force ? ["--force"] : []), "--", resolve(worktreePath)]);
  }

  async diff(worktreePath: string, ref = "HEAD"): Promise<string> {
    const path = resolve(worktreePath);
    const commit = (await this.git(path, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
    const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--binary"];
    const tracked = await this.git(path, [...diffArgs, commit, "--"]);
    const untracked = await this.git(path, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const patches = [tracked];
    for (const file of untracked.split("\0").filter(Boolean)) {
      const target = join(".", file);
      patches.push(await this.git(path, [...diffArgs, "--no-index", "--", "/dev/null", target], true));
    }
    return patches.join("");
  }

  private async git(cwd: string, args: string[], allowDiffExit = false): Promise<string> {
    try {
      return (await exec("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      if (allowDiffExit && failure.code === 1 && failure.stdout !== undefined) return failure.stdout;
      throw error;
    }
  }
}
