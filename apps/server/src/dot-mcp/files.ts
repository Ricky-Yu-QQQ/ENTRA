import { get } from "node:https";
import { maxChatAttachmentBytes, maxChatAttachments, maxChatAttachmentTotalBytes } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import { z } from "zod";
import { publicDestination } from "./webhook.js";

export type Attachment = { name: string; mimeType: string; content: Buffer };
const file = z.object({
  file_id: z.string().min(1).max(256),
  download_url: z.string().url().max(8192).startsWith("https://"),
  file_name: z.string().min(1).max(160).regex(/^[^\p{Cc}/\\]+$/u).refine(v => ![".", "..", ""].includes(v.trim())).optional(),
  mime_type: z.string().max(100).regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u).optional(),
}).strict();
export const fileReply = z.object({
  messageId: z.string().uuid(), text: z.string().trim().max(16000),
  files: z.array(file).min(1).max(maxChatAttachments),
}).strict();
export const textFileReply = z.object({
  messageId: z.string().uuid(), text: z.string().trim().max(16000),
  filename: z.string().trim().max(160).regex(/^[^\p{Cc}/\\]+\.txt$/iu),
  content: z.string().min(1).max(12000),
}).strict();

export const fileTools = [
  { name: "entra_reply_text_file", description: "Create and attach a small UTF-8 .txt file from literal content when a native file is unavailable. Completes this message.",
    inputSchema: { type: "object", properties: { messageId: { type: "string" }, text: { type: "string" },
      filename: { type: "string" }, content: { type: "string", maxLength: 12000 } },
      required: ["messageId", "text", "filename", "content"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "entra_read_attachment", description: "Read a file attached to this pending message only. Start at byte offset 0. Follow nextOffset until null.",
    inputSchema: { type: "object", properties: { messageId: { type: "string" }, artifactId: { type: "string" },
      offset: { type: "integer", minimum: 0 } }, required: ["messageId", "artifactId"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: "entra_reply_files", description: "Reply once to an ENTRA direct, group or Bot message with files. Use instead of entra_reply.",
    inputSchema: { type: "object", properties: { messageId: { type: "string" }, text: { type: "string" },
      files: { type: "array", minItems: 1, maxItems: maxChatAttachments, items: { type: "object",
        properties: { download_url: { type: "string" }, file_id: { type: "string" }, mime_type: { type: "string" }, file_name: { type: "string" } },
        required: ["download_url", "file_id"], additionalProperties: false } } },
      required: ["messageId", "text", "files"], additionalProperties: false },
    _meta: { "openai/fileParams": ["files"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
];

export async function download(url: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  const target = new URL(url);
  const { address, family } = await publicDestination(target, signal);
  return new Promise((resolve, reject) => {
    get(target, { agent: false, signal, family, lookup: (_host, _opts, done) => done(null, address, family) }, res => {
      res.on("error", reject);
      if (res.statusCode !== 200) return res.destroy(Error("File unavailable"));
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) res.destroy(Error("File too large"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    }).on("error", reject);
  });
}

export async function fetchAttachments(files: z.infer<typeof fileReply>["files"], read = download) {
  const result: Attachment[] = [];
  let remaining = maxChatAttachmentTotalBytes;
  const signal = AbortSignal.timeout(20000);
  for (const f of files) {
    const limit = Math.min(remaining, maxChatAttachmentBytes);
    const content = await read(f.download_url, limit, signal).catch(() => {
      throw new ServiceError(400, "Could not download attachment. Check size and expiration.");
    });
    if (!content.length || content.length > limit) throw new ServiceError(400, "Invalid attachment size");
    remaining -= content.length;
    result.push({ name: f.file_name ?? "attachment-" + (result.length + 1), mimeType: f.mime_type ?? "application/octet-stream", content });
  }
  return result;
}
