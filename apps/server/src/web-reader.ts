import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { fetchSafeExternal, SafeFetchError } from "./link-preview.js";

export type WebReaderErrorCode =
  | "invalid_url"
  | "blocked_address"
  | "too_many_redirects"
  | "login_required"
  | "anti_bot_blocked"
  | "unsupported_content_type"
  | "response_too_large"
  | "timeout"
  | "fetch_failed"
  | "unextractable_content"
  | "too_many_requests";

export class WebReaderError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: WebReaderErrorCode,
    message: string,
    readonly finalUrl?: string,
  ) {
    super(message);
    this.name = "WebReaderError";
  }
}

export interface WebReaderArticle {
  url: string;
  finalUrl: string;
  title: string;
  siteName: string | null;
  byline: string | null;
  markdown: string;
  excerpt: string;
  truncated: boolean;
}

export interface WebReaderOptions {
  timeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  maxMarkdownChars?: number;
  maxConcurrent?: number;
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

const strippedTags = new Set([
  "script", "style", "noscript", "template", "iframe", "frame", "frameset",
  "object", "embed", "applet", "canvas", "svg", "audio", "video", "source",
  "form", "input", "button", "select", "textarea", "dialog", "menu", "nav",
  "aside", "footer", "head",
]);

const blockTags = new Set([
  "address", "article", "blockquote", "dd", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
  "li", "main", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot",
  "th", "thead", "tr", "ul",
]);

const negativeHintPattern = /(?:^|[\s_-])(?:ad|ads|advert|banner|breadcrumb|comment|comments|cookie|cookies|consent|footer|gdpr|header|menu|modal|nav|navbar|newsletter|popup|promo|related|share|sharing|sidebar|social|sponsor|subscribe|toc|toolbar|widget)(?:$|[\s_-])/iu;
const positiveHintPattern = /(?:^|[\s_-])(?:article|blog|body|content|entry|main|markdown|post|prose|readme|story|text)(?:$|[\s_-])/iu;
const antiBotPattern = /(?:just a moment\.\.\.|checking your browser|enable javascript and cookies|cf-browser-verification|cf-challenge|challenge-platform|attention required!\s*\|\s*cloudflare|captcha|verify you are human|are you a robot|recaptcha|hcaptcha|turnstile|bot detection|access denied.*cloudflare)/iu;
const loginPathPattern = /(?:^|\/)(?:login|log-in|signin|sign-in|accounts\/login|auth\/login|sso)(?:\/|$|\?)/iu;
const loginTextPattern = /(?:sign in to continue|log in to continue|please sign in|please log in|请先登录|登录后查看|登录后继续|需要登录)/iu;

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function getAttr(element: Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return element.attrs.find(attr => attr.name.toLowerCase() === target)?.value;
}

function hasHiddenStyle(element: Element): boolean {
  if (getAttr(element, "hidden") !== undefined) return true;
  if (getAttr(element, "aria-hidden")?.trim().toLowerCase() === "true") return true;
  const style = getAttr(element, "style");
  if (!style) return false;
  return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:$|;|!)/iu.test(style);
}

function collapseWhitespace(text: string): string {
  return text.replace(/[\t\r\n\f ]+/gu, " ");
}

function walkElements(root: ParentNode, visit: (element: Element) => boolean | void): void {
  for (const child of root.childNodes) {
    if (!isElement(child)) continue;
    if (visit(child) === false) continue;
    walkElements(child, visit);
  }
}

function rawTextContent(node: Node): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if (!("childNodes" in node)) return "";
  let out = "";
  for (const child of node.childNodes) {
    if (isElement(child) && (child.tagName === "script" || child.tagName === "style" || child.tagName === "noscript")) {
      continue;
    }
    out += rawTextContent(child);
  }
  return out;
}

function cleanText(text: string): string {
  return collapseWhitespace(text).trim();
}

