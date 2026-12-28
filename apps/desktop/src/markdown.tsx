import { createEffect, onCleanup } from "solid-js";
import { parseWorkspaceItemId } from "@entra/contracts";
import { copyText } from "./ui";
import { t } from "./preferences";
import MarkdownIt from "markdown-it";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, native } from "./api";
import { escapeHtml, fileChipMeta, highlightCode, stripLineAnchor } from "./code-highlight";
import { usePreview } from "./preview";
import { webPreviewTriggerHtml } from "./preview/web-utils";

const md = new MarkdownIt({ html: false, breaks: true });
md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);
md.renderer.rules.table_open = (tokens, i, opts, _env, renderer) =>
  '<div class="markdown-table" tabindex="0">' + renderer.renderToken(tokens, i, opts);
md.renderer.rules.table_close = (tokens, i, opts, _env, renderer) =>
  renderer.renderToken(tokens, i, opts) + "</div>";
md.renderer.rules.fence = (tokens, i, _opts, env) => {
  const token = tokens[i];
  const rawLang = token.info.trim().split(/\s+/u, 1)[0];
  const result = highlightCode(token.content, rawLang);
  const langLabel = escapeHtml(result.language || "text");
  const copyLabel = escapeHtml(env.copyLabel || t("复制", "Copy"));
  const codeClass = result.highlighted && result.language ? ` class="hljs language-${escapeHtml(result.language)}"` : "";
  return `<div class="markdown-code"><div class="markdown-code-header"><span class="markdown-code-lang">${langLabel}</span><button type="button" class="markdown-code-copy">${copyLabel}</button></div><pre><code${codeClass}>${result.html}</code></pre></div>\n`;
};
const webLink = (url: string) => /^https?:\/\//iu.test(url);
function fileReference(url: string) {
  const target = stripLineAnchor(url);
  if (!/^\.?\/(?!\/)/u.test(target) || /[?#]/u.test(target)) return false;
  try {
    const path = decodeURIComponent(target);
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
    return renderer.renderToken(tokens, i, opts) + fileChipMeta(href).iconSvg;
  }
  token.attrs = token.attrs?.filter(([key]) => key !== "title") ?? [];
  tokens[i].attrSet("target", "_blank");
  tokens[i].attrSet("rel", "noopener noreferrer");
  if (webLink(href)) {
    const closeIndex = tokens.findIndex((candidate, index) => index > i && candidate.type === "link_close" && candidate.level === token.level);
    const label = tokens
      .slice(i + 1, closeIndex >= 0 ? closeIndex : i + 1)
      .filter((child) => child.type === "text" || child.type === "code_inline")
      .map((child) => child.content)
      .join("")
      .trim();
    if (closeIndex >= 0) {
      tokens[closeIndex].meta = { webTrigger: { href, label: label || href } };
    }
  }
  return renderer.renderToken(tokens, i, opts);
};
md.renderer.rules.link_close = (tokens, i, opts, _env, renderer) => {
  const meta = tokens[i].meta as { webTrigger?: { href: string; label: string } } | undefined;
  const rendered = renderer.renderToken(tokens, i, opts);
  if (!meta?.webTrigger) return rendered;
  return rendered + webPreviewTriggerHtml(meta.webTrigger.href, meta.webTrigger.label, t);
};
// Consume only balanced file destinations. Keep the original spelling for server-side message checks.
md.inline.ruler.before("link","message_file",(state,silent)=>{
  const start = state.pos;
  if (state.src[start] !== "[" && state.src[start] !== "!") return false;
  const match = /^(!?)\[([^\]\n]{0,512})\]\((<?(?:file:\/\/\/(?!\/)|\/(?!\/)|[a-z]:\/))/iu.exec(state.src.slice(start,start+530));
  if (!match) return false;
  const first = start+match[0].length-match[3].length;
  let end=first, depth=1;
  while (end<state.posMax && end-first<=4096) {
    const c=state.src[end];
    if (c==="\n" || c==="\r") return false;
    if (c==="(") depth++;
    if (c===")" && --depth===0) break;
    end++;
  }
  if (depth) return false;
  const angle = state.src[first] === "<";
  if (angle && state.src[end-1] !== ">") return false;
  const url = state.src.slice(first + Number(angle),end - Number(angle));
  if (url.startsWith("/") && (!state.env.messageId || !fileReference(url) || match[1])) return false;
  if (!silent) {
    const token=state.push("message_file","button",0);
    token.content=match[2];
    token.attrSet("url",url);
    if (match[1]) token.attrSet("inline","1");
  }
  state.pos=end+1;
  return true;
});
md.renderer.rules.message_file=(tokens,i)=>{
  const token=tokens[i];
  const rawUrl = token.attrGet("url")!;
  const url=md.utils.escapeHtml(rawUrl);
  const label=md.utils.escapeHtml(token.content || rawUrl);
  const hint = rawUrl.startsWith("/") ? ` data-hint="${md.utils.escapeHtml(md.normalizeLinkText(rawUrl))}"` : "";
  return `<button type="button" class="message-file-link${hint ? " markdown-file-reference" : ""}"${hint} data-url="${url}" data-inline="${token.attrGet("inline") ?? "0"}">${fileChipMeta(rawUrl).iconSvg}${label}</button>`;
};
// Later input can reinterpret earlier Markdown (references, tables, fences).
// Parse the whole source off-screen, but never empty the visible stream: WebKit
// can clamp the reader's scroll offset during a remove-all/insert-all update.
function reconcileStream(parent: Element, rendered: DocumentFragment | Element) {
  let current = parent.firstChild;
  for (const next of Array.from(rendered.childNodes)) {
    if (!current) {
      parent.appendChild(next);
      continue;
    }
    const sibling = current.nextSibling;
    if (current instanceof Text && next instanceof Text) {
      if (next.data !== current.data) {
        if (next.data.startsWith(current.data)) current.appendData(next.data.slice(current.length));
        else current.data = next.data;
      }
    } else if (current instanceof Element && next instanceof Element &&
        current.localName === next.localName && current.attributes.length === next.attributes.length &&
        Array.from(next.attributes).every(attr => (current as Element).getAttribute(attr.name) === attr.value)) {
      if (!current.isEqualNode(next)) reconcileStream(current, next);
    } else {
      parent.replaceChild(next, current);
    }
    current = sibling;
  }
  while (current) {
    const sibling = current.nextSibling;
    current.remove();
    current = sibling;
  }
}

export function Markdown(p: { streaming?: boolean; messageId?: string; text: string; literal?: boolean; report(error: unknown): void; decorate?: (root: HTMLElement) => () => void }) {
  let root!: HTMLDivElement;
  const preview = usePreview();
  const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
  createEffect(() => {
    const env = { messageId: p.messageId, copyLabel: t("复制", "Copy") };
    if (p.literal) root.textContent = p.text;
    else if (p.streaming) {
      const template = document.createElement("template");
      template.innerHTML = md.render(p.text, env);
      reconcileStream(root, template.content);
    } else root.innerHTML = md.render(p.text, env);
    if (p.decorate) onCleanup(p.decorate(root));
    const messageId=p.messageId;
    const controller=new AbortController();
    onCleanup(()=>controller.abort());
    for (const button of root.querySelectorAll<HTMLButtonElement>(".message-file-link")) {
      const url=button.dataset.url;
      if (!messageId) { button.disabled=true; continue; }
      const load = <T,>(inline:boolean) => api<T>(
        !inline && !parseWorkspaceItemId(messageId) ? "message-files?open=local" : "message-files","POST",{messageId,url,inline},false,controller.signal);
      button.title=url ?? "";
      button.onclick=async event=>{
        if (!event.isTrusted || !url) return;
        button.disabled=true;
        try {
          await preview.openMessageFile({
            messageId,
            url,
            label: button.textContent || undefined,
            report: p.report,
          });
        } finally {
          button.disabled=false;
        }
      };
      if (button.dataset.inline==="1") void load<{src:string}>(true).then(({src})=>{
        if (controller.signal.aborted || !/^data:image\/(png|jpeg|gif|webp|avif);base64,/u.test(src)) return;
        const image=new Image();
        image.alt=button.textContent ?? "";
        image.src=src;
        button.replaceChildren(image);
      }).catch(error=>{button.title=String(error);});
    }
  });
  return (
    <div
      class="markdown"
      classList={{ "markdown-literal": !!p.literal }}
      style={{ "white-space": p.literal ? "pre-wrap" : undefined }}
      ref={root}

      onKeyDown={e => {
        if (e.target instanceof HTMLElement && e.target.matches("span.markdown-file-reference") && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          e.target.click();
        }
      }}
      onClick={(e) => {
        const copyButton = e.target instanceof Element && e.target.closest<HTMLButtonElement>(".markdown-code-copy");
        if (copyButton) {
          const code = copyButton.closest(".markdown-code")?.querySelector("pre > code")?.textContent?.replace(/\n$/u, "") ?? "";
          void copyText(code).then(() => {
            const existing = copyTimers.get(copyButton);
            if (existing) clearTimeout(existing);
            copyButton.dataset.copied = "1";
            copyButton.textContent = t("已复制", "Copied");
            copyTimers.set(copyButton, setTimeout(() => {
              delete copyButton.dataset.copied;
              copyButton.textContent = t("复制", "Copy");
              copyTimers.delete(copyButton);
            }, 1500));
          }, p.report);
          return;
        }
        const file = e.target instanceof Element && e.target.closest<HTMLElement>("span.markdown-file-reference");
        if (file && file.dataset.hint) {
          const path = file.dataset.hint;
          void copyText(path).then(() => {
            file.dataset.copied = t("已复制", "Copied");
            setTimeout(() => delete file.dataset.copied, 1500);
          }, p.report);
          return;
        }
        const webTrigger = e.target instanceof Element && e.target.closest<HTMLButtonElement>(".markdown-web-trigger");
        if (webTrigger) {
          e.preventDefault();
          e.stopPropagation();
          const url = webTrigger.dataset.webUrl;
          const label = webTrigger.dataset.webLabel;
          if (!url) return;
          if (webTrigger.dataset.webKind === "sandbox") preview.openLocalWeb(url, label);
          else preview.openWebReader(url, label);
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
