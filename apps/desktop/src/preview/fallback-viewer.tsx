import { Match, Show, Switch, createEffect, createMemo, onCleanup } from "solid-js";
import { highlightCode, languageForFileName, splitHighlightedLines, type LineRange } from "../code-highlight";
import { t } from "../preferences";
import { isAudioMime, isVideoMime, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

export function CodePreviewView(p: { text: string; name: string; lineRange?: LineRange; language?: string }) {
  let pre!: HTMLPreElement;
  let codeEl!: HTMLElement;
  const language = createMemo(() => p.language ?? languageForFileName(p.name));
  const highlighted = createMemo(() => {
    const normalized = p.text.replaceAll("\r\n", "\n").replace(/\n$/u, "");
    return highlightCode(normalized, language());
  });
  const lineHtmls = createMemo(() => splitHighlightedLines(highlighted().html));
  const structured = () => Boolean(language() || p.lineRange);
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
    <div class="preview-code-shell">
      <Show when={language()}>
        {(lang) => (
          <div class="preview-meta">
            <span>{lang()}</span>
          </div>
        )}
      </Show>
      <pre ref={pre} class="preview" classList={{ "preview-code": structured(), "preview-numbered": structured() }}>
        <code ref={codeEl} classList={{ hljs: highlighted().highlighted }} />
      </pre>
    </div>
  );
}

function MediaPlayerView(p: { ctx: PreviewViewerContext; kind: "video" | "audio" }) {
  let mediaEl: HTMLVideoElement | HTMLAudioElement | undefined;
  const src = () => p.ctx.loaded.mediaUrl ?? p.ctx.loaded.objectUrl ?? "";
  createEffect(() => {
    p.ctx.setHeaderControls({
      copyText: () => p.ctx.entry.sourcePath ?? p.ctx.entry.sourceUrl ?? p.ctx.entry.name,
    });
  });
  onCleanup(() => {
    if (mediaEl) {
      mediaEl.pause();
      mediaEl.removeAttribute("src");
      mediaEl.load();
    }
  });
  return (
    <div class="preview-media-shell">
      <Show when={p.kind === "video"} fallback={
        <audio
          ref={(el) => { mediaEl = el; }}
          class="artifact-audio"
          src={src()}
          controls
          preload="metadata"
          aria-label={p.ctx.entry.name}
        />
      }>
        <video
          ref={(el) => { mediaEl = el; }}
          class="artifact-video"
          src={src()}
          controls
          preload="metadata"
          aria-label={p.ctx.entry.name}
        />
      </Show>
    </div>
  );
}

export const videoFallbackPlugin: PreviewViewerPlugin = {
  id: "builtin-video-fallback",
  mode: "video",
  widthGroup: "media",
  priority: 10,
  matches: (entry) => isVideoMime(entry.mimeType),
  render: (ctx) => <MediaPlayerView ctx={ctx} kind="video" />,
};

export const audioFallbackPlugin: PreviewViewerPlugin = {
  id: "builtin-audio-fallback",
  mode: "audio",
  widthGroup: "media",
  priority: 10,
  matches: (entry) => isAudioMime(entry.mimeType),
  render: (ctx) => <MediaPlayerView ctx={ctx} kind="audio" />,
};

export const fallbackViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-fallback",
  mode: "binary",
  widthGroup: "document",
  priority: 0,
  matches: () => true,
  render: (ctx) => {
    createEffect(() => {
      ctx.setHeaderControls({
        copyText: () => ctx.loaded.text ?? ctx.entry.sourcePath ?? ctx.entry.sourceUrl ?? ctx.entry.name,
      });
    });
    return (
      <Switch fallback={
        <div class="preview-binary-shell">
          <p class="muted">{t("保存后可打开此文件。", "Save this file to open it.")}</p>
        </div>
      }>
        <Match when={ctx.loaded.text !== undefined}>
          <CodePreviewView text={ctx.loaded.text!} name={ctx.entry.name} lineRange={ctx.entry.lineRange} />
        </Match>
      </Switch>
    );
  },
};
