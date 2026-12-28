import { basename, extname } from "node:path";

export const SAFE_INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export function isSafeInlineImageMime(mime: string): boolean {
  return SAFE_INLINE_IMAGE_MIMES.has(mime.toLowerCase());
}

const extensionMimeTypes: Record<string, string> = {
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  // Video
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  // Audio
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  weba: "audio/webm",
  // Structured & Docs
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  diff: "text/x-diff",
  patch: "text/x-diff",
  json: "application/json",
  jsonc: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "application/toml",
  xml: "application/xml",
  plist: "application/xml",
  xsl: "application/xml",
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  scss: "text/x-scss",
  less: "text/x-less",
  // Source Code
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  jsx: "text/javascript",
  ts: "text/typescript",
  mts: "text/typescript",
  cts: "text/typescript",
  tsx: "text/typescript",
  py: "text/x-python",
  pyi: "text/x-python",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java-source",
  kt: "text/x-kotlin",
  kts: "text/x-kotlin",
  swift: "text/x-swift",
  c: "text/x-c",
  h: "text/x-c",
  cc: "text/x-c++",
  cpp: "text/x-c++",
  cxx: "text/x-c++",
  hpp: "text/x-c++",
  hh: "text/x-c++",
  hxx: "text/x-c++",
  cs: "text/x-csharp",
  rb: "text/x-ruby",
  php: "text/x-php",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  fish: "text/x-shellscript",
  ps1: "text/x-powershell",
  sql: "text/x-sql",
  lua: "text/x-lua",
  r: "text/x-r",
  scala: "text/x-scala",
  dart: "text/x-dart",
  vue: "text/plain",
  svelte: "text/plain",
  graphql: "text/plain",
  gql: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  properties: "text/plain",
  bat: "text/plain",
  cmd: "text/plain",
};

const knownBasenames: Record<string, string> = {
  dockerfile: "text/plain",
  makefile: "text/plain",
  "cmakelists.txt": "text/plain",
};

export function mimeTypeForFilename(filename: string): string {
  const base = basename(filename);
  const lowerBase = base.toLowerCase();
  if (Object.hasOwn(knownBasenames, lowerBase)) return knownBasenames[lowerBase]!;
  const extension = extname(base).slice(1).toLowerCase();
  if (Object.hasOwn(extensionMimeTypes, extension)) return extensionMimeTypes[extension]!;
  return "application/octet-stream";
}
