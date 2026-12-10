import { Match, Show, Switch, createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { api, native, saveArtifact } from "./api";
import { Download, FileText, Play, X } from "./icons";
import { Markdown } from "./markdown";
import { t } from "./preferences";
import { Modal } from "./ui";

export type PreviewArtifact = Pick<ArtifactRef, "id" | "name" | "mimeType">;

const mimeType = (type: string) => type.split(";", 1)[0].toLowerCase();
const imageType = (type: string) => /^image\/(?:png|jpeg|gif|webp|avif)$/u.test(type);
const videoType = (type: string) => /^video\/(?:mp4|webm|ogg|quicktime)$/u.test(type);
const audioType = (type: string) => /^audio\/(?:mpeg|mp4|ogg|wav|x-wav|webm|aac)$/u.test(type);
const asDataUrl = (type: string, data: string) => `data:${type};base64,${data}`;
const requestArtifact = (id: string) => api<{ content: string }>(`artifacts/${encodeURIComponent(id)}?encoding=base64`);

function attachmentSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactTile(p: { item: ArtifactRef; open(): void }) {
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
  return <button type="button" class="artifact message-file-tile" classList={{ "message-media-tile": visual() }}
    ref={tile} aria-label={p.item.name} title={p.item.name} onClick={p.open}>
    <Show when={data()}>{(asset) => <Show when={imageType(mime())} fallback={
      <video src={asDataUrl(mime(), asset().content)} muted preload="metadata" tabindex={-1} aria-hidden="true" />
    }><img src={asDataUrl(mime(), asset().content)} alt="" draggable={false} /></Show>}</Show>
    <Show when={visual() && (videoType(mime()) || !data())}><span class="media-tile-icon" aria-hidden="true">
      <Show when={videoType(mime())} fallback={<FileText size={17} />}><Play size={16} /></Show>
    </span></Show>
    <Show when={!visual()}><span class="file-tile-icon"><FileText size={17} aria-hidden="true" /></span></Show>
    <span class="file-tile-label"><strong>{p.item.name}</strong><small>{attachmentSize(p.item.sizeBytes)}</small></span>
  </button>;
}

export function DraftAttachment(p: { file: File; remove(): void }) {
  const [preview, setPreview] = createSignal(false);
  const [image] = createResource(() => imageType(mimeType(p.file.type)) && p.file, (file) => new Promise<string | undefined>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  }));
  return <div class="artifact draft-attachment" classList={{ "draft-image": !!image() }}>
    <Show when={image()} fallback={<>
      <FileText size={16} aria-hidden="true" />
      <span class="file-tile-label"><strong>{p.file.name}</strong><small>{attachmentSize(p.file.size)}</small></span>
    </>}>{(source) => <>
      <button type="button" class="draft-thumbnail" aria-label={t(`预览 ${p.file.name}`, `Preview ${p.file.name}`)}
        onClick={() => setPreview(true)}><img src={source()} alt="" /></button>
      <Show when={preview()}>
        <Modal title={p.file.name} close={() => setPreview(false)} class="artifact-dialog">
          <img class="artifact-image" src={source()} alt={p.file.name} />
        </Modal>
      </Show>
    </>}</Show>
    <button type="button" class="draft-remove" aria-label={t(`移除附件 ${p.file.name}`, `Remove attachment ${p.file.name}`)}
      onClick={p.remove}><X size={13} aria-hidden="true" /></button>
  </div>;
}

export function ArtifactPreview(p: { item: PreviewArtifact; close(): void }) {
  const [data] = createResource(() => p.item.id, async (id) => {
    try {
      return await requestArtifact(id);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  const [saving, setSaving] = createSignal(false);
  const [status, setStatus] = createSignal<{ saved: boolean; error?: string }>();
  async function save() {
    setStatus(undefined);
    setSaving(true);
    try {
      setStatus({ saved: await saveArtifact(p.item.id, p.item.name) });
    } catch (error) {
      setStatus({ saved: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  }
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
                    <Markdown text={text()!} report={(error) => setStatus({ saved: false, error: String(error) })} />
                  </Show>
                </Show>
              }>
                <Match when={imageType(mime())}>
                  <img class="artifact-image" src={asDataUrl(mime(), loaded.content)} alt={p.item.name} />
                </Match>
                <Match when={videoType(mime())}>
                  <video class="artifact-video" src={asDataUrl(mime(), loaded.content)} controls preload="metadata" aria-label={p.item.name} />
                </Match>
                <Match when={audioType(mime())}>
                  <audio class="artifact-audio" src={asDataUrl(mime(), loaded.content)} controls preload="metadata" aria-label={p.item.name} />
                </Match>
              </Switch>
              <Show when={native} fallback={
                <a class="artifact-save" href={`data:application/octet-stream;base64,${loaded.content}`} download={p.item.name}>
                  <Download size={15} aria-hidden="true" />
                  {t("下载", "Download")}
                </a>
              }>
                <button type="button" class="artifact-save" disabled={saving()} onClick={() => void save()}>
                  <Download size={15} aria-hidden="true" />
                  {t("保存文件", "Save file")}
                </button>
                <Show when={status()?.saved}><span class="artifact-saved muted" role="status">{t("已保存", "Saved")}</span></Show>
                <Show when={status()?.error}><p class="error" role="alert">{status()?.error}</p></Show>
              </Show>
            </>
          );
        }}</Show>
      </Show>
    </Modal>
  );
}
