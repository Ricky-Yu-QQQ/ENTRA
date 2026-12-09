import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import type { Agent, Conversation } from "@entra/contracts";
import { Pin, Waypoints } from "./icons";
import { t } from "./preferences";
import { Avatar } from "./ui";

export const conversationTabId = (id: string) => id ? `conversation-tab-${encodeURIComponent(id)}` : "new-conversation-tab";

export function ConversationTabs(p: {
  agent: Agent;
  mainId?: string;
  chats: readonly Conversation[];
  selected: string;
  pinned: string;
  open(id: string): void;
  side(id: string): boolean;
  unread(id: string): boolean;
  running(chat: Conversation): boolean;
  archiveAction(id: string): { archived: boolean; disabled: boolean; run(): void } | undefined;
}) {
  let list!: HTMLDivElement;
  let menuPanel: HTMLDivElement | undefined;
  const [menu, setMenu] = createSignal<{ id: string; anchor: HTMLButtonElement; x: number; y: number }>();
  const archive = () => menu() ? p.archiveAction(menu()!.id) : undefined;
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

  function closeMenu(restoreFocus = false) {
    const anchor = menu()?.anchor;
    setMenu(undefined);
    if (restoreFocus) anchor?.focus({ preventScroll: true });
  }

  function openMenu(id: string, anchor: HTMLButtonElement, point?: MouseEvent) {
    if (!p.archiveAction(id)) return false;
    const bounds = anchor.getBoundingClientRect();
    setMenu({ id, anchor, x: point?.clientX ?? bounds.left, y: point?.clientY ?? bounds.bottom + 4 });
    queueMicrotask(() => menuPanel?.querySelector<HTMLElement>("[role=menuitem]:enabled")?.focus({ preventScroll: true }));
    return true;
  }

  createEffect(() => {
    if (!menu()) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menuPanel?.contains(event.target)) closeMenu();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (event.key === "Escape") event.preventDefault();
      closeMenu(true);
    }
    const resize = () => closeMenu();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", resize);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", resize);
    });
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
    closeMenu();
    list.scrollLeft += event.deltaY;
  }

  return (
    <><div ref={list} class="conversation-tabs" role="tablist" aria-label={t(`${p.agent.name}的会话`, `${p.agent.name} chats`)}
      onKeyDown={moveTab} on:wheel={scrollTabs}>
      <For each={order()}>
        {(id) => {
          const chat = () => byId().get(id);
          const title = () => chat()?.title || t("新对话", "New chat");
          const identity = () => id ? id === p.mainId : !p.mainId;
          const running = () => Boolean(chat() && p.running(chat()!));
          const unread = () => id && p.unread(id);
          return (
            <button type="button" class="tab conversation-tab" role="tab" id={conversationTabId(id)}
              aria-controls="active-conversation" aria-selected={selected() === id} tabIndex={selected() === id ? 0 : -1}
              aria-label={identity() && id ? p.agent.name : title()}
              aria-haspopup={p.archiveAction(id) ? "menu" : undefined}
              aria-description={running() ? t("运行中", "Running") : unread() ? t("未读", "Unread") : undefined}
              title={title()} onClick={() => p.open(id)} onContextMenu={(event) => {
                if (openMenu(id, event.currentTarget, event)) event.preventDefault();
              }} onKeyDown={(event) => {
                if ((event.key === "ContextMenu" || event.shiftKey && event.key === "F10") && openMenu(id, event.currentTarget)) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}>
              <Show when={id && p.pinned === id}><Pin size={12} aria-hidden="true" /></Show>
              <Show when={identity()} fallback={
                <Show when={!id || p.side(id)}><Waypoints class="side-thread-icon" size={15} aria-hidden="true" /></Show>
              }><Avatar agent={p.agent} size="tiny" /></Show>
              <b>{identity() ? p.agent.name : title()}</b>
              <Show when={running()} fallback={<Show when={unread()}><i class="unread-dot" aria-hidden="true" /></Show>}>
                <i class="status-dot online" aria-hidden="true" />
              </Show>
            </button>
          );
        }}
      </For>
    </div>
    <Show when={menu() && archive()}>{(action) => <Portal>
      <div ref={menuPanel} class="message-menu" role="menu" aria-label={t("会话操作", "Chat actions")} style={{
        left: `clamp(8px, ${menu()!.x}px, calc(100vw - 198px))`,
        top: `clamp(8px, ${menu()!.y}px, calc(100dvh - 50px))`,
      }}>
        <button type="button" class="nav-row" role="menuitem" disabled={action().disabled} onClick={() => {
          const run = action().run;
          closeMenu(true);
          run();
        }}>{action().archived ? t("恢复工作区", "Reopen workspace") : t("归档工作区", "Archive workspace")}</button>
      </div>
    </Portal>}</Show></>
  );
}
