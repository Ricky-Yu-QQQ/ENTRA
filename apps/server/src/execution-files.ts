import { constants } from "node:fs";
import { open, stat as pathStat } from "node:fs/promises";
import { ArtifactRefSchema, maxChatAttachmentBytes } from "@entra/contracts";
import { ServiceError, type RunArtifacts } from "@entra/core";
import type { LocalFileStore } from "@entra/storage";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sendBufferRange, sendFileHandleRange } from "./range-stream.js";

const artifactIdPattern = /^[a-f0-9-]{36}$/u;
const notFound = () => new ServiceError(404, "Artifact was not found");

export function sendArtifact(
  reply: FastifyReply,
  { artifact, content }: ReturnType<RunArtifacts["read"]>,
  encoding?: string,
  request?: FastifyRequest,
) {
  if (encoding === "base64") {
    reply.header("Cache-Control", "no-store");
    return { content: content.toString("base64") };
  }
  return sendBufferRange(request, reply, { buffer: content, mimeType: artifact.mimeType });
}

export async function sendStoredArtifact(
  request: FastifyRequest,
  reply: FastifyReply,
  files: LocalFileStore,
  id: string,
  encoding?: string,
) {
  if (!artifactIdPattern.test(id)) throw notFound();
  let artifact;
  let contentPath: string;
  try {
    artifact = ArtifactRefSchema.parse(JSON.parse(files.readText("artifacts", `${id}/metadata.json`)));
    contentPath = files.resolvePath("artifacts", `${id}/content`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound();
    throw error;
  }
  let handle;
  try {
    handle = await open(contentPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound();
    throw notFound();
  }
  let stat;
  try {
    stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw notFound();
    const current = await pathStat(contentPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw notFound();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error instanceof ServiceError ? error : notFound();
  }
  if (encoding === "base64") {
    try {
      reply.header("Cache-Control", "no-store");
      if (request.method === "HEAD") return reply.code(200).send();
      if (stat.size > maxChatAttachmentBytes) {
        throw new ServiceError(413, "Artifact exceeds base64 encoding limit");
      }
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) throw notFound();
        offset += bytesRead;
      }
      return { content: buffer.toString("base64") };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  return sendFileHandleRange(request, reply, {
    handle,
    size: stat.size,
    mimeType: artifact.mimeType,
  });
}
