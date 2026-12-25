import { createEffect, createSignal, Show, onCleanup } from "solid-js";
import { parseWorkspaceItemId } from "@entra/contracts";
import { copyText } from "./ui";
import { t } from "./preferences";
import MarkdownIt from "markdown-it";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArtifactPreview, type PreviewArtifact } from "./artifact-preview";
import { api, native } from "./api";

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
  const url=md.utils.escapeHtml(token.attrGet("url")!);
  const label=md.utils.escapeHtml(token.content || token.attrGet("url")!);
  const hint = url.startsWith("/") ? ` data-hint="${md.utils.escapeHtml(md.normalizeLinkText(token.attrGet("url")!))}"` : "";
  return `<button type="button" class="message-file-link${hint ? " markdown-file-reference" : ""}"${hint} data-url="${url}" data-inline="${token.attrGet("inline") ?? "0"}">${label}</button>`;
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
  const [preview,setPreview]=createSignal<PreviewArtifact>();
  createEffect(() => {
    if (p.literal) root.textContent = p.text;
    else if (p.streaming) {
      const template = document.createElement("template");
      template.innerHTML = md.render(p.text,{messageId:p.messageId});
      reconcileStream(root, template.content);
    } else root.innerHTML = md.render(p.text,{messageId:p.messageId});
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
        if (!event.isTrusted) return;
        button.disabled=true;
        try {
          const item=await load<PreviewArtifact>(false);
          if (!controller.signal.aborted) setPreview(item);
        } catch(error) { if (!controller.signal.aborted) p.report(error); }
        finally { button.disabled=false; }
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
    <><Show when={preview()}>{item=><ArtifactPreview item={item()} close={()=>setPreview(undefined)} />}</Show>
    <div
      class="markdown"
      style={{ "white-space": p.literal ? "pre-wrap" : undefined }}
      ref={root}

      onKeyDown={e => {
        if (e.target instanceof HTMLElement && e.target.matches("span.markdown-file-reference") && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          e.target.click();
        }
      }}
      onClick={(e) => {
        const file = e.target instanceof Element && e.target.closest<HTMLElement>("span.markdown-file-reference");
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
    /></>
  );
}
