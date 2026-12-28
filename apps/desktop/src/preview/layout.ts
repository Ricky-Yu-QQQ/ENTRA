import { read, save } from "../preferences";
import type { PreviewWidthGroup } from "./types";

export const INSPECTOR_WIDTH = 320;
export const MIN_PREVIEW_WIDTH = 360;
export const MIN_CHAT_WIDTH = 420;
export const MAX_PREVIEW_RATIO = 0.65;
export const DRAWER_BREAKPOINT = 960;

export function defaultPreviewWidth(viewportWidth: number): number {
  return Math.round(Math.max(480, Math.min(560, viewportWidth * 0.42)));
}

export function clampPreviewWidth(
  desired: number,
  viewportWidth: number,
  containerWidth: number,
): number {
  const ratioMax = Math.floor(viewportWidth * MAX_PREVIEW_RATIO);
  const chatSafeMax = Math.max(0, Math.floor(containerWidth - MIN_CHAT_WIDTH));
  const upper = Math.min(ratioMax, chatSafeMax);
  if (upper <= 0) {
    return Math.round(Math.min(desired, Math.max(280, Math.floor(containerWidth))));
  }
  if (upper < MIN_PREVIEW_WIDTH) {
    return upper;
  }
  return Math.round(Math.max(MIN_PREVIEW_WIDTH, Math.min(desired, upper)));
}

export function isDrawerViewport(viewportWidth: number): boolean {
  return viewportWidth < DRAWER_BREAKPOINT;
}

const widthStorageKey = (group: PreviewWidthGroup) => `preview.width.${group}`;

export function readSavedPreviewWidth(group: PreviewWidthGroup, viewportWidth: number): number {
  const raw = read(widthStorageKey(group));
  const parsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed >= MIN_PREVIEW_WIDTH) {
    return Math.round(parsed);
  }
  return defaultPreviewWidth(viewportWidth);
}

export function savePreviewWidth(group: PreviewWidthGroup, width: number): void {
  if (!Number.isFinite(width) || width <= 0) return;
  save(widthStorageKey(group), String(Math.round(width)));
}

const editableSelector = 'textarea, input, select, [contenteditable]:not([contenteditable="false"])';

export function shouldIgnorePreviewShortcut(event: KeyboardEvent, doc?: Document): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return true;
  const activeDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (activeDoc?.querySelector("dialog[open]")) return true;
  const target = event.target;
  if (target && typeof (target as Element).closest === "function" && (target as Element).closest(editableSelector)) {
    return true;
  }
  const activeEl = activeDoc?.activeElement;
  if (activeEl && typeof activeEl.closest === "function" && activeEl.closest(editableSelector)) {
    return true;
  }
  return false;
}
