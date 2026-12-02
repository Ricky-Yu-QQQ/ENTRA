import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ServiceError } from "./service-error.js";

const filename = "AGENTS.md";
export const maxAgentInstructionsBytes = 1024 * 1024;

export type AgentInstructions = { content: string; version: string | null };
type InstructionsFile = { content: string; version: null } | { content: string; version: string; mode: number };

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const tooLarge = () => new ServiceError(413, "AGENTS.md exceeds 1 MiB");
const conflict = () => new ServiceError(409, "AGENTS.md changed since it was opened");
const unsafeFile = () => new ServiceError(422, "AGENTS.md must be a regular workspace file without symbolic or hard links");

function readInstructions(path: string): InstructionsFile {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT": return { content: "", version: null };
      case "ELOOP": throw unsafeFile();
      default: throw new ServiceError(422, "Could not read AGENTS.md in the workspace");
    }
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw unsafeFile();
    if (stat.size > maxAgentInstructionsBytes) throw tooLarge();
    let length = 0;
    const chunks: Buffer[] = [];
    const chunk = Buffer.alloc(64 * 1024);
    for (let size = readSync(fd, chunk); size > 0; size = readSync(fd, chunk)) {
      length += size;
      if (length > maxAgentInstructionsBytes) throw tooLarge();
      chunks.push(Buffer.from(chunk.subarray(0, size)));
    }
    const bytes = Buffer.concat(chunks, length);
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { content, version: digest(bytes), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(422, "Could not read AGENTS.md as UTF-8 text");
  } finally {
    closeSync(fd);
  }
}

export function loadAgentInstructions(workspace: string): AgentInstructions {
  const { content, version } = readInstructions(join(workspace, filename));
  return { content, version };
}

export function saveAgentInstructions(workspace: string, content: string, expectedVersion: string | null): AgentInstructions {
  const bytes = Buffer.from(content);
  if (bytes.length > maxAgentInstructionsBytes) throw tooLarge();
  const path = join(workspace, filename);
  const current = readInstructions(path);
  if (current.version !== expectedVersion) throw conflict();
  const version = digest(bytes);
  if (current.version === version) return { content, version };

  let staging: string | undefined;
  try {
    staging = mkdtempSync(join(workspace, ".entra-instructions-"));
    const temporary = join(staging, filename);
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
    if (current.version === null) {
      linkSync(temporary, path);
    } else {
      if (readInstructions(path).version !== expectedVersion) throw conflict();
      chmodSync(temporary, current.mode);
      renameSync(temporary, path);
    }
    return { content, version };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict();
    throw new ServiceError(422, "Could not save AGENTS.md in the workspace");
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
