import { createSignal, onCleanup, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { parseWorkspaceItemId } from "@entra/contracts";
import { ApiError, RemoteHostConnectionError, api, apiAt } from "./api";
import { read, save } from "./preferences";
import { workspaceAddress, type WorkspaceDirectory } from "./workspace-address";

export const USAGE_FRESH_MS = 30_000;
export const USAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const BATCH_COALESCE_MS = 20;
const RUNNING_THROTTLE_MS = 1_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 30_000;
const MAX_STORED_SNAPSHOTS = 200;
const MAX_BATCH_IDS = 50;
const FUTURE_SKEW_MS = 60_000;

export type UsageData = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cacheHitUnavailable: boolean;
  contextUsed?: number | null;
  contextWindow?: number | null;
};

export type UsageSnapshot = {
  data: UsageData;
  fetchedAt: number;
  conversationUpdatedAt?: string;
};

export type UsageEntryStatus = "idle" | "loading" | "ready" | "offline" | "error";

export type UsageView = {
  snapshot?: UsageSnapshot;
  loading: boolean;
  status: UsageEntryStatus;
  offline: boolean;
  authorized: boolean;
};

type InternalEntry = {
  hostId: string;
  conversationId: string;
  snapshot?: UsageSnapshot;
  loading: boolean;
  status: UsageEntryStatus;
};

type StoredRecord = {
  accessScope: string;
  workspaceId: string;
  hostId: string;
  conversationId: string;
  snapshot: UsageSnapshot;
};

type ScopeContext = {
  accessScope: string;
  workspaceId: string;
  localHostId: string;
  authorizedHosts: Set<string>;
  onlineHosts: Map<string, boolean>;
};

type QueuedItem = {
  id: string;
  hostId: string;
  rawId: string;
  remote: boolean;
  updatedAt?: string;
  fresh: boolean;
};

type BatchResponse = {
  usages?: Record<string, unknown>;
  unavailableConversationIds?: unknown;
};

type ObserverToken = { id: string };

const entryKey = (accessScope: string, workspaceId: string, hostId: string, rawId: string) =>
  JSON.stringify([accessScope, workspaceId, hostId, rawId]);

const isNonNegIntOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

export function clearUsageSnapshots(scope: string) {
  save(`${scope}.usageSnapshots.v1`, null);
}

function parseUsageData(raw: unknown): UsageData | undefined {
  if (!raw || typeof raw !== "object") return;
  const r = raw as Record<string, unknown>;
  if (!isNonNegIntOrNull(r.inputTokens) || !isNonNegIntOrNull(r.outputTokens) ||
      !isNonNegIntOrNull(r.cachedInputTokens) ||
      (r.cacheHitUnavailable !== undefined && typeof r.cacheHitUnavailable !== "boolean")) return;
  if (r.contextUsed !== undefined && !isNonNegIntOrNull(r.contextUsed)) return;
  if (r.contextWindow !== undefined && r.contextWindow !== null &&
      !(typeof r.contextWindow === "number" && Number.isSafeInteger(r.contextWindow) && r.contextWindow > 0)) return;
  return {
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cachedInputTokens: r.cachedInputTokens,
    cacheHitUnavailable: r.cacheHitUnavailable ?? false,
    ...(r.contextUsed !== undefined && { contextUsed: r.contextUsed }),
    ...(r.contextWindow !== undefined && { contextWindow: r.contextWindow }),
  };
}

function isTimestampValid(fetchedAt: unknown, now = Date.now()): fetchedAt is number {
  return typeof fetchedAt === "number" && Number.isSafeInteger(fetchedAt) &&
    now - fetchedAt <= USAGE_MAX_AGE_MS && fetchedAt - now <= FUTURE_SKEW_MS;
}

function isBatchUnsupported(error: unknown, remote: boolean): boolean {
  return error instanceof ApiError && (
    error.status === 404 ||
    (remote && error.status === 403 && error.message === "This operation is outside the workspace connection")
  );
}