function extractMetadata(doc: ParentNode, finalUrl: URL) {
  const fields = new Map<string, string>();
  let titleTag = "";
  let firstH1 = "";
  let hasPasswordInput = false;
  let authorCandidate = "";

  walkElements(doc, (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "title" && !titleTag) {
      titleTag = cleanText(rawTextContent(el));
      return false;
    }
    if (tag === "meta") {
      const name = (getAttr(el, "property") || getAttr(el, "name"))?.trim().toLowerCase();
      const content = getAttr(el, "content")?.trim();
      if (name && content && !fields.has(name)) fields.set(name, content);
      return false;
    }
    if (tag === "h1" && !firstH1) {
      firstH1 = cleanText(rawTextContent(el));
    }
    if (tag === "input" && getAttr(el, "type")?.trim().toLowerCase() === "password") {
      hasPasswordInput = true;
    }
    if (!authorCandidate) {
      const rel = getAttr(el, "rel")?.trim().toLowerCase() ?? "";
      const itemprop = getAttr(el, "itemprop")?.trim().toLowerCase() ?? "";
      const cls = getAttr(el, "class")?.trim().toLowerCase() ?? "";
      if (rel === "author" || itemprop === "author" || /(?:^|\s)(?:byline|author|post-author|article-author)(?:\s|$)/u.test(cls)) {
        const value = cleanText(rawTextContent(el));
        if (value && value.length <= 120) authorCandidate = value;
      }
    }
    return true;
  });

  const title = (
    fields.get("og:title") ||
    fields.get("twitter:title") ||
    titleTag ||
    firstH1 ||
    finalUrl.hostname
  ).trim().slice(0, 300);

  const siteNameRaw = fields.get("og:site_name") || fields.get("application-name") || finalUrl.hostname;
  const siteName = siteNameRaw.trim().slice(0, 120) || null;
  const bylineRaw = fields.get("author") || fields.get("article:author") || authorCandidate;
  const byline = bylineRaw?.trim().slice(0, 160) || null;
  const description = (
    fields.get("og:description") ||
    fields.get("twitter:description") ||
    fields.get("description") ||
    ""
  ).trim();

  return { title, siteName, byline, description, hasPasswordInput };
}

function getLinkTextLength(element: Element): number {
  let length = 0;
  walkElements(element, (el) => {
    if (el.tagName === "a") {
      length += cleanText(rawTextContent(el)).length;
      return false;
    }
    return true;
  });
  return length;
}

function shouldDropElement(element: Element, rootCandidate: Element | null): boolean {
  const tag = element.tagName.toLowerCase();
  if (strippedTags.has(tag)) return true;
  if (hasHiddenStyle(element)) return true;
  if (element === rootCandidate) return false;
  if (tag === "header") {
    const text = cleanText(rawTextContent(element));
    if (text.length < 300) return true;
  }
  const role = getAttr(element, "role")?.trim().toLowerCase() ?? "";
  if (role === "navigation" || role === "banner" || role === "contentinfo" || role === "complementary" || role === "dialog" || role === "alertdialog") {
    return true;
  }
  const hint = `${getAttr(element, "class") ?? ""} ${getAttr(element, "id") ?? ""}`;
  if (hint.trim() && negativeHintPattern.test(hint) && !positiveHintPattern.test(hint)) {
    const textLen = cleanText(rawTextContent(element)).length;
    const linkDensity = textLen > 0 ? getLinkTextLength(element) / textLen : 1;
    // Keep containers that hold substantial prose with low link density even if class names are noisy.
    if (textLen < 600 || linkDensity > 0.25) return true;
  }
  return false;
}

function elementTextStats(element: Element): { textLen: number; punctuation: number; linkDensity: number } {
  const text = cleanText(rawTextContent(element));
  const textLen = text.length;
  const punctuation = (text.match(/[,.;:!?，。；：！？、]/gu) ?? []).length;
  const linkLen = getLinkTextLength(element);
  return { textLen, punctuation, linkDensity: textLen > 0 ? linkLen / textLen : 1 };
}

