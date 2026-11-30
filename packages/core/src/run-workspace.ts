import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { ArtifactRefSchema, type ArtifactRef } from "@entra/contracts";
import { WorktreeManager } from "@entra/providers";
import type { LocalFileStore } from "@entra/storage";
import { containsPath } from "./agent-service.js";
import { ServiceError } from "./service-error.js";

const exec = promisify(execFile);
const maxArtifactBytes = 1024 * 1024;
const maxArtifacts = 16;
const artifactId = /^[a-f0-9-]{36}$/u;
const fileTypes = new Map([
  [".diff", "text/x-diff"], [".patch", "text/x-diff"], [".txt", "text/plain"], [".md", "text/markdown"],
  [".log", "text/plain"], [".json", "application/json"], [".csv", "text/csv"], [".xml", "application/xml"],
  [".html", "text/html"], [".css", "text/css"], [".js", "text/javascript"], [".ts", "text/plain"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".pdf", "application/pdf"],
]);

function git(cwd: string, args: string[]): Promise<Buffer> {
  return exec("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "buffer", maxBuffer: maxArtifactBytes, timeout: 5000,
  }).then(({ stdout }) => stdout);
}

async function gitDirectory(cwd: string): Promise<string | undefined> {
  try {
    const path = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return realpathSync.native(path.toString("utf8").replace(/\r?\n$/u, ""));
  } catch {
    return undefined;
  }
}

export interface RunWorktree {
  manager: WorktreeManager;
  path: string;
  base: string;
}

export async function openWorktree(
  files: LocalFileStore,
  workspacePath: string,
  validateRepository: (path: string) => string,
  savedPath?: string | null,
): Promise<RunWorktree | undefined> {
  const root = await git(workspacePath, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (!root) return;
  const repository = root.toString("utf8").replace(/\r?\n$/u, "");
  if (!isAbsolute(repository) || !containsPath(repository, workspacePath)) return;
  const gitDir = await gitDirectory(repository);
  if (!gitDir) return;
  try {
    validateRepository(repository);
    if (!containsPath(repository, gitDir)) validateRepository(gitDir);
  } catch (error) {
    if (error instanceof ServiceError) return;
    throw error;
  }
  const manager = new WorktreeManager(repository);
  if (savedPath) {
    const parent = files.resolvePath("worktrees", "sessions");
    const id = relative(parent, savedPath);
    if (!artifactId.test(id) || files.resolvePath("worktrees", `sessions/${id}`) !== savedPath) return;
    if (await gitDirectory(savedPath) !== gitDir) return;
    const base = await git(savedPath, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
    if (base) return { manager, path: savedPath, base: base.toString("utf8").trim() };
    return;
  }
  const base = await git(repository, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
  if (!base) return;
  const revision = base.toString("utf8").trim();
  files.ensureDirectory("worktrees", "sessions");
  const path = await manager.add(files.resolvePath("worktrees", `sessions/${randomUUID()}`), revision);
  return { manager, path, base: revision };
}

export class RunArtifacts {
  constructor(private readonly files: LocalFileStore) {}

  read(id: string): { artifact: ArtifactRef; content: Buffer } {
    try {
      if (artifactId.test(id)) {
        const artifact = ArtifactRefSchema.parse(JSON.parse(this.files.readText("artifacts", `${id}/metadata.json`)));
        return { artifact, content: this.files.read("artifacts", `${id}/content`) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    throw new ServiceError(404, "Artifact was not found");
  }

  async collect(
    provided: readonly ArtifactRef[],
    workspacePath: string,
    worktree?: RunWorktree,
    simulatedHome?: string,
  ): Promise<ArtifactRef[]> {
    const artifacts: ArtifactRef[] = [];
    const sources = new Set<string>();
    const root = worktree?.path ?? workspacePath;
    for (const artifact of provided.slice(0, maxArtifacts - 1)) {
      const path = resolve(root, artifact.path);
      // The simulated driver writes its generated diffs directly under its home.
      const simulatedDiff = simulatedHome && artifactId.test(artifact.id)
        && path === resolve(simulatedHome, `${artifact.id}.diff`);
      const content = this.readSource(simulatedDiff ? simulatedHome : root, path);
      if (!content) continue;
      artifacts.push(this.write(artifact.name, artifact.kind, content, artifact.mimeType));
      sources.add(path);
    }
    if (!worktree) return artifacts;

    const diffOptions = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
    const [diff, tracked, untracked] = await Promise.all([
      git(root, [...diffOptions, "--binary", worktree.base, "--"]).catch(() => undefined),
      git(root, [...diffOptions, "--name-only", "-z", worktree.base, "--"]).catch(() => undefined),
      git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).catch(() => undefined),
    ]);
    if (diff?.length) artifacts.push(this.write("Workspace changes.diff", "diff", diff, "text/x-diff"));
    const names = new Set([tracked, untracked].flatMap((result) => result?.toString("utf8").split("\0") ?? []));
    for (const name of names) {
      if (artifacts.length >= maxArtifacts) break;
      if (!name) continue;
      const path = resolve(root, name);
      if (sources.has(path)) continue;
      const content = this.readSource(root, path);
      if (content) artifacts.push(this.write(name, "file", content));
    }
    return artifacts;
  }

  private readSource(root: string, path: string): Buffer | undefined {
    const child = relative(root, path);
    if (!child || !containsPath(root, path) || child.split(sep).some((part) => part.toLowerCase() === ".git")) return;
    try {
      const canonicalRoot = realpathSync.native(root);
      const canonicalPath = realpathSync.native(path);
      if (canonicalRoot !== root || resolve(canonicalRoot, child) !== canonicalPath) return;
      const fd = openSync(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxArtifactBytes) return;
        const content = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < content.length) {
          const count = readSync(fd, content, offset, content.length - offset, null);
          if (count === 0) return content.subarray(0, offset);
          offset += count;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // A deleted, unreadable, or unsafe source is omitted from the snapshot.
    }
  }

  private write(name: string, kind: ArtifactRef["kind"], content: Buffer, mimeType?: string): ArtifactRef {
    const id = randomUUID();
    const type = mimeType?.toLowerCase().match(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?=$|;)/u)?.[0];
    const artifact: ArtifactRef = {
      id, name: name.slice(0, 512), kind, path: `${id}/content`,
      mimeType: type || fileTypes.get(extname(basename(name)).toLowerCase()) || "application/octet-stream",
      sizeBytes: content.length, preview: null, createdAt: new Date().toISOString(),
    };
    this.files.write("artifacts", artifact.path, content);
    this.files.write("artifacts", `${id}/metadata.json`, JSON.stringify(artifact));
    return artifact;
  }
}
