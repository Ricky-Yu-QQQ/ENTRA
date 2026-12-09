import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { Agent, Conversation } from "@entra/contracts";
import { Check, Pin, Waypoints } from "./icons";
import { t } from "./preferences";
import { Avatar } from "./ui";

export const conversationTabId = (id: string) => id ? "conversation-tab-" + encodeURIComponent(id) : "new-conversation-tab";

export function ConversationTabs(p: {
  agent: Agent;
  mainId?: string;
  chats: readonly Conversation[];
  selected: string;
  pinned: string;
  open(id: string): void;
  unread(id: string): boolean;
  running(chat: Conversation): boolean;
  archiveAction(id: string): { archived: boolean; disabled: boolean; run(): void } | undefined;
}) {
  let list!: HTMLDivElement;
  let archiveButton: HTMLButtonElement | undefined;
  const [actions, setActions] = createSignal<string>();
  const byId = createMemo(() => new Map(p.chats.map((chat) => [chat.id, chat])));
  const selected = () => byId().has(p.selected) ? p.selected : "";
  const order = createMemo(() => {
    const ids = p.chats.toSorted((a, b) => Number(b.id === p.pinned) - Number(a.id === p.pinned) ||
      a.createdAt.localeCompare(b.createdAt)).map(({ id }) => id);
    return selected() ? ids : [...ids, ""];
  }, [], { equals: (before, after) => before.length === after.length && before.every((id, index) => id === after[index]) });

  function revealSelected() {
    const item = document.getElementById(conversationTabId(selected()))?.parentElement;
    if (!item || !list.contains(item)) return;
    const bounds = item.getBoundingClientRect(), visible = list.getBoundingClientRect();
    if (bounds.left < visible.left) list.scrollLeft += bounds.left - visible.left;
    else if (bounds.right > visible.right) list.scrollLeft += bounds.right - visible.right;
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

  function openActions(id: string) {
    if (!p.archiveAction(id)) return false;
    setActions(id);
    queueMicrotask(() => {
      if (archiveButton && !archiveButton.disabled) archiveButton.focus({ preventScroll: true });
    });
    return true;
  }
  function closeActions(id: string) {
    setActions(undefined);
    document.getElementById(conversationTabId(id))?.focus({ preventScroll: true });
  }

  function moveSelection(event: KeyboardEvent) {
    const rows = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowUp":
      case "ArrowLeft": next = (index + rows.length - 1) % rows.length; break;
      case "ArrowDown":
      case "ArrowRight": next = (index + 1) % rows.length; break;
      case "Home": next = 0; break;
      case "End": next = rows.length - 1; break;
      default: return;
    }
    event.preventDefault();
    rows[next].focus();
  }

  return <>
    <div ref={list} class="conversation-tabs" role="tablist" aria-orientation="horizontal"
      aria-label={t(p.agent.name + "的会话", p.agent.name + " chats")} onKeyDown={moveSelection}
      on:wheel={(event) => {
        if (event.deltaX || !event.deltaY || list.scrollWidth <= list.clientWidth) return;
        event.preventDefault();
        list.scrollLeft += event.deltaY;
      }}>
      <For each={order()}>{(id) => {
        const chat = () => byId().get(id);
        const identity = () => id ? id === p.mainId : !p.mainId;
        const title = () => identity() ? t("主聊天", "Main chat") : chat()?.title || t("新对话", "New chat");
        const running = () => Boolean(chat() && p.running(chat()!));
        const unread = () => Boolean(id && p.unread(id));
        const archive = () => p.archiveAction(id);
        return <div class="conversation-option-row" classList={{ chosen: selected() === id }}>
          <button type="button" class="conversation-tab" role="tab" id={conversationTabId(id)}
            aria-controls="active-conversation" aria-selected={selected() === id} tabIndex={selected() === id ? 0 : -1}
            aria-label={title()} aria-haspopup={archive() ? "menu" : undefined}
            aria-description={running() ? t("运行中", "Running") : unread() ? t("未读", "Unread") : undefined}
            title={title()} onClick={() => p.open(id)} onContextMenu={(event) => {
              if (openActions(id)) event.preventDefault();
            }} onKeyDown={(event) => {
              if ((event.key === "ContextMenu" || event.shiftKey && event.key === "F10") && openActions(id)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}>
            <Show when={identity()} fallback={
              <Waypoints class="side-thread-icon" size={16} aria-hidden="true" />
            }><Avatar agent={p.agent} size="tiny" /></Show>
            <span>{title()}</span>
            <Show when={id && p.pinned === id}><Pin size={12} aria-hidden="true" /></Show>
            <Show when={running()} fallback={<Show when={unread()}><i class="unread-dot" aria-hidden="true" /></Show>}>
              <i class="status-dot online" aria-hidden="true" />
            </Show>
            <Show when={selected() === id}><Check size={14} aria-hidden="true" /></Show>
          </button>
          <Show when={archive()}>
            <button type="button" class="conversation-options-button" aria-haspopup="menu" aria-expanded={actions() === id}
              aria-label={t(title() + "的操作", "Actions for " + title())}
              onClick={() => actions() === id ? setActions(undefined) : openActions(id)}>···</button>
          </Show>
        </div>
      }}</For>
    </div>
    <Show when={actions()} keyed>{(id) => <Show when={p.archiveAction(id)}>{(action) =>
      <div class="conversation-actions" role="menu" aria-label={t("会话操作", "Chat actions")} onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        closeActions(id);
      }}>
        <button ref={archiveButton} type="button" class="nav-row" role="menuitem" disabled={action().disabled} onClick={() => {
          action().run();
          closeActions(id);
        }}>{action().archived ? t("恢复工作区", "Reopen workspace") : t("归档工作区", "Archive workspace")}</button>
      </div>
    }</Show>}</Show>
  </>;
}
