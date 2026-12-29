import { Show, createEffect, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { Portal } from "solid-js/web";
import { cacheHitLabel } from "./cache-hit";
import { language, t } from "./preferences";
import type { UsageStore } from "./usage-store";

export function UsageRing(p: { id: string; running: boolean; updated?: string; usage: UsageStore }) {
  let button!: HTMLButtonElement;
  const [visible, setVisible] = createSignal(false);
  const [position, setPosition] = createSignal<{ left: string; top: string }>();
  onMount(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(button);
    onCleanup(() => observer.disconnect());
  });
  let currentId: string | undefined;
  createEffect(() => {
    const id = p.id;
    const shown = visible() || !!position();
    if (currentId !== id || !shown) {
      currentId = id;
      setPosition(undefined);
    }
    if (!shown || !id) return;
    const handle = p.usage.observe(id, untrack(() => p.running), untrack(() => p.updated));
    createEffect(() => handle.update(p.running, p.updated));
    onCleanup(handle.dispose);
  });
  const view = () => p.usage.entry(p.id);
  const snapshot = () => view().snapshot;
  const data = () => snapshot()?.data;
  const open = () => {
    const r = button.getBoundingClientRect();
    setPosition({ left: Math.max(6, Math.min(innerWidth - 288, r.right - 280)) + "px",
      top: Math.max(6, Math.min(innerHeight - 296, r.top > 305 ? r.top - 294 : r.bottom + 6)) + "px" });
  };
  const close = () => setPosition(undefined);
  const format = (n?: number | null) => n == null ? "—" : n.toLocaleString(language());
  const formatTime = (at: number) => new Date(at).toLocaleString(language(), {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  const percent = () => {
    const s = data();
    return s?.contextWindow && s.contextUsed != null ? 100 * s.contextUsed / s.contextWindow : undefined;
  };
  const degraded = () => view().status === "offline" || view().status === "error";
  const usageState = () => {
    const status = view().status;
    if (snapshot()) return status === "offline" ? "stale-offline" : status === "error" ? "stale-error" : "ready";
    if (view().loading) return "loading";
    if (status === "offline") return "offline";
    if (status === "error") return "error";
    return "unknown";
  };
  const titleLabel = () => {
    const base = t("上下文用量", "Context usage");
    if (percent() != null) return base + " " + percent()!.toFixed(1) + "%";
    if (!snapshot() && view().loading) return base + " " + t("加载中", "Loading");
    return base + " " + t("未知", "Unknown");
  };
  const ariaLabel = () => {
    const status = view().status;
    if (percent() != null) {
      if (status === "offline") return titleLabel() + " · " + t("离线", "Offline");
      if (status === "error") return titleLabel() + " · " + t("刷新失败", "Refresh failed");
      return titleLabel();
    }
    const base = t("上下文用量", "Context usage");
    if (!snapshot() && view().loading) return base + " " + t("加载中", "Loading");
    if (!snapshot() && status === "offline") return base + " " + t("离线", "Offline");
    if (!snapshot() && status === "error") return base + " " + t("刷新失败", "Refresh failed");
    return base + " " + t("未知", "Unknown");
  };
  const statusLine = () => {
    const snap = snapshot();
    const status = view().status;
    if (snap) {
      const at = formatTime(snap.fetchedAt);
      if (status === "offline") return t("离线 · 上次更新", "Offline · Last updated") + " " + at;
      if (status === "error") return t("刷新失败 · 上次更新", "Refresh failed · Last updated") + " " + at;
      if (view().loading) return t("正在刷新 · 上次更新", "Refreshing · Last updated") + " " + at;
      return (percent() == null ? t("暂无上下文数据 · 更新于", "No context data · Updated") : t("更新于", "Updated")) + " " + at;
    }
    if (view().loading) return t("正在读取上下文用量…", "Loading context usage…");
    if (status === "offline") return t("离线，暂无可用快照", "Offline · No saved snapshot");
    if (status === "error") return t("刷新失败，暂无可用快照", "Refresh failed · No saved snapshot");
    return t("暂无上下文用量快照", "No usage snapshot yet");
  };
  const cache = () => {
    const s = data();
    return s && !s.cacheHitUnavailable && s.inputTokens != null && s.cachedInputTokens != null
      ? { inputTokens: s.inputTokens, cachedInputTokens: s.cachedInputTokens } : undefined;
  };
  return <>
    <button ref={button} type="button" class="usage-ring" classList={{ degraded: degraded(), loading: view().loading }}
      data-usage-state={usageState()} aria-label={ariaLabel()} aria-expanded={!!position()}
      onPointerEnter={open} onFocus={open} onClick={open} onBlur={close} onPointerLeave={close}
      onKeyDown={e => { if (e.key === "Escape" && position()) { e.stopPropagation(); close(); } }}>
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" opacity=".3" stroke-dasharray={percent() == null ? "2 2" : undefined} />
        <circle cx="10" cy="10" r="7.5" pathLength="100" transform="rotate(-90 10 10)"
          stroke={(percent() ?? 0) >= 80 ? "#d88b28" : "currentColor"} stroke-dasharray={Math.min(100, percent() ?? 0) + " 100"} />
      </svg>
    </button>
    <Show when={position()}>{pos => <Portal>
      <div class="usage-tip" role="tooltip" style={pos()}>
        <strong>{titleLabel()}</strong>
        <div>{t("最近一次 / 窗口", "Latest / window")}<b>{format(data()?.contextUsed)} / {format(data()?.contextWindow)}</b></div>
        <div>{t("会话累计", "Total tokens")}<b>{format(data()?.inputTokens == null ? null : data()!.inputTokens! + (data()?.outputTokens ?? 0))}</b></div>
        <div>{t("缓存输入", "Cached input")}<b>{format(cache()?.cachedInputTokens)}</b></div>
        <div>{t("非缓存输入", "Uncached input")}<b>{format(cache() && cache()!.inputTokens - cache()!.cachedInputTokens)}</b></div>
        <div>{t("输出", "Output")}<b>{format(data()?.outputTokens)}</b></div>
        <div>{t("缓存命中率", "Cache hit")}<b>{cache() ? cacheHitLabel(cache()!) : "—"}</b></div>
        <p class="usage-tip-status" classList={{ degraded: degraded() }}>{statusLine()}</p>
      </div>
    </Portal>}</Show>
  </>;
}
