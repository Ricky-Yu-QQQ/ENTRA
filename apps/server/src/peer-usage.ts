import { WorkspaceItemIdSchema } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { PeerChatCache } from "@entra/storage";
import { z } from "zod";

export const PEER_USAGE_CACHE_TTL_MS = 10_000;
export const PEER_USAGE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const ConversationUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheHitUnavailable: z.boolean().default(false),
  contextUsed: z.number().int().nonnegative().nullish(),
  contextWindow: z.number().int().positive().nullish(),
});
export type ConversationUsage = z.infer<typeof ConversationUsageSchema>;

export const BatchConversationUsageRequestSchema = z.object({
  ids: z.array(WorkspaceItemIdSchema).min(1).max(100),
  fresh: z.boolean().optional(),
}).strict();

export const BatchConversationUsageResponseSchema = z.object({
  usages: z.record(WorkspaceItemIdSchema, ConversationUsageSchema),
  unavailableConversationIds: z.array(WorkspaceItemIdSchema).default([]),
});

const CachedUsageEntrySchema = z.object({
  usage: ConversationUsageSchema,
  fetchedAt: z.number().int().nonnegative(),
});

type WireApiRequest = {
  method: "GET" | "POST";
  resource: string;
  body?: Record<string, unknown>;
  admin: boolean;
};

export type PeerUsageContext = {
  workspace: string;
  hostId: string;
  accessScope: string;
  admin: boolean;
  isAuthorized(): boolean;
  isOnline(): boolean;
  callWire(req: WireApiRequest): Promise<unknown>;
};

type PeerUsageMatch =
  | { kind: "single"; conversationId: string; fresh: boolean }
  | { kind: "batch" };

type InFlightEntry = {
  workspace: string;
  hostId: string;
  accessScope: string;
  fresh: boolean;
  seq: number;
  promise: Promise<ConversationUsage | null>;
};

type GenerationSnapshot = {
  gen: number;
  hostGen: number;
  scopeGen: number;
};

const singleUsagePattern = /^conversations\/([\w.-]+)\/usage(?:\?(.*))?$/u;

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isBatchUnsupported(error: unknown): boolean {
  return error instanceof ServiceError && (
    error.statusCode === 404 ||
    (error.statusCode === 403 && error.message === "This operation is outside the workspace connection")
  );
}