function findBody(doc: ParentNode): Element | null {
  let body: Element | null = null;
  walkElements(doc, (el) => {
    if (el.tagName === "body") {
      body = el;
      return false;
    }
    return true;
  });
  return body;
}

function selectContentNode(doc: ParentNode): Element | null {
  const body = findBody(doc);
  if (!body) return null;

  const semantic: { element: Element; score: number }[] = [];
  walkElements(body, (el) => {
    if (shouldDropElement(el, null)) return false;
    const tag = el.tagName.toLowerCase();
    const role = getAttr(el, "role")?.trim().toLowerCase();
    if (tag === "article" || tag === "main" || role === "main") {
      const { textLen, punctuation, linkDensity } = elementTextStats(el);
      if (textLen >= 120 && linkDensity < 0.7) {
        const bonus = tag === "article" ? 1.2 : 1.0;
        semantic.push({ element: el, score: (textLen + punctuation * 12) * bonus * (1 - linkDensity * 0.5) });
      }
    }
    return true;
  });
  if (semantic.length > 0) {
    semantic.sort((a, b) => b.score - a.score);
    return semantic[0]!.element;
  }

  let best: Element | null = null;
  let bestScore = 0;
  walkElements(body, (el) => {
    if (shouldDropElement(el, null)) return false;
    const tag = el.tagName.toLowerCase();
    if (tag !== "div" && tag !== "section") return true;
    let paragraphText = 0;
    let punctuation = 0;
    for (const child of el.childNodes) {
      if (!isElement(child)) continue;
      const cTag = child.tagName.toLowerCase();
      if (cTag === "p" || cTag === "pre" || cTag === "blockquote" || cTag === "ul" || cTag === "ol" || cTag === "h2" || cTag === "h3") {
        const t = cleanText(rawTextContent(child));
        paragraphText += t.length;
        punctuation += (t.match(/[,.;:!?，。；：！？、]/gu) ?? []).length;
      }
    }
    if (paragraphText < 80) return true;
    const stats = elementTextStats(el);
    if (stats.linkDensity > 0.65) return true;
    const hint = `${getAttr(el, "class") ?? ""} ${getAttr(el, "id") ?? ""}`;
    const weight = positiveHintPattern.test(hint) ? 1.35 : negativeHintPattern.test(hint) ? 0.5 : 1.0;
    const score = (paragraphText + punctuation * 15) * weight * (1 - stats.linkDensity * 0.6);
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
    return true;
  });

  return best ?? body;
}

function resolveSafeHttpUrl(raw: string | undefined, baseUrl: URL): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.username || resolved.password) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function escapeMarkdownText(text: string): string {
  return text.replace(/[<>]/gu, (ch) => (ch === "<" ? "&lt;" : "&gt;"));
}

