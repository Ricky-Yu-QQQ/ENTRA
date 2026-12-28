import { Match, Show, Switch, createEffect, createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { ApiError, api, native, saveArtifact } from "./api";
import { displayPathFromUrl, highlightCode, languageForFileName, splitHighlightedLines, type LineRange } from "./code-highlight";
import { Check, Copy, Download, FileText, Play, X } from "./icons";
import { Markdown } from "./markdown";
import { t } from "./preferences";
import { IconButton, Modal, copyText } from "./ui";

export type PreviewArtifact = Pick<ArtifactRef, "name" | "mimeType"> & {
  displayName?: string;
  sourceUrl?: string;
  sourcePath?: string;
  lineRange?: LineRange;
} & (
  | { id: string; content?: never; error?: never; errorStatus?: never }
  | { id?: never; content: string; error?: never; errorStatus?: never }
  | { id?: never; content?: never; error: string; errorStatus?: number }
);

const mimeType = (type: string) => type.split(";", 1)[0].toLowerCase();
const imageType = (type: string) => /^image\/(?:png|jpeg|gif|webp|avif)$/u.test(type);
export const isPreviewImage = (type: string) => imageType(mimeType(type));
const videoType = (type: string) => /^video\/(?:mp4|webm|ogg|quicktime)$/u.test(type);
const audioType = (type: string) => /^audio\/(?:mpeg|mp4|ogg|wav|x-wav|webm|aac)$/u.test(type);
const asDataUrl = (type: string, data: string) => `data:${type};base64,${data}`;
async function requestArtifact(item: PreviewArtifact) {
  if (item.content !== undefined) return { content: item.content };
  if (item.error !== undefined) throw new ApiError(item.errorStatus ?? 500, item.error);
  return api<{ content: string }>(`artifacts/${encodeURIComponent(item.id)}?encoding=base64`);
}

function attachmentSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function createThumbnail(item: () => PreviewArtifact & { sizeBytes: number }) {
  const [visible, setVisible] = createSignal(false);
  const [source] = createResource(() => visible() && item().sizeBytes <= 4 * 1024 * 1024 && item(), async (artifact) => {
    const mime = mimeType(item().mimeType);
    try {
      return asDataUrl(mime, (await requestArtifact(artifact)).content);
    } catch {
      return undefined;
    }
  });
  const observe = (tile: HTMLElement) => {
    const mime = mimeType(item().mimeType);
    if (!imageType(mime) && !videoType(mime)) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(tile);
    onCleanup(() => observer.disconnect());
  };
  return { source, observe };
}

export function AttachmentIcon(p: { item: PreviewArtifact & { sizeBytes: number } }) {
  const { source, observe } = createThumbnail(() => p.item);
  const [broken, setBroken] = createSignal(false);
  return <span class="context-file-icon" ref={el => { if (isPreviewImage(p.item.mimeType)) observe(el); }}>
    <Show when={!broken() && source()} fallback={<FileText size={17} aria-hidden="true" />}>
      {url => <img src={url()} alt="" draggable={false} onError={() => setBroken(true)} />}
    </Show>
  </span>;
}

export function ArtifactTile(p: { item: ArtifactRef; compact?: boolean; open(): void }) {
  const mime = () => mimeType(p.item.mimeType);
  const visual = () => imageType(mime()) || videoType(mime());
  const { source, observe } = createThumbnail(() => p.item);
  return <button type="button" class="artifact message-file-tile" classList={{
    "message-media-tile": visual(), "message-inline-image": p.compact,
  }}
    ref={observe} aria-label={p.item.name} data-hint={p.item.name} onClick={p.open}>
    <Show when={source()}>{(url) => <Show when={imageType(mime())} fallback={
      <video src={url()} muted preload="metadata" tabindex={-1} aria-hidden="true" />
    }><img src={url()} alt="" draggable={false} /></Show>}</Show>
    <Show when={visual() && (videoType(mime()) || !source())}><span class="media-tile-icon" aria-hidden="true">
      <Show when={videoType(mime())} fallback={<FileText size={17} />}><Play size={16} /></Show>
    </span></Show>
    <Show when={!visual()}><span class="file-tile-icon" aria-hidden="true">
      <Show when={audioType(mime())} fallback={<FileText size={17} />}><Play size={16} /></Show>
    </span></Show>
    <span class="file-tile-label"><strong>{p.item.name}</strong><small>{attachmentSize(p.item.sizeBytes)}</small></span>
  </button>;
}

const readDraftImage = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error(t("无法读取图片", "Could not open image")));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

