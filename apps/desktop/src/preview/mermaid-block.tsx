import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { Check, Copy, Download, Image as ImageIcon, Maximize, Minus, Plus, RotateCcw, X } from "../icons";
import { t } from "../preferences";
import { copyText } from "../ui";
import { renderMermaidSvg, svgToPngBlob, triggerBlobDownload } from "./mermaid-renderer";

function currentTheme(): "dark" | "light" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function MermaidBlock(p: { source: string; index: number; report(error: unknown): void }) {
  const [theme, setTheme] = createSignal<"dark" | "light">(currentTheme());
  const [svg, setSvg] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const [zoom, setZoom] = createSignal(1);
  const [pan, setPan] = createSignal({ x: 0, y: 0 });

  let drag: { x: number; y: number; originX: number; originY: number } | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    onCleanup(() => {
      observer.disconnect();
      if (copyTimer) clearTimeout(copyTimer);
    });
  });

  createEffect(() => {
    const src = p.source;
    const mode = theme();
    let cancelled = false;
    setError(undefined);
    void renderMermaidSvg(src, mode).then(
      (markup) => {
        if (!cancelled) setSvg(markup);
      },
      (cause) => {
        if (!cancelled) {
          setSvg(undefined);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      },
    );
    onCleanup(() => { cancelled = true; });
  });

  createEffect(() => {
    if (!focused()) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setFocused(false);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom((z) => Math.min(8, z * 1.25));
      } else if (event.key === "-") {
        event.preventDefault();
        setZoom((z) => Math.max(0.25, z / 1.25));
      } else if (event.key === "0") {
        event.preventDefault();
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  function copySource() {
    void copyText(p.source).then(() => {
      if (copyTimer) clearTimeout(copyTimer);
      setCopied(true);
      copyTimer = setTimeout(() => setCopied(false), 1500);
    }, p.report);
  }

  function exportSvg() {
    const markup = svg();
    if (!markup) return;
    triggerBlobDownload(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }), `diagram-${p.index + 1}.svg`);
  }

  function exportPng() {
    const markup = svg();
    if (!markup) return;
    const bg = theme() === "dark" ? "#141518" : "#ffffff";
    void svgToPngBlob(markup, bg).then(
      (blob) => triggerBlobDownload(blob, `diagram-${p.index + 1}.png`),
      p.report,
    );
  }

  function openFocus() {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setFocused(true);
  }

  return (
    <div class="mermaid-card">
      <div class="mermaid-card-header">
        <span class="mermaid-card-lang">mermaid</span>
        <div class="mermaid-card-actions">
          <button type="button" disabled={!svg()} aria-label={t("放大聚焦", "Focus diagram")} onClick={openFocus}>
            <Maximize size={13} aria-hidden="true" />
            <span>{t("放大", "Zoom")}</span>
          </button>
          <button type="button" onClick={copySource} data-copied={copied() ? "1" : undefined}>
            <Show when={copied()} fallback={<Copy size={13} aria-hidden="true" />}>
              <Check size={13} aria-hidden="true" />
            </Show>
            <span>{copied() ? t("已复制", "Copied") : t("复制", "Copy")}</span>
          </button>
          <button type="button" disabled={!svg()} onClick={exportSvg}>
            <Download size={13} aria-hidden="true" />
            <span>SVG</span>
          </button>
          <button type="button" disabled={!svg()} onClick={exportPng}>
            <ImageIcon size={13} aria-hidden="true" />
            <span>PNG</span>
          </button>
        </div>
      </div>

      <Show
        when={!error()}
        fallback={
          <div class="mermaid-error-box">
            <p class="error" role="alert">{t("Mermaid 图表渲染失败：", "Mermaid render failed: ")}{error()}</p>
            <details>
              <summary>{t("查看源码", "Show source")}</summary>
              <pre><code>{p.source}</code></pre>
            </details>
          </div>
        }
      >
        <Show
          when={svg()}
          fallback={<p class="mermaid-loading muted" role="status">{t("正在渲染图表…", "Rendering diagram…")}</p>}
        >
          {(markup) => <div class="mermaid-surface" innerHTML={markup()} />}
        </Show>
      </Show>

      <Show when={focused()}>
        <div class="mermaid-focus-overlay" role="region" aria-label={t("Mermaid 图表聚焦", "Mermaid diagram focus")}>
          <header class="mermaid-focus-header">
            <strong>mermaid #{p.index + 1}</strong>
            <div class="mermaid-focus-controls">
              <button type="button" aria-label={t("缩小", "Zoom out")} onClick={() => setZoom((z) => Math.max(0.25, z / 1.25))}>
                <Minus size={14} aria-hidden="true" />
              </button>
              <span class="mermaid-focus-zoom">{Math.round(zoom() * 100)}%</span>
              <button type="button" aria-label={t("放大", "Zoom in")} onClick={() => setZoom((z) => Math.min(8, z * 1.25))}>
                <Plus size={14} aria-hidden="true" />
              </button>
              <button type="button" aria-label={t("重置视图", "Reset view")} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>
                <RotateCcw size={14} aria-hidden="true" />
              </button>
              <button type="button" onClick={exportSvg}>
                <Download size={13} aria-hidden="true" /> SVG
              </button>
              <button type="button" onClick={exportPng}>
                <ImageIcon size={13} aria-hidden="true" /> PNG
              </button>
              <button type="button" aria-label={t("关闭图表聚焦", "Close diagram focus")} onClick={() => setFocused(false)}>
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          </header>
          <div
            class="mermaid-focus-stage image-stage-checker"
            onWheel={(event) => {
              event.preventDefault();
              const delta = event.deltaY < 0 ? 1.15 : 1 / 1.15;
              setZoom((z) => Math.max(0.25, Math.min(8, z * delta)));
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              drag = { x: event.clientX, y: event.clientY, originX: pan().x, originY: pan().y };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) {
                setPan({
                  x: drag.originX + (event.clientX - drag.x),
                  y: drag.originY + (event.clientY - drag.y),
                });
              }
            }}
            onLostPointerCapture={() => { drag = undefined; }}
          >
            <div
              class="mermaid-focus-canvas"
              innerHTML={svg() ?? ""}
              style={{ transform: `translate(${pan().x}px, ${pan().y}px) scale(${zoom()})` }}
            />
          </div>
        </div>
      </Show>
    </div>
  );
}
