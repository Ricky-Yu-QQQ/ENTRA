import type { RunArtifacts } from "@entra/core";
import type { FastifyReply } from "fastify";

export function sendArtifact(
  reply: FastifyReply,
  { artifact, content }: ReturnType<RunArtifacts["read"]>,
  encoding?: string,
) {
  reply.header("Cache-Control", "no-store");
  if (encoding === "base64") return { content: content.toString("base64") };
  return reply
    .type(artifact.mimeType)
    .header("Content-Disposition", "attachment")
    .header("X-Content-Type-Options", "nosniff")
    .send(content);
}
