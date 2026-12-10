import { Match, Show, Switch, createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { api, native, saveArtifact } from "./api";
import { Download, FileText, Play, X } from "./icons";
import { Markdown } from "./markdown";
import { t } from "./preferences";
import { IconButton, Modal } from "./ui";

export type PreviewArtifact = Pick<ArtifactRef, "id" | "name" | "mimeType">;

const mimeType = (type: string) => type.split(";", 1)[0].toLowerCase();
const imageType = (type: string) => /^image\/(?:png|jpeg|gif|webp|avif)$/u.test(type);
export const isPreviewImage = (type: string) => imageType(mimeType(type));
const videoType = (type: string) => /^video\/(?:mp4|webm|ogg|quicktime)$/u.test(type);
const audioType = (type: string) => /^audio\/(?:mpeg|mp4|ogg|wav|x-wav|webm|aac)$/u.test(type);
const asDataUrl = (type: string, data: string) => `data:${type};base64,${data}`;
const requestArtifact = (id: string) => api<{ content: string }>(`artifacts/${encodeURIComponent(id)}?encoding=base64`);

function attachmentSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactTile(p: { item: ArtifactRef; compact?: boolean; open(): void }) {
  const mime = () => mimeType(p.item.mimeType);
  const visual = () => imageType(mime()) || videoType(mime());
  const [visible, setVisible] = createSignal(false);
  const [data] = createResource(() => visible() && visual() && p.item.sizeBytes <= 4 * 1024 * 1024 && p.item.id,
    (id) => requestArtifact(id).catch(() => undefined));
  let tile!: HTMLButtonElement;
  onMount(() => {
    if (!visual()) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(tile);
    onCleanup(() => observer.disconnect());
  });
  return <button type="button" class="artifact message-file-tile" classList={{
    "message-media-tile": visual(), "message-inline-image": p.compact,
  }}
    ref={tile} aria-label={p.item.name} title={p.item.name} onClick={p.open}>
    <Show when={data()}>{(asset) => <Show when={imageType(mime())} fallback={
      <video src={asDataUrl(mime(), asset().content)} muted preload="metadata" tabindex={-1} aria-hidden="true" />
    }><img src={asDataUrl(mime(), asset().content)} alt="" draggable={false} /></Show>}</Show>
    <Show when={visual() && (videoType(mime()) || !data())}><span class="media-tile-icon" aria-hidden="true">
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
  if (!imageType(mimeType(p.item.mimeType))) return <FilePreview item={p.item} close={p.close} />;
  const images = (p.items ?? [p.item]).filter((item) => imageType(mimeType(item.mimeType)));
  return <ImageViewer images={images} initial={images.findIndex(({ id }) => id === p.item.id)} close={p.close} inline={p.inline} />;
}

function ImageViewer(p: { images: GalleryImage[]; initial: number; close(): void; inline?: boolean }) {
  const [index, setIndex] = createSignal(Math.max(0, p.initial));
  const [zoom, setZoom] = createSignal(false);
  const [frameSize, setFrameSize] = createSignal({ width: 0, height: 0 });
  const [size, setSize] = createSignal<{ width: number; height: number }>();
  const [broken, setBroken] = createSignal(false);
  const item = () => p.images[index()];
  const [source] = createResource(item, async (image) => {
    try {
      const url = image instanceof File ? await readDraftImage(image)
        : asDataUrl(mimeType(image.mimeType), (await requestArtifact(image.id)).content);
      return { url };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  const scale = () => {
    const image = size(), frame = frameSize();
    return image && Math.min(1, frame.width / image.width, frame.height / image.height) * (zoom() ? 2 : 1);
  };
  let viewport!: HTMLDivElement;
  onMount(() => {
    const observer = new ResizeObserver(([entry]) => setFrameSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(viewport);
    onCleanup(() => observer.disconnect());
  });
  function move(direction: number) {
    setZoom(false);
    setSize(undefined);
    setBroken(false);
    setIndex((value) => value + direction);
    viewport.scrollTo(0, 0);
  }
  function toggleZoom() {
    setZoom((value) => !value);
    viewport.scrollTo((viewport.scrollWidth - viewport.clientWidth) / 2, (viewport.scrollHeight - viewport.clientHeight) / 2);
  }
  const content = () => <>
    <div class="image-viewport" ref={viewport} tabindex={zoom() ? 0 : undefined}
      aria-label={t("图片预览", "Image preview")}>
      <Show when={!source.loading} fallback={<p role="status">{t("正在读取文件…", "Opening file…")}</p>}>
        <Show when={source()} keyed>{(result) =>
          <Show when={!broken() && result.url} fallback={<p class="error" role="alert">
            {result.error ?? t("无法显示图片", "Could not display image")}
          </p>}>{(url) =>
            <img src={url()} alt={item().name} draggable={false}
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
        <button type="button" disabled={!size() || broken()} onClick={toggleZoom}>
          {zoom() ? t("适应窗口", "Fit to window") : t("放大", "Zoom in")}
        </button>
        <Show when={!source.loading && source()?.url}>{(url) =>
          <Show when={item()} keyed>{(image) => <ArtifactDownload item={image} url={url()} />}</Show>
        }</Show>
      </div>
    </div>
  </>;
  return p.inline ? <section class="artifact-dialog chat-image-viewer" aria-label={item().name}>
    <div class="modal-head">
      <h2>{item().name}</h2>
      <IconButton icon={X} label={t("关闭图片", "Close image")} onClick={p.close} />
    </div>
    {content()}
  </section> : <Modal title={item().name} close={p.close} class="artifact-dialog image-viewer">{content()}</Modal>;
}

function FilePreview(p: { item: PreviewArtifact; close(): void }) {
  const [data] = createResource(() => p.item.id, async (id) => {
    try {
      return await requestArtifact(id);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  const [error, setError] = createSignal<string>();
  const mime = () => mimeType(p.item.mimeType);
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
  return (
    <Modal title={p.item.name} close={p.close} class="artifact-dialog">
      <Show when={!data.loading} fallback={<p class="muted" role="status">{t("正在读取文件…", "Opening file…")}</p>}>
        <Show when={data()}>{(result) => {
          const loaded = result();
          if ("error" in loaded) return <p class="error" role="alert">{loaded.error}</p>;
          return (
            <>
              <Switch fallback={
                <Show when={text() !== undefined} fallback={<p class="muted">{t("保存后可打开此文件。", "Save this file to open it.")}</p>}>
                  <Show when={mime() === "text/markdown" || /\.md$/iu.test(p.item.name)} fallback={<pre class="preview">{text()}</pre>}>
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
  async function save(item: PreviewArtifact) {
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
  return <Show when={native && !(p.item instanceof File) && p.item} fallback={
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
