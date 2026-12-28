import { constants } from "node:fs";
import { open, realpath, stat as pathStat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { maxChatAttachmentBytes } from "@entra/contracts";
import { ServiceError } from "@entra/core";

const types: Record<string,string> = {
  png:"image/png", jpg:"image/jpeg", jpeg:"image/jpeg", gif:"image/gif", webp:"image/webp", avif:"image/avif",
  mp4:"video/mp4", webm:"video/webm", mov:"video/quicktime", ogv:"video/ogg",
  mp3:"audio/mpeg", wav:"audio/wav", m4a:"audio/mp4", aac:"audio/aac", ogg:"audio/ogg",
  md:"text/markdown", txt:"text/plain", json:"application/json", pdf:"application/pdf",
};
const denied = () => new ServiceError(403,"File access denied");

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

export async function readMessageFile(content:string, url:string, roots:string[], inline:boolean, localOpen = false) {
  const selected = localOpen && !inline;
  if (!content.includes("]("+url+")") && !content.includes("](<"+url+">)")) throw denied();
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
  const extension = extname(name).slice(1).toLowerCase();
  const mime = Object.hasOwn(types,extension) ? types[extension] : "application/octet-stream";
  if (inline && !mime.startsWith("image/")) throw denied();
  // Only this read may use the selected file's parent. Never add it to the session roots.
  const allowed = roots.filter(isAbsolute);
  for (const [index,root] of (selected ? [...allowed,dirname(path)] : allowed).entries()) {
    const privatePreview = index === allowed.length;
    const part = relative(root,path);
    if (!part || isAbsolute(part) || (!privatePreview && part.split(sep).some(p => p.startsWith(".")))) continue;
    try {
      const expected = resolve(await realpath(root),part);
      if (await realpath(path) !== expected) throw denied();
      const file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== expected) throw denied();
        const current = await pathStat(expected);
        if (current.dev !== stat.dev || current.ino !== stat.ino) throw denied();
        if (stat.size > maxChatAttachmentBytes) throw new ServiceError(413,"File exceeds attachment limit");
        const buffer = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < buffer.length) {
          const {bytesRead} = await file.read(buffer,offset,buffer.length-offset,offset);
          if (!bytesRead) throw denied();
          offset += bytesRead;
        }
        if (inline && !imageSignature(mime,buffer)) throw denied();
        return {name,mime,buffer,privatePreview};
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ServiceError(404,"File not found");
      throw denied();
    }
  }
  throw denied();
}