function detectCodeLanguage(pre: Element, code: Element | null): string {
  const sources = [code && getAttr(code, "class"), getAttr(pre, "class"), code && getAttr(code, "data-lang"), getAttr(pre, "data-lang")];
  for (const source of sources) {
    if (!source) continue;
    const match = /(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/iu.exec(source) ?? /^([a-z0-9_+#.-]+)$/iu.exec(source.trim());
    if (match?.[1]) return match[1].toLowerCase().slice(0, 24);
  }
  return "";
}

function rawPreText(node: Node): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if (!("childNodes" in node)) return "";
  let out = "";
  for (const child of node.childNodes) {
    if (isElement(child) && child.tagName === "br") {
      out += "\n";
      continue;
    }
    out += rawPreText(child);
  }
  return out;
}

function renderCodeFence(content: string, language: string): string {
  const normalized = content.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
  const longestRun = Math.max(0, ...(normalized.match(/`+/gu) ?? []).map(m => m.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${language}\n${normalized}\n${fence}`;
}

function renderInline(nodes: readonly Node[], baseUrl: URL, rootCandidate: Element | null): string {
  let out = "";
  for (const node of nodes) {
    if ("value" in node && typeof node.value === "string") {
      out += escapeMarkdownText(collapseWhitespace(node.value));
      continue;
    }
    if (!isElement(node)) continue;
    if (shouldDropElement(node, rootCandidate)) continue;
    const tag = node.tagName.toLowerCase();
    if (tag === "br") {
      out += "\n";
      continue;
    }
    if (tag === "code") {
      const text = rawPreText(node).replace(/\s+/gu, " ").trim();
      if (text) {
        const ticks = Math.max(1, ...(text.match(/`+/gu) ?? []).map(m => m.length + 1));
        const delim = "`".repeat(ticks);
        const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
        out += `${delim}${pad}${text}${pad}${delim}`;
      }
      continue;
    }
    if (tag === "strong" || tag === "b") {
      const inner = renderInline(node.childNodes, baseUrl, rootCandidate).trim();
      if (inner) out += `**${inner}**`;
      continue;
    }
    if (tag === "em" || tag === "i") {
      const inner = renderInline(node.childNodes, baseUrl, rootCandidate).trim();
      if (inner) out += `*${inner}*`;
      continue;
    }
    if (tag === "del" || tag === "s" || tag === "strike") {
      const inner = renderInline(node.childNodes, baseUrl, rootCandidate).trim();
      if (inner) out += `~~${inner}~~`;
      continue;
    }
    if (tag === "a") {
      const inner = renderInline(node.childNodes, baseUrl, rootCandidate).trim();
      const href = resolveSafeHttpUrl(getAttr(node, "href"), baseUrl);
      if (!inner) continue;
      if (href) {
        const label = inner.replace(/([[\]])/gu, "\\$1");
        out += `[${label}](<${href}>)`;
      } else {
        out += inner;
      }
      continue;
    }
    if (tag === "img") {
      const alt = cleanText(getAttr(node, "alt") ?? "");
      if (alt) out += escapeMarkdownText(alt);
      continue;
    }
    out += renderInline(node.childNodes, baseUrl, rootCandidate);
  }
  return out;
}

function renderList(list: Element, baseUrl: URL, rootCandidate: Element | null, depth: number): string {
  const ordered = list.tagName.toLowerCase() === "ol";
  const lines: string[] = [];
  const indent = "  ".repeat(depth);
  let index = Number(getAttr(list, "start") ?? 1);
  if (!Number.isSafeInteger(index) || index < 1) index = 1;

  for (const child of list.childNodes) {
    if (!isElement(child) || child.tagName.toLowerCase() !== "li") continue;
    if (shouldDropElement(child, rootCandidate)) continue;
    const inlineParts: Node[] = [];
    const nestedLists: Element[] = [];
    for (const liChild of child.childNodes) {
      if (isElement(liChild) && (liChild.tagName === "ul" || liChild.tagName === "ol")) {
        nestedLists.push(liChild);
      } else {
        inlineParts.push(liChild);
      }
    }
    const text = renderInline(inlineParts, baseUrl, rootCandidate).replace(/\n+/gu, " ").replace(/ {2,}/gu, " ").trim();
    const prefix = ordered ? `${index++}. ` : "- ";
    if (text) lines.push(`${indent}${prefix}${text}`);
    for (const nested of nestedLists) {
      const rendered = renderList(nested, baseUrl, rootCandidate, depth + 1);
      if (rendered) lines.push(rendered);
    }
  }
  return lines.join("\n");
}

function renderTable(table: Element, baseUrl: URL, rootCandidate: Element | null): string {
  const rows: string[][] = [];
  const collectRows = (parent: ParentNode) => {
    for (const child of parent.childNodes) {
      if (!isElement(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
        collectRows(child);
      } else if (tag === "tr" && !shouldDropElement(child, rootCandidate)) {
        const cells: string[] = [];
        for (const cell of child.childNodes) {
          if (!isElement(cell)) continue;
          const cTag = cell.tagName.toLowerCase();
          if (cTag === "th" || cTag === "td") {
            const text = renderInline(cell.childNodes, baseUrl, rootCandidate)
              .replace(/\n+/gu, " ")
              .replace(/\|/gu, "\\|")
              .trim();
            cells.push(text);
          }
        }
        if (cells.length > 0) rows.push(cells);
      }
    }
  };
  collectRows(table);
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map(r => r.length));
  const pad = (row: string[]) => Array.from({ length: colCount }, (_, i) => row[i] ?? "");
  const header = `| ${pad(rows[0]!).join(" | ")} |`;
  const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(row => `| ${pad(row).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

function renderBlocks(nodes: readonly Node[], baseUrl: URL, rootCandidate: Element | null): string[] {
  const blocks: string[] = [];
  let inlineBuffer: Node[] = [];

  const flushInline = () => {
    if (inlineBuffer.length === 0) return;
    const text = renderInline(inlineBuffer, baseUrl, rootCandidate).replace(/[ \t]+\n/gu, "\n").trim();
    inlineBuffer = [];
    if (text) blocks.push(text);
  };

  for (const node of nodes) {
    if (!isElement(node)) {
      inlineBuffer.push(node);
      continue;
    }
    const tag = node.tagName.toLowerCase();
    if (!blockTags.has(tag)) {
      inlineBuffer.push(node);
      continue;
    }
    flushInline();
    if (shouldDropElement(node, rootCandidate)) continue;

    if (/^h[1-6]$/u.test(tag)) {
      const level = Number(tag[1]);
      const text = renderInline(node.childNodes, baseUrl, rootCandidate).replace(/\n+/gu, " ").trim();
      if (text) blocks.push(`${"#".repeat(level)} ${text}`);
      continue;
    }
    if (tag === "hr") {
      blocks.push("---");
      continue;
    }
    if (tag === "pre") {
      const code = node.childNodes.find((child): child is Element => isElement(child) && child.tagName === "code") ?? null;
      const lang = detectCodeLanguage(node, code);
      const raw = rawPreText(code ?? node);
      if (raw.trim()) blocks.push(renderCodeFence(raw, lang));
      continue;
    }
    if (tag === "blockquote") {
      const inner = renderBlocks(node.childNodes, baseUrl, rootCandidate).join("\n\n");
      if (inner) {
        blocks.push(inner.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n"));
      }
      continue;
    }
    if (tag === "ul" || tag === "ol") {
      const list = renderList(node, baseUrl, rootCandidate, 0);
      if (list) blocks.push(list);
      continue;
    }
    if (tag === "table") {
      const table = renderTable(node, baseUrl, rootCandidate);
      if (table) blocks.push(table);
      continue;
    }
    if (tag === "p" || tag === "figcaption" || tag === "dt" || tag === "dd") {
      const text = renderInline(node.childNodes, baseUrl, rootCandidate)
        .replace(/[ \t]+\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
      if (text) blocks.push(text);
      continue;
    }
    blocks.push(...renderBlocks(node.childNodes, baseUrl, rootCandidate));
  }
  flushInline();
  return blocks;
}

function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+$/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function truncateMarkdown(markdown: string, maxChars: number): { markdown: string; truncated: boolean } {
  if (markdown.length <= maxChars) return { markdown, truncated: false };
  const slice = markdown.slice(0, maxChars);
  const paragraphBreak = slice.lastIndexOf("\n\n");
  const lineBreak = slice.lastIndexOf("\n");
  const cut = paragraphBreak > maxChars * 0.6 ? paragraphBreak : lineBreak > maxChars * 0.6 ? lineBreak : maxChars;
  return { markdown: slice.slice(0, cut).trimEnd(), truncated: true };
}

function plainExcerpt(markdown: string, description: string): string {
  if (description) return description.replace(/\s+/gu, " ").trim().slice(0, 320);
  const text = markdown
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\[([^\]]+)\]\(<[^>]+>\)/gu, "$1")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/[*_`>#-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return text.slice(0, 320);
}

function readableLength(markdown: string): number {
  return markdown.replace(/[\s#*_`>|\-[\]()]+/gu, "").length;
}

function detectHtmlCharset(bytes: Buffer): string | undefined {
  const sniff = bytes.toString("latin1", 0, Math.min(bytes.length, 2048));
  const charsetAttr = /<meta\s[^>]*charset\s*=\s*["']?([a-z0-9._-]+)/iu.exec(sniff);
  if (charsetAttr?.[1]) return charsetAttr[1].toLowerCase();
  const contentTypeMeta = /<meta\s[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/iu.exec(sniff);
  return contentTypeMeta?.[1]?.toLowerCase();
}

function decodeTextBytes(bytes: Buffer, headerCharset: string | undefined, isHtml: boolean): string {
  const candidate = headerCharset || (isHtml ? detectHtmlCharset(bytes) : undefined) || "utf-8";
  try {
    return new TextDecoder(candidate, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

export function extractReadableMarkdown(
  html: string,
  finalUrl: URL,
  options: { maxMarkdownChars?: number } = {},
): Omit<WebReaderArticle, "url" | "finalUrl"> {
  const maxMarkdownChars = options.maxMarkdownChars ?? 80_000;
  const doc = parse(html);
  const meta = extractMetadata(doc, finalUrl);
  const body = findBody(doc);
  const fullText = body ? cleanText(rawTextContent(body)) : "";

  if (
    antiBotPattern.test(meta.title) ||
    (fullText.length < 1500 && antiBotPattern.test(fullText))
  ) {
    throw new WebReaderError(
      422,
      "anti_bot_blocked",
      "The site returned an anti-bot or challenge page. Open it in your external browser.",
      finalUrl.href,
    );
  }

  const root = selectContentNode(doc);
  const rawMarkdown = root ? normalizeMarkdown(renderBlocks(root.childNodes, finalUrl, root).join("\n\n")) : "";
  const contentLen = readableLength(rawMarkdown);

  if (contentLen < 40) {
    if (meta.hasPasswordInput || loginPathPattern.test(finalUrl.pathname) || loginTextPattern.test(fullText)) {
      throw new WebReaderError(
        422,
        "login_required",
        "This page requires signing in. Open it in your external browser.",
        finalUrl.href,
      );
    }
    if (antiBotPattern.test(fullText) || antiBotPattern.test(html.slice(0, 4096))) {
      throw new WebReaderError(
        422,
        "anti_bot_blocked",
        "The site blocked automated reading. Open it in your external browser.",
        finalUrl.href,
      );
    }
    throw new WebReaderError(
      422,
      "unextractable_content",
      "Could not extract readable article content from this page. Open it in your external browser.",
      finalUrl.href,
    );
  }

  if (meta.hasPasswordInput && loginPathPattern.test(finalUrl.pathname) && contentLen < 400) {
    throw new WebReaderError(
      422,
      "login_required",
      "This page requires signing in. Open it in your external browser.",
      finalUrl.href,
    );
  }

  const { markdown, truncated } = truncateMarkdown(rawMarkdown, maxMarkdownChars);
  return {
    title: meta.title,
    siteName: meta.siteName,
    byline: meta.byline,
    markdown,
    excerpt: plainExcerpt(markdown, meta.description),
    truncated,
  };
}

function mapSafeFetchError(error: SafeFetchError): WebReaderError {
  switch (error.code) {
    case "invalid_url":
      return new WebReaderError(400, "invalid_url", error.message);
    case "blocked_address":
      return new WebReaderError(403, "blocked_address", error.message);
    case "too_many_redirects":
      return new WebReaderError(502, "too_many_redirects", "The page redirected too many times.");
    case "response_too_large":
      return new WebReaderError(413, "response_too_large", "The page response is too large to read.");
    case "timeout":
      return new WebReaderError(504, "timeout", "Timed out while loading the external page.");
    case "fetch_failed":
    default:
      return new WebReaderError(502, "fetch_failed", "Could not fetch the external page.");
  }
}

export function createWebReader(options: WebReaderOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const maxResponseBytes = options.maxResponseBytes ?? 2 * 1024 * 1024;
  const maxMarkdownChars = options.maxMarkdownChars ?? 80_000;
  const maxConcurrent = options.maxConcurrent ?? 4;
  let pending = 0;

  return async (href: string): Promise<WebReaderArticle> => {
    if (pending >= maxConcurrent) {
      throw new WebReaderError(429, "too_many_requests", "Too many concurrent web reader requests. Please retry shortly.");
    }
    pending++;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let response;
      try {
        response = await fetchSafeExternal(href, {
          signal,
          maxRedirects,
          maxBytes: maxResponseBytes,
          accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.1",
          userAgent: "ENTRA-WebReader/1.0",
          acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
          allowDecompress: true,
        });
      } catch (error) {
        if (error instanceof SafeFetchError) throw mapSafeFetchError(error);
        throw new WebReaderError(502, "fetch_failed", "Could not fetch the external page.");
      }

      const finalUrl = response.url.href;
      const cfMitigated = response.headers["cf-mitigated"];
      const bodyPreview = response.data.subarray(0, 4096).toString("utf8");

      if (response.statusCode === 401) {
        throw new WebReaderError(
          422,
          "login_required",
          "This page requires authentication. Open it in your external browser.",
          finalUrl,
        );
      }
      if (response.statusCode === 403 || response.statusCode === 429) {
        throw new WebReaderError(
          422,
          "anti_bot_blocked",
          "The site blocked automated access. Open it in your external browser.",
          finalUrl,
        );
      }
      if (response.statusCode === 503 && (cfMitigated || antiBotPattern.test(bodyPreview))) {
        throw new WebReaderError(
          422,
          "anti_bot_blocked",
          "The site returned an anti-bot challenge. Open it in your external browser.",
          finalUrl,
        );
      }
      if (response.statusCode !== 200) {
        throw new WebReaderError(
          502,
          "fetch_failed",
          `The site returned HTTP ${response.statusCode}.`,
          finalUrl,
        );
      }

      const isHtml = response.contentType === "text/html" || response.contentType === "application/xhtml+xml";
      const isPlain = response.contentType === "text/plain" || response.contentType === "text/markdown";
      if (!isHtml && !isPlain) {
        throw new WebReaderError(
          422,
          "unsupported_content_type",
          "This URL does not return a readable HTML or text page.",
          finalUrl,
        );
      }

      const decoded = decodeTextBytes(response.data, response.charset, isHtml);
      if (isPlain) {
        const cleaned = normalizeMarkdown(escapeMarkdownText(decoded));
        if (readableLength(cleaned) < 1) {
          throw new WebReaderError(
            422,
            "unextractable_content",
            "The page returned no readable text.",
            finalUrl,
          );
        }
        const { markdown, truncated } = truncateMarkdown(cleaned, maxMarkdownChars);
        return {
          url: href,
          finalUrl,
          title: response.url.pathname.split("/").filter(Boolean).pop() || response.url.hostname,
          siteName: response.url.hostname,
          byline: null,
          markdown,
          excerpt: plainExcerpt(markdown, ""),
          truncated,
        };
      }

      const article = extractReadableMarkdown(decoded, response.url, { maxMarkdownChars });
      return { url: href, finalUrl, ...article };
    } finally {
      pending--;
    }
  };
}
