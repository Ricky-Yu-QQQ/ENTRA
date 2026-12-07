import { createSignal, onCleanup, onMount } from "solid-js";
import { RunnerUpdateSchema, type ManagedRunnerId, type RunnerUpdate } from "@entra/contracts";
import { api } from "./api";

export function runnerUpdateBusy(update: RunnerUpdate | undefined): boolean {
  return update?.phase === "checking" || update?.phase === "downloading" || update?.phase === "applying";
}

export function createRunnerUpdates(afterInstall: () => Promise<unknown>, report: (error: unknown) => void) {
  const [updates, setUpdates] = createSignal<RunnerUpdate[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: Promise<void> | undefined;
  let disposed = false;

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    clearTimeout(timer);
    return request ??= api<{ updates: unknown }>("providers/updates").then(({ updates: payload }) => {
      const next = RunnerUpdateSchema.array().safeParse(payload);
      if (disposed || !next.success) return;
      const previous = updates();
      setUpdates(next.data);
      if (next.data.some((row) => {
        const last = previous.find(({ id }) => id === row.id);
        return row.phase === "idle" && (runnerUpdateBusy(last) ||
          last?.updateAvailable && !row.updateAvailable && last.latestVersion === row.latestVersion);
      })) {
        void afterInstall().catch(report);
      }
    }).catch(() => {
      // Release checks are advisory and may be unavailable on older or offline daemons.
    }).finally(() => {
      request = undefined;
      if (!disposed) timer = setTimeout(() => void refresh(), updates().some(runnerUpdateBusy) ? 850 : 15 * 60_000);
    });
  }

  async function install(id: ManagedRunnerId): Promise<void> {
    await api(`providers/${id}/install`, "POST");
    if (disposed) return;
    setUpdates((rows) => rows.map((row) => row.id === id
      ? { ...row, phase: "checking", error: undefined, downloadedBytes: undefined, totalBytes: undefined } : row));
    await refresh();
  }

  onMount(() => void refresh());
  onCleanup(() => { disposed = true; clearTimeout(timer); });
  return { updates, refresh, install, for: (id: string) => updates().find((row) => row.id === id) };
}
