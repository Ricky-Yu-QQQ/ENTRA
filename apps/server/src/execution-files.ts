import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RunArtifacts, ThreadScope } from "@entra/core";
import type { FastifyReply } from "fastify";

export interface ExecutionFiles {
  store: RunArtifacts;
  // Grants are issued by the host for immutable bytes, not by the runner.
  grant: (
    scope: ThreadScope,
    id: string,
    use: "result" | "download",
  ) => string | undefined;
  maxBytes: (scope: ThreadScope) => number;
}

export function resultFiles(
  db: DatabaseSync,
  files: ExecutionFiles,
  scope: ThreadScope,
  authorize: (s: ThreadScope) => boolean,
) {
  const read = (s: ThreadScope, id: string, use: "result" | "download") => {
    if (!authorize(s)) return;
    const digest = files.grant(s, id, use);
    if (!digest) return;
    try {
      const value = files.store.read(id);
      const { artifact, content } = value;
      if (
        artifact.id === id &&
        artifact.path === id + "/content" &&
        artifact.sizeBytes === content.length &&
        createHash("sha256").update(content).digest("hex") === digest
      )
        return value;
    } catch {
      return;
    }
  };
  const links =
    db.prepare(`SELECT DISTINCT f.file_id,f.name FROM delivery_items i
   JOIN deliveries d ON d.id=i.delivery_id AND d.state='closed'
   JOIN result_attachments f ON f.message_id=i.message_id
   WHERE d.id=? AND d.conversation_id=?`);
  const deliveries =
    db.prepare(`SELECT DISTINCT i.delivery_id FROM delivery_items i
    JOIN result_attachments f ON f.message_id=i.message_id WHERE f.file_id=?`);
  const selected = (key: string, only?: string) =>
    links.all(key, scope.conversationId).flatMap((row) => {
      const id = String(row.file_id);
      if (only && only !== id) return [];
      const value = read(scope, id, "download");
      return value && value.artifact.name === row.name ? [value] : [];
    });
  return {
    resolve: (s: ThreadScope, id: string) => read(s, id, "result")?.artifact,
    maxBytes: (s: ThreadScope) => files.maxBytes(s),
    refs: (key: string) => selected(key).map((v) => v.artifact),
    download: (id: string, visible: (key: string) => unknown) => {
      for (const row of deliveries.all(id)) {
        const key = String(row.delivery_id);
        if (visible(key)) return selected(key, id)[0];
      }
    },
  };
}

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
