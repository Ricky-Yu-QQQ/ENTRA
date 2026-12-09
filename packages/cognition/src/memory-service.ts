import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  EditedBySchema, MemoryItemSchema, type EditedBy, type MemoryItem, type MemorySource,
} from "@entra/contracts";
import {
  EntraDatabase, LocalFileStore, MemoryVersionConflictError as StorageVersionConflictError, type MemoryFilter,
} from "@entra/storage";
import { recordMemoryForget } from "./memory-forget.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** The caller binds these IDs to the authenticated user and, when acting for an agent, that agent. */
export interface MemoryAccessContext {
  userId: string;
  agentId?: string;
  /** Bound by callers acting on a conversation. Project access comes from that saved conversation. */
  conversationId?: string;
}

export type MemoryLocation = Pick<MemoryItem, "scope" | "ownerId">;
export type MemoryCitation = Pick<MemorySource, "transcriptId" | "messageId" | "quote">;

export type CreateMemoryInput = MemoryLocation & Pick<MemoryItem, "type" | "title" | "content">
  & Partial<Pick<MemoryItem, "id" | "editedBy" | "confidence">>
  & { sources?: readonly MemoryCitation[] };

export type UpdateMemoryInput = Partial<Pick<MemoryItem, "type" | "title" | "content" | "editedBy" | "confidence">>
  & { sources?: readonly MemoryCitation[] };

export class MemoryVersionConflictError extends StorageVersionConflictError {
  readonly statusCode = 409;
}

export class MemoryAccessError extends Error {
  readonly statusCode = 403;
}

export class MemoryUserPrecedenceError extends Error {
  readonly statusCode = 409;
}

