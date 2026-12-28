import { createContext, createMemo, createSignal, useContext } from "solid-js";
import { parseWorkspaceItemId } from "@entra/contracts";
import {
  ApiError,
  api,
  artifactStreamPath,
  createMessageFileStream,
  readWebPage,
  resolveMediaStreamUrl,
  revokeMessageFileStream,
  type MessageFileStreamDescriptor,
  type WebReaderArticle,
} from "../api";
import { displayPathFromUrl, fileNameFromPath, parseLineAnchor } from "../code-highlight";
import { t } from "../preferences";
import {
  detectPreviewMode,
  isAudioFile,
  isMediaFileUrl,
  isPreviewImageMime,
  isTextLikeMime,
  isVideoFile,
  mimeBase,
  widthGroupForMode,
  type LoadedPreviewData,
  type PreviewArtifact,
  type PreviewEntry,
  type PreviewHeaderControls,
  type PreviewMode,
  type PreviewSibling,
  type PreviewWidthGroup,
} from "./types";
import { isLocalSandboxUrl, isSafeHttpUrl, looksLikeBinary } from "./web-utils";

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeTextIfPossible(bytes: Uint8Array, mime: string): string | undefined {
  if (looksLikeBinary(bytes)) return undefined;
  const typedText = isTextLikeMime(mime);
  if (!typedText && mimeBase(mime) !== "application/octet-stream") return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: !typedText }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPreviewLoadError(error: unknown, includeFinalUrl = false): PreviewLoadError {
  const apiError = error instanceof ApiError ? error : undefined;
  return {
    message: errorMessage(error),
    status: apiError?.status,
    code: apiError?.code,
    finalUrl: includeFinalUrl && typeof apiError?.details?.finalUrl === "string" ? apiError.details.finalUrl : undefined,
  };
}

function urlHostLabel(raw: string): string {
  try {
    const parsed = new URL(raw);
    return parsed.hostname + (parsed.port ? `:${parsed.port}` : "");
  } catch {
    return raw;
  }
}

function artifactToEntry(
  artifact: PreviewArtifact,
  siblings?: PreviewSibling[],
  siblingIndex?: number,
  extra?: { messageId?: string; keySuffix?: string },
): PreviewEntry {
  const keyBase = artifact.id ?? artifact.sourceUrl ?? artifact.sourcePath ?? artifact.name;
  return {
    key: `artifact:${keyBase}:${extra?.keySuffix ?? siblingIndex ?? 0}`,
    source: extra?.messageId ? "message-file" : "artifact",
    name: artifact.name,
    displayName: artifact.displayName,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    artifactId: artifact.id,
    inlineContent: artifact.content,
    error: artifact.error,
    errorStatus: artifact.errorStatus,
    sourceUrl: artifact.sourceUrl,
    sourcePath: artifact.sourcePath ?? (artifact.sourceUrl ? displayPathFromUrl(artifact.sourceUrl) : undefined),
    lineRange: artifact.lineRange,
    messageId: extra?.messageId,
    siblings,
    siblingIndex,
  };
}

function draftToEntry(file: File, siblings: PreviewSibling[], siblingIndex: number): PreviewEntry {
  return {
    key: `draft:${file.name}:${file.size}:${file.lastModified}:${siblingIndex}`,
    source: "draft",
    name: file.name,
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    draftFile: file,
    siblings,
    siblingIndex,
  };
}

export interface PreviewLoadError {
  message: string;
  status?: number;
  code?: string;
  finalUrl?: string;
}

export interface OpenMessageFileOptions {
  messageId: string;
  url: string;
  label?: string;
  pushHistory?: boolean;
  report(error: unknown): void;
}

