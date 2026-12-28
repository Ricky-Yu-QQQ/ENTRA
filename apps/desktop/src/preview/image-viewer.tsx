import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { ChevronLeft, ChevronRight, Minus, Plus, RotateCcw, RotateCw } from "../icons";
import { t } from "../preferences";
import { shouldIgnorePreviewShortcut } from "./layout";
import { isPreviewImageMime, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;

function clampZoom(value: number) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
}

function ImageViewerContent(p: { ctx: PreviewViewerContext }) {
  const [zoom, setZoom] = createSignal(1);
  const [rotation, setRotation] = createSignal(0);
  const [frameSize, setFrameSize] = createSignal({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = createSignal<{ width: number; height: number }>();
  const [broken, setBroken] = createSignal(false);

  const imageUrl = () => p.ctx.loaded.objectUrl ?? (p.ctx.loaded.base64 ? `data:${p.ctx.entry.mimeType};base64,${p.ctx.loaded.base64}` : "");
  const name = () => p.ctx.entry.displayName || p.ctx.entry.name;
  const swapped = () => ((rotation() % 180) + 180) % 180 !== 0;

  const effectiveSize = () => {
    const size = naturalSize();
    if (!size) return undefined;
    return swapped() ? { width: size.height, height: size.width } : size;
  };

  const fitScale = () => {
    const eff = effectiveSize();
    const frame = frameSize();
    if (!eff || eff.width <= 0 || eff.height <= 0 || frame.width <= 0 || frame.height <= 0) return 0;
    const availW = Math.max(1, frame.width - 32);
    const availH = Math.max(1, frame.height - 32);
    return Math.min(1, availW / eff.width, availH / eff.height);
  };

  const scale = () => fitScale() * zoom();
  const isActualSize = () => {
    const current = scale();
    return Boolean(naturalSize() && current > 0 && Math.abs(current - 1) < 0.01);
  };
  const canPan = () => {
    const eff = effectiveSize();
    const frame = frameSize();
    const s = scale();
    if (!eff || !s) return false;
    return zoom() > 1 || eff.width * s > frame.width + 1 || eff.height * s > frame.height + 1;
  };

  createEffect(() => {
    const size = naturalSize();
    p.ctx.setHeaderControls({
      extraMeta: size ? `${size.width} × ${size.height}` : undefined,
      copyText: () => p.ctx.entry.sourcePath ?? p.ctx.entry.sourceUrl ?? name(),
    });
  });

  let viewport!: HTMLDivElement;
  let drag: { x: number; y: number; left: number; top: number } | undefined;

  function zoomTo(value: number, pointer?: { clientX: number; clientY: number }) {
    if (!naturalSize() || broken()) return;
    const next = clampZoom(value);
    const box = viewport.querySelector<HTMLElement>(".image-transform-box");
    if (!box || next === zoom()) return;
    const before = box.getBoundingClientRect();
    const bounds = viewport.getBoundingClientRect();
    const x = pointer?.clientX ?? bounds.left + bounds.width / 2;
    const y = pointer?.clientY ?? bounds.top + bounds.height / 2;
    const ratio = next / zoom();
    setZoom(next);
    const after = box.getBoundingClientRect();
    viewport.scrollBy(after.left - x + (x - before.left) * ratio, after.top - y + (y - before.top) * ratio);
  }

  function toggleActualSize() {
    const fit = fitScale();
    if (!fit) return;
    if (isActualSize()) {
      zoomTo(1);
    } else {
      zoomTo(clampZoom(1 / fit));
    }
  }

  function rotateBy(delta: -90 | 90) {
    setRotation((prev) => (prev + delta + 360) % 360);
    if (viewport) viewport.scrollTo(0, 0);
  }

  onMount(() => {
    if (viewport.clientWidth > 0 && viewport.clientHeight > 0) {
      setFrameSize({ width: viewport.clientWidth, height: viewport.clientHeight });
    }
    const observer = new ResizeObserver(([entry]) => {
      setFrameSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(viewport);

    let gestureScale: number | undefined;
    function wheel(event: WheelEvent) {
      if (!naturalSize() || broken() || event.deltaY === 0) return;
      event.preventDefault();
      if (gestureScale !== undefined) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
      zoomTo(zoom() * Math.exp(-Math.max(-1, Math.min(1, delta * (event.ctrlKey ? 0.01 : 0.0025)))), event);
    }
    function gesture(event: Event) {
      event.preventDefault();
      if (event.type === "gestureend") {
        gestureScale = undefined;
        return;
      }
      if (event.type === "gesturestart") gestureScale = zoom();
      const pinch = event as MouseEvent & { scale: number };
      if (gestureScale && Number.isFinite(pinch.scale)) zoomTo(gestureScale * pinch.scale, pinch);
    }
    function keys(event: KeyboardEvent) {
      if (shouldIgnorePreviewShortcut(event)) return;
      if (!(event.ctrlKey || event.metaKey || viewport.contains(event.target as Node))) return;
      if (!["+", "=", "-", "0"].includes(event.key)) return;
      event.preventDefault();
      zoomTo(event.key === "0" ? 1 : zoom() * (event.key === "-" ? 0.8 : 1.25));
    }
    viewport.addEventListener("wheel", wheel, { passive: false });
    const gestures = ["gesturestart", "gesturechange", "gestureend"] as const;
    for (const type of gestures) viewport.addEventListener(type, gesture, { passive: false });
    document.addEventListener("keydown", keys);
    onCleanup(() => {
      observer.disconnect();
      viewport.removeEventListener("wheel", wheel);
      for (const type of gestures) viewport.removeEventListener(type, gesture);
      document.removeEventListener("keydown", keys);
    });
  });

  return (
    <div class="image-viewer-shell">
      <div
        class="image-viewport image-stage-checker"
        ref={viewport}
        tabIndex={0}
        classList={{ "image-zoomed": canPan() }}
        aria-label={t("图片预览", "Image preview")}
        onDblClick={(event) => zoomTo(zoom() === 1 ? 2 : 1, event)}
        onPointerDown={(event) => {
          if (event.button !== 0 || !canPan() || event.pointerType === "touch") return;
          drag = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
          viewport.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (drag && viewport.hasPointerCapture(event.pointerId)) {
            viewport.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
          }
        }}
        onLostPointerCapture={() => { drag = undefined; }}
      >
        <Show
          when={!broken() && imageUrl()}
          fallback={<p class="error" role="alert">{t("无法显示图片", "Could not display image")}</p>}
        >
          {(url) => (
            <div
              class="image-transform-box"
              style={{
                width: naturalSize() && scale() > 0 ? `${effectiveSize()!.width * scale()}px` : undefined,
                height: naturalSize() && scale() > 0 ? `${effectiveSize()!.height * scale()}px` : undefined,
              }}
            >
              <img
                src={url()}
                alt={name()}
                draggable={false}
                onLoad={(event) => {
                  setNaturalSize({
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  });
                }}
                onError={() => setBroken(true)}
                style={{
                  width: naturalSize() && scale() > 0 ? `${naturalSize()!.width * scale()}px` : undefined,
                  height: naturalSize() && scale() > 0 ? `${naturalSize()!.height * scale()}px` : undefined,
                  transform: `translate(-50%, -50%) rotate(${rotation()}deg)`,
                }}
              />
            </div>
          )}
        </Show>
      </div>

      <div class="image-capsule-bar" role="toolbar" aria-label={t("图片控制", "Image controls")}>
        <Show when={p.ctx.siblingsCount > 1}>
          <div class="image-capsule-group">
            <button
              type="button"
              disabled={p.ctx.siblingIndex === 0}
              aria-label={t("上一张", "Previous")}
              onClick={() => p.ctx.stepSibling(-1)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <span class="image-capsule-count" aria-live="polite">
              {p.ctx.siblingIndex + 1} / {p.ctx.siblingsCount}
            </span>
            <button
              type="button"
              disabled={p.ctx.siblingIndex + 1 >= p.ctx.siblingsCount}
              aria-label={t("下一张", "Next")}
              onClick={() => p.ctx.stepSibling(1)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
          <span class="image-capsule-divider" aria-hidden="true" />
        </Show>

        <div class="image-capsule-group">
          <button
            type="button"
            disabled={!naturalSize() || broken() || zoom() <= MIN_ZOOM}
            aria-label={t("缩小", "Zoom out")}
            onClick={() => zoomTo(zoom() / 1.25)}
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            class="image-zoom-reset"
            disabled={!naturalSize() || broken()}
            data-hint={t("适应窗口", "Fit to window")}
            aria-label={t("适应窗口", "Fit to window")}
            onClick={() => zoomTo(1)}
          >
            {Math.round(zoom() * 100)}%
          </button>
          <button
            type="button"
            disabled={!naturalSize() || broken() || zoom() >= MAX_ZOOM}
            aria-label={t("放大", "Zoom in")}
            onClick={() => zoomTo(zoom() * 1.25)}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </div>

        <span class="image-capsule-divider" aria-hidden="true" />

        <div class="image-capsule-group">
          <button
            type="button"
            class="image-actual-size"
            disabled={!naturalSize() || broken()}
            aria-label={t("原始尺寸 1:1", "Actual size 1:1")}
            aria-pressed={isActualSize()}
            onClick={toggleActualSize}
          >
            1:1
          </button>
          <button
            type="button"
            disabled={!naturalSize() || broken()}
            aria-label={t("逆时针旋转 90°", "Rotate counterclockwise 90°")}
            onClick={() => rotateBy(-90)}
          >
            <RotateCcw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={!naturalSize() || broken()}
            aria-label={t("顺时针旋转 90°", "Rotate clockwise 90°")}
            onClick={() => rotateBy(90)}
          >
            <RotateCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

export const imageViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-image",
  mode: "image",
  widthGroup: "image",
  priority: 100,
  matches: (entry) => isPreviewImageMime(entry.mimeType),
  render: (ctx) => <ImageViewerContent ctx={ctx} />,
};
