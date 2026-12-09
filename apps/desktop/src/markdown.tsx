import MarkdownIt from "markdown-it";
import { openUrl } from "@tauri-apps/plugin-opener";
import { native } from "./api";

const md = new MarkdownIt({ html: false, breaks: true });
md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);
md.renderer.rules.table_open = (tokens, i, opts, _env, renderer) =>
  '<div class="markdown-table" tabindex="0">' + renderer.renderToken(tokens, i, opts);
md.renderer.rules.table_close = (tokens, i, opts, _env, renderer) =>
  renderer.renderToken(tokens, i, opts) + "</div>";
md.validateLink = (url) => /^https?:\/\//iu.test(url);
md.renderer.rules.link_open = (tokens, i, opts, _env, renderer) => {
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
