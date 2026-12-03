import { createSignal, onCleanup, onMount } from "solid-js";
import { read, save } from "./preferences";

export type MessagePin = { id: string; preview: string };
type Marks = { pins?: MessagePin[]; unread?: string };

export function messageExcerpt(content: string, limit = 120): string {
  const compact = content.replace(/\s+/gu, " ").trim();
  return compact.length > limit ? compact.slice(0, limit - 1) + "…" : compact;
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

export function jumpToMessage(container: HTMLElement | undefined, messageId: string): boolean {
  const message = container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!message) return false;
  message.scrollIntoView({ block: "center" });
  message.focus({ preventScroll: true });
  return true;
}
