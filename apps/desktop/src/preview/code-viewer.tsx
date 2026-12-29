import { Portal } from "solid-js/web";
import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { MAX_HIGHLIGHT_BYTES, highlightCode, languageForFileName, splitHighlightedLines, type LineRange } from "../code-highlight";
import { Check, ChevronDown, ChevronUp, Quote, Search, WrapText, X } from "../icons";
import { t } from "../preferences";
import { shouldIgnorePreviewShortcut } from "./layout";
import type { PreviewHeaderControls, PreviewViewerContext, PreviewViewerPlugin } from "./types";

export const CODE_CHUNK_LINES = 500;
export const MAX_CODE_RENDER_LINES = 5000;
export const MAX_CODE_DISPLAY_BYTES = 512 * 1024;

const encoder = new TextEncoder();

export function truncateDisplayText(
  text: string,
  maxBytes = MAX_CODE_DISPLAY_BYTES,
): { text: string; truncated: boolean; totalBytes: number } {
  const totalBytes = encoder.encode(text).byteLength;
  if (totalBytes <= maxBytes) return { text, truncated: false, totalBytes };
  const raw = encoder.encode(text);
  const sliced = new TextDecoder("utf-8", { fatal: false }).decode(raw.subarray(0, maxBytes));
  const lastNewline = sliced.lastIndexOf("\n");
  const cut = lastNewline > sliced.length * 0.6 ? lastNewline : sliced.length;
  return { text: sliced.slice(0, cut), truncated: true, totalBytes };
}

export function formatCodeQuote(
  filename: string,
  language: string | undefined,
  startLine: number,
  endLine: number,
  snippet: string,
): string {
  const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`;
  const cleaned = snippet.replace(/\r\n?/gu, "\n").replace(/\n$/u, "");
  const maxRun = Math.max(0, ...(cleaned.match(/`+/gu) ?? []).map((m) => m.length));
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  const lang = language || "";
  return `\`${filename}\` (${rangeLabel})\n${fence}${lang}\n${cleaned}\n${fence}`;
}

function findLineNumber(node: Node | null, root: HTMLElement): number | undefined {
  let current: Node | null = node;
  while (current && current !== root) {
    if (current instanceof HTMLElement && current.dataset.line) {
      const parsed = Number.parseInt(current.dataset.line, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    current = current.parentNode;
  }
  return undefined;
}

function clearSearchMarks(root: HTMLElement) {
  for (const mark of Array.from(root.querySelectorAll("mark.preview-search-hit"))) {
    const parent = mark.parentNode;
    mark.replaceWith(document.createTextNode(mark.textContent ?? ""));
    parent?.normalize();
  }
}

function applySearchMarks(root: HTMLElement, query: string): HTMLElement[] {
  clearSearchMarks(root);
  const needle = query.trim();
  if (!needle) return [];
  const lowerNeedle = needle.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode as Text);
  }
  const marks: HTMLElement[] = [];
  for (const textNode of textNodes) {
    const value = textNode.data;
    const lower = value.toLowerCase();
    let idx = lower.indexOf(lowerNeedle);
    if (idx === -1) continue;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    while (idx !== -1) {
      if (idx > cursor) fragment.append(document.createTextNode(value.slice(cursor, idx)));
      const mark = document.createElement("mark");
      mark.className = "preview-search-hit";
      mark.textContent = value.slice(idx, idx + needle.length);
      fragment.append(mark);
      marks.push(mark);
      cursor = idx + needle.length;
      idx = lower.indexOf(lowerNeedle, cursor);
    }
    if (cursor < value.length) fragment.append(document.createTextNode(value.slice(cursor)));
    textNode.replaceWith(fragment);
  }
  return marks;
}