export interface PreviewController {
  readonly isOpen: () => boolean;
  readonly entry: () => PreviewEntry | undefined;
  readonly mode: () => PreviewMode;
  readonly widthGroup: () => PreviewWidthGroup;
  readonly loaded: () => LoadedPreviewData | undefined;
  readonly loading: () => boolean;
  readonly loadError: () => PreviewLoadError | undefined;
  readonly fullscreen: () => boolean;
  readonly headerControls: () => PreviewHeaderControls;
  readonly canGoBack: () => boolean;
  readonly canGoForward: () => boolean;
  readonly siblingsCount: () => number;
  readonly siblingIndex: () => number;
  setBeforeOpenHook(hook: (() => void) | undefined): void;
  addBeforeOpenHook(hook: () => void): () => void;
  setHeaderControls(controls: PreviewHeaderControls): void;
  openArtifact(artifact: PreviewArtifact, items?: PreviewArtifact[], options?: { messageId?: string; pushHistory?: boolean }): void;
  openDraft(file: File, files?: File[]): void;
  openMessageFile(options: OpenMessageFileOptions): Promise<void>;
  openWebReader(url: string, label?: string, options?: { pushHistory?: boolean }): void;
  openLocalWeb(url: string, label?: string, options?: { pushHistory?: boolean }): void;
  reload(): void;
  navigateFile(url: string, report: (error: unknown) => void): void;
  stepSibling(delta: -1 | 1): void;
  goBack(): void;
  goForward(): void;
  setFullscreen(value: boolean): void;
  toggleFullscreen(): void;
  close(): void;
  handleEscape(): boolean;
}

