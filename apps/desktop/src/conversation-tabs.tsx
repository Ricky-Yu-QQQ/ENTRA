import { UsageRing } from "./usage-ring";
import type { UsageStore } from "./usage-store";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Agent, Conversation } from "@entra/contracts";
import { Archive, Check, Pin, Plus, Search, Waypoints } from "./icons";
import { language, t } from "./preferences";
import { activityLabel, ChatIndicator, type ChatActivity } from "./chat-status";
import { Avatar, IconButton } from "./ui";

export const conversationTabId = (id: string) => id ? "conversation-tab-" + encodeURIComponent(id) : "new-conversation-tab";

const filters = [
  ["all", "全部", "All"],
  ["running", "进行中", "Running"],
  ["pinned", "已置顶", "Pinned"],
  ["archived", "已归档", "Archived"],
] as const;
type Filter = typeof filters[number][0];

export function ConversationTabs(p: {
  agent: Agent;
  compact?: boolean;
  summary?: string;
  mainId?: string;
  chats: readonly Conversation[];
  selected: string;
  pinned: string;
  usage: UsageStore;
  open(id: string): void;
  activity(chat: Conversation): ChatActivity;
  archiveAction(id: string): {
    archived: boolean; disabled: boolean; run(): void; autoArchive?: { enabled: boolean; toggle(): void };
  } | undefined;
  archivedAt(id: string): string | undefined;
  originLabel(id: string): string | undefined;
  preview(id: string): string | undefined;
  pin(id: string): void;
  create(): void;
}) {
  let list!: HTMLDivElement;
  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<Filter>("all");
  const [actions, setActions] = createSignal<string>();
  const selected = () => p.chats.some(({ id }) => id === p.selected) ? p.selected : "";
  const entries = createMemo(() => {
    const rows = p.chats.toSorted((a, b) =>
      Number(b.id === p.pinned) - Number(a.id === p.pinned) ||
      Number(b.id === p.mainId) - Number(a.id === p.mainId) ||
      b.updatedAt.localeCompare(a.updatedAt),
    ).map((chat) => ({
      id: chat.id,
      title: chat.id === p.mainId ? p.agent.name : chat.title,
      preview: p.preview(chat.id),
      activity: p.activity(chat),
      pinned: p.pinned === chat.id,
      archivedAt: p.archivedAt(chat.id),
      updatedAt: chat.updatedAt as string | undefined,
    }));
    if (!p.selected) rows.unshift({
      id: "", title: p.mainId ? t("新对话", "New chat") : p.agent.name,
      preview: undefined, activity: undefined, pinned: false, archivedAt: undefined, updatedAt: undefined,
    });
    return rows;
  });
  type Entry = ReturnType<typeof entries>[number];
  const byId = createMemo(() => new Map(entries().map((entry) => [entry.id, entry])));
  const matchesFilter = (entry: Entry, value: Filter) => value === "all" ||
    (value === "running" && (entry.activity === "running" || entry.activity === "waiting")) || (value === "pinned" && entry.pinned) ||
    (value === "archived" && !!entry.archivedAt);
  const visible = createMemo(() => {
    const term = query().trim().toLocaleLowerCase();
    return entries().filter((entry) => matchesFilter(entry, filter()) &&
      (entry.title + " " + (entry.preview ?? "")).toLocaleLowerCase().includes(term));
  });
  const activeEntries = () => visible().filter((entry) => !entry.archivedAt);
  const archivedEntries = () => visible().filter((entry) => entry.archivedAt);
  const mainEntries = () => activeEntries().filter(({ id }) => !id || id === p.mainId);
  const workspaceEntries = () => activeEntries().filter(({ id }) => id && id !== p.mainId);
  const tabs = () => Array.from(list.querySelectorAll<HTMLButtonElement>("[role=tab]"));

  createEffect(() => {
    const id = conversationTabId(selected());
    visible();
    const frame = requestAnimationFrame(() => {
      const item = document.getElementById(id);
      if (!item || !list.contains(item)) return;
      const bounds = item.getBoundingClientRect(), viewport = list.getBoundingClientRect();
      if (bounds.top < viewport.top) list.scrollTop += bounds.top - viewport.top;
      else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom;
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });

  function openActions(id: string) {
    const action = p.archiveAction(id);
    if (!action) return false;
    setActions(id);
    queueMicrotask(() => list.querySelector<HTMLButtonElement>("[role=menuitem]:enabled")?.focus({ preventScroll: true }));
    return true;
  }
  function closeActions(id: string) {
    setActions(undefined);
    document.getElementById(conversationTabId(id))?.focus({ preventScroll: true });
  }
  function moveSelection(event: KeyboardEvent) {
    const rows = tabs();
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

  const row = (id: string) => {
    const identity = () => id === (p.mainId ?? "");
    const current = () => selected() === id;
    const action = () => p.archiveAction(id);
    const origin = () => p.originLabel(id);
    return <Show when={byId().get(id)}>{(entry) => <div class="conversation-option-row" classList={{ chosen: current(), archived: !!entry().archivedAt }}>
      <button type="button" class="conversation-tab" role="tab" id={conversationTabId(id)}
        aria-controls="active-conversation" aria-selected={current()} tabIndex={current() ? 0 : -1}
        data-popover-initial-focus={current() ? "" : undefined}
        aria-label={entry().title} aria-haspopup={action() ? "menu" : undefined}
        aria-description={[origin(), activityLabel(entry().activity)]
          .filter(Boolean).join(" · ") || undefined}
        data-hint={entry().title} onClick={() => p.open(id)} onContextMenu={(event) => {
          if (openActions(id)) event.preventDefault();
        }} onKeyDown={(event) => {
          if ((event.key === "ContextMenu" || event.shiftKey && event.key === "F10") && openActions(id)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}>
        <Show when={identity()} fallback={<Show when={entry().archivedAt} fallback={<Waypoints class="side-thread-icon" size={18} aria-hidden="true" />}>
          <Archive class="side-thread-icon" size={18} aria-hidden="true" />
        </Show>}><Avatar agent={p.agent} size="tiny" /></Show>
        <span class="conversation-entry-text"><strong>{entry().title}</strong>
          <Show when={!p.compact && (entry().archivedAt || entry().preview || origin())}>
            <span><Show when={entry().archivedAt}>{(date) => <>
              {new Date(date()).toLocaleDateString(language(), { month: "short", day: "numeric" })}
              {t("归档", " archived")}{(origin() || entry().preview) && " · "}
            </>}</Show><Show when={origin()}>{(label) => <>{label()}{entry().preview && " · "}</>}</Show>{entry().preview}</span>
          </Show>
          <Show when={p.compact && id === p.mainId}><small> · {t("主聊天", "Main chat")}</small></Show>
        </span>
        <ChatIndicator activity={entry().activity} />
        <Show when={!p.compact && (entry().activity === "running" || entry().activity === "waiting")}>
          <span class="conversation-running">{activityLabel(entry().activity)}</span>
        </Show>
      </button>
      <Show when={id}><UsageRing id={id} running={entry().activity === "running"} updated={entry().updatedAt} usage={p.usage} /></Show>
      <Show when={id && !entry().archivedAt}>
        <IconButton icon={Pin} class="conversation-pin" active={entry().pinned}
          label={current() ? (entry().pinned ? t("取消置顶当前对话", "Unpin chat") : t("置顶当前对话", "Pin chat"))
            : entry().pinned ? t(`取消置顶 ${entry().title}`, `Unpin ${entry().title}`) : t(`置顶 ${entry().title}`, `Pin ${entry().title}`)}
          onClick={() => p.pin(id)} />
      </Show>
      <Show when={action()}>
        {(available) => <Show when={entry().archivedAt} fallback={
          <button type="button" class="conversation-options-button" aria-haspopup="menu" aria-expanded={actions() === id}
            aria-label={t(entry().title + "的操作", "Actions for " + entry().title)}
            onClick={() => actions() === id ? setActions(undefined) : openActions(id)}>
            <Archive size={16} aria-hidden="true" />
          </button>
        }>
          <button type="button" class="conversation-restore" disabled={available().disabled} onClick={() => available().run()}>
            {t("恢复", "Restore")}
          </button>
        </Show>}
      </Show>
      <Show when={current()}><Check class="conversation-current" size={16} aria-hidden="true" /></Show>
      <Show when={actions() === id && action()}>{(available) =>
        <div class="conversation-actions" role="menu" aria-label={t("会话操作", "Chat actions")} onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            closeActions(id);
            return;
          }
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const direction = event.key === "ArrowDown" ? 1 : -1;
          items[(index + direction + items.length) % items.length]?.focus();
        }}>
          <button type="button" class="nav-row" role="menuitem" disabled={available().disabled} onClick={() => {
            available().run();
            closeActions(id);
          }}>{available().archived ? t("恢复工作区", "Reopen workspace") : t("归档工作区", "Archive workspace")}</button>
          <Show when={available().autoArchive}>{(policy) =>
            <button type="button" class="nav-row" role="menuitem" onClick={() => {
              policy().toggle();
              closeActions(id);
            }}>{policy().enabled ? t("保留工作区", "Keep workspace open") : t("启用自动归档", "Enable auto-archive")}</button>
          }</Show>
        </div>
      }</Show>
    </div>}</Show>;
  };

  return <section class="conversation-switcher-content" classList={{ "conversation-compact": p.compact }} role="dialog"
    aria-label={t("工作区与归档管理", "Workspaces and archives")}>
    <Show when={!p.compact}>
      <div class="conversation-search">
        <Search size={17} aria-hidden="true" />
        <input type="search" aria-label={t("搜索工作区", "Search workspaces")} placeholder={t("搜索工作区名称或消息…", "Search workspaces or messages…")}
          value={query()} onInput={(event) => { setQuery(event.currentTarget.value); setActions(undefined); }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "Enter") return;
            event.preventDefault();
            const first = tabs()[0];
            if (event.key === "Enter") first?.click();
            else first?.focus();
          }} />
        <button type="button" class="conversation-create" onClick={p.create}><Plus size={15} aria-hidden="true" />
          {p.mainId ? t("新建工作区", "New workspace") : t("新建对话", "New chat")}
        </button>
      </div>
      <div class="conversation-filters" role="group" aria-label={t("工作区状态筛选", "Workspace status filters")}>
        <For each={filters}>{([value, zh, en]) =>
          <button type="button" aria-pressed={filter() === value} onClick={() => { setFilter(value); setActions(undefined); }}>
            {t(zh, en)} {entries().filter((entry) => matchesFilter(entry, value)).length}
          </button>
        }</For>
      </div>
    </Show>
    <div ref={list} class="conversation-tabs" role="tablist" aria-orientation="vertical"
      aria-label={t(p.agent.name + "的会话", p.agent.name + " chats")} onKeyDown={moveSelection}>
      <Show when={p.compact} fallback={
        <Show when={activeEntries().length}>
          <p class="conversation-list-title">{t("当前工作区", "Active workspaces")}</p>
          <For each={activeEntries().map(({ id }) => id)}>{row}</For>
        </Show>
      }>
        <Show when={p.summary}><div class="conversation-compact-heading">{p.summary}</div></Show>
        <For each={mainEntries().map(({ id }) => id)}>{row}</For>
        <div class="conversation-compact-heading">
          <Waypoints size={14} aria-hidden="true" />
          <span>{t("后台工作台", "Workspaces")} ({workspaceEntries().length})</span>
          <button type="button" class="conversation-create" aria-label={t("新建工作区", "New workspace")} onClick={p.create}>
            <Plus size={13} aria-hidden="true" />{t("新建", "New")}
          </button>
        </div>
        <For each={workspaceEntries().map(({ id }) => id)}>{row}</For>
      </Show>
      <Show when={archivedEntries().length}>
        <Show when={p.compact} fallback={<p class="conversation-list-title">{t("已归档工作区", "Archived workspaces")}</p>}>
          <div class="conversation-compact-heading"><Archive size={14} aria-hidden="true" />
            <span>{t("已归档", "Archived")} ({archivedEntries().length})</span></div>
        </Show>
        <For each={archivedEntries().map(({ id }) => id)}>{row}</For>
      </Show>
      <Show when={!visible().length}><p class="empty-line">{t("没有匹配的工作区", "No matching workspaces")}</p></Show>
    </div>
    <Show when={!p.compact}>
      <footer class="conversation-hints"><span>{t("↑↓ 选择 · Enter 进入 · Shift+F10 更多操作", "↑↓ Select · Enter Open · Shift+F10 Actions")}</span><span>{t("Esc 关闭", "Esc Close")}</span></footer>
    </Show>
  </section>;
}
