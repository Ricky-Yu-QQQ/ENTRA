import { Show, createResource, createSignal, onCleanup } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { ApiError, api, artifactStreamPath, resolveMediaStreamUrl } from "./api";
import { FileText, Play, X } from "./icons";
import { t } from "./preferences";
import { formatBytes, isAudioMime, isPreviewImageMime, isVideoMime, mimeBase, type PreviewArtifact } from "./preview/types";

export type { PreviewArtifact };
export const isPreviewImage = isPreviewImageMime;

const asDataUrl = (type: string, data: string) => `data:${type};base64,${data}`;

async function requestArtifactThumbnail(item: PreviewArtifact) {
  if (item.content !== undefined) return { content: item.content };
  if (item.error !== undefined) throw new ApiError(item.errorStatus ?? 500, item.error);
  return api<{ content: string }>(`artifacts/${encodeURIComponent(item.id)}?encoding=base64`);
}

function createThumbnail(item: () => PreviewArtifact & { sizeBytes: number }) {
  const [visible, setVisible] = createSignal(false);
  const [source] = createResource(() => visible() && item().sizeBytes <= 4 * 1024 * 1024 && item(), async (artifact) => {
    const mime = mimeBase(item().mimeType);
    if (isVideoMime(mime) && artifact.id) {
      const streamPath = artifactStreamPath(artifact.id);
      if (streamPath) return resolveMediaStreamUrl(streamPath) ?? undefined;
    }
    try {
      return asDataUrl(mime, (await requestArtifactThumbnail(artifact)).content);
    } catch {
      return undefined;
    }
  });
  const observe = (tile: HTMLElement) => {
    const mime = mimeBase(item().mimeType);
    if (!isPreviewImageMime(mime) && !isVideoMime(mime)) return;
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
  return (
    <span class="context-file-icon" ref={(el) => { if (isPreviewImage(p.item.mimeType)) observe(el); }}>
      <Show when={!broken() && source()} fallback={<FileText size={17} aria-hidden="true" />}>
        {(url) => <img src={url()} alt="" draggable={false} onError={() => setBroken(true)} />}
      </Show>
    </span>
  );
}

export function ArtifactTile(p: { item: ArtifactRef; compact?: boolean; open(): void }) {
  const mime = () => mimeBase(p.item.mimeType);
  const visual = () => isPreviewImageMime(mime()) || isVideoMime(mime());
  const { source, observe } = createThumbnail(() => p.item);
  return (
    <button
      type="button"
      class="artifact message-file-tile"
      classList={{
        "message-media-tile": visual(),
        "message-inline-image": p.compact,
      }}
      ref={observe}
      aria-label={p.item.name}
      data-hint={p.item.name}
      onClick={p.open}
    >
      <Show when={source()}>
        {(url) => (
          <Show
            when={isPreviewImageMime(mime())}
            fallback={<video src={url()} muted preload="metadata" tabindex={-1} aria-hidden="true" />}
          >
            <img src={url()} alt="" draggable={false} />
          </Show>
        )}
      </Show>
      <Show when={visual() && (isVideoMime(mime()) || !source())}>
        <span class="media-tile-icon" aria-hidden="true">
          <Show when={isVideoMime(mime())} fallback={<FileText size={17} />}>
            <Play size={16} />
          </Show>
        </span>
      </Show>
      <Show when={!visual()}>
        <span class="file-tile-icon" aria-hidden="true">
          <Show when={isAudioMime(mime())} fallback={<FileText size={17} />}>
            <Play size={16} />
          </Show>
        </span>
      </Show>
      <span class="file-tile-label">
        <strong>{p.item.name}</strong>
        <small>{formatBytes(p.item.sizeBytes)}</small>
      </span>
    </button>
  );
}

const readDraftImage = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error(t("无法读取图片", "Could not open image")));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

export function DraftAttachment(p: { file: File; open(): void; remove(): void }) {
  const [image] = createResource(() => isPreviewImageMime(p.file.type) && p.file, (file) => readDraftImage(file).catch(() => undefined));
  return (
    <div class="artifact draft-attachment" classList={{ "draft-image": !!image() }}>
      <Show
        when={image()}
        fallback={
          <>
            <FileText size={16} aria-hidden="true" />
            <span class="file-tile-label">
              <strong>{p.file.name}</strong>
              <small>{formatBytes(p.file.size)}</small>
            </span>
          </>
        }
      >
        {(source) => (
          <button
            type="button"
            class="draft-thumbnail"
            aria-label={t(`预览 ${p.file.name}`, `Preview ${p.file.name}`)}
            onClick={p.open}
          >
            <img src={source()} alt="" />
          </button>
        )}
      </Show>
      <button
        type="button"
        class="draft-remove"
        aria-label={t(`移除附件 ${p.file.name}`, `Remove attachment ${p.file.name}`)}
        onClick={p.remove}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
