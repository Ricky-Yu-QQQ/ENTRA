import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js";
import type { Conversation } from "@entra/contracts";
import { Pin } from "./icons";
import { t } from "./preferences";

export const conversationTabId = (id: string) => id ? `conversation-tab-${encodeURIComponent(id)}` : "new-conversation-tab";

export function ConversationTabs(p: {
  agentName: string;
  chats: readonly Conversation[];
  selected: string;
  pinned: string;
  open(id: string): void;
  unread(id: string): boolean;
  running(chat: Conversation): boolean;
}) {
  let list!: HTMLDivElement;
  const byId = createMemo(() => new Map(p.chats.map((chat) => [chat.id, chat])));
  const selected = createMemo(() => byId().has(p.selected) ? p.selected : "");
  const order = createMemo(() => {
    const ids = p.chats.toSorted((a, b) => Number(b.id === p.pinned) - Number(a.id === p.pinned) ||
      a.createdAt.localeCompare(b.createdAt)).map(({ id }) => id);
    return selected() ? ids : [...ids, ""];
  }, [], { equals: (before, after) => before.length === after.length && before.every((id, index) => id === after[index]) });

  function revealSelected() {
    const tab = document.getElementById(conversationTabId(selected()));
    if (!tab || !list.contains(tab)) return;
    const strip = list.getBoundingClientRect(), item = tab.getBoundingClientRect();
    if (item.left < strip.left || item.width > strip.width) list.scrollLeft += item.left - strip.left;
    else if (item.right > strip.right) list.scrollLeft += item.right - strip.right;
  }
  createEffect(() => {
    order();
    selected();
    const frame = requestAnimationFrame(revealSelected);
    onCleanup(() => cancelAnimationFrame(frame));
  });
  onMount(() => {
    const observer = new ResizeObserver(revealSelected);
    observer.observe(list);
    onCleanup(() => observer.disconnect());
  });

  function moveTab(event: KeyboardEvent) {
    const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>("[role=tab]"));
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
      case "ArrowRight": next = (index + 1) % tabs.length; break;
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }

  function scrollTabs(event: WheelEvent) {
    if (event.deltaX || !event.deltaY || list.scrollWidth <= list.clientWidth) return;
    event.preventDefault();
    list.scrollLeft += event.deltaY;
  }

  return (
    <div ref={list} class="conversation-tabs" role="tablist" aria-label={t(`${p.agentName}的会话`, `${p.agentName} chats`)}
      onKeyDown={moveTab} on:wheel={scrollTabs}>
      <For each={order()}>
        {(id) => {
          const chat = () => byId().get(id);
          const title = () => chat()?.title || t("新对话", "New chat");
          const running = () => Boolean(chat() && p.running(chat()!));
          const unread = () => id && p.unread(id);
          return (
            <button type="button" class="tab conversation-tab" role="tab" id={conversationTabId(id)}
              aria-controls="active-conversation" aria-selected={selected() === id} tabIndex={selected() === id ? 0 : -1}
              aria-label={title()} aria-description={running() ? t("运行中", "Running") : unread() ? t("未读", "Unread") : undefined}
              title={title()} onClick={() => p.open(id)}>
              <Show when={id && p.pinned === id}><Pin size={12} aria-hidden="true" /></Show>
              <b>{title()}</b>
              <Show when={running()} fallback={<Show when={unread()}><i class="unread-dot" aria-hidden="true" /></Show>}>
                <i class="status-dot online" aria-hidden="true" />
              </Show>
            </button>
          );
        }}
      </For>
    </div>
  );
}
