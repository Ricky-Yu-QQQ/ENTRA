import type { Workspace } from "./workspace";
import { createResource, createEffect, on, onCleanup, onMount, type Accessor } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { RuntimeModelSchema, type ProviderProfile, type RuntimeModel } from "@entra/contracts";
import { read, save } from "./preferences";
import { api, apiAt } from "./api";

const refreshInterval = 5 * 60_000;
const retryInterval = 60_000;

type CatalogEntry = { models?: RuntimeModel[]; failed: boolean };
type CatalogTarget = { kind: ProviderProfile["kind"]; version: string; refreshAt: number };

export function createRuntimeCatalog(
  providers: Accessor<readonly ProviderProfile[]>,
  readModels = (id: string) => api<{ models: unknown }>(`providers/${encodeURIComponent(id)}/models`),
  cacheKey?: string,
) {
  const modelKey = (id: string) => cacheKey + "." + encodeURIComponent(id);
  const [entries, setEntries] = createStore<Record<string, CatalogEntry | undefined>>(Object.create(null));
  const targets = new Map<string, CatalogTarget>();
  const pending = new Set<string>();
  let disposed = false;

  function refreshDue() {
    if (disposed || document.visibilityState === "hidden") return;
    const now = Date.now();
    for (const [id, target] of targets) {
      if (target.refreshAt <= now) void refresh(id);
    }
  }

  async function refresh(id: string) {
    const target = targets.get(id);
    if (!target || pending.has(id) || disposed) return;
    pending.add(id);
    target.refreshAt = Date.now() + refreshInterval;
    setEntries(id, (previous) => ({ ...previous, failed: false }));
    try {
      const data = await readModels(id);
      const models = RuntimeModelSchema.array().parse(data.models);
      if (!disposed && targets.get(id) === target) {
        setEntries(id, reconcile({ models, failed: false }));
        if (cacheKey) save(modelKey(id), JSON.stringify(models));
      }
    } catch {
      if (!disposed && targets.get(id) === target) {
        target.refreshAt = Date.now() + retryInterval;
        setEntries(id, "failed", true);
      }
    } finally {
      pending.delete(id);
      // A credential or runtime change during the request needs a fresh result.
      if (targets.get(id) !== target) refreshDue();
    }
  }

  createEffect(on(providers, (profiles) => {
    const ready = new Map(profiles.filter(({ kind, status }) => kind !== "simulated" && status === "ready")
      .map((profile) => [profile.id, profile]));
    for (const [id, target] of targets) {
      if (ready.get(id)?.kind === target.kind) continue;
      targets.delete(id);
      setEntries(id, undefined);
    }
    for (const { id, kind, updatedAt } of ready.values()) {
      if (cacheKey && !targets.has(id)) {
        try {
          const models = RuntimeModelSchema.array().parse(JSON.parse(read(modelKey(id)) ?? "null"));
          setEntries(id, { models, failed: false });
        } catch { /* Missing or outdated cache. */ }
      }
      if (targets.get(id)?.version !== updatedAt) targets.set(id, { kind, version: updatedAt, refreshAt: 0 });
    }
    refreshDue();
  }));
  onMount(() => {
    const timer = setInterval(refreshDue, retryInterval);
    window.addEventListener("focus", refreshDue);
    document.addEventListener("visibilitychange", refreshDue);
    onCleanup(() => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshDue);
      document.removeEventListener("visibilitychange", refreshDue);
    });
  });
  onCleanup(() => { disposed = true; });

  return { entries, retry: refresh };
}

export type RuntimeCatalog = ReturnType<typeof createRuntimeCatalog>;

export function remoteRuntime(w: Workspace, host?: string) {
  const cached = () => host ? w.remoteRecords.get(host)?.providers : undefined;
  const [runners, { refetch }] = createResource(() => host, async id => {
    try { return await w.remoteRecords.load(id, "providers"); }
    catch { return cached() ?? null; }
  }, { initialValue: cached() });
  const catalog = host ? createRuntimeCatalog(() => runners() ?? [],
    id => apiAt<{ models: unknown }>(host, `providers/${encodeURIComponent(id)}/models`),
    "runtime." + JSON.stringify([w.directory()?.workspaceId, host])) : undefined;
  return { runners, refetch, catalog };
}
