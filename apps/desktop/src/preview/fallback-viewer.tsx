import { Show, createEffect } from "solid-js";
import { t } from "../preferences";
import { formatBytes, type PreviewViewerPlugin } from "./types";

export const fallbackViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-fallback",
  mode: "binary",
  widthGroup: "document",
  priority: 0,
  matches: () => true,
  render: (ctx) => {
    createEffect(() => {
      ctx.setHeaderControls({
        extraMeta: ctx.loaded.mimeType,
        copyText: () => ctx.entry.sourcePath ?? ctx.entry.sourceUrl ?? ctx.entry.name,
      });
    });
    return (
      <div class="preview-binary-shell">
        <p class="muted">{t("保存后可打开此文件。", "Save this file to open it.")}</p>
        <div class="preview-binary-meta">
          <span class="right-pane-pill right-pane-mono">{ctx.loaded.mimeType}</span>
          <Show when={ctx.loaded.sizeBytes !== undefined}>
            <span class="right-pane-pill right-pane-mono">{formatBytes(ctx.loaded.sizeBytes!)}</span>
          </Show>
        </div>
      </div>
    );
  },
};