export class PeerUsageRelay {
  private readonly cacheTtlMs: number;
  private readonly cacheMaxAgeMs: number;
  private readonly now: () => number;
  private generation = 0;
  private fetchSeq = 0;
  private readonly hostGenerations = new Map<string, number>();
  private readonly scopeGenerations = new Map<string, number>();
  private readonly lastAppliedSeq = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(
    private readonly cache: PeerChatCache,
    options?: { cacheTtlMs?: number; cacheMaxAgeMs?: number; now?: () => number },
  ) {
    this.cacheTtlMs = options?.cacheTtlMs ?? PEER_USAGE_CACHE_TTL_MS;
    this.cacheMaxAgeMs = options?.cacheMaxAgeMs ?? PEER_USAGE_CACHE_MAX_AGE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  clearAll(): void {
    this.generation++;
    this.inFlight.clear();
    this.lastAppliedSeq.clear();
  }

  clearHost(hostId: string): void {
    this.hostGenerations.set(hostId, (this.hostGenerations.get(hostId) ?? 0) + 1);
    for (const [key, entry] of this.inFlight) {
      if (entry.hostId === hostId) this.inFlight.delete(key);
    }
    for (const key of this.lastAppliedSeq.keys()) {
      if (JSON.parse(key)[1] === hostId) this.lastAppliedSeq.delete(key);
    }
  }

  clearScope(accessScope: string): void {
    this.scopeGenerations.set(accessScope, (this.scopeGenerations.get(accessScope) ?? 0) + 1);
    for (const [key, entry] of this.inFlight) {
      if (entry.accessScope === accessScope) this.inFlight.delete(key);
    }
    for (const key of this.lastAppliedSeq.keys()) {
      if (JSON.parse(key)[2] === accessScope) this.lastAppliedSeq.delete(key);
    }
    this.cache.clearScope("usage", accessScope);
  }

  matchResource(method: string, resource: string): PeerUsageMatch | undefined {
    if (method === "POST" && resource === "conversations/usage") return { kind: "batch" };
    if (method !== "GET") return;
    const match = singleUsagePattern.exec(resource);
    if (!match) return;
    const params = new URLSearchParams(match[2] ?? "");
    return { kind: "single", conversationId: match[1], fresh: params.get("fresh") === "1" };
  }

  async handle(
    ctx: PeerUsageContext,
    input: { method: string; resource: string; body?: unknown },
  ): Promise<unknown> {
    const matched = this.matchResource(input.method, input.resource);
    if (!matched) throw new ServiceError(400, "Invalid usage request");
    if (matched.kind === "single") {
      return this.handleSingle(ctx, matched.conversationId, matched.fresh);
    }
    return this.handleBatch(ctx, input.body);
  }

  private flightKey(ctx: PeerUsageContext, conversationId: string): string {
    return JSON.stringify([ctx.workspace, ctx.hostId, ctx.accessScope, conversationId]);
  }

  private cacheKey(ctx: PeerUsageContext, conversationId: string): string {
    return `${ctx.accessScope}:${conversationId}`;
  }

  private capture(ctx: PeerUsageContext): GenerationSnapshot {
    return {
      gen: this.generation,
      hostGen: this.hostGenerations.get(ctx.hostId) ?? 0,
      scopeGen: this.scopeGenerations.get(ctx.accessScope) ?? 0,
    };
  }

  private canWrite(ctx: PeerUsageContext, snap: GenerationSnapshot, key: string, seq: number): boolean {
    return (
      ctx.isAuthorized() &&
      snap.gen === this.generation &&
      snap.hostGen === (this.hostGenerations.get(ctx.hostId) ?? 0) &&
      snap.scopeGen === (this.scopeGenerations.get(ctx.accessScope) ?? 0) &&
      seq >= (this.lastAppliedSeq.get(key) ?? 0)
    );
  }

  private readCached(ctx: PeerUsageContext, conversationId: string): ConversationUsage | undefined {
    const key = this.cacheKey(ctx, conversationId);
    const raw = this.cache.read(ctx.workspace, ctx.hostId, "usage", key);
    if (raw === undefined) return;
    const parsed = CachedUsageEntrySchema.safeParse(raw);
    const age = parsed.success ? this.now() - parsed.data.fetchedAt : Infinity;
    if (!parsed.success || age > this.cacheMaxAgeMs || age < -60_000) {
      this.cache.delete(ctx.workspace, ctx.hostId, "usage", key);
      return;
    }
    return age <= this.cacheTtlMs ? parsed.data.usage : undefined;
  }

  private writeCached(ctx: PeerUsageContext, snap: GenerationSnapshot, conversationId: string, seq: number, usage: ConversationUsage): void {
    const fKey = this.flightKey(ctx, conversationId);
    if (!this.canWrite(ctx, snap, fKey, seq)) return;
    this.lastAppliedSeq.set(fKey, seq);
    try {
      this.cache.write(ctx.workspace, ctx.hostId, "usage", this.cacheKey(ctx, conversationId), {
        usage,
        fetchedAt: this.now(),
      });
    } catch { /* A failed cache write must not hide a successful remote read. */ }
  }

  private deleteCached(ctx: PeerUsageContext, snap: GenerationSnapshot, conversationId: string, seq: number): void {
    const fKey = this.flightKey(ctx, conversationId);
    if (!this.canWrite(ctx, snap, fKey, seq)) return;
    this.lastAppliedSeq.set(fKey, seq);
    try {
      this.cache.delete(ctx.workspace, ctx.hostId, "usage", this.cacheKey(ctx, conversationId));
    } catch { /* Ignore cache eviction write failures. */ }
  }

  private async handleSingle(ctx: PeerUsageContext, conversationId: string, fresh: boolean): Promise<ConversationUsage> {
    if (!ctx.isOnline()) {
      const raw = await ctx.callWire({
        method: "GET",
        resource: `conversations/${encodeURIComponent(conversationId)}/usage`,
        admin: ctx.admin,
      });
      return ConversationUsageSchema.parse(raw);
    }
    if (!fresh) {
      const cached = this.readCached(ctx, conversationId);
      if (cached) return cached;
    }
    const fKey = this.flightKey(ctx, conversationId);
    const existing = this.inFlight.get(fKey);
    if (existing && (!fresh || existing.fresh)) {
      const value = await existing.promise;
      if (value === null) throw new ServiceError(404, "Conversation unavailable.");
      return value;
    }
    const snap = this.capture(ctx);
    const seq = ++this.fetchSeq;
    const deferred = createDeferred<ConversationUsage | null>();
    deferred.promise.catch(() => {});
    const entry: InFlightEntry = {
      workspace: ctx.workspace,
      hostId: ctx.hostId,
      accessScope: ctx.accessScope,
      fresh,
      seq,
      promise: deferred.promise,
    };
    this.inFlight.set(fKey, entry);
    try {
      const raw = await ctx.callWire({
        method: "GET",
        resource: `conversations/${encodeURIComponent(conversationId)}/usage`,
        admin: ctx.admin,
      });
      const usage = ConversationUsageSchema.parse(raw);
      this.writeCached(ctx, snap, conversationId, seq, usage);
      deferred.resolve(usage);
      return usage;
    } catch (error) {
      if (error instanceof ServiceError && error.statusCode === 404) {
        this.deleteCached(ctx, snap, conversationId, seq);
        deferred.resolve(null);
      } else {
        if (error instanceof ServiceError && error.statusCode === 403) {
          this.deleteCached(ctx, snap, conversationId, seq);
        }
        deferred.reject(error);
      }
      throw error;
    } finally {
      if (this.inFlight.get(fKey) === entry) this.inFlight.delete(fKey);
    }
  }

  private async handleBatch(ctx: PeerUsageContext, body: unknown): Promise<{
    usages: Record<string, ConversationUsage>;
    unavailableConversationIds: string[];
  }> {
    const parsed = BatchConversationUsageRequestSchema.safeParse(body);
    if (!parsed.success) throw new ServiceError(400, "Invalid workspace request");
    const unique = [...new Set(parsed.data.ids)];
    const fresh = parsed.data.fresh === true;
    const usages: Record<string, ConversationUsage> = {};
    const pending = new Map<string, Promise<ConversationUsage | null>>();
    const toFetch: string[] = [];

    for (const cid of unique) {
      if (ctx.isOnline() && !fresh) {
        const cached = this.readCached(ctx, cid);
        if (cached) {
          usages[cid] = cached;
          continue;
        }
      }
      const fKey = this.flightKey(ctx, cid);
      const existing = this.inFlight.get(fKey);
      if (existing && (!fresh || existing.fresh)) {
        pending.set(cid, existing.promise);
      } else {
        toFetch.push(cid);
      }
    }

    if (toFetch.length > 0) {
      const snap = this.capture(ctx);
      const seq = ++this.fetchSeq;
      const owned = new Map<string, {
        key: string;
        entry: InFlightEntry;
        deferred: Deferred<ConversationUsage | null>;
      }>();
      for (const cid of toFetch) {
        const fKey = this.flightKey(ctx, cid);
        const deferred = createDeferred<ConversationUsage | null>();
        deferred.promise.catch(() => {});
        const entry: InFlightEntry = {
          workspace: ctx.workspace,
          hostId: ctx.hostId,
          accessScope: ctx.accessScope,
          fresh,
          seq,
          promise: deferred.promise,
        };
        this.inFlight.set(fKey, entry);
        owned.set(cid, { key: fKey, entry, deferred });
        pending.set(cid, deferred.promise);
      }

      const fetchJob = (async () => {
        try {
          const fetched = toFetch.length === 1
            ? await this.fetchSingles(ctx, toFetch)
            : await this.fetchBatchOrFallback(ctx, toFetch);
          for (const cid of toFetch) {
            const target = owned.get(cid)!;
            if (Object.hasOwn(fetched, cid)) {
              const usage = fetched[cid];
              this.writeCached(ctx, snap, cid, seq, usage);
              target.deferred.resolve(usage);
            } else {
              this.deleteCached(ctx, snap, cid, seq);
              target.deferred.resolve(null);
            }
          }
        } catch (error) {
          if (error instanceof ServiceError && error.statusCode === 403) {
            for (const cid of toFetch) this.deleteCached(ctx, snap, cid, seq);
          }
          for (const { deferred } of owned.values()) deferred.reject(error);
        } finally {
          for (const { key, entry } of owned.values()) {
            if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
          }
        }
      })();
      await fetchJob;
    }

    const unavailableConversationIds: string[] = [];
    const results = await Promise.all(unique.flatMap((cid) => {
      const promise = pending.get(cid);
      return promise ? [promise.then((value) => [cid, value] as const)] : [];
    }));
    for (const [cid, value] of results) {
      if (value === null) unavailableConversationIds.push(cid);
      else usages[cid] = value;
    }
    return { usages, unavailableConversationIds };
  }

  private async fetchBatchOrFallback(ctx: PeerUsageContext, ids: string[]): Promise<Record<string, ConversationUsage>> {
    try {
      const raw = await ctx.callWire({
        method: "POST",
        resource: "conversations/usage",
        body: { ids },
        admin: ctx.admin,
      });
      const parsed = BatchConversationUsageResponseSchema.parse(raw);
      const allowed: Record<string, ConversationUsage> = {};
      for (const cid of ids) {
        if (Object.hasOwn(parsed.usages, cid)) allowed[cid] = parsed.usages[cid];
      }
      return allowed;
    } catch (error) {
      if (!isBatchUnsupported(error)) throw error;
      return this.fetchSingles(ctx, ids);
    }
  }

  private async fetchSingles(ctx: PeerUsageContext, ids: string[]): Promise<Record<string, ConversationUsage>> {
    const out: Record<string, ConversationUsage> = {};
    const concurrency = 4;
    for (let i = 0; i < ids.length; i += concurrency) {
      await Promise.all(ids.slice(i, i + concurrency).map(async (cid) => {
        try {
          const raw = await ctx.callWire({
            method: "GET",
            resource: `conversations/${encodeURIComponent(cid)}/usage`,
            admin: ctx.admin,
          });
          out[cid] = ConversationUsageSchema.parse(raw);
        } catch (error) {
          if (error instanceof ServiceError && error.statusCode === 404) return;
          throw error;
        }
      }));
    }
    return out;
  }
}
