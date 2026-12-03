import { For, Match, Show, Switch, createMemo, createSignal, onMount } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Agent, Channel } from "@entra/contracts";
import { api } from "./api";
import { ChannelAvatar } from "./channel-editor";
import { Plus, Search, X } from "./icons";
import { PinnedMessages } from "./message-actions";
import type { MessagePin } from "./message-marks";
import { t } from "./preferences";
import { Select } from "./select";
import { Avatar, IconButton } from "./ui";
import { find } from "./workbench";

export const channelDetailsId = "channel-details";
type ChannelPatch = Partial<Pick<Channel, "title" | "instructions" | "leadAgentId" | "memberIds">> & { archived?: boolean };
const tabs = [["info", "详情", "Details"], ["library", "资料库", "Library"], ["members", "成员", "Members"]] as const;

export function ChannelDetails(p: {
  channel: Channel;
  agents: Agent[];
  memberThreads: { agentId: string; threadId: string }[];
  pins: MessagePin[];
  changed(channel: Channel): Promise<void>;
  jump(pin: MessagePin): void;
  unpin(pin: MessagePin): void;
  close(): void;
}) {
  const [tab, setTab] = createSignal<(typeof tabs)[number][0]>("info");
  const [title, setTitle] = createSignal<string>();
  const [instructions, setInstructions] = createSignal<string>();
  const [lead, setLead] = createSignal<string>();
  const [adding, setAdding] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let head!: HTMLDivElement, addButton: HTMLButtonElement | undefined, filterInput: HTMLInputElement | undefined;
  onMount(() => head.querySelector("button")?.focus({ preventScroll: true }));

  const agents = createMemo(() => new Map(p.agents.map((agent) => [agent.id, agent])));
  const threads = createMemo(() => new Map(p.memberThreads.map(({ agentId, threadId }) => [agentId, threadId])));
  const nonMembers = createMemo(() => p.agents.filter(({ id }) => !p.channel.memberIds.includes(id)));
  const matches = createMemo(() => nonMembers().filter((agent) => find(query(), agent.name, agent.description)));
  const shownTitle = () => title() ?? p.channel.title;
  const shownInstructions = () => instructions() ?? p.channel.instructions;
  const shownLead = () => p.channel.memberIds.find((id) => id === lead()) ?? p.channel.leadAgentId;
  const dirty = () => shownTitle().trim() !== p.channel.title || shownInstructions().trim() !== p.channel.instructions || shownLead() !== p.channel.leadAgentId;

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
    if (shownLead() !== p.channel.leadAgentId) changes.leadAgentId = shownLead();
    if (await save(changes)) {
      setTitle(undefined);
      setInstructions(undefined);
      setLead(undefined);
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
    const leadAgentId = memberIds.includes(p.channel.leadAgentId) ? p.channel.leadAgentId : memberIds[0];
    void save({ memberIds, leadAgentId });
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
        <ChannelAvatar channel={p.channel} agents={p.agents} />
        <h3>{p.channel.title}</h3>
      </div>
      <div class="context-tabs channel-details-tabs" role="group" aria-label={t("群聊资料栏目", "Channel details sections")}>
        <For each={tabs}>{([id, zh, en]) => <button type="button" aria-pressed={tab() === id}
          onClick={() => { setError(""); setTab(id); }}>{t(zh, en)}</button>}</For>
      </div>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <Switch>
        <Match when={tab() === "info"}>
          <form onSubmit={saveDetails}>
            <label class="field">{t("群聊名称", "Channel name")}
              <input value={shownTitle()} maxLength={160} required disabled={busy()} onInput={(event) => setTitle(event.currentTarget.value)} />
            </label>
            <label class="field">{t("群聊说明", "Channel instructions")}
              <textarea value={shownInstructions()} maxLength={4000} rows={3} disabled={busy()}
                onInput={(event) => setInstructions(event.currentTarget.value)} />
            </label>
            <div class="field">
              <span>{t("负责人", "Lead")}</span>
              <Select label={t("负责人", "Lead")} value={shownLead()} change={setLead} disabled={busy()}
                options={p.channel.memberIds.map((id) => ({ value: id, label: agents().get(id)?.name ?? id }))} />
            </div>
            <div class="form-footer channel-detail-actions">
              <button type="button" disabled={busy()} onClick={() => void save({ archived: !p.channel.archivedAt })}>
                {p.channel.archivedAt ? t("恢复群聊", "Restore channel") : t("归档群聊", "Archive channel")}
              </button>
              <button class="primary" disabled={busy() || !shownTitle().trim() || !dirty()}>{t("保存", "Save")}</button>
            </div>
          </form>
        </Match>
        <Match when={tab() === "library"}>
          <Show when={p.pins.length} fallback={<p class="context-empty">{t("暂无置顶消息", "No pinned messages yet")}</p>}>
            <PinnedMessages pins={p.pins} jump={p.jump} unpin={p.unpin} />
          </Show>
        </Match>
        <Match when={tab() === "members"}>
          <ul class="channel-members" aria-label={t("群成员", "Channel members")}>
            <For each={p.channel.memberIds}>{(id) => {
              const member = () => agents().get(id);
              const thread = () => threads().get(id);
              return <li class="channel-member">
                <Dynamic component={thread() ? "a" : "span"} class="channel-member-thread"
                  href={thread() ? `#chat/${encodeURIComponent(thread()!)}` : undefined}>
                  <Avatar agent={member() ?? { id }} size="tiny" /><span>{member()?.name ?? id}</span>
                </Dynamic>
                <Show when={p.channel.memberIds.length > 1}>
                  <button type="button" class="channel-remove-member" disabled={busy()} onClick={() => removeMember(id)}
                    aria-label={t(`移除 ${member()?.name ?? id}`, `Remove ${member()?.name ?? id}`)}>{t("移除", "Remove")}</button>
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