export function DraftAttachment(p: { file: File; open(): void; remove(): void }) {
  const [image] = createResource(() => imageType(mimeType(p.file.type)) && p.file, (file) => readDraftImage(file).catch(() => undefined));
  return <div class="artifact draft-attachment" classList={{ "draft-image": !!image() }}>
    <Show when={image()} fallback={<>
      <FileText size={16} aria-hidden="true" />
      <span class="file-tile-label"><strong>{p.file.name}</strong><small>{attachmentSize(p.file.size)}</small></span>
    </>}>{(source) => <>
      <button type="button" class="draft-thumbnail" aria-label={t(`预览 ${p.file.name}`, `Preview ${p.file.name}`)}
        onClick={p.open}><img src={source()} alt="" /></button>
    </>}</Show>
    <button type="button" class="draft-remove" aria-label={t(`移除附件 ${p.file.name}`, `Remove attachment ${p.file.name}`)}
      onClick={p.remove}><X size={13} aria-hidden="true" /></button>
  </div>;
}

type GalleryImage = File | PreviewArtifact;

export function DraftImagePreview(p: { file: File; files: File[]; close(): void }) {
  const images = p.files.filter((file) => imageType(mimeType(file.type)));
  return <ImageViewer images={images} initial={images.indexOf(p.file)} close={p.close} inline />;
}

export function ArtifactPreview(p: { item: PreviewArtifact; items?: PreviewArtifact[]; close(): void; inline?: boolean }) {
  if (("error" in p.item && p.item.error !== undefined) || !imageType(mimeType(p.item.mimeType))) {
    return <FilePreview item={p.item} close={p.close} />;
  }
  const images = (p.items ?? [p.item]).filter((item) => imageType(mimeType(item.mimeType)));
  return <ImageViewer images={images} initial={images.findIndex(({ id }) => id === p.item.id)} close={p.close} inline={p.inline} />;
}

