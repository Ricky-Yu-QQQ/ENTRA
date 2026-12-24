import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  EditedBySchema, MemoryItemSchema, type EditedBy, type MemoryItem, type MemorySource,
} from "@entra/contracts";
import {
  EntraDatabase, LocalFileStore, MemoryVersionConflictError as StorageVersionConflictError, type MemoryFilter,
} from "@entra/storage";
import { dreamForgetMarkers, recordMemoryForget } from "./memory-forget.js";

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

type NoteRef = { memoryId: string; expectedVersion: number };
type NoteWrite = { title: string; content: string; sourceMessageId: string; requestId: string; target?: NoteRef; merge?: NoteRef[] };

export class MemoryService {
  noteQuota(context: MemoryAccessContext) {
    if (!context.agentId) throw new MemoryAccessError("Missing Bot");
    const notes = this.listMemories(context, { scope: "agent.private", ownerId: context.agentId, type: "note" });
    const bytes = notes.reduce((sum, note) => sum + Buffer.byteLength(note.title + note.content), 0);
    const count = notes.length;
    return { count, bytes, maxCount: 200, maxBytes: 65536, maxItemBytes: 2048,
      promptInjectedBytes: null, hint: count >= 150 || bytes >= 49152 ? "Merge or forget low-value private notes." : undefined };
  }

  autonomousIds(agent: string) {
    return new Set(this.database.sqlite.prepare("SELECT DISTINCT memory_id FROM private_note_requests WHERE agent=?")
      .all(agent).map(row=>String(row.memory_id)));
  }

  isAutonomous(context: MemoryAccessContext, id: string) {
    const note = this.getMemory(context, id);
    return note?.ownerId === context.agentId && note?.scope === "agent.private" && note.editedBy === "agent" &&
      note.type === "note" && !!this.database.sqlite.prepare("SELECT 1 FROM private_note_requests WHERE memory_id=? AND agent=?").get(id, note.ownerId);
  }

  forgetNote(context: MemoryAccessContext, ref: NoteRef) {
    return this.database.transaction(() => {
      if (!this.isAutonomous(context, ref.memoryId)) throw new MemoryAccessError("Protected note");
      const previous = this.requireWritableMemory(context,ref.memoryId,ref.expectedVersion,"agent");
      // Housekeeping removes the row, not the user's right to reuse its source.
      this.database.deleteMemory(previous.id,ref.expectedVersion);
      this.queueMirror(previous);
      return { forgotten: ref.memoryId, quota: this.noteQuota(context) };
    });
  }

  saveNote(context: MemoryAccessContext, conversationId: string, floor: number, input: NoteWrite) {
    return this.database.transaction(() => {
      const { sourceMessageId, requestId, title, content, target, merge = [] } = input;
      const agent = context.agentId;
      const message = this.database.getMessage(sourceMessageId);
      if (!agent || this.database.getConversation(conversationId)?.agentId !== agent ||
          message?.conversationId !== conversationId || message.seq <= floor || message.role !== "user" ||
          this.database.isHiddenBackgroundWaitPrompt(message.id))
        throw new MemoryAccessError("Invalid user message source");
      const digest = hash(JSON.stringify([conversationId,input]));
      const db = this.database.sqlite;
      const prior = db.prepare("SELECT * FROM private_note_requests WHERE agent=? AND request=?").get(agent,requestId);
      if (prior) {
        if (prior.digest !== digest) throw new MemoryAccessError("Request ID conflict");
        return JSON.parse(String(prior.result)) as {id:string;version:number;created:boolean;quota:ReturnType<MemoryService["noteQuota"]>};
      }
      const forgotten = dreamForgetMarkers(this.database,agent,{scope:"agent.private",ownerId:agent});
      if (forgotten.messages.has(message.id) || forgotten.hasContent(content)) throw new MemoryAccessError("Forgotten source");
      const before = this.noteQuota(context);
      if (Buffer.byteLength(title + content) > before.maxItemBytes) throw new MemoryAccessError("Item exceeds quota: 2048 bytes");
      if (merge.length && !target) throw new MemoryAccessError("Merge requires a target");
      const refs = target ? [target,...merge] : [];
      if (new Set(refs.map(ref=>ref.memoryId)).size !== refs.length) throw new MemoryAccessError("Duplicate merge ID");
      const sources: MemoryCitation[] = [{ transcriptId: conversationId, messageId: message.id, quote: message.content.slice(0, 240) }];
      for (const ref of refs) {
        const note = this.getMemory(context,ref.memoryId);
        if (!note || note.version !== ref.expectedVersion || !this.isAutonomous(context,note.id))
          throw new MemoryAccessError("Changed or protected note");
        for (const source of note.sources) if (!sources.some(item=>item.messageId===source.messageId)) sources.push(source);
      }
      for (const ref of merge) this.forgetNote(context,ref);
      const data = { title,content,sources,editedBy:"agent" as const };
      const saved = target ? this.replaceMemory(context,target.memoryId,target.expectedVersion,data,before.bytes)
        : this.createMemory(context,{...data,scope:"agent.private",ownerId:agent,type:"note"});
      const quota = this.noteQuota(context);
      if (quota.count > Math.max(before.count,quota.maxCount) || quota.bytes > Math.max(before.bytes,quota.maxBytes))
        throw new MemoryAccessError("Memory quota full. Merge or forget a note. "+JSON.stringify(before));
      const result = { id:saved.id,version:saved.version,created:!target,quota };
      db.prepare("INSERT INTO private_note_requests VALUES (?,?,?,?,?)").run(agent,requestId,digest,saved.id,JSON.stringify(result));
      return result;
    });
  }

  constructor(private readonly database: EntraDatabase, private readonly files: LocalFileStore) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS private_note_requests(
        agent TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, memory_id TEXT NOT NULL,
        result TEXT NOT NULL, PRIMARY KEY(agent,request));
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

  private enforceCapacity(context: MemoryAccessContext, item: CreateMemoryInput, old?: MemoryItem, beforeBytes?:number) {
    if (item.scope !== "agent.private" || item.type !== "note" || !item.editedBy || item.editedBy==="user") return;
    const quota = this.noteQuota({...context,agentId:item.ownerId});
    const bytes = Buffer.byteLength(item.title + item.content);
    const previous = old?.type==="note" ? Buffer.byteLength(old.title+old.content) : 0;
    if (bytes > quota.maxItemBytes || (old?.type !== "note" && quota.count >= quota.maxCount) ||
        (quota.bytes+bytes-previous>Math.max(beforeBytes ?? quota.bytes,quota.maxBytes)))
      throw new MemoryAccessError("Memory quota exceeded. Merge or forget lower-value notes first. "+JSON.stringify(quota));
  }

  createMemory(context: MemoryAccessContext, input: CreateMemoryInput): MemoryItem {
    return this.database.transaction(() => {
      if (!this.canAccess(context, input)) throw new MemoryAccessError("Memory scope or owner is outside the caller's access");
      const now = new Date().toISOString();
      this.enforceCapacity(context,input);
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
    return this.replaceMemory(context,id,expectedVersion,input);
  }

  private replaceMemory(context:MemoryAccessContext,id:string,expectedVersion:number,input:UpdateMemoryInput,beforeBytes?:number):MemoryItem {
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
      this.enforceCapacity(context,next,previous,beforeBytes);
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
      // Protect forgotten sources against delayed proposals and subsequent extraction.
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
