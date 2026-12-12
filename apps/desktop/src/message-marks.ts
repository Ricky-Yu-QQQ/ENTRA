import { createSignal, onCleanup, onMount } from "solid-js";
import { read, save } from "./preferences";

export type MessagePin = { id: string; preview: string };
type Marks = { pins?: MessagePin[]; unread?: string };

export function messageExcerpt(content: string, limit = 120): string {
  const compact = content.replace(/\s+/gu, " ").trim();
  if (compact.length <= limit) return compact;
  const end = limit - 1;
  return compact.slice(0, /[\uD800-\uDBFF]/u.test(compact[end - 1] ?? "") ? end - 1 : end) + "…";
}

export function createMessageMarks(scope: string) {
  const key = `${scope}.messageMarks`;
  function readMarks(): Record<string, Marks> {
    try {
      const value = JSON.parse(read(key) ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }
  const [marks, setMarks] = createSignal(readMarks());
  function update(room: string, change: (current: Marks) => Marks) {
    const previous = { ...marks(), ...readMarks() };
    const next = change(previous[room] ?? {});
    if (!next.pins?.length && !next.unread) delete previous[room];
    else previous[room] = next;
    save(key, JSON.stringify(previous));
    setMarks(previous);
  }
  function fromStorage(event: StorageEvent) {
    if (event.key === `entra.${key}`) setMarks(readMarks());
  }
  onMount(() => window.addEventListener("storage", fromStorage));
  onCleanup(() => window.removeEventListener("storage", fromStorage));
  return {
    pins: (room: string) => marks()[room]?.pins ?? [],
    unread: (room: string) => marks()[room]?.unread,
    togglePin: (room: string, pin: MessagePin) => update(room, (current) => ({
      ...current,
      pins: current.pins?.some(({ id }) => id === pin.id)
        ? current.pins.filter(({ id }) => id !== pin.id) : [pin, ...current.pins ?? []],
    })),
    markUnread: (room: string, unread?: string) => update(room, (current) => ({ ...current, unread })),
  };
}

export function messageRowId(messageId: string, partIndex?: number): string {
  return partIndex === undefined ? messageId : `${messageId}:part:${partIndex}`;
}

export function jumpToMessage(container: HTMLElement | undefined, messageId: string, partIndex?: number): boolean {
  const find = (id: string) => container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
  const target = find(messageRowId(messageId, partIndex)) ?? (partIndex === undefined ? undefined : find(messageId))
    ?? container?.querySelector<HTMLElement>(`[data-reply-message-id="${CSS.escape(messageId)}"]`);
  if (!target) return false;
  target.scrollIntoView({ block: "center" });
  target.focus({ preventScroll: true });
  return true;
}
