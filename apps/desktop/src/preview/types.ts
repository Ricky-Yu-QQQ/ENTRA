import type { JSX } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import type { MessageFileStreamDescriptor, WebReaderArticle } from "../api";
import { languageForFileName, stripLineAnchor, type LineRange } from "../code-highlight";

export type PreviewMode =
  | "image"
  | "markdown"
  | "code"
  | "diff"
  | "json"
  | "csv"
  | "svg"
  | "pdf"
  | "video"
  | "audio"
  | "html"
  | "web"
  | "binary";

export type PreviewWidthGroup = "image" | "document" | "media" | "web";

export type PreviewArtifact = Pick<ArtifactRef, "name" | "mimeType"> & {
  displayName?: string;
  sizeBytes?: number;
  sourceUrl?: string;
  sourcePath?: string;
  lineRange?: LineRange;
} & (
  | { id: string; content?: never; error?: never; errorStatus?: never }
  | { id?: never; content: string; error?: never; errorStatus?: never }
  | { id?: never; content?: never; error: string; errorStatus?: number }
);

export type PreviewSibling =
  | { kind: "artifact"; artifact: PreviewArtifact }
  | { kind: "draft"; file: File };

export type PreviewSource = "artifact" | "draft" | "message-file" | "web";

export interface PreviewEntry {
  key: string;
  source: PreviewSource;
  name: string;
  displayName?: string;
  mimeType: string;
  sizeBytes?: number;
  artifactId?: string;
  inlineContent?: string;
  draftFile?: File;
  error?: string;
  errorStatus?: number;
  sourceUrl?: string;
  sourcePath?: string;
  lineRange?: LineRange;
  messageId?: string;
  webKind?: "reader" | "sandbox";
  initialStream?: MessageFileStreamDescriptor;
  siblings?: PreviewSibling[];
  siblingIndex?: number;
}

export interface LoadedPreviewData {
  bytes?: Uint8Array;
  base64?: string;
  text?: string;
  objectUrl?: string;
  mediaUrl?: string;
  streamId?: string;
  article?: WebReaderArticle;
  filename: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface PreviewHeaderControls {
  modeSwitch?: JSX.Element;
  extraMeta?: string;
  copyText?: () => string | undefined;
  copyLabel?: string;
}

export interface PreviewViewerContext {
  entry: PreviewEntry;
  loaded: LoadedPreviewData;
  setHeaderControls(controls: PreviewHeaderControls): void;
  navigateFile(url: string): void;
  stepSibling(delta: -1 | 1): void;
  insertToDraft?: (snippet: string) => boolean;
  reload(): void;
  openWebReader(url: string, label?: string, pushHistory?: boolean): void;
  openLocalWeb(url: string, label?: string, pushHistory?: boolean): void;
  siblingsCount: number;
  siblingIndex: number;
  report(error: unknown): void;
}

export interface PreviewViewerPlugin {
  readonly id: string;
  readonly mode: PreviewMode;
  readonly widthGroup: PreviewWidthGroup;
  readonly priority?: number;
  matches(entry: PreviewEntry, loaded?: LoadedPreviewData): boolean;
  render(ctx: PreviewViewerContext): JSX.Element;
}

const videoExtPattern = /\.(?:mp4|m4v|webm|mov|ogv|mkv|avi)$/iu;
const audioExtPattern = /\.(?:mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/iu;

export const mimeBase = (type: string) => type.split(";", 1)[0].trim().toLowerCase();
export const isPreviewImageMime = (type: string) => /^image\/(?:png|jpeg|gif|webp|avif)$/u.test(mimeBase(type));
export const isVideoMime = (type: string) => /^video\//u.test(mimeBase(type));
export const isAudioMime = (type: string) => /^audio\//u.test(mimeBase(type));
export const isVideoFile = (name: string, mimeType = "") => isVideoMime(mimeType) || videoExtPattern.test(stripLineAnchor(name));
export const isAudioFile = (name: string, mimeType = "") => isAudioMime(mimeType) || audioExtPattern.test(stripLineAnchor(name));
export const isMediaFileUrl = (url: string) => {
  const clean = stripLineAnchor(url);
  return videoExtPattern.test(clean) || audioExtPattern.test(clean);
};
export const isSvgFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "image/svg+xml" || /\.svg$/iu.test(name);
export const isPdfFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "application/pdf" || /\.pdf$/iu.test(name);
export const isDiffFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "text/x-diff" || /\.(?:diff|patch)$/iu.test(name);
export const isJsonFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "application/json" || /\.(?:json|jsonc|jsonl|ndjson)$/iu.test(name);
export const isCsvFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "text/csv" || mimeBase(mimeType) === "text/tab-separated-values" || /\.(?:csv|tsv)$/iu.test(name);
export const isHtmlFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "text/html" || /\.html?$/iu.test(name);
export const isTextLikeMime = (type: string) =>
  /^(?:text\/|image\/svg\+xml$|application\/(?:json|xml|javascript|typescript|toml|yaml|x-ndjson|[\w.+-]+\+(?:json|xml))$)/u.test(mimeBase(type));
export const isMarkdownFile = (name: string, mimeType: string) =>
  mimeBase(mimeType) === "text/markdown" || /\.(?:md|markdown|mdx)$/iu.test(name);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function detectPreviewMode(name: string, mimeType: string, _lineRange?: LineRange): PreviewMode {
  const mime = mimeBase(mimeType);
  if (isPreviewImageMime(mime)) return "image";
  if (isVideoFile(name, mime)) return "video";
  if (isAudioFile(name, mime)) return "audio";
  if (isSvgFile(name, mime)) return "svg";
  if (isPdfFile(name, mime)) return "pdf";
  if (isDiffFile(name, mime)) return "diff";
  if (isJsonFile(name, mime)) return "json";
  if (isCsvFile(name, mime)) return "csv";
  if (isHtmlFile(name, mime)) return "html";
  if (isMarkdownFile(name, mime)) return "markdown";
  if (languageForFileName(name) || isTextLikeMime(mime)) return "code";
  return "binary";
}

export function widthGroupForMode(mode: PreviewMode): PreviewWidthGroup {
  if (mode === "image") return "image";
  if (mode === "video" || mode === "audio") return "media";
  if (mode === "html" || mode === "web") return "web";
  return "document";
}

const viewerRegistry = new Map<string, PreviewViewerPlugin>();

export function registerPreviewViewer(plugin: PreviewViewerPlugin): void {
  viewerRegistry.set(plugin.id, plugin);
}

export function unregisterPreviewViewer(id: string): boolean {
  return viewerRegistry.delete(id);
}

export function listPreviewViewers(): PreviewViewerPlugin[] {
  return [...viewerRegistry.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

export function resolvePreviewViewer(entry: PreviewEntry, loaded?: LoadedPreviewData): PreviewViewerPlugin | undefined {
  return listPreviewViewers().find((plugin) => plugin.matches(entry, loaded));
}