function ImageViewer(p: { images: GalleryImage[]; initial: number; close(): void; inline?: boolean }) {
  const [index, setIndex] = createSignal(Math.max(0, p.initial));
  const [zoom, setZoom] = createSignal(1);
  const [frameSize, setFrameSize] = createSignal({ width: 0, height: 0 });
  const [size, setSize] = createSignal<{ width: number; height: number }>();
  const [broken, setBroken] = createSignal(false);
  const item = () => p.images[index()];
  const name = () => {
    const file = item();
    return file instanceof File ? file.name : file.displayName || file.name;
  };
  const [source] = createResource(item, async (image) => {
    try {
      const url = image instanceof File ? await readDraftImage(image)
        : asDataUrl(mimeType(image.mimeType), (await requestArtifact(image)).content);
      return { url };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  const scale = () => {
    const image = size(), frame = frameSize();
    return image && Math.min(1, frame.width / image.width, frame.height / image.height) * zoom();
  };
  let viewport!: HTMLDivElement;
  onMount(() => {
    const observer = new ResizeObserver(([entry]) => setFrameSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(viewport);
    onCleanup(() => observer.disconnect());
  });
  function move(direction: number) {
    setZoom(1);
    setSize(undefined);
    setBroken(false);
    setIndex((value) => value + direction);
    viewport.scrollTo(0, 0);
  }
  function zoomTo(value: number, pointer?: { clientX: number; clientY: number }) {
    if (!size() || broken()) return;
    const next = Math.max(0.25, Math.min(12, value));
    const image = viewport.querySelector("img");
    if (!image || next === zoom()) return;
    const before = image.getBoundingClientRect();
    const bounds = viewport.getBoundingClientRect();
    const x = pointer?.clientX ?? bounds.left + bounds.width / 2;
    const y = pointer?.clientY ?? bounds.top + bounds.height / 2;
    const ratio = next / zoom();
    setZoom(next);
    // Keep the pixel under the pointer fixed even as the auto margins disappear.
    const after = image.getBoundingClientRect();
    viewport.scrollBy(after.left - x + (x - before.left) * ratio, after.top - y + (y - before.top) * ratio);
  }

  onMount(() => {
    let gestureScale: number | undefined;
    function wheel(event: WheelEvent) {
      if (!size() || broken() || event.deltaY === 0) return;
      event.preventDefault();
      if (gestureScale !== undefined) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
      zoomTo(zoom() * Math.exp(-Math.max(-1, Math.min(1, delta * (event.ctrlKey ? 0.01 : 0.0025)))), event);
    }
    // WKWebView reports trackpad pinches as GestureEvents instead of Ctrl+wheel.
    function gesture(event: Event) {
      event.preventDefault();
      if (event.type === "gestureend") { gestureScale = undefined; return; }
      if (event.type === "gesturestart") gestureScale = zoom();
      const pinch = event as MouseEvent & { scale: number };
      if (gestureScale && Number.isFinite(pinch.scale)) zoomTo(gestureScale * pinch.scale, pinch);
    }
    function keys(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !viewport.getClientRects().length ||
        (event.target instanceof Element && event.target.closest("textarea,input,[contenteditable=true]")) ||
        (p.inline && document.querySelector("dialog[open]"))) return;
      if (!(event.ctrlKey || event.metaKey || viewport.parentElement?.contains(event.target as Node))) return;
      if (!["+", "=", "-", "0"].includes(event.key)) return;
      event.preventDefault();
      zoomTo(event.key === "0" ? 1 : zoom() * (event.key === "-" ? 0.8 : 1.25));
    }
    viewport.addEventListener("wheel", wheel, { passive: false });
    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    for (const type of gestures) viewport.addEventListener(type, gesture, { passive: false });
    document.addEventListener("keydown", keys);
    onCleanup(() => {
      viewport.removeEventListener("wheel", wheel);
      for (const type of gestures) viewport.removeEventListener(type, gesture);
      document.removeEventListener("keydown", keys);
    });
  });
  let drag: { x: number; y: number; left: number; top: number } | undefined;
  const content = () => <>
    <div class="image-viewport" ref={viewport} tabindex={0} classList={{ "image-zoomed": zoom() > 1 }}
      aria-label={t("图片预览", "Image preview")}
      onDblClick={event => zoomTo(zoom() === 1 ? 2 : 1, event)}
      onPointerDown={event => {
        if (event.button || zoom() <= 1 || event.pointerType === "touch") return;
        drag = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
        viewport.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (drag && viewport.hasPointerCapture(event.pointerId))
          viewport.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
      }}
      onLostPointerCapture={() => { drag = undefined; }}>
      <Show when={!source.loading} fallback={<p role="status">{t("正在读取文件…", "Opening file…")}</p>}>
        <Show when={source()} keyed>{(result) =>
          <Show when={!broken() && result.url} fallback={<p class="error" role="alert">
            {result.error ?? t("无法显示图片", "Could not display image")}
          </p>}>{(url) =>
            <img src={url()} alt={name()} draggable={false}
              onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              onError={() => setBroken(true)}
              style={{ width: `${(size()?.width ?? 0) * (scale() || 0)}px` }}
            />
          }</Show>
        }</Show>
      </Show>
    </div>
    <div class="image-viewer-controls">
      <Show when={p.images.length > 1}>
        <div class="image-viewer-navigation">
          <button type="button" disabled={index() === 0} onClick={() => move(-1)}>{t("上一张", "Previous")}</button>
          <span aria-live="polite">{index() + 1} / {p.images.length}</span>
          <button type="button" disabled={index() + 1 === p.images.length} onClick={() => move(1)}>{t("下一张", "Next")}</button>
        </div>
      </Show>
      <div class="image-viewer-actions">
        <div class="image-zoom-controls">
          <button type="button" disabled={!size() || broken() || zoom() <= 0.25} onClick={() => zoomTo(zoom() / 1.25)}
            aria-label={t("缩小", "Zoom out")}>−</button>
          <button type="button" class="image-zoom-reset" disabled={!size() || broken()} onClick={() => zoomTo(1)}
            data-hint={t("适应窗口", "Fit to window")} aria-label={t("适应窗口", "Fit to window")}>{Math.round(zoom() * 100)}%</button>
          <button type="button" disabled={!size() || broken() || zoom() >= 12} onClick={() => zoomTo(zoom() * 1.25)}
            aria-label={t("放大", "Zoom in")}>+</button>
        </div>
        <Show when={!source.loading && source()?.url}>{(url) =>
          <Show when={item()} keyed>{(image) => <ArtifactDownload item={image} url={url()} />}</Show>
        }</Show>
      </div>
    </div>
  </>;
  return p.inline ? <section class="artifact-dialog chat-image-viewer" aria-label={name()}>
    <div class="modal-head">
      <h2>{name()}</h2>
      <IconButton icon={X} label={t("关闭图片", "Close image")} onClick={p.close} />
    </div>
    {content()}
  </section> : <Modal title={name()} close={p.close} class="artifact-dialog image-viewer">{content()}</Modal>;
}

function CodePreview(p: { text: string; name: string; lineRange?: LineRange }) {
  let pre!: HTMLPreElement;
  let codeEl!: HTMLElement;
  const language = createMemo(() => languageForFileName(p.name));
  const highlighted = createMemo(() => {
    const normalized = p.text.replaceAll("\r\n", "\n").replace(/\n$/u, "");
    return highlightCode(normalized, language());
  });
  const lineHtmls = createMemo(() => splitHighlightedLines(highlighted().html));
  const structured = () => Boolean(language() || p.lineRange);
  const rangeLabel = () => {
    const range = p.lineRange;
    if (!range) return "";
    return range.start === range.end ? `L${range.start}` : `L${range.start}–L${range.end}`;
  };
  createEffect(() => {
    const lines = lineHtmls();
    const range = p.lineRange;
    codeEl.innerHTML = lines.map((line, index) => {
      const lineNumber = index + 1;
      const active = range && lineNumber >= range.start && lineNumber <= range.end;
      return `<span class="preview-line${active ? " preview-line-highlighted" : ""}" data-line="${lineNumber}">${line}</span>`;
    }).join("");
    if (range) {
      const frame = requestAnimationFrame(() => {
        const target = codeEl.querySelector<HTMLElement>(`[data-line="${range.start}"]`);
        if (target) pre.scrollTop = Math.max(0, target.offsetTop - pre.clientHeight / 3);
      });
      onCleanup(() => cancelAnimationFrame(frame));
    }
  });
  return (
    <>
      <Show when={structured()}>
        <div class="preview-meta">
          <Show when={language()}>{(lang) => <span>{lang()}</span>}</Show>
          <Show when={rangeLabel()}>{(label) => <span class="preview-line-badge">{label()}</span>}</Show>
        </div>
      </Show>
      <pre ref={pre} class="preview" classList={{ "preview-code": structured(), "preview-numbered": structured() }}>
        <code ref={codeEl} classList={{ hljs: highlighted().highlighted }} />
      </pre>
    </>
  );
}

function FilePreview(p: { item: PreviewArtifact; close(): void }) {
  const [data] = createResource(() => p.item, async (item) => {
    try {
      return await requestArtifact(item);
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
        status: error instanceof ApiError ? error.status : undefined,
      };
    }
  });
  const [error, setError] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { if (copyTimer) clearTimeout(copyTimer); });
  const mime = () => mimeType(p.item.mimeType);
  const copyPath = () => p.item.sourcePath ?? (p.item.sourceUrl ? displayPathFromUrl(p.item.sourceUrl) : p.item.displayName || p.item.name);
  const text = createMemo(() => {
    const result = data();
    const typedText = /^(?:text\/|application\/(?:json|xml|javascript|[\w.+-]+\+(?:json|xml))$)/u.test(mime());
    if (!result || !("content" in result) || (!typedText && mime() !== "application/octet-stream")) return;
    try {
      const bytes = Uint8Array.from(atob(result.content), (value) => value.charCodeAt(0));
      const decoded = new TextDecoder("utf-8", { fatal: !typedText }).decode(bytes);
      return typedText || !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(decoded) ? decoded : undefined;
    } catch {
      return;
    }
  });
  function handleCopyPath() {
    void copyText(copyPath()).then(() => {
      if (copyTimer) clearTimeout(copyTimer);
      setCopied(true);
      copyTimer = setTimeout(() => setCopied(false), 1500);
    }, (err) => setError(String(err)));
  }
  return (
    <Modal title={p.item.name} close={p.close} class="artifact-dialog">
      <Show when={!data.loading} fallback={<p class="muted" role="status">{t("正在读取文件…", "Opening file…")}</p>}>
        <Show when={data()}>{(result) => {
          const loaded = result();
          if ("error" in loaded) {
            const copyable = loaded.status === 403 || loaded.status === 404;
            return (
              <Show when={copyable} fallback={<p class="error" role="alert">{loaded.error}</p>}>
                <div class="preview-error-panel">
                  <p class="error" role="alert">{loaded.error}</p>
                  <p class="preview-error-reason">
                    {loaded.status === 403
                      ? t("该文件超出当前允许的预览范围。", "This file is outside the allowed preview scope.")
                      : t("未找到该文件，可能已被移动或删除。", "This file could not be found. It may have been moved or deleted.")}
                  </p>
                  <div class="preview-error-path">
                    <code>{copyPath()}</code>
                    <button type="button" class="preview-copy-path" data-copied={copied() ? "1" : undefined} onClick={handleCopyPath}>
                      <Show when={copied()} fallback={<Copy size={13} aria-hidden="true" />}>
                        <Check size={13} aria-hidden="true" />
                      </Show>
                      {copied() ? t("已复制", "Copied") : t("复制路径", "Copy path")}
                    </button>
                  </div>
                  <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
                </div>
              </Show>
            );
          }
          return (
            <>
              <Switch fallback={
                <Show when={text() !== undefined} fallback={<p class="muted">{t("保存后可打开此文件。", "Save this file to open it.")}</p>}>
                  <Show when={(mime() === "text/markdown" || /\.md$/iu.test(p.item.name)) && !p.item.lineRange} fallback={
                    <CodePreview text={text()!} name={p.item.name} lineRange={p.item.lineRange} />
                  }>
                    <Markdown text={text()!} report={(error) => setError(String(error))} />
                  </Show>
                </Show>
              }>
                <Match when={videoType(mime())}>
                  <video class="artifact-video" src={asDataUrl(mime(), loaded.content)} controls preload="metadata" aria-label={p.item.name} />
                </Match>
                <Match when={audioType(mime())}>
                  <audio class="artifact-audio" src={asDataUrl(mime(), loaded.content)} controls preload="metadata" aria-label={p.item.name} />
                </Match>
              </Switch>
              <ArtifactDownload item={p.item} url={asDataUrl("application/octet-stream", loaded.content)} />
              <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
            </>
          );
        }}</Show>
      </Show>
    </Modal>
  );
}


function ArtifactDownload(p: { item: GalleryImage; url: string }) {
  const [saving, setSaving] = createSignal(false);
  const [status, setStatus] = createSignal<{ saved: boolean; error?: string }>();
  async function save(item: PreviewArtifact & { id: string }) {
    setStatus(undefined);
    setSaving(true);
    try {
      setStatus({ saved: await saveArtifact(item.id, item.name) });
    } catch (error) {
      setStatus({ saved: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  }
  return <Show when={native && !(p.item instanceof File) && p.item.id !== undefined && p.item} fallback={
    <a class="artifact-save" href={p.url} download={p.item.name}>
      <Download size={15} aria-hidden="true" />
      {t("下载", "Download")}
    </a>
  }>{(item) => <>
    <button type="button" class="artifact-save" disabled={saving()} onClick={() => void save(item())}>
      <Download size={15} aria-hidden="true" />
      {t("保存文件", "Save file")}
    </button>
    <Show when={status()?.saved}><span class="artifact-saved muted" role="status">{t("已保存", "Saved")}</span></Show>
    <Show when={status()?.error}><p class="error" role="alert">{status()?.error}</p></Show>
  </>}</Show>;
}
