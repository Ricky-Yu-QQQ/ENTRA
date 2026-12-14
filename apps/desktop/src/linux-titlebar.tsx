import { getCurrentWindow } from "@tauri-apps/api/window";
import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import { t } from "./preferences";

const edges = ["North", "South", "East", "West", "NorthEast", "NorthWest", "SouthEast", "SouthWest"] as const;

export function LinuxTitlebar() {
  const current = getCurrentWindow();
  const [maximized, setMaximized] = createSignal(false);
  const refresh = async () => setMaximized(await current.isMaximized());
  onMount(() => {
    void refresh();
    window.addEventListener("resize", refresh);
    onCleanup(() => window.removeEventListener("resize", refresh));
  });
  return <>
    <header class="linux-titlebar" data-tauri-drag-region="deep">
      <button aria-label={t("最小化", "Minimize")} onClick={() => current.minimize()}>
        <svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 12h10" /></svg>
      </button>
      <button aria-label={maximized() ? t("还原", "Restore") : t("最大化", "Maximize")}
        onClick={async () => { await current.toggleMaximize(); await refresh(); }}>
        <svg aria-hidden="true" viewBox="0 0 16 16">
          <path d={maximized() ? "M3 5h8v8H3z M5 5V3h8v8h-2" : "M3 3h10v10H3z"} />
        </svg>
      </button>
      <button aria-label={t("关闭窗口", "Close window")} onClick={() => current.close()}>
        <svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" /></svg>
      </button>
    </header>
    <Show when={!maximized()}>
      <For each={edges}>{edge => <div class="linux-edge" data-edge={edge}
        onMouseDown={event => { if (event.button === 0) void current.startResizeDragging(edge); }} />}</For>
    </Show>
  </>;
}
