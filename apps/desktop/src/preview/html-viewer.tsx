import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { canOpenLocalFiles, openFileWithSystem } from "../api";
import { Code, ExternalLink, Eye, Monitor, RefreshCw, ShieldCheck, Smartphone } from "../icons";
import { t } from "../preferences";
import { CodeViewerView } from "./code-viewer";
import { isHtmlFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";
import { isLocalSandboxUrl, openExternalUrl } from "./web-utils";

function HtmlSandboxContent(p: { ctx: PreviewViewerContext }) {
  const isRemoteLocal = () => p.ctx.entry.source === "web" && p.ctx.entry.webKind === "sandbox";
  const [viewMode, setViewMode] = createSignal<"rendered" | "source">(
    !isRemoteLocal() && p.ctx.entry.lineRange ? "source" : "rendered",
  );
  const [viewport, setViewport] = createSignal<"desktop" | "mobile">("desktop");
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [blobUrl, setBlobUrl] = createSignal<string>();

  createEffect(() => {
    if (isRemoteLocal()) {
      setBlobUrl(undefined);
      return;
    }
    const _seq = reloadSeq();
    const text = p.ctx.loaded.text ?? "";
    const url = URL.createObjectURL(new Blob([text], { type: "text/html;charset=utf-8" }));
    setBlobUrl(url);
    onCleanup(() => URL.revokeObjectURL(url));
  });

  const frameSrc = () => {
    if (isRemoteLocal()) {
      const url = p.ctx.entry.sourceUrl ?? "";
      return isLocalSandboxUrl(url) ? url : "";
    }
    return blobUrl() ?? "";
  };

  createEffect(() => {
    const mode = viewMode();
    p.ctx.setHeaderControls({
      extraMeta: t("沙箱隔离", "Sandboxed"),
      copyText: () => (isRemoteLocal() ? p.ctx.entry.sourceUrl : p.ctx.loaded.text ?? p.ctx.entry.sourcePath ?? p.ctx.entry.name),
      copyLabel: isRemoteLocal() ? t("复制地址", "Copy URL") : t("复制源码", "Copy source"),
      modeSwitch: !isRemoteLocal() ? (
        <div class="right-pane-segmented" role="group" aria-label={t("HTML 视图", "HTML view")}>
          <button type="button" aria-pressed={mode === "rendered"} onClick={() => setViewMode("rendered")}>
            <Eye size={13} aria-hidden="true" />
            <span>{t("渲染", "Render")}</span>
          </button>
          <button type="button" aria-pressed={mode === "source"} onClick={() => setViewMode("source")}>
            <Code size={13} aria-hidden="true" />
            <span>{t("源码", "Source")}</span>
          </button>
        </div>
      ) : undefined,
    });
  });

  const displayAddress = () =>
    isRemoteLocal() ? (p.ctx.entry.sourceUrl ?? "") : (p.ctx.entry.sourcePath ?? p.ctx.entry.name);

  return (
    <Show
      when={viewMode() === "rendered"}
      fallback={
        <CodeViewerView
          text={p.ctx.loaded.text ?? ""}
          name={p.ctx.entry.name}
          language="xml"
          lineRange={p.ctx.entry.lineRange}
          insertToDraft={p.ctx.insertToDraft}
          report={p.ctx.report}
        />
      }
    >
      <div class="preview-sandbox-shell">
        <div class="preview-sandbox-bar">
          <div class="preview-sandbox-status">
            <span class="preview-sandbox-badge">
              <ShieldCheck size={12} aria-hidden="true" />
              <span>{t("隔离沙箱", "Isolated sandbox")}</span>
            </span>
            <code class="preview-sandbox-url" title={displayAddress()}>{displayAddress()}</code>
          </div>
          <div class="preview-sandbox-actions">
            <div class="right-pane-segmented" role="group" aria-label={t("视口尺寸", "Viewport size")}>
              <button
                type="button"
                aria-label={t("桌面视口", "Desktop viewport")}
                aria-pressed={viewport() === "desktop"}
                onClick={() => setViewport("desktop")}
              >
                <Monitor size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={t("手机视口", "Mobile viewport")}
                aria-pressed={viewport() === "mobile"}
                onClick={() => setViewport("mobile")}
              >
                <Smartphone size={13} aria-hidden="true" />
              </button>
            </div>
            <button
              type="button"
              class="preview-code-btn"
              aria-label={t("刷新预览", "Refresh preview")}
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
            <Show
              when={isRemoteLocal() && p.ctx.entry.sourceUrl}
              fallback={
                <Show when={p.ctx.entry.sourcePath}>
                  {(path) => (
                    <button
                      type="button"
                      class="preview-code-btn"
                      disabled={!canOpenLocalFiles()}
                      aria-label={t("在外部浏览器打开", "Open in external browser")}
                      onClick={() => void openFileWithSystem(path()).catch(p.ctx.report)}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                    </button>
                  )}
                </Show>
              }
            >
              {(url) => (
                <a
                  class="preview-code-btn"
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t("在外部浏览器打开", "Open in external browser")}
                  onClick={(event) => {
                    if (event.defaultPrevented) return;
                    event.preventDefault();
                    openExternalUrl(url(), p.ctx.report);
                  }}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
            </Show>
          </div>
        </div>
        <div class="preview-sandbox-stage" classList={{ "is-mobile-viewport": viewport() === "mobile" }}>
          <Show when={reloadSeq() >= 0 && frameSrc()} keyed>
            {(src) => (
              <iframe
                class="preview-sandbox-frame"
                data-reload-seq={reloadSeq()}
                src={src}
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                title={p.ctx.entry.name}
              />
            )}
          </Show>
        </div>
      </div>
    </Show>
  );
}

export const htmlViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-html",
  mode: "html",
  widthGroup: "web",
  priority: 110,
  matches: (entry, loaded) => {
    if (entry.source === "web" && entry.webKind === "sandbox") {
      return isLocalSandboxUrl(entry.sourceUrl ?? "");
    }
    return isHtmlFile(entry.name, entry.mimeType) && loaded?.text !== undefined;
  },
  render: (ctx) => <HtmlSandboxContent ctx={ctx} />,
};
