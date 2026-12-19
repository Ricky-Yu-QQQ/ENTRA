import { createEffect, onCleanup } from "solid-js";
import { copyText } from "./ui";
import { t } from "./preferences";
import MarkdownIt from "markdown-it";
import { openUrl } from "@tauri-apps/plugin-opener";
import { native } from "./api";

const md = new MarkdownIt({ html: false, breaks: true });
md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);
md.renderer.rules.table_open = (tokens, i, opts, _env, renderer) =>
  '<div class="markdown-table" tabindex="0">' + renderer.renderToken(tokens, i, opts);
md.renderer.rules.table_close = (tokens, i, opts, _env, renderer) =>
  renderer.renderToken(tokens, i, opts) + "</div>";
const webLink = (url: string) => /^https?:\/\//iu.test(url);
function fileReference(url: string) {
  if (!/^\.?\/(?!\/)/u.test(url)) return false;
  try {
    const path = decodeURIComponent(url);
    return !/\\|\p{Cc}|^\.?\/\/|(?:^|\/)\.\.(?:\/|$)/u.test(path);
  } catch { return false; }
}
md.validateLink = (url) => webLink(url) || fileReference(url);
md.renderer.rules.link_open = (tokens, i, opts, _env, renderer) => {
  const token = tokens[i];
  const href = token.attrGet("href") ?? "";
  if (fileReference(href)) {
    token.tag = "span";
    token.attrs = [["class", "markdown-file-reference"], ["role", "button"], ["tabindex", "0"], ["data-hint", md.normalizeLinkText(href)]];
    // Keep the label and its inline formatting without navigating to a filesystem path.
    const end = tokens.findIndex((candidate, index) => index > i && candidate.type === "link_close" && candidate.level === token.level);
    if (end >= 0) tokens[end].tag = "span";
    return renderer.renderToken(tokens, i, opts);
  }
  token.attrs = token.attrs?.filter(([key]) => key !== "title") ?? [];
  tokens[i].attrSet("target", "_blank");
  tokens[i].attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, i, opts);
};
export function Markdown(p: { text: string; literal?: boolean; report(error: unknown): void; decorate?: (root: HTMLElement) => () => void }) {
  let root!: HTMLDivElement;
  if (p.decorate || p.literal) createEffect(() => {
    if (p.literal) root.textContent = p.text;
    else root.innerHTML = md.render(p.text);
    if (p.decorate) onCleanup(p.decorate(root));
  });
  return (
    <div
      class="markdown"
      style={{ "white-space": p.literal ? "pre-wrap" : undefined }}
      ref={root}
      innerHTML={p.decorate || p.literal ? "" : md.render(p.text)}
      onKeyDown={e => {
        if (e.target instanceof HTMLElement && e.target.matches(".markdown-file-reference") && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          e.target.click();
        }
      }}
      onClick={(e) => {
        const file = e.target instanceof Element && e.target.closest<HTMLElement>(".markdown-file-reference");
        if (file && file.dataset.hint) {
          const path = file.dataset.hint;
          void copyText(path).then(() => {
            file.dataset.copied = t("已复制", "Copied");
            setTimeout(() => delete file.dataset.copied, 1500);
          }, p.report);
          return;
        }
        const link = e.target instanceof Element && e.target.closest("a");
        if (native && link) {
          e.preventDefault();
          void openUrl(link.href).catch(p.report);
        }
      }}
    />
  );
}
