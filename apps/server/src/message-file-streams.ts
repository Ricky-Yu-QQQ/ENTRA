import { randomUUID } from "node:crypto";

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export interface MessageFileStreamEntry {
  id: string;
  path: string;
  dev: number;
  ino: number;
  name: string;
  mimeType: string;
  sizeBytes: number;
  privatePreview: boolean;
  runId: string;
  conversationId?: string;
  expiresAt: number;
}

export interface MessageFileStreamDescriptor {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  privatePreview: boolean;
  streamPath: string;
  expiresAt: string;
}

export interface MessageFileStreamRegistryOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

export class MessageFileStreamRegistry {
  private readonly entries = new Map<string, MessageFileStreamEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: MessageFileStreamRegistryOptions = {}) {
    this.maxEntries = options.maxEntries ?? 64;
    this.ttlMs = options.ttlMs ?? 15 * 60 * 1000;
    this.now = options.now ?? Date.now;
  }

  register(input: Omit<MessageFileStreamEntry, "id" | "expiresAt">): MessageFileStreamDescriptor {
    const current = this.now();
    this.prune(current);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const id = randomUUID();
    const expiresAt = current + this.ttlMs;
    this.entries.set(id, { ...input, id, expiresAt });
    return {
      id,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      privatePreview: input.privatePreview,
      streamPath: `/api/message-files/streams/${id}`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  get(id: string): MessageFileStreamEntry | undefined {
    if (!uuidPattern.test(id)) return undefined;
    const key = id.toLowerCase();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const current = this.now();
    if (entry.expiresAt <= current) {
      this.entries.delete(key);
      return undefined;
    }
    entry.expiresAt = current + this.ttlMs;
    return entry;
  }

  delete(id: string): boolean {
    if (!uuidPattern.test(id)) return false;
    return this.entries.delete(id.toLowerCase());
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}
