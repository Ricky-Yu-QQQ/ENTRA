import { Show, createMemo, createResource, createSignal } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { api, native, saveArtifact } from "./api";
import { Download } from "./icons";
import { t } from "./preferences";
import { Modal } from "./ui";

export type PreviewArtifact = Pick<ArtifactRef, "id" | "name" | "mimeType">;

export function ArtifactPreview(p: { item: PreviewArtifact; close(): void }) {
  const [data] = createResource(() => p.item.id, async (id) => {
    try {
      return await api<{ content: string }>(`artifacts/${encodeURIComponent(id)}?encoding=base64`);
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
  const mime = () => p.item.mimeType.split(";", 1)[0].toLowerCase();
  const image = () => /^image\/(?:png|jpeg|gif|webp|avif)$/u.test(mime());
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
              <Show when={image()} fallback={
                <Show when={text() !== undefined} fallback={<p class="muted">{t("保存后可打开此文件。", "Save this file to open it.")}</p>}>
                  <pre class="preview">{text()}</pre>
                </Show>
              }>
                <img class="artifact-image" src={`data:${mime()};base64,${loaded.content}`} alt={p.item.name} />
              </Show>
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
