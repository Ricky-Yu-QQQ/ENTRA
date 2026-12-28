import { constants } from "node:fs";
import { open, realpath, stat as pathStat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { maxChatAttachmentBytes } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import { isSafeInlineImageMime, mimeTypeForFilename } from "./file-types.js";

const denied = () => new ServiceError(403, "File access denied");

export interface OpenedMessageFile {
  handle: FileHandle;
  path: string;
  name: string;
  mime: string;
  size: number;
  dev: number;
  ino: number;
  privatePreview: boolean;
}

function imageSignature(mime: string, bytes: Buffer) {
  const prefix = bytes.toString("latin1", 0, 12);
  switch (mime) {
    case "image/png": return prefix.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return prefix.startsWith("\xff\xd8\xff");
    case "image/gif": return /^GIF8[79]a/u.test(prefix);
    case "image/webp": return prefix.startsWith("RIFF") && prefix.slice(8) === "WEBP";
    case "image/avif": return /^ftypavi[fs]$/u.test(prefix.slice(4));
    default: return false;
  }
}

export async function openMessageFile(
  content: string,
  url: string,
  roots: string[],
  inline: boolean,
  localOpen = false,
): Promise<OpenedMessageFile> {
  const selected = localOpen && !inline;
  if (!content.includes("](" + url + ")") && !content.includes("](<" + url + ">)")) throw denied();
  const target = inline ? url : url.replace(/#L\d+(?:-L?\d+)?$/u, "");
  const destination = /^\/(?!\/)/u.test(target) ? "file://" + target
    : /^[a-z]:\//iu.test(target) && process.platform === "win32" ? "file:///" + target : target;
  if (!/^file:\/\/\/(?!\/)/iu.test(destination) || /[?#\\]|%2f|%5c/iu.test(target)) throw denied();
  let path: string;
  try {
    if (decodeURIComponent(target).split("/").some(p => p === ".." || p === "." || /[\p{Cc}]/u.test(p))) throw denied();
    path = fileURLToPath(destination);
  } catch { throw denied(); }
  const name = basename(path);
  const mime = mimeTypeForFilename(name);
  if (inline && !isSafeInlineImageMime(mime)) throw denied();
  // Only this read may use the selected file's parent. Never add it to the session roots.
  const allowed = roots.filter(isAbsolute);
  for (const [index, root] of (selected ? [...allowed, dirname(path)] : allowed).entries()) {
    const privatePreview = index === allowed.length;
    const part = relative(root, path);
    if (!part || isAbsolute(part) || (!privatePreview && part.split(sep).some(p => p.startsWith(".")))) continue;
    let handle: FileHandle | undefined;
    try {
      const expected = resolve(await realpath(root), part);
      if (await realpath(path) !== expected) throw denied();
      handle = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== expected) throw denied();
      const current = await pathStat(expected);
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw denied();
      return {
        handle,
        path: expected,
        name,
        mime,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
        privatePreview,
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if (error instanceof ServiceError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ServiceError(404, "File not found");
      throw denied();
    }
  }
  throw denied();
}

export async function reopenVerifiedFile(target: {
  path: string;
  dev: number;
  ino: number;
}): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle | undefined;
  try {
    if (await realpath(target.path) !== target.path) throw denied();
    handle = await open(target.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== target.dev || stat.ino !== target.ino) {
      throw denied();
    }
    const current = await pathStat(target.path);
    if (current.dev !== target.dev || current.ino !== target.ino) throw denied();
    return { handle, size: stat.size };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof ServiceError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ServiceError(404, "File not found");
    throw denied();
  }
}

export async function readMessageFile(
  content: string,
  url: string,
  roots: string[],
  inline: boolean,
  localOpen = false,
) {
  const file = await openMessageFile(content, url, roots, inline, localOpen);
  try {
    if (file.size > maxChatAttachmentBytes) throw new ServiceError(413, "File exceeds attachment limit");
    const buffer = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw denied();
      offset += bytesRead;
    }
    if (inline && !imageSignature(file.mime, buffer)) throw denied();
    return { name: file.name, mime: file.mime, buffer, privatePreview: file.privatePreview };
  } finally {
    await file.handle.close().catch(() => undefined);
  }
}
