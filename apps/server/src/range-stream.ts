import type { FileHandle } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";

export type ByteRangeResult =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number; length: number; totalSize: number }
  | { kind: "unsatisfiable"; totalSize: number };

function parseSingleRange(spec: string, totalSize: number): ByteRangeResult {
  const match = /^(\d*)-(\d*)$/u.exec(spec.trim());
  if (!match) return { kind: "unsatisfiable", totalSize };
  const [, startStr, endStr] = match;
  if ((!startStr && !endStr) || totalSize === 0) {
    return { kind: "unsatisfiable", totalSize };
  }
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable", totalSize };
    }
    const start = Math.max(0, totalSize - suffix);
    const end = totalSize - 1;
    return { kind: "partial", start, end, length: end - start + 1, totalSize };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "unsatisfiable", totalSize };
  }
  if (!endStr) {
    const end = totalSize - 1;
    return { kind: "partial", start, end, length: end - start + 1, totalSize };
  }
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: "unsatisfiable", totalSize };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: "partial", start, end, length: end - start + 1, totalSize };
}

export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ByteRangeResult {
  if (!rangeHeader) return { kind: "full" };
  const trimmed = rangeHeader.trim();
  if (!trimmed) return { kind: "full" };
  const match = /^bytes=(.+)$/iu.exec(trimmed);
  if (!match) return { kind: "unsatisfiable", totalSize };
  const spec = match[1]!;
  if (spec.includes(",")) {
    const parts = spec.split(",");
    for (const part of parts) {
      if (parseSingleRange(part, totalSize).kind === "unsatisfiable") {
        return { kind: "unsatisfiable", totalSize };
      }
    }
    // RFC 9110 §14.2: a server that does not emit multipart/byteranges falls back to 200 full content.
    return { kind: "full" };
  }
  return parseSingleRange(spec, totalSize);
}

function setCommonHeaders(reply: FastifyReply, disposition: string) {
  reply
    .header("Cache-Control", "no-store")
    .header("Accept-Ranges", "bytes")
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Disposition", disposition);
}

export async function sendFileHandleRange(
  request: FastifyRequest,
  reply: FastifyReply,
  source: { handle: FileHandle; size: number; mimeType: string; disposition?: string },
) {
  let transferred = false;
  try {
    setCommonHeaders(reply, source.disposition ?? "attachment");
    const isHead = request.method === "HEAD";
    const range = parseByteRange(request.headers.range, source.size);
    if (range.kind === "unsatisfiable") {
      reply.code(416).header("Content-Range", `bytes */${source.size}`);
      return isHead ? reply.send() : reply.send({ message: "Range Not Satisfiable" });
    }
    if (range.kind === "partial") {
      reply
        .code(206)
        .type(source.mimeType)
        .header("Content-Range", `bytes ${range.start}-${range.end}/${source.size}`)
        .header("Content-Length", String(range.length));
      if (isHead) return reply.send();
      const stream = source.handle.createReadStream({
        start: range.start,
        end: range.end,
        autoClose: true,
      });
      transferred = true;
      return reply.send(stream);
    }
    reply
      .code(200)
      .type(source.mimeType)
      .header("Content-Length", String(source.size));
    if (isHead) return reply.send();
    if (source.size === 0) return reply.send(Buffer.alloc(0));
    const stream = source.handle.createReadStream({
      start: 0,
      end: source.size - 1,
      autoClose: true,
    });
    transferred = true;
    return reply.send(stream);
  } finally {
    if (!transferred) await source.handle.close().catch(() => undefined);
  }
}

export function sendBufferRange(
  request: FastifyRequest | undefined,
  reply: FastifyReply,
  source: { buffer: Buffer; mimeType: string; disposition?: string },
) {
  setCommonHeaders(reply, source.disposition ?? "attachment");
  const isHead = request?.method === "HEAD";
  const range = parseByteRange(request?.headers.range, source.buffer.length);
  if (range.kind === "unsatisfiable") {
    reply.code(416).header("Content-Range", `bytes */${source.buffer.length}`);
    return isHead ? reply.send() : reply.send({ message: "Range Not Satisfiable" });
  }
  if (range.kind === "partial") {
    reply
      .code(206)
      .type(source.mimeType)
      .header("Content-Range", `bytes ${range.start}-${range.end}/${source.buffer.length}`)
      .header("Content-Length", String(range.length));
    return isHead ? reply.send() : reply.send(source.buffer.subarray(range.start, range.end + 1));
  }
  reply
    .code(200)
    .type(source.mimeType)
    .header("Content-Length", String(source.buffer.length));
  return isHead ? reply.send() : reply.send(source.buffer);
}
