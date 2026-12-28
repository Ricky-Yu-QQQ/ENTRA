import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { render } from "solid-js/web";
import MarkdownIt from "markdown-it";
import { escapeHtml, fileChipMeta, highlightCode, stripLineAnchor } from "../code-highlight";
import { Code, Eye, List } from "../icons";
import { t } from "../preferences";
import { copyText } from "../ui";
import { CodeViewerView } from "./code-viewer";
import { MermaidBlock } from "./mermaid-block";
import { isMarkdownFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";
import { isSafeHttpUrl, openExternalUrl, webPreviewTriggerHtml } from "./web-utils";

export interface MarkdownHeading {
  id: string;
  level: number;
  text: string;
}

const webLink = (url: string) => /^https?:\/\//iu.test(url);

function isRelativeFileRef(url: string) {
  const target = stripLineAnchor(url);
  if (!/^\.?\/(?!\/)/u.test(target) || /[?#]/u.test(target)) return false;
  try {
    const path = decodeURIComponent(target);
    return !/\\|\p{Cc}|^\.?\/\/|(?:^|\/)\.\.(?:\/|$)/u.test(path);
  } catch {
    return false;
  }
}

function createPreviewMarkdownIt() {
  const md = new MarkdownIt({ html: false, breaks: true });
  md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);
  md.renderer.rules.table_open = (tokens, i, opts, _env, renderer) =>
    '<div class="markdown-table" tabindex="0">' + renderer.renderToken(tokens, i, opts);
  md.renderer.rules.table_close = (tokens, i, opts, _env, renderer) =>
    renderer.renderToken(tokens, i, opts) + "</div>";
  md.validateLink = (url) => webLink(url) || isRelativeFileRef(url);

  md.renderer.rules.heading_open = (tokens, i, opts, env, renderer) => {
    const token = tokens[i];
    const level = Number(token.tag.slice(1));
    if (level >= 1 && level <= 4 && env && typeof env === "object") {
      const state = env as { headingIndex: number };
      token.attrSet("id", `md-h-${state.headingIndex++}`);
    }
    return renderer.renderToken(tokens, i, opts);
  };

  md.renderer.rules.fence = (tokens, i, _opts, env) => {
    const token = tokens[i];
    const rawLang = token.info.trim().split(/\s+/u, 1)[0];
    if (rawLang.toLowerCase() === "mermaid" && env && typeof env === "object") {
      const state = env as { mermaidSources?: string[] };
      if (Array.isArray(state.mermaidSources)) {
        const idx = state.mermaidSources.length;
        state.mermaidSources.push(token.content);
        return `<div class="mermaid-mount" data-mermaid-index="${idx}"></div>\n`;
      }
    }
    const result = highlightCode(token.content, rawLang);
    const langLabel = escapeHtml(result.language || "text");
    const copyLabel = escapeHtml((env as { copyLabel?: string })?.copyLabel || "Copy");
    const codeClass = result.highlighted && result.language ? ` class="hljs language-${escapeHtml(result.language)}"` : "";
    return `<div class="markdown-code"><div class="markdown-code-header"><span class="markdown-code-lang">${langLabel}</span><button type="button" class="markdown-code-copy">${copyLabel}</button></div><pre><code${codeClass}>${result.html}</code></pre></div>\n`;
  };

  md.renderer.rules.link_open = (tokens, i, opts, _env, renderer) => {
    const token = tokens[i];
    const href = token.attrGet("href") ?? "";
    if (isRelativeFileRef(href)) {
      token.tag = "span";
      token.attrs = [
        ["class", "markdown-file-reference"],
        ["role", "button"],
        ["tabindex", "0"],
        ["data-hint", md.normalizeLinkText(href)],
      ];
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

  md.inline.ruler.before("link", "preview_message_file", (state, silent) => {
    const start = state.pos;
    if (state.src[start] !== "[") return false;
    const match = /^\[([^\]\n]{0,512})\]\((<?(?:file:\/\/\/(?!\/)|\/(?!\/)|[a-z]:\/))/iu.exec(state.src.slice(start, start + 530));
    if (!match) return false;
    const first = start + match[0].length - match[2].length;
    let end = first;
    let depth = 1;
    while (end < state.posMax && end - first <= 4096) {
      const c = state.src[end];
      if (c === "\n" || c === "\r") return false;
      if (c === "(") depth++;
      if (c === ")" && --depth === 0) break;
      end++;
    }
    if (depth) return false;
    const angle = state.src[first] === "<";
    if (angle && state.src[end - 1] !== ">") return false;
    const url = state.src.slice(first + Number(angle), end - Number(angle));
    if (url.startsWith("/") && !isRelativeFileRef(url)) return false;
    if (!silent) {
      const token = state.push("preview_message_file", "button", 0);
      token.content = match[1];
      token.attrSet("url", url);
    }
    state.pos = end + 1;
    return true;
  });

  md.renderer.rules.preview_message_file = (tokens, i) => {
    const token = tokens[i];
    const rawUrl = token.attrGet("url")!;
    const url = md.utils.escapeHtml(rawUrl);
    const label = md.utils.escapeHtml(token.content || rawUrl);
    const hint = rawUrl.startsWith("/") ? ` data-hint="${md.utils.escapeHtml(md.normalizeLinkText(rawUrl))}"` : "";
    return `<button type="button" class="message-file-link${hint ? " markdown-file-reference" : ""}"${hint} data-url="${url}">${fileChipMeta(rawUrl).iconSvg}${label}</button>`;
  };

  return md;
}

const previewMd = createPreviewMarkdownIt();

export function extractMarkdownHeadings(source: string): MarkdownHeading[] {
  const tokens = previewMd.parse(source, {});
  const headings: MarkdownHeading[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== "heading_open") continue;
    const level = Number(token.tag.slice(1));
    if (level < 1 || level > 4) continue;
    const inline = tokens[i + 1];
    const text = inline?.children
      ? inline.children.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("").trim()
      : "";
    headings.push({ id: `md-h-${headings.length}`, level, text: text || `Section ${headings.length + 1}` });
  }
  return headings;
}

export function ArticleMarkdownView(p: {
  ctx: PreviewViewerContext;
  text: string;
  sourceName: string;
  renderedLabel: string;
  copyLabel: string;
  extraMeta?: string;
  tocAriaLabel: string;
  enableMermaid?: boolean;
  defaultSource?: boolean;
  header?: JSX.Element;
}) {
  const [viewMode, setViewMode] = createSignal<"rendered" | "source">(p.defaultSource ? "source" : "rendered");
  const [tocOpen, setTocOpen] = createSignal(false);
  const [activeHeadingId, setActiveHeadingId] = createSignal<string>();
  const headings = createMemo(() => extractMarkdownHeadings(p.text));

  let scroller: HTMLDivElement | undefined;
  let articleEl: HTMLDivElement | undefined;
  let scrollRaf = 0;
  const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

  createEffect(() => {
    const hasToc = headings().length > 0;
    const mode = viewMode();
    p.ctx.setHeaderControls({
      extraMeta: p.extraMeta,
      copyText: () => p.text,
      copyLabel: p.copyLabel,
      modeSwitch: (
        <div class="right-pane-segmented" role="group" aria-label={t("文档视图", "Document view")}>
          <button type="button" aria-pressed={mode === "rendered"} onClick={() => setViewMode("rendered")}>
            <Eye size={13} aria-hidden="true" />
            <span>{p.renderedLabel}</span>
          </button>
          <button type="button" aria-pressed={mode === "source"} onClick={() => setViewMode("source")}>
            <Code size={13} aria-hidden="true" />
            <span>{t("源码", "Source")}</span>
          </button>
          <Show when={hasToc && mode === "rendered"}>
            <button
              type="button"
              aria-label={t("目录", "Table of contents")}
              aria-pressed={tocOpen()}
              onClick={() => setTocOpen((open) => !open)}
            >
              <List size={13} aria-hidden="true" />
              <span>{t("目录", "TOC")}</span>
            </button>
          </Show>
        </div>
      ),
    });
  });

  function updateActiveHeading() {
    if (!scroller || !articleEl) return;
    const list = headings();
    if (!list.length) return;
    const top = scroller.getBoundingClientRect().top + 56;
    let current = list[0].id;
    for (const heading of list) {
      const el = articleEl.querySelector<HTMLElement>(`#${heading.id}`);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= top) current = heading.id;
      else break;
    }
    setActiveHeadingId(current);
  }

  function jumpToHeading(id: string) {
    if (!scroller || !articleEl) return;
    const el = articleEl.querySelector<HTMLElement>(`#${id}`);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 20;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: "smooth" });
    setActiveHeadingId(id);
  }

  createEffect(() => {
    if (viewMode() !== "rendered" || !articleEl) return;
    const env: { headingIndex: number; mermaidSources?: string[]; copyLabel: string } = {
      headingIndex: 0,
      mermaidSources: p.enableMermaid ? [] : undefined,
      copyLabel: t("复制", "Copy"),
    };
    articleEl.innerHTML = previewMd.render(p.text, env);
    const disposers: (() => void)[] = [];
    if (env.mermaidSources) {
      for (const mount of articleEl.querySelectorAll<HTMLElement>(".mermaid-mount")) {
        const idx = Number(mount.dataset.mermaidIndex);
        const src = env.mermaidSources[idx];
        if (src === undefined) continue;
        disposers.push(render(() => <MermaidBlock source={src} index={idx} report={p.ctx.report} />, mount));
      }
    }
    for (const button of articleEl.querySelectorAll<HTMLButtonElement>(".message-file-link")) {
      const url = button.dataset.url;
      if (!url) continue;
      button.title = url;
      button.onclick = (event) => {
        if (!event.isTrusted) return;
        p.ctx.navigateFile(url);
      };
    }
    setActiveHeadingId(headings()[0]?.id);
    onCleanup(() => {
      for (const dispose of disposers) dispose();
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
    });
  });

  return (
    <Show
      when={viewMode() === "rendered"}
      fallback={
        <CodeViewerView
          text={p.text}
          name={p.sourceName}
          language="markdown"
          lineRange={p.ctx.entry.lineRange}
          insertToDraft={p.ctx.insertToDraft}
          report={p.ctx.report}
        />
      }
    >
      <div class="preview-markdown-layout">
        <div
          class="preview-markdown-scroller"
          ref={scroller}
          onScroll={() => {
            if (scrollRaf) return;
            scrollRaf = requestAnimationFrame(() => {
              scrollRaf = 0;
              updateActiveHeading();
            });
          }}
        >
          {p.header}
          <div
            ref={articleEl}
            class="markdown preview-markdown-article"
            onKeyDown={(e) => {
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
                }, p.ctx.report);
                return;
              }
              const fileRef = e.target instanceof Element ? e.target.closest<HTMLElement>("span.markdown-file-reference") : null;
              if (fileRef && fileRef.dataset.hint) {
                const path = fileRef.dataset.hint;
                void copyText(path).then(() => {
                  fileRef.dataset.copied = t("已复制", "Copied");
                  setTimeout(() => delete fileRef.dataset.copied, 1500);
                }, p.ctx.report);
                return;
              }
              const webTrigger = e.target instanceof Element && e.target.closest<HTMLButtonElement>(".markdown-web-trigger");
              if (webTrigger) {
                e.preventDefault();
                e.stopPropagation();
                const url = webTrigger.dataset.webUrl;
                const label = webTrigger.dataset.webLabel;
                if (!url) return;
                if (webTrigger.dataset.webKind === "sandbox") p.ctx.openLocalWeb(url, label, true);
                else p.ctx.openWebReader(url, label, true);
                return;
              }
              const link = e.target instanceof Element && e.target.closest("a");
              if (link && isSafeHttpUrl(link.href)) {
                e.preventDefault();
                openExternalUrl(link.href, p.ctx.report);
              }
            }}
          />
        </div>
        <Show when={tocOpen() && headings().length > 0}>
          <nav class="preview-toc" aria-label={p.tocAriaLabel}>
            <div class="preview-toc-title">{t("目录", "Contents")}</div>
            <ul>
              <For each={headings()}>
                {(heading) => (
                  <li data-level={heading.level}>
                    <button
                      type="button"
                      classList={{ active: activeHeadingId() === heading.id }}
                      aria-current={activeHeadingId() === heading.id ? "location" : undefined}
                      onClick={() => jumpToHeading(heading.id)}
                    >
                      {heading.text}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </nav>
        </Show>
      </div>
    </Show>
  );
}

export const markdownViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-markdown",
  mode: "markdown",
  widthGroup: "document",
  priority: 100,
  matches: (entry, loaded) => isMarkdownFile(entry.name, entry.mimeType) && loaded?.text !== undefined,
  render: (ctx) => (
    <ArticleMarkdownView
      ctx={ctx}
      text={ctx.loaded.text ?? ""}
      sourceName={ctx.entry.name}
      renderedLabel={t("渲染", "Preview")}
      copyLabel={t("复制内容", "Copy content")}
      tocAriaLabel={t("文档目录", "Table of contents")}
      enableMermaid
      defaultSource={Boolean(ctx.entry.lineRange)}
    />
  ),
};
