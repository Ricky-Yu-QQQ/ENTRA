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
const fileReference = (url: string) => /^\/(?![\/\\])/u.test(url);
md.validateLink = (url) => webLink(url) || fileReference(url);
md.renderer.rules.link_open = (tokens, i, opts, _env, renderer) => {
  const token = tokens[i];
  const href = token.attrGet("href") ?? "";
  if (fileReference(href)) {
    token.tag = "span";
    token.attrs = [["class", "markdown-file-reference"], ["data-hint", md.normalizeLinkText(href)]];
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
export function Markdown(p: { text: string; report(error: unknown): void }) {
  return (
    <div
      class="markdown"
      innerHTML={md.render(p.text)}
      onClick={(e) => {
        const link = e.target instanceof Element && e.target.closest("a");
        if (native && link) {
          e.preventDefault();
          void openUrl(link.href).catch(p.report);
        }
      }}
    />
  );
}