function loadRecords(
  storageKey: string,
  accessScope: string,
  workspaceId: string,
  authorizedHosts: ReadonlySet<string>,
): { restored: Record<string, InternalEntry>; pruned: boolean } {
  const restored: Record<string, InternalEntry> = {};
  const rawText = read(storageKey);
  if (!rawText) return { restored, pruned: false };
  const now = Date.now();
  let pruned = false;
  try {
    const envelope = JSON.parse(rawText) as { version?: unknown; records?: unknown };
    if (envelope?.version !== 1 || !Array.isArray(envelope.records)) {
      return { restored, pruned: true };
    }
    for (const item of envelope.records) {
      const rec = item as Partial<StoredRecord> | null;
      const snap = rec?.snapshot as Partial<UsageSnapshot> | undefined;
      const data = parseUsageData(snap?.data);
      const validSnap = !!data && isTimestampValid(snap?.fetchedAt, now) &&
        (snap?.conversationUpdatedAt === undefined || typeof snap.conversationUpdatedAt === "string");
      if (!rec || typeof rec.accessScope !== "string" || typeof rec.workspaceId !== "string" ||
          typeof rec.hostId !== "string" || typeof rec.conversationId !== "string" || !validSnap ||
          rec.accessScope !== accessScope || rec.workspaceId !== workspaceId || !authorizedHosts.has(rec.hostId)) {
        pruned = true;
        continue;
      }
      const key = entryKey(accessScope, workspaceId, rec.hostId, rec.conversationId);
      restored[key] = {
        hostId: rec.hostId,
        conversationId: rec.conversationId,
        snapshot: {
          data,
          fetchedAt: snap!.fetchedAt!,
          ...(snap!.conversationUpdatedAt !== undefined && { conversationUpdatedAt: snap!.conversationUpdatedAt }),
        },
        loading: false,
        status: "ready",
      };
    }
  } catch {
    return { restored: {}, pruned: true };
  }
  return { restored, pruned };
}

