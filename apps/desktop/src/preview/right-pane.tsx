import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { canOpenLocalFiles, openFileWithSystem, revealFileInManager, saveArtifact } from "../api";
import { displayPathFromUrl } from "../code-highlight";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Maximize,
  Minimize,
  X,
} from "../icons";
import { t } from "../preferences";
import { IconButton, copyText } from "../ui";
import {
  clampPreviewWidth,
  isDrawerViewport,
  readSavedPreviewWidth,
  savePreviewWidth,
  shouldIgnorePreviewShortcut,
} from "./layout";
import { usePreview } from "./store";
import { openExternalUrl, isSafeHttpUrl } from "./web-utils";
import { WebReaderErrorView } from "./web-reader-viewer";
import { formatBytes, resolvePreviewViewer, type PreviewEntry } from "./types";

const MODE_LABELS: Record<string, () => string> = {
  image: () => t("图片", "Image"),
  markdown: () => "Markdown",
  code: () => t("代码", "Code"),
  diff: () => "Diff",
  json: () => "JSON",
  csv: () => "CSV",
  svg: () => "SVG",
  pdf: () => "PDF",
  video: () => t("视频", "Video"),
  audio: () => t("音频", "Audio"),
  html: () => "HTML",
  web: () => t("网页", "Web"),
};

function modeLabel(mode: string): string {
  return MODE_LABELS[mode]?.() ?? t("文件", "File");
}

