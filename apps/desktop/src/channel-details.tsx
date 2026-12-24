import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onMount } from "solid-js";
import { Dynamic } from "solid-js/web";
import { defaultChannelDiscussionLimit, maxChannelDiscussionLimit, type Agent, type Channel, type ChannelDiscussionMode } from "@entra/contracts";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { api } from "./api";
import { ChannelAvatar } from "./channel-editor";
import { Plus, Search, X } from "./icons";
import { t } from "./preferences";
import { Avatar, IconButton } from "./ui";
import type { Workspace } from "./workspace";
import { find } from "./workbench";

export const channelDetailsId = "channel-details";
type ChannelPatch = Partial<Pick<Channel, "title" | "instructions" | "filterOpen" | "memberIds" | "discussionMode" | "discussionLimit">> & { archived?: boolean };

export function ChannelDetails(p: {
  focusLimit?: number;
  expected?: number;
  usage?: {seq:number; readers?:number; started:number; replies:number; tokens:number|null; partial:boolean}[];
  channel: Channel;
  agents: Agent[];
  stateFor: Workspace["avatarStateFor"];
  hostFor: Workspace["hostFor"];
  memberName(id: string): string | undefined;
  memberThreads: { agentId: string; threadId: string }[];
  changed(channel: Channel): Promise<void>;
  close(): void;
}) {
  const [tab, setTab] = createSignal("info");
  const [title, setTitle] = createSignal<string>();
  const [instructions, setInstructions] = createSignal<string>();
  const [filter, setFilter] = createSignal<boolean>();
  const [discussionMode, setDiscussionMode] = createSignal<ChannelDiscussionMode>();
  const [discussionLimit, setDiscussionLimit] = createSignal<string>();
  const [optionsOpen, setOptionsOpen] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let head!: HTMLDivElement, addButton: HTMLButtonElement | undefined, filterInput: HTMLInputElement | undefined, modeSelect: HTMLSelectElement | undefined;
  onMount(() => head.querySelector("button")?.focus({ preventScroll: true }));
  createEffect(() => {
    if (!p.focusLimit) return;
    setTab("info");
    setOptionsOpen(true);
    queueMicrotask(() => modeSelect?.focus({ preventScroll: true }));
  });

  const agents = createMemo(() => new Map(p.agents.map((agent) => [agent.id, agent])));
  const threads = createMemo(() => new Map(p.memberThreads.map(({ agentId, threadId }) => [agentId, threadId])));
  const nonMembers = createMemo(() => p.agents.filter(({ id }) => !p.channel.memberIds.includes(id)));
  const matches = createMemo(() => nonMembers().filter((agent) => find(query(), agent.name)));
  const shownTitle = () => title() ?? p.channel.title;
  const shownInstructions = () => instructions() ?? p.channel.instructions;
  const currentMode = (): ChannelDiscussionMode => p.channel.discussionMode ?? "limited";
  const currentLimit = () => p.channel.discussionLimit ?? defaultChannelDiscussionLimit;
  const shownMode = () => discussionMode() ?? currentMode();
  const shownLimit = () => discussionLimit() ?? String(currentLimit());
  const parsedLimit = () => {
    const value = Number(shownLimit());
    return Number.isInteger(value) && value >= 1 && value <= maxChannelDiscussionLimit ? value : undefined;
  };
  const dirty = () =>
    shownTitle().trim() !== p.channel.title ||
    shownInstructions().trim() !== p.channel.instructions ||
    (filter() !== undefined && filter() !== !!p.channel.filterOpen) ||
    shownMode() !== currentMode() ||
    (shownMode() === "limited" && shownLimit() !== String(currentLimit()));

  async function save(changes: ChannelPatch) {
    if (busy()) return false;
    setBusy(true);
    setError("");
    try {
      const { channel } = await api<{ channel: Channel }>(`channels/${encodeURIComponent(p.channel.id)}`, "PATCH", changes);
      await p.changed(channel);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveDetails(event: SubmitEvent) {
    event.preventDefault();
    if (!dirty() || !shownTitle().trim()) return;
    const changes: ChannelPatch = {};
    if (shownTitle().trim() !== p.channel.title) changes.title = shownTitle().trim();
    if (shownInstructions().trim() !== p.channel.instructions) changes.instructions = shownInstructions().trim();
    if (filter() !== undefined) changes.filterOpen = filter();
    if (shownMode() === "limited" && parsedLimit() === undefined) {
      setError(t(`自由讨论上限需为 1–${maxChannelDiscussionLimit} 的整数`, `Discussion limit must be an integer from 1 to ${maxChannelDiscussionLimit}.`));
      return;
    }
    if (shownMode() !== currentMode()) changes.discussionMode = shownMode();
    if (shownMode() === "limited" && parsedLimit() !== currentLimit()) changes.discussionLimit = parsedLimit();
    if (await save(changes)) {
      setTitle(undefined);
      setInstructions(undefined);
      setFilter(undefined);
      setDiscussionMode(undefined);
      setDiscussionLimit(undefined);
    }
  }

  function togglePicker() {
    const open = !adding();
    setAdding(open);
    setQuery("");
    if (open) queueMicrotask(() => filterInput?.focus({ preventScroll: true }));
    else addButton?.focus({ preventScroll: true });
  }

  async function addMember(id: string) {
    if (await save({ memberIds: [...p.channel.memberIds, id] })) {
      setQuery("");
      if (!nonMembers().length) setAdding(false);
      else queueMicrotask(() => filterInput?.focus({ preventScroll: true }));
    }
  }

  function removeMember(id: string) {
    const memberIds = p.channel.memberIds.filter((member) => member !== id);
    if (!memberIds.length) return;
    void save({ memberIds });
  }

  return <aside class="context channel-details" id={channelDetailsId} aria-label={t("群聊资料", "Channel details")}
    onKeyDown={(event) => {
      if (event.key === "Escape" && tab() === "members" && adding() && !event.isComposing) {
        event.preventDefault();
        togglePicker();
      }
    }}>
    <div class="context-head" ref={head}>
      <h2>{t("群聊资料", "Channel details")}</h2>
      <IconButton icon={X} label={t("收起群聊资料", "Close channel details")} onClick={p.close} />
    </div>
    <div class="context-scroll">
      <div class="context-profile channel-profile">
        <ChannelAvatar channel={p.channel} agents={p.agents} stateFor={p.stateFor} />
        <h3>{p.channel.title}</h3>
      </div>
      <div class="context-tabs channel-details-tabs" role="group" aria-label={t("群聊资料栏目", "Channel details sections")}>
        <For each={navigation.channelTabs.filter(tab => tab.id !== "library")}>{({ id, zh, en }) => <button type="button" aria-pressed={tab() === id}
          onClick={() => { setError(""); setTab(id); }}>{t(zh, en)}</button>}</For>
      </div>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <Switch>
        <Match when={tab() === "info"}>
          <form onSubmit={saveDetails}>
            <label class="field">{t("群聊名称", "Channel name")}
              <input value={shownTitle()} maxLength={160} required disabled={busy()} onInput={(event) => setTitle(event.currentTarget.value)} />
            </label>
            <details open={optionsOpen()} onToggle={(event) => setOptionsOpen(event.currentTarget.open)}>
              <summary>{t("群聊选项","Channel options")}</summary>
              <label class="field">{t("群聊说明", "Channel instructions")}
                <textarea value={shownInstructions()} maxLength={4000} rows={3} disabled={busy()}
                  onInput={(event) => setInstructions(event.currentTarget.value)} />
              </label>
              <label><input type="checkbox" checked={filter() ?? p.channel.filterOpen} onChange={e => setFilter(e.currentTarget.checked)} />
                {t("跳过纯致谢和确认，按开头称呼匹配公开职责","Skip simple thanks and acknowledgements and match explicit role greetings")}</label>
              <label class="field">{t("自由讨论模式", "Free discussion mode")}
                <select ref={modeSelect} value={shownMode()} disabled={busy()}
                  onChange={(event) => setDiscussionMode(event.currentTarget.value as ChannelDiscussionMode)}>
                  <option value="limited">{t("按上限暂停", "Pause at limit")}</option>
                  <option value="continuous">{t("持续协作", "Continuous collaboration")}</option>
                </select>
              </label>
              <Show when={shownMode() === "limited"} fallback={
                <p class="muted">{t("Bot 可跨过 10 条继续协作，仍保留防循环保护与手动停止。", "Bots can collaborate past 10 replies while keeping loop protection and manual stop.")}</p>
              }>
                <label class="field">{t("自由讨论上限", "Free discussion limit")}
                  <input type="number" min={1} max={maxChannelDiscussionLimit} step={1} value={shownLimit()} disabled={busy()}
                    onInput={(event) => setDiscussionLimit(event.currentTarget.value)} />
                </label>
              </Show>
            </details>
            <details>
              <summary>{t("近期消息用量", "Recent message usage")}</summary>
              <Show when={p.expected !== undefined}>
                <p>{t(`当前草稿预计最多 ${p.expected} 位 Bot 阅读`, `Up to ${p.expected} bots may read the draft`)}</p>
              </Show>
              <For each={p.usage?.slice(-10).reverse()}>{row =>
                <p class="muted">#{row.seq} · {t(`接收范围 ${row.readers ?? "?"} · 群主机运行 ${row.started} · 公开回复 ${row.replies}`,
                  `Recipients ${row.readers ?? "?"} · Host runs ${row.started} · Public replies ${row.replies}`)}
                  {" · "}{row.tokens == null ? t("Token 未知","Tokens unknown") : row.tokens.toLocaleString()+" Token"}
                  {row.partial && t("（数据不全）"," (partial)")}
                </p>
              }</For>
            </details>
            <div class="form-footer channel-detail-actions">
              <button type="button" disabled={busy()} onClick={() => void save({ archived: !p.channel.archivedAt })}>
                {p.channel.archivedAt ? t("恢复群聊", "Restore channel") : t("归档群聊", "Archive channel")}
              </button>
              <button class="primary" disabled={busy() || !shownTitle().trim() || !dirty()}>{t("保存", "Save")}</button>
            </div>
          </form>
        </Match>
        <Match when={tab() === "members"}>
          <ul class="channel-members" aria-label={t("群成员", "Channel members")}>
            <For each={p.channel.memberIds}>{(id) => {
              const member = () => agents().get(id);
              const thread = () => !id.includes("~") && threads().get(id);
              return <li class="channel-member">
                <Dynamic component={thread() ? "a" : "span"} class="channel-member-thread"
                  href={thread() ? `#chat/${encodeURIComponent(thread()!)}` : undefined}>
                  <Avatar agent={member() ?? { id }} state={p.stateFor(id)} size="tiny" /><span>{p.memberName(id) ?? id}</span>
                  <Show when={p.hostFor(id)?.online === false}><small>{t("离线", "Offline")}</small></Show>
                </Dynamic>
                <Show when={p.channel.memberIds.length > 1}>
                  <button type="button" class="channel-remove-member" disabled={busy()} onClick={() => removeMember(id)}
                    aria-label={t(`移除 ${p.memberName(id) ?? id}`, `Remove ${p.memberName(id) ?? id}`)}>{t("移除", "Remove")}</button>
                </Show>
              </li>;
            }}</For>
          </ul>
          <button type="button" class="nav-row channel-add-member" ref={addButton} aria-expanded={adding()}
            disabled={busy() || !nonMembers().length} onClick={togglePicker}>
            <Plus size={17} aria-hidden="true" />{t("添加成员", "Add members")}
          </button>
          <Show when={adding() && nonMembers().length}>
            <div class="channel-add-picker">
              <div class="channel-add-search">
                <Search size={15} aria-hidden="true" />
                <input type="search" ref={filterInput} value={query()} aria-label={t("搜索 Bot", "Search bots")}
                  placeholder={t("搜索 Bot", "Search bots")} onInput={(event) => setQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    const match = matches()[0];
                    if (match) void addMember(match.id);
                  }} />
              </div>
              <div class="channel-picker-list">
                <For each={matches()} fallback={<p class="context-empty">{t("没有匹配的 Bot", "No matching bots")}</p>}>
                  {(agent) => <button type="button" class="channel-picker-option" disabled={busy()} onClick={() => void addMember(agent.id)}>
                    <Avatar agent={agent} size="tiny" /><span>{agent.name}</span>
                  </button>}
                </For>
              </div>
            </div>
          </Show>
        </Match>
      </Switch>
    </div>
  </aside>;
}
