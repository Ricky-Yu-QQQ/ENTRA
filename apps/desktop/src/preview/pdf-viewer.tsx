import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { canOpenLocalFiles, openFileWithSystem } from "../api";
import {
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  Download,
  ExternalLink,
  List,
  Minus,
  Plus,
  Search,
  X,
} from "../icons";
import { t } from "../preferences";
import { shouldIgnorePreviewShortcut } from "./layout";
import {
  computePdfHighlightBoxes,
  loadPdfDocument,
  resolvePdfOutline,
  type PdfHighlightBox,
  type PdfOutlineItem,
  type PdfTextItemLike,
} from "./pdf-loader";
import { isPdfFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const toErrMsg = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function PdfViewerContent(p: { ctx: PreviewViewerContext }) {
  let canvasEl: HTMLCanvasElement | undefined;
  let searchInput: HTMLInputElement | undefined;
  let currentDoc: PDFDocumentProxy | undefined;
  let activeRenderTask: RenderTask | undefined;
  let textCache: string[] = [];
  let pageItemsCache = new Map<number, PdfTextItemLike[]>();

  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [numPages, setNumPages] = createSignal(0);
  const [pageNumber, setPageNumber] = createSignal(1);
  const [pageInput, setPageInput] = createSignal("1");
  const [scale, setScale] = createSignal(1);
  const [outline, setOutline] = createSignal<PdfOutlineItem[]>([]);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [matches, setMatches] = createSignal<number[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = createSignal(0);
  const [highlights, setHighlights] = createSignal<PdfHighlightBox[]>([]);
  const [pageSize, setPageSize] = createSignal<{ width: number; height: number }>({ width: 0, height: 0 });

  const nativeActions = () => canOpenLocalFiles();
  const downloadHref = () => p.ctx.loaded.objectUrl;

  const canGoPrev = () => pageNumber() > 1;
  const canGoNext = () => pageNumber() < numPages();
  const clampedScale = (next: number) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(next.toFixed(2))));

  createEffect(() => {
    const total = numPages();
    const hasOutline = outline().length > 0;
    p.ctx.setHeaderControls({
      extraMeta: total > 0 ? `${pageNumber()} / ${total}` : undefined,
      copyText: () => p.ctx.entry.sourcePath ?? p.ctx.entry.sourceUrl ?? p.ctx.entry.name,
      modeSwitch: hasOutline ? (
        <div class="right-pane-segmented" role="group" aria-label={t("PDF 导航", "PDF navigation")}>
          <button
            type="button"
            aria-label={t("目录", "Outline")}
            aria-pressed={outlineOpen()}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <List size={13} aria-hidden="true" />
            <span>{t("目录", "Outline")}</span>
          </button>
        </div>
      ) : undefined,
    });
  });

  function jumpToPage(next: number) {
    const total = numPages();
    if (total <= 0) return;
    const bounded = Math.max(1, Math.min(total, Math.round(next)));
    setPageNumber(bounded);
    setPageInput(String(bounded));
  }

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInput?.focus();
      searchInput?.select();
    });
  }

  function closeSearch() {
    setSearchOpen(false);
    setHighlights([]);
  }

  function stepMatch(delta: -1 | 1) {
    const list = matches();
    if (list.length === 0) return;
    const nextIdx = (activeMatchIdx() + delta + list.length) % list.length;
    setActiveMatchIdx(nextIdx);
    jumpToPage(list[nextIdx]);
  }

  createEffect(() => {
    const bytes = p.ctx.loaded.bytes;
    if (!bytes) return;
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    setOutline([]);
    setMatches([]);
    setHighlights([]);
    textCache = [];
    pageItemsCache = new Map();

    void loadPdfDocument(bytes).then(async (doc) => {
      if (cancelled) {
        await doc.destroy();
        return;
      }
      currentDoc = doc;
      setNumPages(doc.numPages);
      setPageNumber(1);
      setPageInput("1");
      const resolvedOutline = await resolvePdfOutline(doc);
      if (!cancelled) {
        setOutline(resolvedOutline);
        setLoading(false);
      }
    }).catch((cause) => {
      if (!cancelled) {
        setError(toErrMsg(cause));
        setLoading(false);
      }
    });

    onCleanup(() => {
      cancelled = true;
      activeRenderTask?.cancel();
      activeRenderTask = undefined;
      const doc = currentDoc;
      currentDoc = undefined;
      if (doc) void doc.destroy();
    });
  });

  async function ensureTextExtracted(doc: PDFDocumentProxy): Promise<string[]> {
    if (textCache.length === doc.numPages) return textCache;
    const texts: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const items = content.items as PdfTextItemLike[];
      pageItemsCache.set(i, items);
      texts.push(items.map((item) => item.str ?? "").join(" ").toLowerCase());
    }
    textCache = texts;
    return texts;
  }

  createEffect(() => {
    const pageIdx = pageNumber();
    const currentScale = scale();
    const total = numPages();
    const query = searchOpen() ? searchQuery().trim() : "";
    if (!canvasEl || !currentDoc || total <= 0 || loading() || error()) return;
    let cancelled = false;
    const doc = currentDoc;
    activeRenderTask?.cancel();

    void doc.getPage(pageIdx).then(async (page) => {
      if (cancelled || !canvasEl) return;
      const viewport = page.getViewport({ scale: currentScale });
      const dpr = Math.min(window.devicePixelRatio, 2);
      canvasEl.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvasEl.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvasEl.style.width = `${viewport.width}px`;
      canvasEl.style.height = `${viewport.height}px`;
      setPageSize({ width: viewport.width, height: viewport.height });
      const ctx = canvasEl.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const task = page.render({ canvasContext: ctx, viewport });
      activeRenderTask = task;
      try {
        await task.promise;
      } catch (err) {
        if ((err as { name?: string })?.name === "RenderingCancelledException") return;
        throw err;
      }
      if (cancelled) return;
      if (query) {
        let items = pageItemsCache.get(pageIdx);
        if (!items) {
          const content = await page.getTextContent();
          items = content.items as PdfTextItemLike[];
          pageItemsCache.set(pageIdx, items);
        }
        if (!cancelled) {
          setHighlights(computePdfHighlightBoxes(items, viewport, query));
        }
      } else {
        setHighlights([]);
      }
    }).catch((cause) => {
      if (!cancelled) setError(toErrMsg(cause));
    });

    onCleanup(() => {
      cancelled = true;
      activeRenderTask?.cancel();
    });
  });

  createEffect(() => {
    const query = searchOpen() ? searchQuery().trim().toLowerCase() : "";
    const doc = currentDoc;
    const total = numPages();
    if (!query || !doc || total <= 0 || loading()) {
      setMatches([]);
      setActiveMatchIdx(0);
      if (!query) setHighlights([]);
      return;
    }
    let cancelled = false;
    void ensureTextExtracted(doc).then((pages) => {
      if (cancelled) return;
      const found: number[] = [];
      for (let i = 0; i < pages.length; i++) {
        if (pages[i].includes(query)) found.push(i + 1);
      }
      setMatches(found);
      setActiveMatchIdx(0);
      if (found.length > 0 && !found.includes(pageNumber())) {
        jumpToPage(found[0]);
      }
    }).catch(() => {});
    onCleanup(() => { cancelled = true; });
  });

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        const insideSearch = Boolean(searchInput && (event.target === searchInput || searchInput.contains(event.target as Node)));
        if (!insideSearch && shouldIgnorePreviewShortcut(event)) return;
        event.preventDefault();
        openSearch();
        return;
      }
      if (event.key === "Escape" && searchOpen() && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  const matchSummary = createMemo(() =>
    matches().length > 0 ? `${activeMatchIdx() + 1} / ${matches().length}` : "0 / 0",
  );

  return (
    <Show
      when={!error()}
      fallback={
        <div class="preview-error-panel right-pane-error-wrap">
          <p class="error" role="alert">{t("无法解析该 PDF 文档：", "Could not open PDF document: ")}{error()}</p>
          <div class="preview-media-fallback-actions">
            <Show when={downloadHref()}>
              {(url) => (
                <a class="preview-action-link" href={url()} download={p.ctx.entry.name}>
                  <Download size={14} aria-hidden="true" />
                  <span>{t("下载文件", "Download")}</span>
                </a>
              )}
            </Show>
            <Show when={p.ctx.entry.sourcePath}>
              <button
                type="button"
                class="primary"
                disabled={!nativeActions()}
                onClick={() => void openFileWithSystem(p.ctx.entry.sourcePath!).catch(p.ctx.report)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>{t("用系统默认应用打开", "Open with system app")}</span>
              </button>
            </Show>
          </div>
        </div>
      }
    >
      <div class="preview-pdf-shell">
        <div class="preview-pdf-toolbar" role="toolbar" aria-label={t("PDF 控制", "PDF controls")}>
          <div class="preview-pdf-group">
            <button type="button" class="preview-code-btn" disabled={!canGoPrev()} aria-label={t("上一页", "Previous page")} onClick={() => jumpToPage(pageNumber() - 1)}>
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
            <input
              type="number"
              class="preview-pdf-page-input"
              min={1}
              max={Math.max(1, numPages())}
              value={pageInput()}
              aria-label={t("页码", "Page number")}
              onInput={(event) => setPageInput(event.currentTarget.value)}
              onChange={(event) => {
                const parsed = Number.parseInt(event.currentTarget.value, 10);
                if (Number.isFinite(parsed)) jumpToPage(parsed);
                else setPageInput(String(pageNumber()));
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  const parsed = Number.parseInt(event.currentTarget.value, 10);
                  if (Number.isFinite(parsed)) jumpToPage(parsed);
                }
              }}
            />
            <span class="preview-pdf-total">/ {numPages() || "–"}</span>
            <button type="button" class="preview-code-btn" disabled={!canGoNext()} aria-label={t("下一页", "Next page")} onClick={() => jumpToPage(pageNumber() + 1)}>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>

          <div class="preview-pdf-group">
            <button type="button" class="preview-code-btn" disabled={scale() <= MIN_SCALE} aria-label={t("缩小", "Zoom out")} onClick={() => setScale((s) => clampedScale(s / 1.25))}>
              <Minus size={13} aria-hidden="true" />
            </button>
            <button type="button" class="preview-code-btn preview-pdf-zoom" aria-label={t("重置缩放", "Reset zoom")} onClick={() => setScale(1)}>
              {Math.round(scale() * 100)}%
            </button>
            <button type="button" class="preview-code-btn" disabled={scale() >= MAX_SCALE} aria-label={t("放大", "Zoom in")} onClick={() => setScale((s) => clampedScale(s * 1.25))}>
              <Plus size={13} aria-hidden="true" />
            </button>
            <button type="button" class="preview-code-btn" aria-label={t("页内搜索", "Find in PDF")} aria-pressed={searchOpen()} onClick={() => (searchOpen() ? closeSearch() : openSearch())}>
              <Search size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        <Show when={searchOpen()}>
          <div class="preview-code-search" role="search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchInput}
              type="search"
              aria-label={t("搜索 PDF", "Search PDF")}
              placeholder={t("在文档中搜索…", "Search document…")}
              value={searchQuery()}
              onInput={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  stepMatch(event.shiftKey ? -1 : 1);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch();
                }
              }}
            />
            <span class="preview-search-count" aria-live="polite">{matchSummary()}</span>
            <button type="button" disabled={matches().length === 0} aria-label={t("上一个匹配页", "Previous match page")} onClick={() => stepMatch(-1)}>
              <ChevronUp size={13} aria-hidden="true" />
            </button>
            <button type="button" disabled={matches().length === 0} aria-label={t("下一个匹配页", "Next match page")} onClick={() => stepMatch(1)}>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            <button type="button" aria-label={t("关闭搜索", "Close search")} onClick={closeSearch}>
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </Show>

        <div class="preview-pdf-layout">
          <div class="preview-pdf-stage">
            <Show when={loading()}>
              <p class="right-pane-status muted" role="status">{t("正在渲染 PDF…", "Rendering PDF…")}</p>
            </Show>
            <div
              class="preview-pdf-canvas-wrap"
              hidden={loading()}
              style={{
                width: pageSize().width > 0 ? `${pageSize().width}px` : undefined,
                height: pageSize().height > 0 ? `${pageSize().height}px` : undefined,
              }}
            >
              <canvas ref={canvasEl} class="preview-pdf-canvas" aria-label={t(`PDF 第 ${pageNumber()} 页`, `PDF page ${pageNumber()}`)} />
              <div class="preview-pdf-highlights" aria-hidden="true">
                <For each={highlights()}>
                  {(box) => (
                    <span
                      class="pdf-search-rect"
                      style={{
                        left: `${box.left}px`,
                        top: `${box.top}px`,
                        width: `${box.width}px`,
                        height: `${box.height}px`,
                      }}
                    />
                  )}
                </For>
              </div>
            </div>
          </div>

          <Show when={outlineOpen() && outline().length > 0}>
            <nav class="preview-toc" aria-label={t("PDF 目录", "PDF outline")}>
              <div class="preview-toc-title">{t("大纲", "Outline")}</div>
              <ul>
                <For each={outline()}>
                  {(item) => (
                    <li data-level={item.level}>
                      <button
                        type="button"
                        classList={{ active: pageNumber() === item.pageNumber }}
                        aria-current={pageNumber() === item.pageNumber ? "page" : undefined}
                        onClick={() => jumpToPage(item.pageNumber)}
                      >
                        {item.title}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </nav>
          </Show>
        </div>
      </div>
    </Show>
  );
}

export const pdfViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-pdf",
  mode: "pdf",
  widthGroup: "document",
  priority: 120,
  matches: (entry, loaded) => isPdfFile(entry.name, entry.mimeType) && loaded?.bytes !== undefined,
  render: (ctx) => <PdfViewerContent ctx={ctx} />,
};
