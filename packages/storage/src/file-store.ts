import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, posix, win32 } from "node:path";

export const FILE_STORE_AREAS = ["memories", "skills", "transcripts", "artifacts", "homes", "worktrees", "connectors"] as const;
export type FileStoreArea = typeof FILE_STORE_AREAS[number];

type FileContents = string | Uint8Array;

/**
 * The caller chooses the data root, which is canonicalized at construction.
 * Managed paths and import sources reject symlink ancestors. Use directory trees
 * that other processes cannot replace while an operation is in progress.
 */
export class LocalFileStore {
  readonly dataDir: string;
  private daemonLockOwner: string | undefined;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dataDir = realpathSync(dataDir);
    for (const area of FILE_STORE_AREAS) this.ensureDirectory(area);
  }

  /** Resolve a managed path after checking its existing components. */
  resolvePath(area: FileStoreArea, relativePath?: string): string {
    return this.resolve(area, relativePath);
  }

  ensureDirectory(area: FileStoreArea, relativePath?: string): string {
    return this.resolve(area, relativePath, true);
  }

  write(area: FileStoreArea, relativePath: string, contents: FileContents): void {
    const target = this.resolveFile(area, relativePath, true);
    this.replaceFile(target, (fd) => writeFileSync(fd, contents));
  }

  /** Copy a regular, single-link source into artifacts and publish the completed copy atomically. */
  writeArtifactFromPath(relativePath: string, sourcePath: string): void {
    // Inspect the supplied path before any normalization can hide a symlink followed by `..`.
    this.assertDirectoryPath(dirname(sourcePath));
    const stat = lstatSync(sourcePath);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe file store path ${sourcePath}`);

    this.withFile(sourcePath, constants.O_RDONLY, (sourceFd) => {
      const target = this.resolveFile("artifacts", relativePath, true);
      this.replaceFile(target, (targetFd) => {
        const buffer = Buffer.alloc(64 * 1024);
        let bytesRead: number;
        while ((bytesRead = readSync(sourceFd, buffer)) > 0) {
          writeFileSync(targetFd, buffer.subarray(0, bytesRead));
        }
      });
    });
  }

  read(area: FileStoreArea, relativePath: string): Buffer {
    const target = this.resolveFile(area, relativePath);
    return this.withFile(target, constants.O_RDONLY, (fd) => readFileSync(fd));
  }

  readText(area: FileStoreArea, relativePath: string): string {
    return this.read(area, relativePath).toString("utf8");
  }

  append(area: FileStoreArea, relativePath: string, contents: FileContents): void {
    const target = this.resolveFile(area, relativePath, true);
    const flags = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY;
    this.withFile(target, flags, (fd) => writeFileSync(fd, contents));
  }

  remove(area: FileStoreArea, relativePath: string): void {
    unlinkSync(this.resolveFile(area, relativePath));
  }

  /** Acquire the data directory's lock, reclaiming a lock whose owner process has exited. */
  acquireDaemonLock(): void {
    if (this.daemonLockOwner) throw new Error(`Daemon lock already held for ${this.dataDir}`);
    this.assertDirectoryPath(this.dataDir);
    const lockDir = join(this.dataDir, ".daemon.lock");
    const stagingDir = mkdtempSync(join(this.dataDir, ".daemon-lock-"));
    const owner = `${process.pid}-${randomUUID()}.pid`;
    try {
      writeFileSync(join(stagingDir, owner), "", { flag: "wx", mode: 0o600 });
      for (;;) {
        try {
          // A populated directory cannot replace another populated directory. Publish the PID
          // and acquire the lock together so contenders never read a partially written lock.
          renameSync(stagingDir, lockDir);
          this.daemonLockOwner = owner;
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // Windows may report an occupied directory as EPERM. Preserve real access failures.
          if (code !== "EEXIST" && code !== "ENOTEMPTY" &&
              !(process.platform === "win32" && code === "EPERM" && this.daemonLockExists(lockDir))) throw error;
        }
        this.reclaimDaemonLock(lockDir);
      }
    } finally {
      if (!this.daemonLockOwner) rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  reportStartupPhase(phase: string): void {
    if (!this.daemonLockOwner) return;
    const path = join(this.dataDir, ".daemon.lock", this.daemonLockOwner);
    this.withFile(path, constants.O_WRONLY | constants.O_APPEND, fd => writeFileSync(fd, phase + "\n"));
  }

  releaseDaemonLock(): void {
    if (!this.daemonLockOwner) return;
    this.assertDirectoryPath(this.dataDir);
    const lockDir = join(this.dataDir, ".daemon.lock");
    if (this.daemonLockExists(lockDir)) this.removeDaemonLockOwner(lockDir, this.daemonLockOwner);
    this.daemonLockOwner = undefined;
  }

  private reclaimDaemonLock(lockDir: string): void {
    if (!this.daemonLockExists(lockDir)) return;
    let owners: string[];
    try {
      owners = readdirSync(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (owners.length === 0) {
      this.removeEmptyDaemonLock(lockDir);
      return;
    }

    const owner = owners[0]!;
    const pid = Number(/^([1-9]\d*)-[\da-f-]{36}\.pid$/u.exec(owner)?.[1]);
    if (owners.length !== 1 || !Number.isSafeInteger(pid) || pid > 2_147_483_647) {
      throw new Error(`Invalid daemon lock at ${lockDir}`);
    }
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        this.removeDaemonLockOwner(lockDir, owner);
        return;
      }
      if (code !== "EPERM") throw error;
    }
    throw new Error(`Daemon lock for ${this.dataDir} is held by PID ${pid}`);
  }

  private daemonLockExists(lockDir: string): boolean {
    const stat = lstatSync(lockDir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Unsafe daemon lock path ${lockDir}`);
    return stat !== undefined;
  }

  private removeDaemonLockOwner(lockDir: string, owner: string): void {
    // The unique owner name prevents a stale reclaimer from unlinking a new owner's marker.
    try {
      unlinkSync(join(lockDir, owner));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.removeEmptyDaemonLock(lockDir);
  }

  private removeEmptyDaemonLock(lockDir: string): void {
    try {
      rmdirSync(lockDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }

  private assertDirectoryPath(path: string): void {
    if (path === ".") path = process.cwd();
    const parent = dirname(path);
    if (parent !== path) this.assertDirectoryPath(parent);
    if (!lstatSync(path).isDirectory()) throw new Error(`Unsafe file store path ${path}`);
  }

  private replaceFile(target: string, write: (fd: number) => void): void {
    const temporaryDir = mkdtempSync(join(dirname(target), ".entra-"));
    try {
      const temporaryFile = join(temporaryDir, "file");
      this.withFile(temporaryFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, write);
      renameSync(temporaryFile, target);
    } finally {
      rmSync(temporaryDir, { recursive: true, force: true });
    }
  }

  private resolveFile(area: FileStoreArea, relativePath: string, createParents = false): string {
    if (typeof relativePath !== "string") throw new Error("A relative file path is required");
    const target = this.resolve(area, relativePath, false, createParents);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error(`Unsafe file store path ${target}`);
    }
    return target;
  }

  private resolve(area: FileStoreArea, relativePath?: string, createDirectory = false, createParents = false): string {
    if (!FILE_STORE_AREAS.includes(area)) throw new Error(`Unknown file store area ${area}`);
    const segments = relativePath === undefined ? [] : this.pathSegments(relativePath);
    let path = this.dataDir;
    this.assertDirectoryPath(path);

    const components = [area, ...segments];
    for (const [index, segment] of components.entries()) {
      path = join(path, segment);
      const isDirectory = index === 0 || index < components.length - 1 || createDirectory;
      if (createDirectory || (createParents && isDirectory)) {
        try {
          mkdirSync(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory() && (isDirectory || !stat.isFile() || stat.nlink !== 1)) {
        throw new Error(`Unsafe file store path ${path}`);
      }
    }
    return path;
  }

  private pathSegments(path: string): string[] {
    const segments = path.split("/");
    if (posix.isAbsolute(path) || win32.isAbsolute(path) || /[\\:\0]/u.test(path) ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error(`Unsafe relative file store path ${JSON.stringify(path)}`);
    }
    return segments;
  }

  private withFile<T>(path: string, flags: number, callback: (fd: number) => T): T {
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe file store path ${path}`);
      return callback(fd);
    } finally {
      closeSync(fd);
    }
  }
}