export function CodeViewerView(p: {
  text: string;
  name: string;
  lineRange?: LineRange;
  language?: string;
  insertToDraft?: (snippet: string) => boolean;
  registerControls?: (controls: PreviewHeaderControls) => void;
  report?: (error: unknown) => void;
}) {
  let pre!: HTMLPreElement;
  let codeEl!: HTMLElement;
  let searchInput: HTMLInputElement | undefined;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;
  let matchEls: HTMLElement[] = [];

  const truncatedInfo = createMemo(() => truncateDisplayText(p.text));
  const language = createMemo(() => p.language ?? languageForFileName(p.name));
  const normalized = createMemo(() => truncatedInfo().text.replaceAll("\r\n", "\n").replace(/\n$/u, ""));
  const highlighted = createMemo(() => {
    const text = normalized();
    // Keep a Markdown heading's scope on its own line, even for incomplete emphasis.
    if (language() === "markdown" && encoder.encode(text).length <= MAX_HIGHLIGHT_BYTES) {
      return { highlighted: true, html: text.split("\n").map(line => highlightCode(line, "markdown").html).join("\n") };
    }
    return highlightCode(text, language());
  });
  const allLines = createMemo(() => splitHighlightedLines(highlighted().html));
  const totalLines = () => allLines().length;

  const initialVisible = () => {
    const rangeEnd = p.lineRange?.end ?? 0;
    return Math.min(
      MAX_CODE_RENDER_LINES,
      Math.max(CODE_CHUNK_LINES, rangeEnd > 0 ? rangeEnd + 50 : CODE_CHUNK_LINES),
    );
  };
  const [visibleLimit, setVisibleLimit] = createSignal(initialVisible());
  const [wrapped, setWrapped] = createSignal(language() === "markdown" || !language() || language() === "text");
  const [toolbar, setToolbar] = createSignal<HTMLElement>();
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [matchCount, setMatchCount] = createSignal(0);
  const [activeMatch, setActiveMatch] = createSignal(0);
  const [selectionQuote, setSelectionQuote] = createSignal<{ start: number; end: number; text: string }>();
  const [quoted, setQuoted] = createSignal(false);

  const visibleLines = createMemo(() => allLines().slice(0, Math.min(visibleLimit(), MAX_CODE_RENDER_LINES)));
  const hasMoreLines = () => totalLines() > visibleLines().length && visibleLines().length < MAX_CODE_RENDER_LINES;
  const hitRenderCap = () => totalLines() > MAX_CODE_RENDER_LINES;

  let scrolledKey = "";

  createEffect(on(() => [p.name, p.text, p.lineRange?.start, p.lineRange?.end] as const, () => {
    setVisibleLimit(initialVisible());
    setSelectionQuote(undefined);
    setQuoted(false);
    scrolledKey = "";
  }));

  createEffect(() => {
    if (!p.registerControls) return;
    p.registerControls({
      extraMeta: `${totalLines()} ${t("行", "lines")}`,
      copyText: () => p.text,
      copyLabel: t("复制代码", "Copy code"),
    });
  });

  function updateSearchHighlight(targetIndex?: number) {
    if (!codeEl) return;
    if (!searchOpen() || !searchQuery().trim()) {
      clearSearchMarks(codeEl);
      matchEls = [];
      setMatchCount(0);
      setActiveMatch(0);
      return;
    }
    matchEls = applySearchMarks(codeEl, searchQuery());
    const count = matchEls.length;
    setMatchCount(count);
    if (count === 0) {
      setActiveMatch(0);
      return;
    }
    const nextIdx = targetIndex !== undefined
      ? ((targetIndex % count) + count) % count
      : Math.min(activeMatch(), count - 1);
    setActiveMatch(nextIdx);
    matchEls.forEach((el, idx) => el.classList.toggle("is-current", idx === nextIdx));
    matchEls[nextIdx]?.scrollIntoView({ block: "center", behavior: "auto" });
  }

  function stepMatch(delta: -1 | 1) {
    if (matchCount() === 0) return;
    const nextIdx = (activeMatch() + delta + matchCount()) % matchCount();
    setActiveMatch(nextIdx);
    matchEls.forEach((el, idx) => el.classList.toggle("is-current", idx === nextIdx));
    matchEls[nextIdx]?.scrollIntoView({ block: "center", behavior: "auto" });
  }

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInput?.focus();
      searchInput?.select();
    });
  }

  function closeSearch() {
    setSearchOpen(false);
    clearSearchMarks(codeEl);
    matchEls = [];
    setMatchCount(0);
    setActiveMatch(0);
  }

  function updateSelection() {
    if (!p.insertToDraft || !codeEl) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setSelectionQuote(undefined);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!codeEl.contains(range.commonAncestorContainer)) {
      setSelectionQuote(undefined);
      return;
    }
    const text = selection.toString();
    if (!text.trim()) {
      setSelectionQuote(undefined);
      return;
    }
    const start = findLineNumber(range.startContainer, codeEl) ?? 1;
    const end = findLineNumber(range.endContainer, codeEl) ?? start;
    setSelectionQuote({
      start: Math.min(start, end),
      end: Math.max(start, end),
      text,
    });
  }

  function quoteSelection() {
    const info = selectionQuote();
    if (!info || !p.insertToDraft) return;
    const snippet = formatCodeQuote(p.name, language(), info.start, info.end, info.text);
    if (!p.insertToDraft(snippet)) return;
    if (quoteTimer) clearTimeout(quoteTimer);
    setQuoted(true);
    quoteTimer = setTimeout(() => setQuoted(false), 1500);
  }

  createEffect(() => {
    const lines = visibleLines();
    const range = p.lineRange;
    codeEl.innerHTML = lines.map((line, index) => {
      const lineNumber = index + 1;
      const active = range && lineNumber >= range.start && lineNumber <= range.end;
      return `<span class="preview-line${active ? " preview-line-highlighted" : ""}" data-line="${lineNumber}">${line}</span>`;
    }).join("");
    if (searchOpen() && searchQuery().trim()) {
      updateSearchHighlight(0);
    }
    if (range) {
      const key = `${p.name}:${range.start}:${range.end}:${lines.length}`;
      if (scrolledKey !== key) {
        scrolledKey = key;
        const frame = requestAnimationFrame(() => {
          const target = codeEl.querySelector<HTMLElement>(`[data-line="${range.start}"]`);
          if (target) {
            pre.scrollTop = Math.max(0, target.offsetTop - Math.max(0, (pre.clientHeight - target.offsetHeight) / 2));
          }
        });
        onCleanup(() => cancelAnimationFrame(frame));
      }
    }
  });

  createEffect(() => {
    const open = searchOpen();
    const query = searchQuery();
    if (open) updateSearchHighlight(0);
    else if (!query) return;
  });

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        const insideSearch = Boolean(searchInput && (event.target === searchInput || searchInput.contains(event.target as Node)));
        if (!insideSearch && shouldIgnorePreviewShortcut(event)) return;
        event.preventDefault();
        openSearch();
        return;
      }
      if (event.key === "Escape" && searchOpen() && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("selectionchange", updateSelection);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("selectionchange", updateSelection);
      if (quoteTimer) clearTimeout(quoteTimer);
    });
  });

  return (
    <div class="preview-code-shell" ref={el => onMount(() => {
      setToolbar(el.closest(".right-pane-preview")?.querySelector<HTMLElement>(".preview-source-actions") ?? el);
    })}>
      <Show when={toolbar()}>{target => <Portal mount={target()}>
        <div class="preview-code-toolbar-actions">
          <Show when={selectionQuote() && p.insertToDraft}>
            <button
              type="button"
              class="preview-code-btn preview-quote-btn"
              onMouseDown={(event) => event.preventDefault()}
              onClick={quoteSelection}
            >
              <Show when={quoted()} fallback={<Quote size={13} aria-hidden="true" />}>
                <Check size={13} aria-hidden="true" />
              </Show>
              <span>{quoted() ? t("已引用", "Quoted") : t("引用到输入框", "Quote to input")}</span>
            </button>
          </Show>
          <button
            type="button"
            class="preview-code-btn"
            aria-label={t("自动换行", "Word wrap")}
            aria-pressed={wrapped()}
            onClick={() => setWrapped((v) => !v)}
          >
            <WrapText size={13} aria-hidden="true" />
            <span>{t("软换行", "Wrap")}</span>
          </button>
          <button
            type="button"
            class="preview-code-btn"
            aria-label={t("页内搜索", "Find in file")}
            aria-pressed={searchOpen()}
            onClick={() => (searchOpen() ? closeSearch() : openSearch())}
          >
            <Search size={13} aria-hidden="true" />
          </button>
        </div>
      </Portal>}</Show>

      <Show when={truncatedInfo().truncated}>
        <div class="preview-notice-banner" role="status">
          {t(
            `文件较大（共 ${Math.round(truncatedInfo().totalBytes / 1024)} KB），当前仅展示前 ${Math.round(MAX_CODE_DISPLAY_BYTES / 1024)} KB 内容。`,
            `Large file (${Math.round(truncatedInfo().totalBytes / 1024)} KB). Showing the first ${Math.round(MAX_CODE_DISPLAY_BYTES / 1024)} KB.`,
          )}
        </div>
      </Show>

      <Show when={searchOpen()}>
        <div class="preview-code-search" role="search">
          <Search size={13} aria-hidden="true" />
          <input
            ref={searchInput}
            type="search"
            aria-label={t("搜索代码", "Search in code")}
            placeholder={t("在当前文件中查找…", "Find in file…")}
            value={searchQuery()}
            onInput={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
              }
            }}
          />
          <span class="preview-search-count" aria-live="polite">
            {matchCount() > 0 ? `${activeMatch() + 1} / ${matchCount()}` : "0 / 0"}
          </span>
          <button type="button" disabled={matchCount() === 0} aria-label={t("上一个匹配", "Previous match")} onClick={() => stepMatch(-1)}>
            <ChevronUp size={13} aria-hidden="true" />
          </button>
          <button type="button" disabled={matchCount() === 0} aria-label={t("下一个匹配", "Next match")} onClick={() => stepMatch(1)}>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t("关闭搜索", "Close search")} onClick={closeSearch}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </Show>

      <pre
        ref={pre}
        class="preview preview-code preview-numbered"
        classList={{ "preview-code-wrap": wrapped() }}
      >
        <code ref={codeEl} classList={{ hljs: highlighted().highlighted }} />
      </pre>

      <Show when={hasMoreLines() || hitRenderCap()}>
        <div class="preview-chunk-footer" role="status">
          <span>
            {t(
              `已显示 ${visibleLines().length} / ${totalLines()} 行`,
              `Showing ${visibleLines().length} / ${totalLines()} lines`,
            )}
          </span>
          <Show when={hasMoreLines()}>
            <div class="preview-chunk-actions">
              <button
                type="button"
                onClick={() => setVisibleLimit((n) => Math.min(MAX_CODE_RENDER_LINES, n + CODE_CHUNK_LINES))}
              >
                {t("加载更多", "Load more")}
              </button>
              <button
                type="button"
                onClick={() => setVisibleLimit(Math.min(MAX_CODE_RENDER_LINES, totalLines()))}
              >
                {t("显示全部", "Show all")}
              </button>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export const codeViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-code",
  mode: "code",
  widthGroup: "document",
  priority: 50,
  matches: (_entry, loaded) => loaded?.text !== undefined,
  render: (ctx: PreviewViewerContext) => (
    <CodeViewerView
      text={ctx.loaded.text!}
      name={ctx.entry.name}
      lineRange={ctx.entry.lineRange}
      insertToDraft={ctx.insertToDraft}
      registerControls={ctx.setHeaderControls}
      report={ctx.report}
    />
  ),
};
