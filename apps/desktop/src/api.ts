import { parseWorkspaceItemId } from "@entra/contracts";
import { t } from "./preferences";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { acceptExecution, TaskEventSchema, type TaskEvent } from "@entra/contracts";
import { addressWorkspaceData, isLocalWorkspaceHost, routedRequest } from "./workspace-address";

export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const native = isTauri();
export const linuxNative = native && /Linux/u.test(navigator.platform);
export function notifyBackground(event: TaskEvent["type"]) {
  if (native && /^Win/u.test(navigator.platform) && !document.hasFocus()
    && ["approval_requested", "human_interrupt", "run_finished", "run_failed"].includes(event)) {
    void invoke("notify_background", { event }).catch(() => {});
  }
}
export const readClipboardImage = () => invoke<string | null>("read_clipboard_image");
export const notificationDenied = () =>
  linuxNative ? invoke<boolean>("notification_denied").catch(() => false) : Promise.resolve(false);
export const connectionInfo = () =>
  native ? invoke<[number, boolean]>("connection_info") : Promise.resolve([Number(location.port), true] as const);
export const saveArtifact = (id: string, name: string) => invoke<boolean>("save_artifact", { id, name });
export const canOpenLocalFiles = () => native;
export async function openFileWithSystem(path: string): Promise<void> {
  if (!native) throw new Error(t("当前浏览器环境不支持使用系统应用打开本地文件。", "Opening local files with system apps requires the desktop app."));
  return invoke<void>("open_file_with_system", { path });
}
export async function revealFileInManager(path: string): Promise<void> {
  if (!native) throw new Error(t("当前浏览器环境不支持在文件管理器中定位本地文件。", "Revealing files in the file manager requires the desktop app."));
  return invoke<void>("reveal_file_in_manager", { path });
}
export type MessageFileStreamDescriptor = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  privatePreview: boolean;
  streamPath: string;
  expiresAt: string;
};
export function createMessageFileStream(messageId: string, url: string, signal?: AbortSignal) {
  const resource = parseWorkspaceItemId(messageId) ? "message-files/streams" : "message-files/streams?open=local";
  return api<MessageFileStreamDescriptor>(resource, "POST", { messageId, url }, false, signal);
}
export async function revokeMessageFileStream(id: string): Promise<void> {
  if (!uuidPattern.test(id)) return;
  try {
    await api<void>(`message-files/streams/${encodeURIComponent(id)}`, "DELETE");
  } catch {
    /* Stream may already be expired, revoked, or disconnected during teardown. */
  }
}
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
export type WebReaderArticle = {
  url: string;
  finalUrl: string;
  title: string;
  siteName: string | null;
  byline: string | null;
  markdown: string;
  excerpt: string;
  truncated: boolean;
};
export function readWebPage(url: string, signal?: AbortSignal) {
  return api<WebReaderArticle>("web-reader", "POST", { url }, false, signal);
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const allowedStreamPathPattern = /^\/api\/(?:artifacts|message-files\/streams)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export function artifactStreamPath(id: string): string | null {
  if (!uuidPattern.test(id)) return null;
  return `/api/artifacts/${id.toLowerCase()}`;
}
export function resolveMediaStreamUrl(
  streamPath: string,
  options?: { native?: boolean; platform?: string },
): string | null {
  if (!allowedStreamPathPattern.test(streamPath)) return null;
  const isNative = options?.native ?? native;
  if (!isNative) return streamPath;
  const platform = options?.platform ?? (typeof navigator === "undefined" ? "" : navigator.platform);
  const origin = /^Win/iu.test(platform) ? "http://entra-media.localhost" : "entra-media://localhost";
  return `${origin}${streamPath}`;
}
export const pickRunnerExecutable = (title: string) => invoke<string | null>("pick_runner_executable", { title });
export type DesktopUpdateCheck =
  | { status: "current" | "releaseUnavailable" }
  | { status: "available"; version: string; canInstall: boolean };
export type DesktopUpdateProgress =
  | { phase: "downloading"; percent: number | null }
  | { phase: "verifying" | "installing" };
export const checkDesktopUpdate = () => invoke<DesktopUpdateCheck>("desktop_update_check");
export function installDesktopUpdate(version: string, onProgress: (progress: DesktopUpdateProgress) => void) {
  return invoke<void>("desktop_update_install", { version, progress: new Channel(onProgress) });
}
export type DaemonStatus = { version: string | null; canRestart: boolean; restartError: string | null };
export const restartLocalDaemon = () => invoke<DaemonStatus>("restart_daemon");
export async function connect(port: number, token?: string) {
  if (native) return invoke<DaemonStatus>("connect", { port, token: token ?? null });
  if (token) await api("auth/session", "POST", { token });
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
export class RemoteHostConnectionError extends ApiError {
  constructor(status = 503, code?: string) {
    super(status, t("暂时无法连接远端主机，请稍后重试。", "The remote host is unavailable. Try again shortly."), code);
  }
}

// Released daemons send these transport failures as 503 responses without an error code.
const remoteConnectionMessages = new Set([
  "The target host is offline",
  "The host connection closed",
  "The host connection is unavailable",
  "The host connection is busy",
  "The host did not respond",
]);

export async function api<T = unknown>(resource: string, method = "GET", body?: unknown, raw = false, signal?: AbortSignal): Promise<T> {
  const route = routedRequest(resource, body);
  return route.hostId ? apiAt<T>(route.hostId, route.resource, method, route.body, raw, signal) : localApi<T>(resource, method, body, raw, signal);
}

export async function apiAt<T = unknown>(hostId: string, resource: string, method = "GET", body?: unknown, raw = false, signal?: AbortSignal): Promise<T> {
  if (isLocalWorkspaceHost(hostId)) return localApi<T>(resource, method, body, raw, signal);
  try {
    const value = await localApi<T>(`workspace/hosts/${hostId}/relay`, "POST", { method, resource, body }, false, signal);
    return addressWorkspaceData(hostId, value);
  } catch (error) {
    if (error instanceof ApiError && error.status === 503 && remoteConnectionMessages.has(error.message)) {
      protocols.delete(hostId);
      throw new RemoteHostConnectionError(error.status, error.code);
    }
    throw error;
  }
}

async function localApi<T>(resource: string, method = "GET", body?: unknown, raw = false, signal?: AbortSignal): Promise<T> {
  const path = `/api/${resource}`;
  let response: { status: number; body: string };
  if (native) response = await invoke("api_request", { method, path, body: body ?? null });
  else {
    const result = await fetch(path, {
      method,
      signal, cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    response = { status: result.status, body: await result.text() };
  }
  signal?.throwIfAborted();
  if (response.status < 200 || response.status >= 300) {
    let message = `HTTP ${response.status}`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const error = JSON.parse(response.body);
      if (error && typeof error === "object" && !Array.isArray(error)) {
        details = error as Record<string, unknown>;
      }
      if (typeof error?.message === "string") message = error.message;
      if (typeof error?.code === "string") code = error.code;
    } catch {
      /* A proxy may send a text error. */
    }
    if (response.status === 401 && resource !== "auth/session")
      window.dispatchEvent(new Event("entra-unauthorized"));
    throw new ApiError(response.status, message, code, details);
  }
  return (raw ? response.body : response.body ? JSON.parse(response.body) : undefined) as T;
}

export interface Cursor {
  lastSeq: number;
  lastEventId?: string;
  journalGeneration?: string;
}
interface JournalHandlers {
  event(event: TaskEvent, replay: boolean): void;
  reset(): void;
  synced(): void;
  status(connected: boolean): void;
}
let subscription = 0;
export function followJournal(handlers: JournalHandlers, initial: Cursor = { lastSeq: 0 }) {
  let cursor = { ...initial };
  let highWater = 0;
  let catchingUp = true;
  let stopped = false;
  let attempts = 0;
  let close: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function frame(text: string) {
    if (stopped) return;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (!value || typeof value !== "object") return;
    if (value.type === "journal" || value.type === "sync_required") {
      if (
        value.type === "sync_required" ||
        (cursor.journalGeneration && cursor.journalGeneration !== value.journalGeneration)
      ) {
        cursor = { lastSeq: 0 };
        handlers.reset();
      }
      cursor.journalGeneration = value.journalGeneration;
      highWater = value.maxSeq;
      catchingUp = cursor.lastSeq < highWater;
      attempts = 0;
      handlers.status(true);
      if (!catchingUp && value.type === "journal") handlers.synced();
      return;
    }
    const event = TaskEventSchema.safeParse(value.event);
    if (!event.success || event.data.seq <= cursor.lastSeq) return;
    handlers.event(event.data, catchingUp);
    cursor = { ...cursor, lastSeq: event.data.seq, lastEventId: event.data.id };
    if (catchingUp && cursor.lastSeq >= highWater) {
      catchingUp = false;
      handlers.synced();
    }
  }
  function retry() {
    if (stopped) return;
    handlers.status(false);
    timer = setTimeout(open, Math.min(8000, 250 * 2 ** Math.min(attempts++, 5)));
  }
  function open() {
    protocols.clear();
    if (native) {
      const id = ++subscription;
      const frames = new Channel<string>(frame);
      close = () => {
        void invoke("close_stream", { id }).catch(() => undefined);
      };
      void invoke("stream_events", { id, cursor, frames }).then(retry, retry);
    } else {
      const url = new URL("/ws?compact=1", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      for (const [key, value] of Object.entries(cursor)) url.searchParams.set(key, String(value));
      const socket = new WebSocket(url);
      close = () => socket.close();
      socket.onmessage = (event) => frame(event.data);
      socket.onclose = retry;
    }
  }
  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    close?.();
  };
}

const protocols = new Map<string, Promise<0 | 2 | 41>>();
export function submissionProtocol(host = "") {
  const cached = protocols.get(host);
  if (cached) return cached;
  const probe = negotiate(host).catch(error => {
    if (protocols.get(host) === probe) protocols.delete(host);
    throw error;
  });
  protocols.set(host, probe);
  return probe;
}
async function negotiate(host: string): Promise<0 | 2 | 41> {
  const read = (path: string) => host ? apiAt(host,path) : api(path);
  try {
    const caps = await read("runtime/capabilities") as Record<string, unknown>;
    if (caps?.schemaVersion !== 41 || caps.privateSubmission !== true ||
        typeof caps.messageUnits !== "number" || caps.messageUnits < 8000)
      throw Error(t("主机执行协议不兼容。", "Incompatible host execution protocol."));
    return 41;
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  try {
    acceptExecution(await read("execution/capabilities"));
    return 2;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return 0;
    throw error;
  }
}
