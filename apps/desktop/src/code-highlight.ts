import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const languages = {
  typescript,
  javascript,
  python,
  bash,
  json,
  yaml,
  markdown,
  xml,
  css,
  scss,
  sql,
  diff,
  rust,
  go,
  kotlin,
  java,
  c,
  cpp,
  csharp,
  swift,
  ruby,
  php,
  dockerfile,
  ini,
  makefile,
};

for (const [name, definition] of Object.entries(languages)) {
  hljs.registerLanguage(name, definition);
}
hljs.registerAliases(["env", "conf", "properties"], { languageName: "ini" });

export const MAX_HIGHLIGHT_BYTES = 20 * 1024;
const encoder = new TextEncoder();
const lineAnchorPattern = /#L(\d+)(?:-L?(\d+))?$/u;

export type LineRange = { start: number; end: number };

const htmlEscapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/gu, (char) => htmlEscapes[char]);
}

export function highlightCode(source: string, rawLang?: string): { html: string; language?: string; highlighted: boolean } {
  const language = rawLang?.trim().split(/\s+/u, 1)[0]?.toLowerCase() || undefined;
  if (language && hljs.getLanguage(language) && encoder.encode(source).byteLength <= MAX_HIGHLIGHT_BYTES) {
    return {
      html: hljs.highlight(source, { language, ignoreIllegals: true }).value,
      language,
      highlighted: true,
    };
  }
  return { html: escapeHtml(source), language, highlighted: false };
}

export function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = "";
  let cursor = 0;
  const tokenPattern = /<span\b[^>]*>|<\/span>|\n/gu;
  for (const match of html.matchAll(tokenPattern)) {
    const index = match.index;
    const token = match[0];
    current += html.slice(cursor, index);
    cursor = index + token.length;
    if (token === "\n") {
      lines.push(current + "</span>".repeat(openTags.length));
      current = openTags.join("");
    } else if (token === "</span>") {
      openTags.pop();
      current += token;
    } else {
      openTags.push(token);
      current += token;
    }
  }
  current += html.slice(cursor);
  lines.push(current + "</span>".repeat(openTags.length));
  return lines;
}

const nameToLanguage: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
};

const extToLanguage: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python", pyw: "python",
  sh: "bash", bash: "bash", zsh: "bash",
  json: "json", jsonc: "json",
  yml: "yaml", yaml: "yaml",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  xml: "xml", html: "xml", htm: "xml", svg: "xml",
  css: "css", scss: "scss", sass: "scss",
  sql: "sql",
  diff: "diff", patch: "diff",
  rs: "rust",
  go: "go",
  kt: "kotlin", kts: "kotlin",
  java: "java",
  c: "c", h: "c",
  cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
  cs: "csharp",
  swift: "swift",
  rb: "ruby",
  php: "php",
  toml: "ini", ini: "ini", env: "ini", conf: "ini", properties: "ini",
  mk: "makefile",
};

function fileNameParts(urlOrPath: string) {
  const clean = urlOrPath.split("#", 1)[0].split("?", 1)[0];
  const base = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  return { base, ext: dot > 0 ? base.slice(dot + 1) : "" };
}

export function languageForFileName(name: string): string | undefined {
  const { base, ext } = fileNameParts(name);
  return nameToLanguage[base] ?? extToLanguage[ext];
}

export function stripLineAnchor(url: string): string {
  return url.replace(lineAnchorPattern, "");
}