export class MemoryService {
  constructor(private readonly database: EntraDatabase, private readonly files: LocalFileStore) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cognition_memory_mirrors (
        relative_path TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL
      )
    `);
    this.database.afterCommit(() => this.tryFlushMemoryMirrors());
  }

  authorizedOwners({ userId, agentId, conversationId }: MemoryAccessContext): MemoryLocation[] {
    if (!userId) return [];
    const conversation = conversationId === undefined ? undefined : this.database.getConversation(conversationId);
    if (conversationId !== undefined && (!conversation || conversation.agentId !== agentId)) return [];
    if (agentId === undefined) return [{ scope: "user.public", ownerId: userId }];

    const agent = this.database.getAgent(agentId);
    if (!agent) return [];
    const owners: MemoryLocation[] = [];
    if (agent.memoryScopes.includes("user.public")) owners.push({ scope: "user.public", ownerId: userId });
    if (agent.projectId && (!conversation || conversation.projectId === agent.projectId) && agent.memoryScopes.includes("project.shared")) {
      owners.push({ scope: "project.shared", ownerId: agent.projectId });
    }
    if (agent.memoryScopes.includes("agent.private")) owners.push({ scope: "agent.private", ownerId: agent.id });
    return owners;
  }

  getMemory(context: MemoryAccessContext, id: string): MemoryItem | undefined {
    const memory = this.database.getMemory(id);
    return memory && this.canAccess(context, memory) ? memory : undefined;
  }

  listMemories(context: MemoryAccessContext, filter: MemoryFilter = {}): MemoryItem[] {
    const results = this.findMemories(context, filter, (scoped) => this.database.listMemories(scoped));
    results.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    return results.slice(0, filter.limit);
  }

  searchMemories(context: MemoryAccessContext, query: string, filter: MemoryFilter = {}): MemoryItem[] {
    return this.findMemories(context, filter, (scoped) => this.database.searchMemories(query, scoped))
      .slice(0, filter.limit);
  }

  createMemory(context: MemoryAccessContext, input: CreateMemoryInput): MemoryItem {
    return this.database.transaction(() => {
      if (!this.canAccess(context, input)) throw new MemoryAccessError("Memory scope or owner is outside the caller's access");
      const now = new Date().toISOString();
      const id = input.id ?? randomUUID();
      const memory = this.database.createMemory(MemoryItemSchema.parse({
        id, scope: input.scope, ownerId: input.ownerId, type: input.type, title: input.title, content: input.content,
        editedBy: input.editedBy ?? "user", confidence: input.confidence ?? 1, version: 1,
        createdAt: now, updatedAt: now, sources: this.citations(id, input.sources ?? [], now),
      }));
      this.queueMirror(memory);
      return memory;
    });
  }

  updateMemory(context: MemoryAccessContext, id: string, expectedVersion: number, input: UpdateMemoryInput): MemoryItem {
    return this.database.transaction(() => {
      const editedBy = EditedBySchema.parse(input.editedBy ?? "user");
      const previous = this.requireWritableMemory(context, id, expectedVersion, editedBy);
      const now = new Date().toISOString();
      const next = MemoryItemSchema.parse({
        ...previous, editedBy, updatedAt: now,
        type: input.type ?? previous.type,
        title: input.title ?? previous.title,
        content: input.content ?? previous.content,
        confidence: input.confidence ?? previous.confidence,
        sources: input.sources === undefined ? previous.sources : this.citations(id, input.sources, now),
      });
      const memory = this.database.updateMemory(id, expectedVersion, {
        editedBy, updatedAt: now, type: next.type, title: next.title, content: next.content,
        confidence: next.confidence, sources: input.sources === undefined ? undefined : next.sources,
      });
      this.queueMirror(memory);
      return memory;
    });
  }

  deleteMemory(context: MemoryAccessContext, id: string, expectedVersion: number, editedBy: EditedBy = "user"): void {
    this.database.transaction(() => {
      const editor = EditedBySchema.parse(editedBy);
      const previous = this.requireWritableMemory(context, id, expectedVersion, editor);
      this.database.deleteMemory(id, expectedVersion);
      // The agent tool calls this only after the user approves the deletion.
      if (editor !== "dream") recordMemoryForget(this.database, previous);
      this.queueMirror(previous);
    });
  }

  /** Replay pending mirrors after a filesystem failure. SQLite remains the source of truth. */
  flushMemoryMirrors(): void {
    if (this.database.sqlite.isTransaction) {
      this.database.afterCommit(() => this.flushMemoryMirrors());
      return;
    }
    const errors = this.database.transaction(() => {
      const pending = this.database.sqlite.prepare("SELECT memory_id, relative_path FROM cognition_memory_mirrors").all();
      const removePending = this.database.sqlite.prepare("DELETE FROM cognition_memory_mirrors WHERE relative_path = ?");
      const errors: unknown[] = [];
      for (const { memory_id, relative_path } of pending as { memory_id: string; relative_path: string }[]) {
        const memory = this.database.getMemory(memory_id);
        const exists = memory && this.mirrorPath(memory) === relative_path;
        try {
          if (exists) {
            this.files.write("memories", relative_path, this.markdown(memory));
          } else {
            this.files.remove("memories", relative_path);
          }
        } catch (error) {
          if (exists || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            errors.push(error);
            continue;
          }
        }
        removePending.run(relative_path);
      }
      return errors;
    });
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Could not synchronize memory mirrors");
  }

  private findMemories(
    context: MemoryAccessContext, filter: MemoryFilter, find: (scoped: MemoryFilter) => MemoryItem[],
  ): MemoryItem[] {
    if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 0)) {
      throw new RangeError("Memory limit must be a nonnegative integer");
    }
    return this.authorizedOwners(context)
      .filter(({ scope, ownerId }) => (filter.scope === undefined || scope === filter.scope)
        && (filter.ownerId === undefined || ownerId === filter.ownerId))
      .flatMap((owner) => find({ ...filter, ...owner }));
  }

  private canAccess(context: MemoryAccessContext, location: MemoryLocation): boolean {
    return this.authorizedOwners(context).some(({ scope, ownerId }) => scope === location.scope && ownerId === location.ownerId);
  }

  private requireWritableMemory(
    context: MemoryAccessContext, id: string, expectedVersion: number, editedBy: EditedBy,
  ): MemoryItem {
    const memory = this.getMemory(context, id);
    if (!memory || memory.version !== expectedVersion) {
      throw new MemoryVersionConflictError(id, expectedVersion, memory?.version);
    }
    if (editedBy !== "user" && memory.editedBy === "user") {
      throw new MemoryUserPrecedenceError(`Memory ${id} was edited by the user`);
    }
    return memory;
  }

  private citations(id: string, sources: readonly MemoryCitation[], recordedAt: string): MemorySource[] {
    return sources.map(({ transcriptId, messageId, quote }) => ({
      id: randomUUID(), memoryId: id, transcriptId, messageId, quote, recordedAt,
    }));
  }

  private queueMirror(memory: MemoryItem): void {
    this.database.sqlite.prepare(`
      INSERT INTO cognition_memory_mirrors (memory_id, relative_path) VALUES (?, ?)
      ON CONFLICT (relative_path) DO NOTHING
    `).run(memory.id, this.mirrorPath(memory));
    this.database.afterCommit(() => this.tryFlushMemoryMirrors());
  }

  private mirrorPath({ id, scope, ownerId }: MemoryItem): string {
    return `${scope}/${hash(ownerId)}/${hash(id)}.md`;
  }

  private tryFlushMemoryMirrors(): void {
    try {
      this.flushMemoryMirrors();
    } catch {
      // The committed queue is retried on startup, on subsequent writes, or through flushMemoryMirrors.
    }
  }

  private markdown({ title, content, sources, ...metadata }: MemoryItem): string {
    const frontmatter = Object.entries(metadata).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
    const citations = sources.length
      ? `\n\n## Sources\n${sources.map(({ transcriptId, messageId, quote }) =>
        `- ${JSON.stringify(transcriptId)}${messageId ? ` / ${JSON.stringify(messageId)}` : ""}: ${JSON.stringify(quote)}`,
      ).join("\n")}`
      : "";
    return `---\n${frontmatter}\n---\n\n# ${title.replace(/[\r\n]+/gu, " ")}\n\n${content}${citations}\n`;
  }
}

export interface AuthoritativeProjectRule {
  readonly path: string;
  readonly content: string;
  readonly version: string;
}

export class AuthoritativeProjectRules {
  private readonly paths: readonly string[];

  constructor(private readonly workspacePath: string, paths: readonly string[] = ["AGENTS.md", "docs/ARCHITECTURE.md"]) {
    this.paths = [...paths];
  }

  load(): readonly AuthoritativeProjectRule[] {
    const workspace = realpathSync(this.workspacePath);
    const rules: AuthoritativeProjectRule[] = [];
    for (const path of this.paths) {
      const target = resolve(workspace, path);
      if (isAbsolute(path) || !this.isInside(workspace, target)) {
        throw new Error(`Project rule path escapes the workspace: ${path}`);
      }
      let canonical: string;
      try {
        canonical = realpathSync(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!this.isInside(workspace, canonical) || !statSync(canonical).isFile()) {
        throw new Error(`Project rule must be a regular file inside the workspace: ${path}`);
      }
      const bytes = readFileSync(canonical);
      rules.push(Object.freeze({
        path, content: bytes.toString("utf8"), version: createHash("sha256").update(bytes).digest("hex"),
      }));
    }
    return Object.freeze(rules);
  }

  private isInside(workspace: string, path: string): boolean {
    const entry = relative(workspace, path);
    return !!entry && entry !== ".." && !entry.startsWith(`..${sep}`) && !isAbsolute(entry);
  }
}
