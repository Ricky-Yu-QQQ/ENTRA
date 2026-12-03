import { For, Show, createMemo, createSignal } from "solid-js";
import type { Agent, Channel } from "@entra/contracts";
import { api } from "./api";
import { Check, Search, X } from "./icons";
import { t } from "./preferences";
import { Select } from "./select";
import { Avatar, IconButton } from "./ui";
import { find } from "./workbench";

export function ChannelAvatar(p: { channel: Pick<Channel, "memberIds">; agents: Agent[] }) {
  return <span class="channel-avatar" aria-hidden="true" data-members={Math.min(3, p.channel.memberIds.length)}>
    <For each={p.channel.memberIds.slice(0, 3)}>{(id) =>
      <Avatar agent={p.agents.find((agent) => agent.id === id) ?? { id }} size="tiny" />
    }</For>
  </span>;
}

export function ChannelEditor(p: {
  agents: Agent[];
  close(): void;
  saved(channel: Channel): void;
}) {
  const [members, setMembers] = createSignal<string[]>([]);
  const [lead, setLead] = createSignal("");
  const [title, setTitle] = createSignal<string>();
  const [query, setQuery] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const byId = createMemo(() => new Map(p.agents.map((agent) => [agent.id, agent])));
  const available = createMemo(() => p.agents.filter((agent) => find(query(), agent.name, agent.description)));
  const suggestedTitle = () => members().map((id) => byId().get(id)?.name ?? id).join(t("、", ", ")).slice(0, 160);
  const caption = () => t("创建群聊", "Create channel");

  function toggle(id: string) {
    const selected = members().includes(id);
    const next = selected ? members().filter((member) => member !== id) : [...members(), id];
    setMembers(next);
    if (!selected) setQuery("");
    if (!next.includes(lead())) setLead(next[0] ?? "");
  }
  function close() {
    if (!busy()) p.close();
  }
  async function create(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (busy() || !members().includes(lead())) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const { channel } = await api<{ channel: Channel }>("channels", "POST", {
        title: title()?.trim() || suggestedTitle(), instructions: String(data.get("instructions") || ""),
        leadAgentId: lead(), memberIds: members(),
      });
      p.saved(channel);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return <section class="channel-create-pane" aria-label={caption()}>
    <header><h2>{caption()}</h2><IconButton icon={X} label={t("关闭群聊创建", "Close channel creation")} onClick={close} /></header>
    <form class="channel-editor-form" onSubmit={create}>
      <div class="channel-recipient-field">
        <label for="new-channel-recipient">{t("收件人", "Recipients")}</label>
        <div class="channel-selected-agents">
          <For each={members()}>{(id) => <button type="button" onClick={() => toggle(id)}
            aria-label={t(`移除 ${byId().get(id)?.name ?? id}`, `Remove ${byId().get(id)?.name ?? id}`)}>
            <Avatar agent={byId().get(id)} size="tiny" /><span>{byId().get(id)?.name ?? id}</span><X size={12} />
          </button>}</For>
        </div>
        <div class="channel-recipient-search">
          <Search size={15} aria-hidden="true" />
          <input id="new-channel-recipient" type="search" value={query()}
            autofocus placeholder={t("搜索并添加 Bot", "Find bots to add")} onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                const match = available().find(({ id }) => !members().includes(id));
                if (match) toggle(match.id);
              }
            }} />
        </div>
      </div>
      <div class="channel-picker-list" role="group" aria-label={t("群成员", "Members")}>
        <For each={available()} fallback={<p class="muted">{t("没有匹配的 Bot", "No matching bots")}</p>}>
          {(agent) => <button type="button" aria-pressed={members().includes(agent.id)} class="channel-picker-option"
            onClick={() => toggle(agent.id)}>
            <Avatar agent={agent} size="tiny" /><span>{agent.name}</span>
            <Show when={members().includes(agent.id)}><Check size={16} aria-hidden="true" /></Show>
          </button>}
        </For>
      </div>
      <label class="field">{t("群聊名称", "Channel name")}
        <input name="title" value={title() ?? suggestedTitle()} maxLength={160} placeholder={t("由所选 Bot 的名字生成", "From the selected bots")}
          onInput={(event) => setTitle(event.currentTarget.value)} />
      </label>
      <details class="channel-editor-options">
        <summary>{t("群聊选项", "Channel options")}</summary>
        <label class="field">{t("群聊说明", "Channel instructions")}
          <textarea name="instructions" maxLength={4000} rows={2} />
        </label>
        <div class="field">
          <span>{t("负责人", "Lead")}</span>
          <Select label={t("负责人", "Lead")} value={lead()} change={setLead}
            options={members().map((id) => ({ value: id, label: byId().get(id)?.name ?? id }))} />
        </div>
      </details>
      <Show when={error()}><p role="alert" class="error">{error()}</p></Show>
      <div class="form-footer">
        <button type="button" onClick={close} disabled={busy()}>{t("取消", "Cancel")}</button>
        <button class="primary" disabled={busy() || !lead()}>{t("创建", "Create")}</button>
      </div>
    </form>
  </section>;
}
