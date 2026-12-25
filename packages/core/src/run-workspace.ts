import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { ArtifactRefSchema, type ArtifactRef } from "@entra/contracts";
import { isolatedGit as git, WorktreeManager, type AgentImage } from "@entra/providers";
import type { LocalFileStore } from "@entra/storage";
import { containsPath } from "./agent-service.js";
import { ServiceError } from "./service-error.js";

const maxArtifactBytes = 1024 * 1024;
const maxArtifacts = 16;
const artifactId = /^[a-f0-9-]{36}$/u;
const fileTypes = new Map([
  [".diff", "text/x-diff"], [".patch", "text/x-diff"], [".txt", "text/plain"], [".md", "text/markdown"],
  [".log", "text/plain"], [".json", "application/json"], [".csv", "text/csv"], [".xml", "application/xml"],
  [".html", "text/html"], [".css", "text/css"], [".js", "text/javascript"], [".ts", "text/plain"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".pdf", "application/pdf"],
]);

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
  remove(): Promise<void>;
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
  const manager = new WorktreeManager(repository, files.ensureDirectory("worktrees", "metadata"));
  const managed = (id: string, path: string, base: string): RunWorktree => ({
    manager, path, base,
    async remove() {
      await manager.remove(path, { force: true });
      files.remove("worktrees", `metadata/${id}.json`);
    },
  });
  if (savedPath) {
    const parent = files.resolvePath("worktrees", "sessions");
    const id = relative(parent, savedPath);
    if (!artifactId.test(id) || files.resolvePath("worktrees", `sessions/${id}`) !== savedPath) return;
    try {
      const saved = JSON.parse(files.readText("worktrees", `metadata/${id}.json`));
      if (saved.repository === repository && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(saved.base)
          && realpathSync.native(savedPath) === savedPath) {
        manager.adopt(savedPath, saved.base);
        return managed(id, savedPath, saved.base);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
  const base = await git(repository, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
  if (!base) return;
  const revision = base.toString("utf8").trim();
  files.ensureDirectory("worktrees", "sessions");
  const id = randomUUID();
  const path = await manager.add(files.resolvePath("worktrees", `sessions/${id}`), revision);
  try {
    files.write("worktrees", `metadata/${id}.json`, JSON.stringify({ repository, base: revision }));
  } catch (error) {
    await manager.remove(path, { force: true });
    throw error;
  }
  return managed(id, path, revision);
}

export class RunArtifacts {
  constructor(private readonly files: LocalFileStore) {}

  // Only inspect retained copies proven by daemon-owned metadata. Never run
  // status against a provider-controlled .git or return file names or contents.
  async workspaceChanges(repository: string, path: string) {
    if (!path || path === repository) return null;
    try {
      const copy = await openWorktree(this.files, repository, candidate => {
        if (candidate !== repository) throw new ServiceError(403, "Repository outside workspace");
        return candidate;
      }, path);
      if (!copy) return null;
      const current = (await git(repository, ["rev-parse", "--verify", "HEAD"])).toString().trim();
      const { tracked, untracked } = await copy.manager.collectChanges(path, copy.base, maxArtifactBytes);
      const count = (names?: Buffer) => names ? names.toString().split("\0").filter(Boolean).length : null;
      return { base: copy.base, current, tracked: count(tracked), untracked: count(untracked) };
    } catch {
      return null;
    }
  }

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

  importArtifact(name: string, kind: ArtifactRef["kind"], content: Buffer, mimeType: string,
    limit = maxArtifactBytes): ArtifactRef {
    if (content.length > limit) throw new ServiceError(413, "The attachment is too large");
    return this.write(name, kind, content, mimeType);
  }

  stage(runId: string, home: string, artifacts: ArtifactRef[], supportsMediaInput: boolean, runnerHome = home) {
    const directory = posix.join(relative(this.files.resolvePath("homes"), home).split(sep).join("/"), "tmp", `entra-attachments-${runId}`);
    const dispose = () => rmSync(this.files.resolvePath("homes", directory), { recursive: true, force: true });
    try {
      const images: AgentImage[] = [];
      const entries = artifacts.map(({ id }) => {
        const { artifact, content } = this.read(id);
        const name = artifact.name.replace(/[^\p{L}\p{N}_.-]/gu, "_");
        const file = posix.join(directory, id, `file-${name}`);
        this.files.write("homes", file, content);
        const path = join(runnerHome, relative(home, this.files.resolvePath("homes", file)));
        if (supportsMediaInput && /^image\/(?:png|jpeg|gif|webp)$/u.test(artifact.mimeType)) {
          images.push({ type: "image", data: content.toString("base64"), mimeType: artifact.mimeType });
        }
        return { name: artifact.name, mimeType: artifact.mimeType, path };
      });
      return { entries, images, dispose };
    } catch (error) {
      dispose();
      throw error;
    }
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

    const changes = await worktree.manager.collectChanges(root, worktree.base, maxArtifactBytes);
    const { diff, tracked, untracked } = changes;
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