export function createUsageStore(scope: string) {
  const storageKey = `${scope}.usageSnapshots.v1`;
  const [context, setContext] = createSignal<ScopeContext>();
  const [daemonOnline, setDaemonOnlineSignal] = createSignal(true);
  const [entries, setEntries] = createStore<Partial<Record<string, InternalEntry>>>({});

  let disposed = false;
  let scopeGen = 0;
  let fetchSeq = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const hostGens = new Map<string, number>();
  const entryVers = new Map<string, number>();
  const lastAppliedSeq = new Map<string, number>();
  const changeSeq = new Map<string, number>();
  const lastFetchStart = new Map<string, number>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const throttleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dirty = new Set<string>();
  const inFlight = new Map<string, { hostId: string; seq: number; fresh: boolean; changeSeq: number }>();
  const refetchAfterInFlight = new Set<string>();
  const pendingQueue = new Map<string, QueuedItem>();
  const batchUnsupportedHosts = new Set<string>();
  const observers = new Map<string, Set<ObserverToken>>();

  const isHostOnline = (ctx: ScopeContext, hostId: string) =>
    daemonOnline() && ctx.onlineHosts.get(hostId) !== false;

  function targetFor(id: string) {
    const ctx = context();
    if (!ctx || !id) return;
    const parsed = parseWorkspaceItemId(id);
    const hostId = parsed?.hostId ?? ctx.localHostId;
    if (!ctx.authorizedHosts.has(hostId)) return;
    const rawId = parsed?.id ?? id;
    return {
      ctx,
      hostId,
      rawId,
      remote: hostId !== ctx.localHostId,
      key: entryKey(ctx.accessScope, ctx.workspaceId, hostId, rawId),
    };
  }

  function persist() {
    const ctx = untrack(context);
    if (!ctx) return;
    const now = Date.now();
    const records: StoredRecord[] = [];
    for (const item of Object.values(untrack(() => entries))) {
      if (!item?.snapshot || !ctx.authorizedHosts.has(item.hostId) || !isTimestampValid(item.snapshot.fetchedAt, now)) continue;
      records.push({
        accessScope: ctx.accessScope,
        workspaceId: ctx.workspaceId,
        hostId: item.hostId,
        conversationId: item.conversationId,
        snapshot: item.snapshot,
      });
    }
    records.sort((a, b) => b.snapshot.fetchedAt - a.snapshot.fetchedAt);
    const trimmed = records.slice(0, MAX_STORED_SNAPSHOTS);
    save(storageKey, trimmed.length ? JSON.stringify({ version: 1, records: trimmed }) : null);
  }

  function clearKeyTimers(key: string) {
    const retry = retryTimers.get(key);
    if (retry) clearTimeout(retry);
    retryTimers.delete(key);
    const throttle = throttleTimers.get(key);
    if (throttle) clearTimeout(throttle);
    throttleTimers.delete(key);
  }

  function clearAllTimers() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    for (const key of new Set([...retryTimers.keys(), ...throttleTimers.keys()])) clearKeyTimers(key);
  }

  function clearRuntimeMaps() {
    clearAllTimers();
    pendingQueue.clear();
    inFlight.clear();
    refetchAfterInFlight.clear();
    dirty.clear();
    retryAttempts.clear();
    lastFetchStart.clear();
    batchUnsupportedHosts.clear();
    entryVers.clear();
    lastAppliedSeq.clear();
    changeSeq.clear();
  }

  function evictKey(key: string, shouldPersist = true) {
    clearKeyTimers(key);
    pendingQueue.delete(key);
    inFlight.delete(key);
    refetchAfterInFlight.delete(key);
    dirty.delete(key);
    retryAttempts.delete(key);
    lastFetchStart.delete(key);
    entryVers.set(key, (entryVers.get(key) ?? 0) + 1);
    setEntries(key, undefined);
    if (shouldPersist) persist();
  }

  function cancelHostTimers(hostId: string) {
    for (const [key, item] of Object.entries(untrack(() => entries))) {
      if (item?.hostId === hostId) clearKeyTimers(key);
    }
    for (const [key, item] of pendingQueue) {
      if (item.hostId === hostId) pendingQueue.delete(key);
    }
  }

  function canWrite(hostId: string, key: string, gen: number, hostGen: number, ver: number, seq: number): boolean {
    return (
      !disposed &&
      gen === scopeGen &&
      hostGen === (hostGens.get(hostId) ?? 0) &&
      ver === (entryVers.get(key) ?? 0) &&
      seq >= (lastAppliedSeq.get(key) ?? 0) &&
      !!untrack(context)?.authorizedHosts.has(hostId)
    );
  }

  function scheduleFlush() {
    if (flushTimer || disposed) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flushPending();
    }, BATCH_COALESCE_MS);
  }

  function enqueue(key: string, item: QueuedItem) {
    if (disposed) return;
    const prev = pendingQueue.get(key);
    pendingQueue.set(key, {
      ...item,
      updatedAt: item.updatedAt ?? prev?.updatedAt,
      fresh: item.fresh || !!prev?.fresh,
    });
    scheduleFlush();
  }

  function enqueueVisibleForHosts(hostFilter: ReadonlySet<string> | null, fresh: boolean) {
    const ctx = untrack(context);
    if (!ctx) return;
    for (const id of observers.keys()) {
      const target = targetFor(id);
      if (!target || (hostFilter && !hostFilter.has(target.hostId)) || !isHostOnline(ctx, target.hostId)) continue;
      if (fresh) {
        dirty.add(target.key);
        retryAttempts.delete(target.key);
      }
      const snap = untrack(() => entries[target.key])?.snapshot;
      const validSnap = snap && isTimestampValid(snap.fetchedAt) ? snap : undefined;
      if (fresh || !validSnap || dirty.has(target.key) || Date.now() - validSnap.fetchedAt >= USAGE_FRESH_MS) {
        enqueue(target.key, { id, hostId: target.hostId, rawId: target.rawId, remote: target.remote, fresh });
      }
    }
  }

  function scheduleRetry(item: QueuedItem, key: string) {
    if (disposed || !observers.get(item.id)?.size) return;
    const ctx = untrack(context);
    if (!ctx || !isHostOnline(ctx, item.hostId) || retryTimers.has(key)) return;
    const attempt = retryAttempts.get(key) ?? 0;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
    retryAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(key);
      const currentCtx = untrack(context);
      if (disposed || !currentCtx || !observers.get(item.id)?.size || !isHostOnline(currentCtx, item.hostId)) return;
      enqueue(key, { ...item, fresh: dirty.has(key) });
    }, delay);
    retryTimers.set(key, timer);
  }

  function applySuccess(item: QueuedItem, key: string, gen: number, hostGen: number, ver: number, seq: number, startChange: number, raw: unknown) {
    if (!canWrite(item.hostId, key, gen, hostGen, ver, seq)) return false;
    const data = parseUsageData(raw);
    if (!data) {
      applyError(item, key, gen, hostGen, ver, seq, new Error("Invalid usage snapshot"));
      return false;
    }
    lastAppliedSeq.set(key, seq);
    retryAttempts.delete(key);
    const prevTimer = retryTimers.get(key);
    if (prevTimer) clearTimeout(prevTimer);
    retryTimers.delete(key);
    if ((changeSeq.get(key) ?? 0) === startChange) dirty.delete(key);
    const prevSnap = untrack(() => entries[key])?.snapshot;
    const conversationUpdatedAt = item.updatedAt ?? prevSnap?.conversationUpdatedAt;
    setEntries(key, {
      hostId: item.hostId,
      conversationId: item.rawId,
      snapshot: {
        data,
        fetchedAt: Date.now(),
        ...(conversationUpdatedAt !== undefined && { conversationUpdatedAt }),
      },
      loading: false,
      status: "ready",
    });
    return true;
  }

  function applyError(item: QueuedItem, key: string, gen: number, hostGen: number, ver: number, seq: number, error: unknown) {
    if (!canWrite(item.hostId, key, gen, hostGen, ver, seq)) return;
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
      evictKey(key, true);
      return;
    }
    const existing = untrack(() => entries[key]);
    const offline = error instanceof RemoteHostConnectionError;
    const validSnap = existing?.snapshot && isTimestampValid(existing.snapshot.fetchedAt) ? existing.snapshot : undefined;
    setEntries(key, {
      hostId: item.hostId,
      conversationId: item.rawId,
      snapshot: validSnap,
      loading: false,
      status: offline ? "offline" : "error",
    });
    scheduleRetry(item, key);
  }

  async function fetchSingleItem(hostId: string, item: QueuedItem, key: string, gen: number, hostGen: number, ver: number, seq: number, startChange: number) {
    const resource = `conversations/${encodeURIComponent(item.rawId)}/usage${item.remote && item.fresh ? "?fresh=1" : ""}`;
    try {
      const raw = item.remote ? await apiAt(hostId, resource) : await api(resource);
      if (applySuccess(item, key, gen, hostGen, ver, seq, startChange, raw)) persist();
    } catch (error) {
      applyError(item, key, gen, hostGen, ver, seq, error);
    }
  }

  async function fetchSinglesBounded(hostId: string, chunk: { key: string; item: QueuedItem; ver: number; seq: number; startChange: number }[], gen: number, hostGen: number) {
    const concurrency = 4;
    for (let i = 0; i < chunk.length; i += concurrency) {
      await Promise.all(chunk.slice(i, i + concurrency).map((slot) =>
        fetchSingleItem(hostId, slot.item, slot.key, gen, hostGen, slot.ver, slot.seq, slot.startChange)));
    }
  }

  async function fetchChunk(hostId: string, chunk: { key: string; item: QueuedItem; ver: number; seq: number; startChange: number }[], gen: number, hostGen: number) {
    const remote = chunk[0].item.remote;
    if (chunk.length === 1 || batchUnsupportedHosts.has(hostId)) {
      await fetchSinglesBounded(hostId, chunk, gen, hostGen);
      return;
    }
    const rawIds = chunk.map((slot) => slot.item.rawId);
    const anyFresh = chunk.some((slot) => slot.item.fresh);
    try {
      const body = remote && anyFresh ? { ids: rawIds, fresh: true } : { ids: rawIds };
      const raw = (remote
        ? await apiAt<BatchResponse>(hostId, "conversations/usage", "POST", body)
        : await api<BatchResponse>("conversations/usage", "POST", body)) as BatchResponse;
      const usages = raw?.usages && typeof raw.usages === "object" ? raw.usages : {};
      const unavailable = new Set(Array.isArray(raw?.unavailableConversationIds)
        ? raw.unavailableConversationIds.filter((value): value is string => typeof value === "string")
        : []);
      let changed = false;
      for (const slot of chunk) {
        if (!canWrite(hostId, slot.key, gen, hostGen, slot.ver, slot.seq)) continue;
        const expected = remote ? workspaceAddress(hostId, slot.item.rawId) : slot.item.rawId;
        if (Object.hasOwn(usages, expected)) {
          if (applySuccess(slot.item, slot.key, gen, hostGen, slot.ver, slot.seq, slot.startChange, usages[expected])) changed = true;
        } else if (unavailable.has(expected)) {
          evictKey(slot.key, false);
          changed = true;
        } else {
          applyError(slot.item, slot.key, gen, hostGen, slot.ver, slot.seq, new Error("Missing usage entry"));
        }
      }
      if (changed) persist();
    } catch (error) {
      if (isBatchUnsupported(error, remote)) {
        batchUnsupportedHosts.add(hostId);
        await fetchSinglesBounded(hostId, chunk, gen, hostGen);
        return;
      }
      for (const slot of chunk) {
        applyError(slot.item, slot.key, gen, hostGen, slot.ver, slot.seq, error);
      }
    }
  }

  async function flushPending() {
    if (disposed || !pendingQueue.size) return;
    const ctx = untrack(context);
    if (!ctx) {
      pendingQueue.clear();
      return;
    }
    const gen = scopeGen;
    const groups = new Map<string, { key: string; item: QueuedItem; ver: number; seq: number; startChange: number }[]>();
    const queued = [...pendingQueue.entries()];
    pendingQueue.clear();
    for (const [key, item] of queued) {
      if (!ctx.authorizedHosts.has(item.hostId) || !isHostOnline(ctx, item.hostId)) continue;
      const active = inFlight.get(key);
      if (active) {
        const curChange = changeSeq.get(key) ?? 0;
        if ((item.fresh && !active.fresh) || curChange > active.changeSeq) refetchAfterInFlight.add(key);
        continue;
      }
      const seq = ++fetchSeq;
      const ver = entryVers.get(key) ?? 0;
      const startChange = changeSeq.get(key) ?? 0;
      inFlight.set(key, { hostId: item.hostId, seq, fresh: item.fresh, changeSeq: startChange });
      lastFetchStart.set(key, Date.now());
      const existing = untrack(() => entries[key]);
      setEntries(key, {
        hostId: item.hostId,
        conversationId: item.rawId,
        snapshot: existing?.snapshot && isTimestampValid(existing.snapshot.fetchedAt) ? existing.snapshot : undefined,
        loading: true,
        status: existing?.status === "ready" ? "ready" : existing?.status ?? "loading",
      });
      const list = groups.get(item.hostId) ?? [];
      list.push({ key, item, ver, seq, startChange });
      groups.set(item.hostId, list);
    }

    await Promise.all([...groups.entries()].map(async ([hostId, slots]) => {
      const hostGen = hostGens.get(hostId) ?? 0;
      try {
        for (let i = 0; i < slots.length; i += MAX_BATCH_IDS) {
          await fetchChunk(hostId, slots.slice(i, i + MAX_BATCH_IDS), gen, hostGen);
        }
      } finally {
        for (const slot of slots) {
          if (inFlight.get(slot.key)?.seq === slot.seq) inFlight.delete(slot.key);
          if (refetchAfterInFlight.delete(slot.key) && observers.get(slot.item.id)?.size) {
            const currentCtx = untrack(context);
            if (!disposed && currentCtx && isHostOnline(currentCtx, hostId)) {
              enqueue(slot.key, { ...slot.item, fresh: true });
            }
          }
        }
      }
    }));
  }

  function sync(directory: WorkspaceDirectory) {
    if (disposed) return;
    const accessScope = directory.accessScope ?? "admin";
    const workspaceId = directory.workspaceId;
    const localHostId = directory.hostId;
    const authorizedHosts = new Set([localHostId, ...directory.hosts.map((host) => host.id)]);
    const onlineHosts = new Map<string, boolean>([[localHostId, true]]);
    for (const host of directory.hosts) {
      if (host.id !== localHostId) onlineHosts.set(host.id, host.online);
    }
    const prev = untrack(context);
    const scopeChanged = !prev || prev.accessScope !== accessScope ||
      prev.workspaceId !== workspaceId || prev.localHostId !== localHostId;
    const removed = prev && !scopeChanged ? [...prev.authorizedHosts].filter((host) => !authorizedHosts.has(host)) : [];
    const reconnected = prev && !scopeChanged
      ? [...onlineHosts].filter(([host, online]) => online && prev.onlineHosts.get(host) === false).map(([host]) => host)
      : [];
    const newlyOffline = prev && !scopeChanged
      ? [...onlineHosts].filter(([host, online]) => !online && prev.onlineHosts.get(host) === true).map(([host]) => host)
      : [];

    setContext({ accessScope, workspaceId, localHostId, authorizedHosts, onlineHosts });

    if (scopeChanged) {
      scopeGen++;
      clearRuntimeMaps();
      const { restored, pruned } = loadRecords(storageKey, accessScope, workspaceId, authorizedHosts);
      setEntries(reconcile(restored));
      if (pruned) persist();
      enqueueVisibleForHosts(null, false);
      return;
    }
    if (removed.length) {
      for (const hostId of removed) {
        hostGens.set(hostId, (hostGens.get(hostId) ?? 0) + 1);
        batchUnsupportedHosts.delete(hostId);
        cancelHostTimers(hostId);
        for (const [key, item] of Object.entries(untrack(() => entries))) {
          if (item?.hostId === hostId) evictKey(key, false);
        }
      }
      persist();
    }
    for (const hostId of newlyOffline) cancelHostTimers(hostId);
    if (reconnected.length) {
      for (const hostId of reconnected) {
        batchUnsupportedHosts.delete(hostId);
        for (const [key, item] of Object.entries(untrack(() => entries))) {
          if (item?.hostId === hostId) retryAttempts.delete(key);
        }
      }
      enqueueVisibleForHosts(new Set(reconnected), true);
    }
  }

  function setDaemonOnline(online: boolean) {
    if (disposed) return;
    const prev = untrack(daemonOnline);
    setDaemonOnlineSignal(online);
    if (prev && !online) {
      clearAllTimers();
      pendingQueue.clear();
    } else if (!prev && online) {
      batchUnsupportedHosts.clear();
      retryAttempts.clear();
      enqueueVisibleForHosts(null, true);
    }
  }

  function reconcileConversations(hostId: string, conversations: readonly { id: string }[]) {
    if (disposed) return;
    const liveRawIds = new Set(conversations.map((chat) => parseWorkspaceItemId(chat.id)?.id ?? chat.id));
    let removed = false;
    for (const [key, item] of Object.entries(untrack(() => entries))) {
      if (item?.hostId === hostId && !liveRawIds.has(item.conversationId)) {
        evictKey(key, false);
        removed = true;
      }
    }
    if (removed) persist();
  }

  function clearAll() {
    scopeGen++;
    clearRuntimeMaps();
    setEntries(reconcile({}));
    save(storageKey, null);
  }

  function markChanged(id: string, updatedAt?: string) {
    const target = untrack(() => targetFor(id));
    if (!target) return;
    dirty.add(target.key);
    changeSeq.set(target.key, (changeSeq.get(target.key) ?? 0) + 1);
    if (!observers.get(id)?.size || !isHostOnline(target.ctx, target.hostId)) return;
    const elapsed = Date.now() - (lastFetchStart.get(target.key) ?? 0);
    if (elapsed >= RUNNING_THROTTLE_MS) {
      const existingThrottle = throttleTimers.get(target.key);
      if (existingThrottle) clearTimeout(existingThrottle);
      throttleTimers.delete(target.key);
      enqueue(target.key, { id, hostId: target.hostId, rawId: target.rawId, remote: target.remote, updatedAt, fresh: true });
      return;
    }
    if (throttleTimers.has(target.key)) return;
    const timer = setTimeout(() => {
      throttleTimers.delete(target.key);
      const current = untrack(() => targetFor(id));
      if (disposed || !current || !observers.get(id)?.size || !isHostOnline(current.ctx, current.hostId)) return;
      enqueue(current.key, { id, hostId: current.hostId, rawId: current.rawId, remote: current.remote, updatedAt, fresh: true });
    }, RUNNING_THROTTLE_MS - elapsed);
    throttleTimers.set(target.key, timer);
  }

  function markFinished(id: string, updatedAt?: string) {
    const target = untrack(() => targetFor(id));
    if (!target) return;
    dirty.add(target.key);
    changeSeq.set(target.key, (changeSeq.get(target.key) ?? 0) + 1);
    const existingThrottle = throttleTimers.get(target.key);
    if (existingThrottle) clearTimeout(existingThrottle);
    throttleTimers.delete(target.key);
    if (!observers.get(id)?.size || !isHostOnline(target.ctx, target.hostId)) return;
    enqueue(target.key, { id, hostId: target.hostId, rawId: target.rawId, remote: target.remote, updatedAt, fresh: true });
  }

  function markHostStale(hostId: string) {
    enqueueVisibleForHosts(new Set([hostId]), true);
  }

  function markAllStale() {
    enqueueVisibleForHosts(null, true);
  }

  function entry(id: string): UsageView {
    const target = targetFor(id);
    if (!target) {
      return { loading: false, status: "idle", offline: true, authorized: false };
    }
    const current = entries[target.key];
    const expired = !!current?.snapshot && !isTimestampValid(current.snapshot.fetchedAt);
    if (expired) {
      const key = target.key;
      queueMicrotask(() => {
        if (!disposed && untrack(() => entries[key])?.snapshot && !isTimestampValid(untrack(() => entries[key])!.snapshot!.fetchedAt)) {
          evictKey(key, true);
        }
      });
    }
    const snapshot = expired ? undefined : current?.snapshot;
    const hostOffline = !isHostOnline(target.ctx, target.hostId);
    const status: UsageEntryStatus = hostOffline ? "offline" : current?.status ?? (snapshot ? "ready" : "idle");
    return {
      snapshot,
      loading: !hostOffline && !!current?.loading,
      status,
      offline: hostOffline,
      authorized: true,
    };
  }

  function observe(id: string, running: boolean, updatedAt?: string) {
    let currentRunning = running;
    let currentUpdated = updatedAt;
    const token: ObserverToken = { id };
    let set = observers.get(id);
    if (!set) {
      set = new Set();
      observers.set(id, set);
    }
    set.add(token);
    const target = untrack(() => targetFor(id));
    if (target && isHostOnline(target.ctx, target.hostId)) {
      const current = untrack(() => entries[target.key]);
      const validSnap = current?.snapshot && isTimestampValid(current.snapshot.fetchedAt) ? current.snapshot : undefined;
      const isDirty = dirty.has(target.key);
      const updatedChanged = currentUpdated !== undefined && validSnap?.conversationUpdatedAt !== currentUpdated;
      if (!validSnap || isDirty || updatedChanged || Date.now() - validSnap.fetchedAt >= USAGE_FRESH_MS) {
        enqueue(target.key, { id, hostId: target.hostId, rawId: target.rawId, remote: target.remote, updatedAt: currentUpdated, fresh: isDirty });
      }
    }
    return {
      update(nextRunning: boolean, nextUpdatedAt?: string) {
        const prevRunning = currentRunning;
        const prevUpdated = currentUpdated;
        currentRunning = nextRunning;
        currentUpdated = nextUpdatedAt;
        if (prevRunning && !nextRunning) {
          markFinished(id, nextUpdatedAt);
          return;
        }
        if (nextUpdatedAt !== prevUpdated) {
          const target = untrack(() => targetFor(id));
          const snap = target && untrack(() => entries[target.key])?.snapshot;
          if (nextUpdatedAt !== undefined && nextUpdatedAt !== snap?.conversationUpdatedAt) {
            if (nextRunning) markChanged(id, nextUpdatedAt);
            else markFinished(id, nextUpdatedAt);
          }
        }
      },
      dispose() {
        const active = observers.get(id);
        if (!active) return;
        active.delete(token);
        if (active.size === 0) {
          observers.delete(id);
          const target = untrack(() => targetFor(id));
          if (target) clearKeyTimers(target.key);
        }
      },
    };
  }

  window.addEventListener("entra-unauthorized", clearAll, true);
  onCleanup(() => {
    disposed = true;
    window.removeEventListener("entra-unauthorized", clearAll, true);
    clearAllTimers();
    pendingQueue.clear();
    inFlight.clear();
    observers.clear();
  });

  return {
    sync,
    setDaemonOnline,
    reconcileConversations,
    clearAll,
    markChanged,
    markFinished,
    markHostStale,
    markAllStale,
    entry,
    observe,
  };
}

export type UsageStore = ReturnType<typeof createUsageStore>;
