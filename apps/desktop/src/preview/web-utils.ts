import { openUrl } from "@tauri-apps/plugin-opener";
import { native } from "../api";
import { escapeHtml } from "../code-highlight";
import { t } from "../preferences";
import { sanitizeMermaidSvg } from "./mermaid-renderer";

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function isLocalSandboxUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:"
      && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

export function openExternalUrl(url: string, report: (error: unknown) => void): void {
  if (!isSafeHttpUrl(url)) return;
  if (native) {
    void openUrl(url).catch(report);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

const readerIconSvg =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M2.5 3.5h4a2 2 0 0 1 2 2v7a1.5 1.5 0 0 0-1.5-1.5h-4.5z"/>'
  + '<path d="M13.5 3.5h-4a2 2 0 0 0-2 2v7A1.5 1.5 0 0 1 9 11h4.5z"/>'
  + "</svg>";

const sandboxIconSvg =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<rect x="2" y="2.5" width="12" height="11" rx="2"/>'
  + '<path d="M2 6h12"/>'
  + '<circle cx="4.5" cy="4.25" r="0.6" fill="currentColor" stroke="none"/>'
  + "</svg>";

export function webPreviewTriggerHtml(
  href: string,
  label: string,
  translate: (zh: string, en: string) => string = t,
): string {
  if (!isSafeHttpUrl(href)) return "";
  const sandbox = isLocalSandboxUrl(href);
  const kind = sandbox ? "sandbox" : "reader";
  const actionLabel = sandbox
    ? translate("在沙箱预览打开", "Preview in sandbox")
    : translate("阅读模式打开", "Open in reader mode");
  const safeUrl = escapeHtml(href);
  const safeLabel = escapeHtml(label || href);
  const safeAction = escapeHtml(actionLabel);
  return `<button type="button" class="markdown-web-trigger" data-web-kind="${kind}" data-web-url="${safeUrl}" data-web-label="${safeLabel}" aria-label="${safeAction}: ${safeLabel}" data-hint="${safeAction}">${sandbox ? sandboxIconSvg : readerIconSvg}</button>`;
}

export function looksLikeBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192);
  if (sampleLen === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = bytes[i];
    if (byte === 0) return true;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) {
      controlCount++;
    }
  }
  return controlCount / sampleLen > 0.3;
}

export function sanitizeSvgMarkup(raw: string): string {
  return sanitizeMermaidSvg(raw);
}