export function RightPane(p: {
  active: boolean;
  hasInspector: boolean;
  inspector: JSX.Element;
  insertToDraft?: (snippet: string) => boolean;
  report(error: unknown): void;
}) {
  const preview = usePreview();
  const [viewportWidth, setViewportWidth] = createSignal(window.innerWidth);
  const [containerWidth, setContainerWidth] = createSignal(Math.max(420, window.innerWidth - 256));
  const [savedWidths, setSavedWidths] = createSignal<Partial<Record<string, number>>>({});
  const [dragging, setDragging] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saveStatus, setSaveStatus] = createSignal<{ saved: boolean; error?: string }>();

  let rootEl: HTMLDivElement | undefined;
  let inspectorSlot: HTMLDivElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollPositions = new Map<HTMLElement, number>();

  function snapshotInspectorScroll() {
    scrollPositions.clear();
    if (!inspectorSlot) return;
    for (const el of inspectorSlot.querySelectorAll<HTMLElement>("*")) {
      if (el.scrollTop > 0) scrollPositions.set(el, el.scrollTop);
    }
    if (inspectorSlot.scrollTop > 0) scrollPositions.set(inspectorSlot, inspectorSlot.scrollTop);
  }

  function restoreInspectorScroll() {
    const apply = () => {
      for (const [el, top] of scrollPositions) {
        if (el.isConnected) el.scrollTop = top;
      }
    };
    apply();
    requestAnimationFrame(apply);
  }

  onMount(() => {
    const removeHook = preview.addBeforeOpenHook(() => {
      if (p.active) snapshotInspectorScroll();
    });
    const onResize = () => setViewportWidth(window.innerWidth);
    const onPageHide = () => preview.close();
    window.addEventListener("resize", onResize);
    window.addEventListener("pagehide", onPageHide);
    onCleanup(() => {
      removeHook();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pagehide", onPageHide);
      if (copyTimer) clearTimeout(copyTimer);
    });
  });

  createEffect(() => {
    if (!visible() || !p.active) return;
    const parent = rootEl?.parentElement;
    if (!parent) return;
    setContainerWidth(parent.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(entry.contentRect.width);
    });
    observer.observe(parent);
    onCleanup(() => observer.disconnect());
  });

  createEffect(() => {
    if (!visible() || !inspectorSlot) return;
    const slot = inspectorSlot;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && !preview.isOpen()) {
        scrollPositions.set(target, target.scrollTop);
      }
    };
    slot.addEventListener("scroll", onScroll, { capture: true, passive: true });
    onCleanup(() => slot.removeEventListener("scroll", onScroll, true));
  });

  createEffect(on(() => preview.isOpen(), (open, prev) => {
    if (prev && !open && p.hasInspector) {
      restoreInspectorScroll();
    }
  }, { defer: true }));

  createEffect(on(() => preview.entry()?.key, () => {
    setCopied(false);
    setSaveStatus(undefined);
    setSaving(false);
  }));

  createEffect(() => {
    if (!p.active || !preview.isOpen()) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnorePreviewShortcut(event)) return;
      if (event.key === "Escape") {
        if (preview.handleEscape()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === "ArrowLeft" && preview.siblingsCount() > 1 && preview.siblingIndex() > 0) {
          event.preventDefault();
          preview.stepSibling(-1);
        } else if (event.key === "ArrowRight" && preview.siblingsCount() > 1 && preview.siblingIndex() + 1 < preview.siblingsCount()) {
          event.preventDefault();
          preview.stepSibling(1);
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown, true));
  });

  const isDrawer = () => isDrawerViewport(viewportWidth());
  const layoutMode = () => {
    if (!preview.isOpen()) return "inspector";
    if (preview.fullscreen()) return "fullscreen";
    return isDrawer() ? "drawer" : "split";
  };

  const targetWidth = createMemo(() => {
    const group = preview.widthGroup();
    const override = savedWidths()[group];
    const desired = override ?? readSavedPreviewWidth(group, viewportWidth());
    return clampPreviewWidth(desired, viewportWidth(), containerWidth());
  });

  const paneStyle = (): JSX.CSSProperties => {
    if (layoutMode() !== "split") return {};
    return { width: `${targetWidth()}px` };
  };

  const currentTitle = () => {
    const item = preview.entry();
    if (!item) return "";
    const articleTitle = item.source === "web" ? preview.loaded()?.article?.title : undefined;
    return articleTitle || item.displayName || item.name;
  };

  const lineRangeLabel = () => {
    const range = preview.entry()?.lineRange;
    if (!range) return "";
    return range.start === range.end ? `L${range.start}` : `L${range.start}–L${range.end}`;
  };

  const fallbackCopyPath = (item: PreviewEntry) =>
    item.sourcePath ?? (item.sourceUrl ? displayPathFromUrl(item.sourceUrl) : item.displayName || item.name);

  function triggerCopy(value: string) {
    void copyText(value).then(() => {
      if (copyTimer) clearTimeout(copyTimer);
      setCopied(true);
      copyTimer = setTimeout(() => setCopied(false), 1500);
    }, p.report);
  }

  function handleTopCopy() {
    const item = preview.entry();
    if (!item) return;
    const custom = preview.headerControls().copyText?.();
    triggerCopy(custom ?? fallbackCopyPath(item));
  }

  async function handleSaveNative(item: PreviewEntry) {
    if (!item.artifactId || saving()) return;
    setSaveStatus(undefined);
    setSaving(true);
    try {
      setSaveStatus({ saved: await saveArtifact(item.artifactId, item.name) });
    } catch (error) {
      setSaveStatus({ saved: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  }

  function handleOpenSystem(path: string) {
    void openFileWithSystem(path).catch(p.report);
  }

  function handleReveal(path: string) {
    void revealFileInManager(path).catch(p.report);
  }

  let dragStartX = 0;
  let dragStartWidth = 0;
  let dragCurrentWidth = 0;
  function startResize(event: PointerEvent) {
    if (event.button !== 0 || layoutMode() !== "split") return;
    event.preventDefault();
    dragStartX = event.clientX;
    dragStartWidth = targetWidth();
    dragCurrentWidth = dragStartWidth;
    setDragging(true);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function moveResize(event: PointerEvent) {
    if (!dragging()) return;
    const desired = dragStartWidth + (dragStartX - event.clientX);
    dragCurrentWidth = clampPreviewWidth(desired, viewportWidth(), containerWidth());
    const group = preview.widthGroup();
    setSavedWidths((prev) => ({ ...prev, [group]: dragCurrentWidth }));
  }
  function endResize() {
    if (!dragging()) return;
    setDragging(false);
    savePreviewWidth(preview.widthGroup(), dragCurrentWidth);
  }
  function resizeByKey(event: KeyboardEvent) {
    if (layoutMode() !== "split") return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowLeft" ? 24 : -24;
    const next = clampPreviewWidth(targetWidth() + delta, viewportWidth(), containerWidth());
    const group = preview.widthGroup();
    setSavedWidths((prev) => ({ ...prev, [group]: next }));
    savePreviewWidth(group, next);
  }

  const downloadUrl = () => {
    const data = preview.loaded();
    return data?.objectUrl ?? data?.mediaUrl;
  };

  const nativeLocalActions = () => canOpenLocalFiles();
  const externalWebUrl = () => {
    const item = preview.entry();
    if (!item || item.source !== "web") return undefined;
    const candidate = preview.loaded()?.article?.finalUrl ?? item.sourceUrl;
    return candidate && isSafeHttpUrl(candidate) ? candidate : undefined;
  };
  const visible = () => p.active && (p.hasInspector || preview.isOpen());
  const resolvedPlugin = () => {
    const item = preview.entry();
    const data = preview.loaded();
    if (!item || !data) return undefined;
    return resolvePreviewViewer(item, data);
  };

  return (
    <Show when={visible()}>
      <Show when={preview.isOpen() && isDrawer() && !preview.fullscreen()}>
        <div class="right-pane-scrim" aria-hidden="true" onClick={() => preview.close()} />
      </Show>
      <div
        ref={rootEl}
        class="right-pane"
        classList={{
          "is-preview-open": preview.isOpen(),
          "is-fullscreen": preview.fullscreen(),
          "is-drawer": preview.isOpen() && isDrawer() && !preview.fullscreen(),
          "is-resizing": dragging(),
        }}
        data-right-pane-layout={layoutMode()}
        data-preview-mode={preview.isOpen() ? preview.mode() : undefined}
        style={paneStyle()}
      >
        <Show when={layoutMode() === "split"}>
          <div
            class="right-pane-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t("调整预览宽度", "Resize preview pane")}
            aria-valuenow={targetWidth()}
            tabIndex={0}
            onPointerDown={startResize}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onLostPointerCapture={endResize}
            onKeyDown={resizeByKey}
          />
        </Show>

        <div
          ref={inspectorSlot}
          class="right-pane-inspector"
          hidden={preview.isOpen()}
          aria-hidden={preview.isOpen() ? "true" : undefined}
        >
          {p.inspector}
        </div>

        <Show when={preview.isOpen() && preview.entry()} keyed>
          {(item) => (
            <section class="right-pane-preview" role="region" aria-label={currentTitle()}>
              <header class="right-pane-header">
                <div class="right-pane-header-main">
                  <Show when={p.hasInspector}>
                    <button type="button" class="right-pane-back" onClick={() => preview.close()}>
                      <ArrowLeft size={14} aria-hidden="true" />
                      <span>{t("返回设置", "Back to settings")}</span>
                    </button>
                  </Show>
                  <Show when={preview.canGoBack() || preview.canGoForward()}>
                    <div class="right-pane-history">
                      <IconButton
                        icon={ArrowLeft}
                        label={t("后退", "Back")}
                        disabled={!preview.canGoBack()}
                        onClick={() => preview.goBack()}
                      />
                      <IconButton
                        icon={ArrowRight}
                        label={t("前进", "Forward")}
                        disabled={!preview.canGoForward()}
                        onClick={() => preview.goForward()}
                      />
                    </div>
                  </Show>
                  <div class="right-pane-title-group">
                    <h2 class="right-pane-title" title={currentTitle()}>{currentTitle()}</h2>
                    <div class="right-pane-meta">
                      <span class="right-pane-pill">{modeLabel(preview.mode())}</span>
                      <Show when={(preview.loaded()?.sizeBytes ?? item.sizeBytes) !== undefined}>
                        <span class="right-pane-pill right-pane-mono">
                          {formatBytes(preview.loaded()?.sizeBytes ?? item.sizeBytes!)}
                        </span>
                      </Show>
                      <Show when={preview.headerControls().extraMeta}>
                        {(meta) => <span class="right-pane-pill right-pane-mono">{meta()}</span>}
                      </Show>
                      <Show when={lineRangeLabel()}>
                        {(label) => <span class="preview-line-badge">{label()}</span>}
                      </Show>
                      <Show when={preview.siblingsCount() > 1}>
                        <span class="right-pane-pill right-pane-mono" aria-live="polite">
                          {preview.siblingIndex() + 1} / {preview.siblingsCount()}
                        </span>
                      </Show>
                    </div>
                  </div>
                </div>

                <div class="right-pane-header-actions">
                  <Show when={preview.headerControls().modeSwitch}>
                    {(controls) => <div class="right-pane-mode-slot">{controls()}</div>}
                  </Show>
                  <IconButton
                    icon={copied() ? Check : Copy}
                    label={copied() ? t("已复制", "Copied") : (preview.headerControls().copyLabel ?? t("复制", "Copy"))}
                    onClick={handleTopCopy}
                  />
                  <Show when={externalWebUrl()}>
                    {(url) => (
                      <a
                        class="icon-button right-pane-download"
                        href={url()}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={t("在外部浏览器打开", "Open in external browser")}
                        data-hint={t("在外部浏览器打开", "Open in external browser")}
                        onClick={(event) => {
                          if (event.defaultPrevented) return;
                          event.preventDefault();
                          openExternalUrl(url(), p.report);
                        }}
                      >
                        <ExternalLink size={16} aria-hidden="true" />
                      </a>
                    )}
                  </Show>
                  <Show when={item.source !== "web" && !preview.loadError() && preview.loaded()}>
                    <Show
                      when={nativeLocalActions() && item.source !== "draft" && item.artifactId}
                      fallback={
                        <Show when={downloadUrl()}>
                          {(url) => (
                            <a
                              class="icon-button artifact-save right-pane-download"
                              href={url()}
                              download={item.name}
                              aria-label={t("下载", "Download")}
                              data-hint={t("下载", "Download")}
                            >
                              <Download size={16} aria-hidden="true" />
                            </a>
                          )}
                        </Show>
                      }
                    >
                      <button
                        type="button"
                        class="icon-button artifact-save right-pane-download"
                        aria-label={t("保存文件", "Save file")}
                        data-hint={t("保存文件", "Save file")}
                        disabled={saving()}
                        onClick={() => void handleSaveNative(item)}
                      >
                        <Download size={16} aria-hidden="true" />
                      </button>
                    </Show>
                  </Show>
                  <Show when={item.sourcePath}>
                    {(path) => (
                      <>
                        <IconButton
                          icon={ExternalLink}
                          label={nativeLocalActions()
                            ? t("用系统应用打开", "Open with system app")
                            : t("用系统应用打开（仅桌面端可用）", "Open with system app (desktop only)")}
                          disabled={!nativeLocalActions()}
                          onClick={() => handleOpenSystem(path())}
                        />
                        <IconButton
                          icon={FolderOpen}
                          label={nativeLocalActions()
                            ? t("在文件管理器中定位", "Reveal in file manager")
                            : t("在文件管理器中定位（仅桌面端可用）", "Reveal in file manager (desktop only)")}
                          disabled={!nativeLocalActions()}
                          onClick={() => handleReveal(path())}
                        />
                      </>
                    )}
                  </Show>
                  <IconButton
                    icon={preview.fullscreen() ? Minimize : Maximize}
                    label={preview.fullscreen() ? t("退出全屏", "Exit fullscreen") : t("全屏聚焦", "Fullscreen")}
                    active={preview.fullscreen()}
                    onClick={() => preview.toggleFullscreen()}
                  />
                  <IconButton
                    icon={X}
                    label={t("关闭预览", "Close preview")}
                    onClick={() => preview.close()}
                  />
                </div>
              </header>

              <Show when={saveStatus()?.saved || saveStatus()?.error}>
                <div class="right-pane-save-notice">
                  <Show when={saveStatus()?.saved}>
                    <span class="artifact-saved muted" role="status">{t("已保存", "Saved")}</span>
                  </Show>
                  <Show when={saveStatus()?.error}>
                    {(err) => <p class="error" role="alert">{err()}</p>}
                  </Show>
                </div>
              </Show>

              <div class="right-pane-body">
                <Show
                  when={!preview.loading()}
                  fallback={<p class="right-pane-status muted" role="status">{t("正在读取文件…", "Opening file…")}</p>}
                >
                  <Show
                    when={!preview.loadError()}
                    fallback={
                      <Show
                        when={item.source === "web"}
                        fallback={
                          <Show
                            when={preview.loadError()!.status === 403 || preview.loadError()!.status === 404}
                            fallback={<p class="right-pane-error error" role="alert">{preview.loadError()!.message}</p>}
                          >
                            <div class="preview-error-panel right-pane-error-wrap">
                              <p class="error" role="alert">{preview.loadError()!.message}</p>
                              <p class="preview-error-reason">
                                {preview.loadError()!.status === 403
                                  ? t("该文件超出当前允许的预览范围。", "This file is outside the allowed preview scope.")
                                  : t("未找到该文件，可能已被移动或删除。", "This file could not be found. It may have been moved or deleted.")}
                              </p>
                              <div class="preview-error-path">
                                <code>{fallbackCopyPath(item)}</code>
                                <button
                                  type="button"
                                  class="preview-copy-path"
                                  data-copied={copied() ? "1" : undefined}
                                  onClick={() => triggerCopy(fallbackCopyPath(item))}
                                >
                                  <Show when={copied()} fallback={<Copy size={13} aria-hidden="true" />}>
                                    <Check size={13} aria-hidden="true" />
                                  </Show>
                                  {copied() ? t("已复制", "Copied") : t("复制路径", "Copy path")}
                                </button>
                              </div>
                            </div>
                          </Show>
                        }
                      >
                        <WebReaderErrorView
                          entry={item}
                          error={preview.loadError()!}
                          retry={() => preview.reload()}
                          report={p.report}
                        />
                      </Show>
                    }
                  >
                    <Show when={resolvedPlugin()}>
                      {(plugin) =>
                        plugin().render({
                          entry: item,
                          loaded: preview.loaded()!,
                          setHeaderControls: preview.setHeaderControls,
                          navigateFile: (url) => preview.navigateFile(url, p.report),
                          stepSibling: preview.stepSibling,
                          insertToDraft: p.insertToDraft,
                          reload: () => preview.reload(),
                          openWebReader: (url, label, pushHistory) => preview.openWebReader(url, label, { pushHistory }),
                          openLocalWeb: (url, label, pushHistory) => preview.openLocalWeb(url, label, { pushHistory }),
                          siblingsCount: preview.siblingsCount(),
                          siblingIndex: preview.siblingIndex(),
                          report: p.report,
                        })
                      }
                    </Show>
                  </Show>
                </Show>
              </div>
            </section>
          )}
        </Show>
      </div>
    </Show>
  );
}
