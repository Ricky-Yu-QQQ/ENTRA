import { createHash } from "node:crypto";
import type { MemoryItem } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import type { MemoryLocation } from "./memory-service.js";

function contentFingerprint(content: string): string {
  const normalized = content.normalize("NFKC").trim().replace(/\s+/gu, " ")
    .toLowerCase().replace(/[.!?。]+$/u, "").trimEnd();
  return normalized ? createHash("sha256").update(normalized).digest("hex") : "";
}

export function recordMemoryForget(database: EntraDatabase, memory: MemoryItem): void {
  const add = database.sqlite.prepare(`
    INSERT INTO memory_forget_markers (scope, owner_id, kind, value)
    VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  const fingerprint = contentFingerprint(memory.content);
  if (fingerprint) add.run(memory.scope, memory.ownerId, "content", fingerprint);
  for (const source of memory.sources) {
    if (source.messageId) {
      add.run(memory.scope, memory.ownerId, "message", source.messageId);
    } else if (source.quote.trim()) {
      // Older citations may record only the transcript and quote.
      for (const message of database.listMessages(source.transcriptId)) {
        if (message.content.includes(source.quote)) add.run(memory.scope, memory.ownerId, "message", message.id);
      }
    }
  }
}

export function dreamForgetMarkers(database: EntraDatabase, agentId: string, destination: MemoryLocation) {
  // A Bot's forgotten private facts cannot be relearned from its chats into a shared scope.
  const rows = database.sqlite.prepare(`
    SELECT kind, value FROM memory_forget_markers
    WHERE (scope = ? AND owner_id = ?) OR (scope = 'agent.private' AND owner_id = ?)
  `).all(destination.scope, destination.ownerId, agentId) as { kind: "content" | "message"; value: string }[];
  const content = new Set<string>(), messages = new Set<string>();
  for (const { kind, value } of rows) (kind === "content" ? content : messages).add(value);
  return {
    messages,
    hasContent: (text: string) => content.size > 0 && content.has(contentFingerprint(text)),
  };
}