export function createPreviewController(): PreviewController {
  const [history, setHistory] = createSignal<PreviewEntry[]>([]);
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [loaded, setLoaded] = createSignal<LoadedPreviewData>();
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<PreviewLoadError>();
  const [fullscreen, setFullscreen] = createSignal(false);
  const [headerControls, setHeaderControls] = createSignal<PreviewHeaderControls>({});

  let generation = 0;
  let activeController: AbortController | undefined;
  let pendingMessageFileController: AbortController | undefined;
  let beforeOpenHook: (() => void) | undefined;
  const beforeOpenHooks = new Set<() => void>();
  const objectUrls = new Set<string>();
  const streamIds = new Set<string>();

  const isStale = (ctrl: AbortController, gen: number) => ctrl.signal.aborted || gen !== generation;

  function trackObjectUrl(url: string) {
    objectUrls.add(url);
    return url;
  }

  function releaseLoadResources() {
    generation++;
    activeController?.abort();
    activeController = undefined;
    for (const url of objectUrls) {
      URL.revokeObjectURL(url);
    }
    objectUrls.clear();
    for (const id of streamIds) {
      void revokeMessageFileStream(id);
    }
    streamIds.clear();
  }

  function releaseAllResources() {
    pendingMessageFileController?.abort();
    pendingMessageFileController = undefined;
    releaseLoadResources();
  }

  const entry = () => {
    const idx = historyIndex();
    const list = history();
    return idx >= 0 && idx < list.length ? list[idx] : undefined;
  };
  const isOpen = createMemo(() => entry() !== undefined);
  const mode = (): PreviewMode => {
    const current = entry();
    if (!current) return "binary";
    if (current.source === "web") return current.webKind === "sandbox" ? "html" : "web";
    return detectPreviewMode(current.name, current.mimeType, current.lineRange);
  };
  const widthGroup = () => widthGroupForMode(mode());
  const canGoBack = () => historyIndex() > 0;
  const canGoForward = () => historyIndex() >= 0 && historyIndex() < history().length - 1;
  const siblingsCount = () => entry()?.siblings?.length ?? 0;
  const siblingIndex = () => entry()?.siblingIndex ?? 0;

  async function loadEntry(target: PreviewEntry) {
    releaseLoadResources();
    const currentGen = generation;
    const controller = new AbortController();
    activeController = controller;
    setHeaderControls({});
    setLoaded(undefined);
    setLoadError(undefined);

    if (target.error !== undefined) {
      setLoading(false);
      setLoadError({ message: target.error, status: target.errorStatus });
      return;
    }

    if (target.source === "web") {
      if (target.webKind === "sandbox") {
        setLoading(false);
        setLoaded({
          filename: target.name,
          mimeType: "text/html",
        });
        return;
      }
      if (!target.sourceUrl || !isSafeHttpUrl(target.sourceUrl)) {
        setLoading(false);
        setLoadError({ message: t("无效的网页地址", "Invalid web URL"), code: "invalid_url" });
        return;
      }
      setLoading(true);
      try {
        const article: WebReaderArticle = await readWebPage(target.sourceUrl, controller.signal);
        if (isStale(controller, currentGen)) return;
        setLoaded({
          article,
          text: article.markdown,
          filename: article.title || target.name,
          mimeType: "text/markdown",
        });
      } catch (error) {
        if (isAbortError(error) || isStale(controller, currentGen)) return;
        setLoadError(toPreviewLoadError(error, true));
      } finally {
        if (currentGen === generation) setLoading(false);
      }
      return;
    }

    const mime = mimeBase(target.mimeType);
    const isMedia = isVideoFile(target.name, mime) || isAudioFile(target.name, mime);

    if (
      target.source === "message-file"
      && isMedia
      && target.messageId
      && !parseWorkspaceItemId(target.messageId)
      && target.sourceUrl
    ) {
      setLoading(true);
      let descriptor: MessageFileStreamDescriptor | undefined;
      try {
        if (target.initialStream) {
          descriptor = target.initialStream;
          target.initialStream = undefined;
        } else {
          descriptor = await createMessageFileStream(target.messageId, target.sourceUrl, controller.signal);
        }
        if (isStale(controller, currentGen)) {
          void revokeMessageFileStream(descriptor.id);
          return;
        }
        const mediaUrl = resolveMediaStreamUrl(descriptor.streamPath);
        if (!mediaUrl) {
          void revokeMessageFileStream(descriptor.id);
          throw new Error(t("无效的媒体流地址", "Invalid media stream URL"));
        }
        streamIds.add(descriptor.id);
        setLoaded({
          mediaUrl,
          streamId: descriptor.id,
          filename: descriptor.name,
          mimeType: descriptor.mimeType,
          sizeBytes: descriptor.sizeBytes,
        });
      } catch (error) {
        if (isAbortError(error) || isStale(controller, currentGen)) return;
        setLoadError(toPreviewLoadError(error));
      } finally {
        if (currentGen === generation) setLoading(false);
      }
      return;
    }

    const shouldStream =
      !target.draftFile
      && target.inlineContent === undefined
      && Boolean(target.artifactId)
      && isMedia;

    if (shouldStream && target.artifactId) {
      const path = artifactStreamPath(target.artifactId);
      const mediaUrl = path ? resolveMediaStreamUrl(path) : null;
      if (mediaUrl) {
        setLoading(false);
        setLoaded({
          mediaUrl,
          filename: target.name,
          mimeType: target.mimeType,
          sizeBytes: target.sizeBytes,
        });
        return;
      }
    }

    setLoading(true);
    try {
      if (target.draftFile) {
        const file = target.draftFile;
        const objectUrl = trackObjectUrl(URL.createObjectURL(file));
        let text: string | undefined;
        let bytes: Uint8Array | undefined;
        if (!isPreviewImageMime(mime) && !isMedia) {
          const buffer = await file.arrayBuffer();
          if (isStale(controller, currentGen)) return;
          bytes = new Uint8Array(buffer);
          text = decodeTextIfPossible(bytes, mime);
        }
        setLoaded({
          bytes,
          text,
          objectUrl,
          mediaUrl: isMedia ? objectUrl : undefined,
          filename: file.name,
          mimeType: target.mimeType,
          sizeBytes: file.size,
        });
        return;
      }

      let base64 = target.inlineContent;
      if (base64 === undefined) {
        if (!target.artifactId) throw new Error(t("缺少文件内容", "File content is unavailable"));
        const result = await api<{ content: string }>(
          `artifacts/${encodeURIComponent(target.artifactId)}?encoding=base64`,
          "GET",
          undefined,
          false,
          controller.signal,
        );
        if (isStale(controller, currentGen)) return;
        base64 = result.content;
      }

      const bytes = decodeBase64(base64);
      const blob = new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" });
      const objectUrl = trackObjectUrl(URL.createObjectURL(blob));
      const text = isPreviewImageMime(mime) || isMedia
        ? undefined
        : decodeTextIfPossible(bytes, mime);

      setLoaded({
        bytes,
        base64,
        text,
        objectUrl,
        mediaUrl: isMedia ? objectUrl : undefined,
        filename: target.name,
        mimeType: target.mimeType,
        sizeBytes: target.sizeBytes ?? bytes.byteLength,
      });
    } catch (error) {
      if (isAbortError(error) || isStale(controller, currentGen)) return;
      setLoadError(toPreviewLoadError(error));
    } finally {
      if (currentGen === generation) setLoading(false);
    }
  }

  function showEntry(next: PreviewEntry, pushHistory: boolean) {
    if (!isOpen()) {
      beforeOpenHook?.();
      for (const hook of beforeOpenHooks) hook();
    }
    if (pushHistory && historyIndex() >= 0) {
      const nextHistory = [...history().slice(0, historyIndex() + 1), next];
      setHistory(nextHistory);
      setHistoryIndex(nextHistory.length - 1);
    } else {
      setHistory([next]);
      setHistoryIndex(0);
    }
    void loadEntry(next);
  }

  function openArtifact(
    artifact: PreviewArtifact,
    items?: PreviewArtifact[],
    options?: { messageId?: string; pushHistory?: boolean },
  ) {
    pendingMessageFileController?.abort();
    pendingMessageFileController = undefined;
    const isImage = isPreviewImageMime(artifact.mimeType);
    const list = items && items.length > 0
      ? (isImage ? items.filter((candidate) => isPreviewImageMime(candidate.mimeType)) : items)
      : [artifact];
    const index = Math.max(0, list.findIndex((candidate) =>
      artifact.id !== undefined ? candidate.id === artifact.id : candidate === artifact));
    const siblings: PreviewSibling[] = list.map((item) => ({ kind: "artifact", artifact: item }));
    const next = artifactToEntry(list[index], siblings, index, {
      messageId: options?.messageId,
      keySuffix: String(Date.now()),
    });
    showEntry(next, options?.pushHistory === true);
  }

  function openDraft(file: File, files?: File[]) {
    pendingMessageFileController?.abort();
    pendingMessageFileController = undefined;
    const isImage = isPreviewImageMime(file.type || "");
    const list = files && files.length > 0
      ? (isImage ? files.filter((candidate) => isPreviewImageMime(candidate.type || "")) : files)
      : [file];
    const index = Math.max(0, list.indexOf(file));
    const siblings: PreviewSibling[] = list.map((candidate) => ({ kind: "draft", file: candidate }));
    const next = draftToEntry(list[index], siblings, index);
    showEntry(next, false);
  }

  function openWebReader(url: string, label?: string, options?: { pushHistory?: boolean }) {
    pendingMessageFileController?.abort();
    pendingMessageFileController = undefined;
    const next: PreviewEntry = {
      key: `web:reader:${url}:${Date.now()}`,
      source: "web",
      webKind: "reader",
      name: label || urlHostLabel(url),
      mimeType: "text/markdown",
      sourceUrl: url,
    };
    showEntry(next, options?.pushHistory === true);
  }

  function openLocalWeb(url: string, label?: string, options?: { pushHistory?: boolean }) {
    if (!isLocalSandboxUrl(url)) {
      openWebReader(url, label, options);
      return;
    }
    pendingMessageFileController?.abort();
    pendingMessageFileController = undefined;
    const next: PreviewEntry = {
      key: `web:sandbox:${url}:${Date.now()}`,
      source: "web",
      webKind: "sandbox",
      name: label || urlHostLabel(url),
      mimeType: "text/html",
      sourceUrl: url,
    };
    showEntry(next, options?.pushHistory === true);
  }

  function reload() {
    const current = entry();
    if (current) void loadEntry(current);
  }

  async function openMessageFile(options: OpenMessageFileOptions): Promise<void> {
    const { messageId, url, label, pushHistory = false, report } = options;
    pendingMessageFileController?.abort();
    const controller = new AbortController();
    pendingMessageFileController = controller;
    const isPendingStale = () => controller.signal.aborted || pendingMessageFileController !== controller;

    function handleMessageFileFailure(error: unknown, includeLineRange: boolean) {
      if (isAbortError(error) || isPendingStale()) return;
      pendingMessageFileController = undefined;
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        const cleanPath = displayPathFromUrl(url);
        const errorEntry = artifactToEntry(
          {
            name: fileNameFromPath(cleanPath) || label || cleanPath,
            mimeType: "text/plain",
            sourceUrl: url,
            sourcePath: cleanPath,
            lineRange: includeLineRange ? parseLineAnchor(url) : undefined,
            error: error.message,
            errorStatus: error.status,
          },
          undefined,
          undefined,
          { messageId, keySuffix: `${url}:${Date.now()}` },
        );
        showEntry(errorEntry, pushHistory);
      } else {
        report(error);
      }
    }

    const localMedia = isMediaFileUrl(url) && !parseWorkspaceItemId(messageId);
    if (localMedia) {
      try {
        const descriptor = await createMessageFileStream(messageId, url, controller.signal);
        if (isPendingStale()) {
          void revokeMessageFileStream(descriptor.id);
          return;
        }
        pendingMessageFileController = undefined;
        const cleanPath = displayPathFromUrl(url);
        const next: PreviewEntry = {
          key: `stream:${descriptor.id}:${Date.now()}`,
          source: "message-file",
          name: descriptor.name,
          mimeType: descriptor.mimeType,
          sizeBytes: descriptor.sizeBytes,
          sourceUrl: url,
          sourcePath: cleanPath,
          messageId,
          initialStream: descriptor,
        };
        showEntry(next, pushHistory);
      } catch (error) {
        handleMessageFileFailure(error, false);
      }
      return;
    }

    const resource = !parseWorkspaceItemId(messageId) ? "message-files?open=local" : "message-files";
    try {
      const item = await api<PreviewArtifact>(
        resource,
        "POST",
        { messageId, url, inline: false },
        false,
        controller.signal,
      );
      if (isPendingStale()) return;
      pendingMessageFileController = undefined;
      const next = artifactToEntry(
        { ...item, sourceUrl: url, lineRange: parseLineAnchor(url) },
        undefined,
        undefined,
        { messageId, keySuffix: `${url}:${Date.now()}` },
      );
      showEntry(next, pushHistory);
    } catch (error) {
      handleMessageFileFailure(error, true);
    }
  }

  function navigateFile(url: string, report: (error: unknown) => void) {
    const current = entry();
    if (!current) return;
    if (current.messageId) {
      void openMessageFile({
        messageId: current.messageId,
        url,
        pushHistory: true,
        report,
      });
      return;
    }
    const cleanPath = displayPathFromUrl(url);
    showEntry(
      artifactToEntry(
        {
          name: fileNameFromPath(cleanPath) || cleanPath,
          mimeType: "text/plain",
          sourceUrl: url,
          sourcePath: cleanPath,
          lineRange: parseLineAnchor(url),
          error: "File access denied",
          errorStatus: 403,
        },
        undefined,
        undefined,
        { keySuffix: `${url}:${Date.now()}` },
      ),
      true,
    );
  }

  function stepSibling(delta: -1 | 1) {
    const current = entry();
    const siblings = current?.siblings;
    if (!current || !siblings || siblings.length < 2) return;
    const currentIdx = current.siblingIndex!;
    const nextIdx = currentIdx + delta;
    if (nextIdx < 0 || nextIdx >= siblings.length) return;
    const sibling = siblings[nextIdx];
    const next = sibling.kind === "draft"
      ? draftToEntry(sibling.file, siblings, nextIdx)
      : artifactToEntry(sibling.artifact, siblings, nextIdx, { messageId: current.messageId, keySuffix: String(nextIdx) });
    const list = history().slice();
    list[historyIndex()] = next;
    setHistory(list);
    void loadEntry(next);
  }

  function goBack() {
    if (!canGoBack()) return;
    const nextIdx = historyIndex() - 1;
    setHistoryIndex(nextIdx);
    void loadEntry(history()[nextIdx]);
  }

  function goForward() {
    if (!canGoForward()) return;
    const nextIdx = historyIndex() + 1;
    setHistoryIndex(nextIdx);
    void loadEntry(history()[nextIdx]);
  }

  function close() {
    if (!isOpen() && !pendingMessageFileController) return;
    releaseAllResources();
    setFullscreen(false);
    setHistory([]);
    setHistoryIndex(-1);
    setLoaded(undefined);
    setLoading(false);
    setLoadError(undefined);
    setHeaderControls({});
  }

  function handleEscape(): boolean {
    if (fullscreen()) {
      setFullscreen(false);
      return true;
    }
    if (isOpen()) {
      close();
      return true;
    }
    return false;
  }

  return {
    isOpen,
    entry,
    mode,
    widthGroup,
    loaded,
    loading,
    loadError,
    fullscreen,
    headerControls,
    canGoBack,
    canGoForward,
    siblingsCount,
    siblingIndex,
    setBeforeOpenHook(hook) { beforeOpenHook = hook; },
    addBeforeOpenHook(hook) {
      beforeOpenHooks.add(hook);
      return () => { beforeOpenHooks.delete(hook); };
    },
    setHeaderControls,
    openArtifact,
    openDraft,
    openMessageFile,
    openWebReader,
    openLocalWeb,
    reload,
    navigateFile,
    stepSibling,
    goBack,
    goForward,
    setFullscreen,
    toggleFullscreen() { setFullscreen((value) => !value); },
    close,
    handleEscape,
  };
}

export const PreviewContext = createContext<PreviewController>();

export function usePreview(): PreviewController {
  const controller = useContext(PreviewContext);
  if (!controller) {
    throw new Error("usePreview must be used inside PreviewContext.Provider");
  }
  return controller;
}
