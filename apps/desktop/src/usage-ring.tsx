import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { api } from "./api";
import { cacheHitLabel } from "./cache-hit";
import { language, t } from "./preferences";

type Snapshot = {
  inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null;
  cacheHitUnavailable: boolean; contextUsed?: number | null; contextWindow?: number | null;
};

export function UsageRing(p: { id: string; running: boolean; updated?: string }) {
  let button!: HTMLButtonElement;
  const [visible, setVisible] = createSignal(false);
  const [data, setData] = createSignal<Snapshot>();
  const [position, setPosition] = createSignal<{ left: string; top: string }>();
  onMount(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(button);
    onCleanup(() => observer.disconnect());
  });
  let currentId: string | undefined;
  createEffect(() => {
    const id = p.id;
    const shown = visible();
    if (currentId !== id || !shown) {
      currentId = id;
      setData(undefined);
      setPosition(undefined);
    }
    if (!shown || !id) return;
    const running = p.running;
    if (!running) void p.updated;
    let disposed = false, timer: number | undefined;
    async function refresh() {
      const result = await api<Snapshot>("conversations/" + encodeURIComponent(id) + "/usage").catch(() => undefined);
      if (disposed) return;
      setData(result);
      if (running) timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    onCleanup(() => { disposed = true; clearTimeout(timer); });
  });
  const open = () => {
    const r = button.getBoundingClientRect();
    setPosition({ left: Math.max(6, Math.min(innerWidth - 288, r.right - 280)) + "px",
      top: Math.max(6, Math.min(innerHeight - 266, r.top > 275 ? r.top - 264 : r.bottom + 6)) + "px" });
  };
  const close = () => setPosition(undefined);
  const format = (n?: number | null) => n == null ? "—" : n.toLocaleString(language());
  const percent = () => {
    const s = data();
    return s?.contextWindow && s.contextUsed != null ? 100 * s.contextUsed / s.contextWindow : undefined;
  };
  const label = () => t("上下文用量", "Context usage") + " " + (percent() == null ? "—" : percent()!.toFixed(1) + "%");
  const cache = () => {
    const s = data();
    return s && !s.cacheHitUnavailable && s.inputTokens != null && s.cachedInputTokens != null
      ? { inputTokens: s.inputTokens, cachedInputTokens: s.cachedInputTokens } : undefined;
  };
  return <>
    <button ref={button} type="button" class="usage-ring" aria-label={label()} aria-expanded={!!position()}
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
        <strong>{label()}</strong>
        <div>{t("最近一次 / 窗口", "Latest / window")}<b>{format(data()?.contextUsed)} / {format(data()?.contextWindow)}</b></div>
        <div>{t("会话累计", "Total tokens")}<b>{format(data()?.inputTokens == null ? null : data()!.inputTokens! + (data()?.outputTokens ?? 0))}</b></div>
        <div>{t("缓存输入", "Cached input")}<b>{format(cache()?.cachedInputTokens)}</b></div>
        <div>{t("非缓存输入", "Uncached input")}<b>{format(cache() && cache()!.inputTokens - cache()!.cachedInputTokens)}</b></div>
        <div>{t("输出", "Output")}<b>{format(data()?.outputTokens)}</b></div>
        <div>{t("缓存命中率", "Cache hit")}<b>{cache() ? cacheHitLabel(cache()!) : "—"}</b></div>
      </div>
    </Portal>}</Show>
  </>;
}
