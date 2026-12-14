import { createSignal, onCleanup, untrack } from "solid-js";
import { QuotaProviderSchema, RunnerQuotaSchema, type RunnerQuota, OutcomeSchema, ProviderProfileSchema, RoutineSchema, TaskSchema, parseWorkspaceItemId } from "@entra/contracts";
import { apiAt, RemoteHostConnectionError } from "./api";
import { read, save } from "./preferences";
import type { WorkspaceDirectory } from "./workspace-address";

const schemas = {
  tasks: TaskSchema.extend({ preview: TaskSchema.shape.description.optional() }).array(), outcomes: OutcomeSchema.array(), routines: RoutineSchema.array(),
  providers: ProviderProfileSchema.array(),
};
type Resource = keyof typeof schemas;
type Records = { [K in Resource]: ReturnType<typeof schemas[K]["parse"]> };
type QuotaSample = { quota: RunnerQuota; at: number; stale?: boolean };
const resources = Object.keys(schemas) as Resource[];

export function createRemoteRecords(scope: string) {
  const key = scope + ".remoteRecords.v1";
  const [records, setRecords] = createSignal(new Map<string, Partial<Records>>());
  let identity = "";
  let disposed = false;
  let peers = new Map<string, boolean>();
  const pending = new Map<string, Promise<unknown>>();
  const refreshed = new Map<string, number>();
  const invalidated = new Set<string>();
  const [unreachable, setUnreachable] = createSignal(new Set<string>());
  function markOffline(id: string, offline: boolean) {
    setUnreachable(previous => {
      if (previous.has(id) === offline) return previous;
      const next = new Set(previous);
      if (offline) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  const session = new Map<string, unknown>();
  const [generation, bump] = createSignal(0);

  const quotas = new Map<string, QuotaSample>();
  const quotaKey = (host: string, provider: string) => host + "/" + provider;
  function quota(host: string, provider: string) {
    const id = quotaKey(host, provider);
    const version = generation();
    return {
      get value() { return quotas.get(id); },
      put(sample: QuotaSample) {
        if (disposed || generation() !== version || (host && !peers.has(host))) return;
        if (sample.quota.status === "ready") quotas.set(id, sample);
        else quotas.delete(id);
        write ??= setTimeout(persist, 80);
      },
    };
  }

  let write: ReturnType<typeof setTimeout> | undefined;
  function persist() {
    clearTimeout(write);
    write = undefined;
    const hosts: [string, Partial<Records>][] = [];
    let remaining = 1_000_000;
    for (const [id, data] of untrack(records)) {
      const rows: Partial<Records> = {};
      for (const resource of resources) {
        const values = data[resource];
        if (!values) continue;
        const size = JSON.stringify(values).length;
        if (size > remaining) continue;
        remaining -= size;
        Object.assign(rows, { [resource]: values });
      }
      hosts.push([id, rows]);
    }
    save(key, hosts.length || quotas.size ? JSON.stringify({ identity, hosts, quotas: Object.fromEntries(quotas) }) : null);
  }

  function restore() {
    const result = new Map<string, Partial<Records>>();
    try {
      const saved = JSON.parse(read(key) ?? "null");
      if (saved?.identity !== identity) return result;
      for (const host of ["", ...peers.keys()]) for (const provider of QuotaProviderSchema.options) {
        const id = quotaKey(host, provider);
        const sample = saved.quotas?.[id];
        if (!sample || !Number.isSafeInteger(sample.at)) continue;
        const parsed = RunnerQuotaSchema.safeParse(sample.quota);
        if (parsed.success && parsed.data.status === "ready") quotas.set(id, { quota: parsed.data, at: sample.at });
      }
      for (const [host, rows] of saved.hosts) {
        if (!peers.has(host)) continue;
        const data: Partial<Records> = {};
        for (const resource of resources) {
          const parsed = schemas[resource].safeParse(rows[resource]);
          if (parsed.success && (resource === "providers" || parsed.data.every(row => parseWorkspaceItemId(row.id)?.hostId === host)))
            Object.assign(data, { [resource]: parsed.data });
        }
        result.set(host, data);
      }
    } catch { /* Invalid storage is replaced by the next sync. */ }
    return result;
  }

  function load<K extends Resource>(host: string, resource: K): Promise<Records[K]> {
    const id = host + "/" + resource;
    if (!peers.get(host)) return Promise.reject(new RemoteHostConnectionError());
    const active = pending.get(id);
    if (active) return active as Promise<Records[K]>;
    const request = apiAt<Pick<Records, K>>(host, resource).then(data => {
      if (pending.get(id) !== request) throw new RemoteHostConnectionError();
      const rows = schemas[resource].parse(data[resource]) as Records[K];
      if (resource === "tasks") {
        for (const task of rows as Records["tasks"]) {
          delete task.checkpointJson;
          delete task.leaseOwner;
          delete task.leaseExpiresAt;
        }
      }
      markOffline(id, false);
      const safe = resource === "providers" ? rows.map(row => {
        const { id, name, kind, status, capabilities, isolationMode, updatedAt, version } = row as Records["providers"][number];
        return { id, name, kind, status, capabilities, isolationMode, updatedAt, version, command: "", args: [], isolatedHomeDir: "" };
      }) : rows;
      refreshed.set(id, Date.now());
      setRecords(prev => new Map(prev).set(host, { ...prev.get(host), [resource]: safe }));
      write ??= setTimeout(persist, 80);
      return rows;
    }).catch(error => {
      if (pending.get(id) === request && error instanceof RemoteHostConnectionError) markOffline(id, true);
      throw error;
    }).finally(() => {
      if (pending.get(id) !== request) return;
      pending.delete(id);
      // A journal event may have arrived after the peer took this snapshot.
      if (invalidated.delete(id)) warm(host, resource);
    });
    pending.set(id, request);
    return request;
  }

  function warm(host: string, resource: Resource) {
    void load(host, resource).catch(() => {});
  }

  function invalidate(host: string, resource: Resource) {
    const key = host + "/" + resource;
    if (pending.has(key)) invalidated.add(key);
    else warm(host, resource);
  }

  function offline(recordId: string, resource: Resource) {
    const host = parseWorkspaceItemId(recordId)?.hostId;
    return !!host && (unreachable().has(host + "/" + resource) || !peers.get(host));
  }

  function sync(directory?: WorkspaceDirectory) {
    const next = directory ? JSON.stringify([directory.workspaceId, directory.hostId]) : "";
    const previous = peers;
    peers = new Map(directory?.hosts.filter(h => h.id !== directory.hostId).map(h => [h.id, h.online]));
    const changed = identity !== next;
    const removed = [...previous.keys()].filter(id => !peers.has(id));
    if (changed || removed.length) {
      identity = next;
      pending.clear();
      invalidated.clear();
      setUnreachable(new Set<string>());
      refreshed.clear();
      session.clear();
      if (changed) quotas.clear();
      for (const host of removed) for (const provider of QuotaProviderSchema.options) quotas.delete(quotaKey(host, provider));
      bump(v => v + 1);
      setRecords(changed ? restore() : new Map([...untrack(records)].filter(([id]) => peers.has(id))));
      persist();
    }
    for (const [host, online] of peers) for (const resource of resources) {
      const id = host + "/" + resource;
      if (!online) {
        pending.delete(id);
        invalidated.delete(id);
        markOffline(id, true);
      } else if (changed || !previous.get(host) || Date.now() - (refreshed.get(id) ?? 0) > 60_000) {
        refreshed.set(id, Date.now());
        warm(host, resource);
      }
    }
  }

  // Keep detailed records only in this workspace session, never in browser storage.
  function entry(id: string, section: string) {
    const host = parseWorkspaceItemId(id)?.hostId;
    if (id && (!host || !peers.has(host))) return;
    const version = generation();
    const name = JSON.stringify([version, host, id, section]);
    return {
      name, get value() { return session.get(name); },
      put(value: unknown) {
        if (disposed || version !== generation()) return;
        session.delete(name);
        if (value !== undefined) session.set(name, value);
        if (session.size > 80) session.delete(session.keys().next().value!);
      },
    };
  }

  function flush() {
    if (write) persist();
  }
  window.addEventListener("pagehide", flush);
  onCleanup(() => {
    disposed = true;
    window.removeEventListener("pagehide", flush);
    flush();
    pending.clear();
    session.clear();
  });
  return { sync, load, warm, invalidate, offline, entry, quota, get: (id: string) => records().get(id) };
}
