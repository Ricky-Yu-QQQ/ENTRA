import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Code, Eye, Minus, Plus, RotateCcw } from "../icons";
import { t } from "../preferences";
import { CodeViewerView } from "./code-viewer";
import { isSvgFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";
import { sanitizeSvgMarkup } from "./web-utils";

type StageSurface = "checker" | "dark" | "light";

function SvgViewerContent(p: { ctx: PreviewViewerContext }) {
  const raw = () => p.ctx.loaded.text ?? "";
  const [viewMode, setViewMode] = createSignal<"graphic" | "source">(p.ctx.entry.lineRange ? "source" : "graphic");
  const [surface, setSurface] = createSignal<StageSurface>("checker");
  const [zoom, setZoom] = createSignal(1);
  const [broken, setBroken] = createSignal(false);

  const safeSvg = createMemo(() => sanitizeSvgMarkup(raw()));
  const [blobUrl, setBlobUrl] = createSignal<string>();

  createEffect(() => {
    const markup = safeSvg();
    setBroken(false);
    const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }));
    setBlobUrl(url);
    onCleanup(() => URL.revokeObjectURL(url));
  });

  createEffect(() => {
    const mode = viewMode();
    p.ctx.setHeaderControls({
      copyText: () => raw(),
      copyLabel: t("复制 SVG 源码", "Copy SVG source"),
      modeSwitch: (
        <div class="right-pane-segmented" role="group" aria-label={t("SVG 视图", "SVG view")}>
          <button type="button" aria-pressed={mode === "graphic"} onClick={() => setViewMode("graphic")}>
            <Eye size={13} aria-hidden="true" />
            <span>{t("图形", "Graphic")}</span>
          </button>
          <button type="button" aria-pressed={mode === "source"} onClick={() => setViewMode("source")}>
            <Code size={13} aria-hidden="true" />
            <span>{t("源码", "Source")}</span>
          </button>
        </div>
      ),
    });
  });

  return (
    <Show
      when={viewMode() === "graphic"}
      fallback={
        <CodeViewerView
          text={raw()}
          name={p.ctx.entry.name}
          language="xml"
          lineRange={p.ctx.entry.lineRange}
          insertToDraft={p.ctx.insertToDraft}
          report={p.ctx.report}
        />
      }
    >
      <div class="preview-svg-shell">
        <div
          class="preview-svg-stage"
          classList={{
            "image-stage-checker": surface() === "checker",
            "preview-svg-dark": surface() === "dark",
            "preview-svg-light": surface() === "light",
          }}
        >
          <Show
            when={!broken() && blobUrl()}
            fallback={<p class="error" role="alert">{t("无法渲染该 SVG 图形。", "Could not render SVG graphic.")}</p>}
          >
            {(url) => (
              <img
                class="preview-svg-img"
                src={url()}
                alt={p.ctx.entry.name}
                draggable={false}
                onError={() => setBroken(true)}
                style={{ transform: `scale(${zoom()})` }}
              />
            )}
          </Show>
        </div>
        <div class="image-capsule-bar" role="toolbar" aria-label={t("SVG 控制", "SVG controls")}>
          <div class="image-capsule-group">
            <button type="button" aria-pressed={surface() === "checker"} onClick={() => setSurface("checker")}>
              {t("棋盘", "Grid")}
            </button>
            <button type="button" aria-pressed={surface() === "dark"} onClick={() => setSurface("dark")}>
              {t("深底", "Dark")}
            </button>
            <button type="button" aria-pressed={surface() === "light"} onClick={() => setSurface("light")}>
              {t("浅底", "Light")}
            </button>
          </div>
          <span class="image-capsule-divider" aria-hidden="true" />
          <div class="image-capsule-group">
            <button type="button" aria-label={t("缩小", "Zoom out")} onClick={() => setZoom((z) => Math.max(0.25, Number((z / 1.25).toFixed(2))))}>
              <Minus size={14} aria-hidden="true" />
            </button>
            <button type="button" class="image-zoom-reset" aria-label={t("重置缩放", "Reset zoom")} onClick={() => setZoom(1)}>
              {Math.round(zoom() * 100)}%
            </button>
            <button type="button" aria-label={t("放大", "Zoom in")} onClick={() => setZoom((z) => Math.min(8, Number((z * 1.25).toFixed(2))))}>
              <Plus size={14} aria-hidden="true" />
            </button>
            <button type="button" aria-label={t("还原", "Reset")} onClick={() => setZoom(1)}>
              <RotateCcw size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}

export const svgViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-svg",
  mode: "svg",
  widthGroup: "document",
  priority: 120,
  matches: (entry, loaded) => isSvgFile(entry.name, entry.mimeType) && loaded?.text !== undefined,
  render: (ctx) => <SvgViewerContent ctx={ctx} />,
};