export function parseLineAnchor(url: string): LineRange | undefined {
  const match = lineAnchorPattern.exec(url);
  if (!match) return undefined;
  const start = Number.parseInt(match[1], 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : start;
  if (start < 1 || end < 1) return undefined;
  return start <= end ? { start, end } : { start: end, end: start };
}

export function displayPathFromUrl(url: string): string {
  const withoutHash = url.split("#", 1)[0];
  const raw = withoutHash.replace(/^file:\/\/\/([a-z]:\/)/iu, "$1").replace(/^file:\/\//iu, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function fileNameFromPath(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

const fileGroups: readonly [string, readonly string[]][] = [
  ["image", ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "bmp", "heic", "heif"]],
  ["video", ["mp4", "webm", "mov", "mkv", "avi", "ogv", "m4v"]],
  ["audio", ["mp3", "wav", "m4a", "aac", "ogg", "flac", "opus"]],
  ["data", ["json", "jsonc", "yaml", "yml", "toml", "csv", "tsv", "xml"]],
  ["doc", ["md", "mdx", "markdown", "txt", "rst", "rtf", "doc", "docx"]],
  ["pdf", ["pdf"]],
  ["code-ts", ["ts", "tsx", "mts", "cts"]],
  ["code-js", ["js", "jsx", "mjs", "cjs"]],
  ["code-py", ["py", "pyi", "pyw"]],
  ["code-kt", ["kt", "kts", "java"]],
  ["code-rs", ["rs"]],
  ["code-sh", ["sh", "bash", "zsh", "fish"]],
  ["code-web", ["css", "scss", "sass", "less", "html", "htm"]],
  ["code-other", [
    "go", "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "rb", "php", "swift",
    "sql", "graphql", "gql", "lua", "r", "zig", "vue", "svelte", "dart",
    "gradle", "ini", "env", "conf", "properties", "diff", "patch",
  ]],
];

const extToKind: Record<string, string> = Object.fromEntries(
  fileGroups.flatMap(([kind, exts]) => exts.map((ext) => [ext, kind])),
);

const iconShapes: Record<string, string> = {
  image: '<rect x="2" y="2.5" width="12" height="11" rx="1.8"/><circle cx="5.6" cy="6" r="1.2"/><path d="M2.5 11.5l3.2-3.2 2.4 2.4 2.1-2 3.3 2.8"/>',
  video: '<rect x="2" y="3" width="9" height="10" rx="1.8"/><path d="M11 6.5l3-1.8v6.6L11 9.5"/>',
  audio: '<path d="M6.5 12V4.5l6-1.5v7.5"/><circle cx="4.8" cy="12" r="1.7"/><circle cx="10.8" cy="10.5" r="1.7"/>',
  data: '<path d="M5.5 3C4 3 3.8 4 3.8 5.2v1.3c0 .8-.5 1.3-1.3 1.5.8.2 1.3.7 1.3 1.5v1.3c0 1.2.2 2.2 1.7 2.2M10.5 3c1.5 0 1.7 1 1.7 2.2v1.3c0 .8.5 1.3 1.3 1.5-.8.2-1.3.7-1.3 1.5v1.3c0 1.2-.2 2.2-1.7 2.2"/>',
  doc: '<path d="M4 2h5.5l3 3v9H4z"/><path d="M9.5 2v3h3M6.2 8.2h4M6.2 10.8h4"/>',
  pdf: '<path d="M4 2h5.5l3 3v9H4z"/><path d="M9.5 2v3h3M6 10.8h4"/>',
  terminal: '<rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M4.8 6l2.2 2-2.2 2M8.2 10h2.8"/>',
  code: '<path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3M8.9 3.8L7.1 12.2"/>',
  file: '<path d="M4 2h5.5l3 3v9H4z"/><path d="M9.5 2v3h3"/>',
};

export function fileChipMeta(urlOrPath: string): { kind: string; iconSvg: string } {
  const { base, ext } = fileNameParts(urlOrPath);
  const kind = nameToLanguage[base] ? "code-other" : (extToKind[ext] ?? "file");
  const shapeKey = kind === "code-sh" ? "terminal" : kind.startsWith("code-") ? "code" : kind;
  const iconSvg = `<svg class="file-chip-icon" data-file-kind="${kind}" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconShapes[shapeKey]}</svg>`;
  return { kind, iconSvg };
}
