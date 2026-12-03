import { For, Show, createEffect, createMemo, createResource, createSignal, on } from "solid-js";
import type { Channel, ChannelMessage } from "@entra/contracts";
import { api } from "./api";
import { ArrowUp, Pencil, Plus, X } from "./icons";
import { Markdown } from "./markdown";
import { stamp, t } from "./preferences";
import { Select } from "./select";
import { Avatar, IconButton, Modal } from "./ui";
import type { Workspace } from "./workspace";

type ChannelSnapshot = {
  channel: Channel;
  messages: ChannelMessage[];
  members: { agentId: string; threadId: string }[];
  pending: number;
  nextBefore: number | null;
};

const enc = encodeURIComponent;

export function ChannelsPage(p: { w: Workspace; recordId?: string }) {
  const [channels, { refetch }] = createResource(p.w.revision, async () => {
    try {
      return (await api<{ channels: Channel[] }>("channels")).channels;
    } catch (error) {
      p.w.report(error);
      return [];
    }
  });
  const [selection, select] = createSignal(p.recordId ?? "");
  const id = () => selection() || channels()?.find((row) => !row.archivedAt)?.id || channels()?.[0]?.id || "";
  const [snapshot, { refetch: refetchDetail }] = createResource(
    () => id() ? { id: id(), revision: p.w.revision() } : undefined,
    async ({ id }) => {
      try {
        return await api<ChannelSnapshot>(`channels/${enc(id)}`);
      } catch (error) {
        p.w.report(error);
      }
    },
  );
  const detail = () => snapshot.latest?.channel.id === id() ? snapshot.latest : undefined;
  const [editing, edit] = createSignal<Channel | "new">();
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const [reply, setReply] = createSignal<ChannelMessage>();
  const [target, setTarget] = createSignal("");
  const [sendBusy, setSendBusy] = createSignal(false);
  const [older, setOlder] = createSignal<ChannelMessage[]>([]);
  const [olderCursor, setOlderCursor] = createSignal<number | null>();
  let transcript: HTMLDivElement | undefined;
  function agent(agentId: string | null) {
    return p.w.agents().find((one) => one.id === agentId);
  }
  const messages = createMemo(() => [
    ...new Map([...older(), ...(detail()?.messages ?? [])].map((message) => [message.id, message])).values(),
  ].sort((left, right) => left.seq - right.seq));
  createEffect(on(id, () => {
    setReply(undefined);
    setTarget("");
    setOlder([]);
    setOlderCursor(undefined);
  }));
  createEffect(on(() => detail()?.messages.at(-1)?.id, () => {
    if (transcript && (!older().length || transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 160)) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }));
  const cursor = () => olderCursor() === undefined ? detail()?.nextBefore : olderCursor();
  async function loadOlder() {
    const channelId = id(), before = cursor();
    if (!before) return;
    try {
      const page = await api<ChannelSnapshot>(`channels/${enc(channelId)}?before=${before}`);
      if (channelId !== id()) return;
      setOlder((rows) => [...page.messages, ...rows]);
      setOlderCursor(page.nextBefore);
    } catch (error) {
      p.w.report(error);
    }
  }
  async function send() {
    const channelId = id(), content = drafts()[channelId]?.trim();
    if (!content || sendBusy() || detail()?.channel.archivedAt) return;
    const address = target();
    setSendBusy(true);
    try {
      await api(`channels/${enc(channelId)}/messages`, "POST", {
        content, requestId: crypto.randomUUID(), replyToMessageId: reply()?.id,
        ...(address === "everyone" ? { broadcast: true } : address ? { targetAgentIds: [address] } : {}),
      });
      setDrafts((rows) => ({ ...rows, [channelId]: rows[channelId]?.trim() === content ? "" : rows[channelId] }));
      if (channelId === id()) setReply(undefined);
      await refetchDetail();
    } catch (error) {
      p.w.report(error);
    } finally {
      setSendBusy(false);
    }
  }
  async function toggleArchive(channel: Channel) {
    try {
      await api(`channels/${enc(channel.id)}`, "PATCH", { archived: !channel.archivedAt });
      await Promise.all([refetch(), refetchDetail()]);
    } catch (error) {
      p.w.report(error);
    }
  }

  return (
    <section class="channels-page">
      <header class="page-heading">
        <h1>{t("群聊", "Channels")}</h1>
        <button type="button" class="primary compact" disabled={!p.w.agents().length} onClick={() => edit("new")}>
          <Plus size={15} />{t("新建群聊", "New channel")}
        </button>
      </header>
      <div class="channel-workspace">
        <nav class="channel-list" aria-label={t("群聊列表", "Channel list")}>
          <For each={channels()}>
            {(channel) => (
              <button type="button" class="nav-row" classList={{ chosen: id() === channel.id }}
                aria-current={id() === channel.id ? "true" : undefined} onClick={() => select(channel.id)}>
                <span>{channel.title}</span>
                <Show when={channel.archivedAt}><small class="muted">{t("已归档", "Archived")}</small></Show>
              </button>
            )}
          </For>
        </nav>
        <Show when={detail()} fallback={<p class="channel-empty muted">{t("选择或新建一个群聊。", "Choose or create a channel.")}</p>}>
          {(room) => (
            <div class="channel-room">
              <div class="channel-header">
                <div>
                  <h2>{room().channel.title}</h2>
                  <p class="muted">{room().channel.memberIds.map((id) => agent(id)?.name ?? id).join(" · ")}</p>
                </div>
                <IconButton icon={Pencil} label={t("管理群聊", "Manage channel")} onClick={() => edit(room().channel)} />
              </div>
              <div class="channel-controls">
                <details>
                  <summary>{t("成员执行线程", "Member threads")}</summary>
                  <For each={room().members}>{(member) =>
                    <a href={`#chat/${enc(member.threadId)}`}>{agent(member.agentId)?.name ?? member.agentId}</a>
                  }</For>
                </details>
                <button type="button" class="compact" onClick={() => void toggleArchive(room().channel)}>
                  {room().channel.archivedAt ? t("恢复群聊", "Restore channel") : t("归档群聊", "Archive channel")}
                </button>
              </div>
              <div ref={transcript} class="channel-feed" aria-label={t("群聊消息", "Channel messages")}>
                <Show when={cursor()}>
                  <button type="button" class="compact" onClick={() => void loadOlder()}>{t("更早的消息", "Earlier messages")}</button>
                </Show>
                <For each={messages()}>
                  {(message) => (
                    <article class="channel-message">
                      <Show when={agent(message.authorAgentId)}><Avatar agent={agent(message.authorAgentId)} size="tiny" /></Show>
                      <div class="channel-message-body">
                        <div class="channel-author">
                          <b>{agent(message.authorAgentId)?.name ?? (message.authorAgentId ? t("助手", "Assistant") : t("你", "You"))}</b>
                          <time class="muted" dateTime={message.createdAt}>{stamp(message.createdAt)}</time>
                        </div>
                        <Show when={message.replyToMessageId ? messages().find(({ id }) => id === message.replyToMessageId) : undefined}>
                          {(original) => <blockquote>{original().content.slice(0, 96)}</blockquote>}
                        </Show>
                        <Markdown text={message.content} report={p.w.report} />
                      </div>
                      <Show when={!room().channel.archivedAt}>
                        <button type="button" class="compact" onClick={() => { setReply(message); setTarget(""); }}>
                          {t("回复", "Reply")}
                        </button>
                      </Show>
                    </article>
                  )}
                </For>
              </div>
              <Show when={room().pending > 0}>
                <p class="channel-progress muted" role="status">
                  {t(`${room().pending} 个回合待处理或运行中`, `${room().pending} turns queued or running`)}
                </p>
              </Show>
              <Show when={!room().channel.archivedAt} fallback={<p class="channel-progress muted">{t("已归档。", "Archived.")}</p>}>
                <form class="channel-compose" onSubmit={(event) => { event.preventDefault(); void send(); }}>
                  <Show when={reply()}>
                    {(value) => <div class="channel-reply">
                      <span>{value().content.slice(0, 80)}</span>
                      <IconButton icon={X} label={t("取消引用", "Clear reply")} onClick={() => setReply(undefined)} />
                    </div>}
                  </Show>
                  <div class="channel-actions">
                    <Select label={t("群聊收件人", "Recipients")} value={target()} change={setTarget}
                      options={[
                        { value: "", label: t("按点名或回复派发", "Route by mention or reply") },
                        { value: "everyone", label: t("所有成员", "Everyone") },
                        ...room().channel.memberIds.map((id) => ({ value: id, label: agent(id)?.name ?? id })),
                      ]} />
                  </div>
                  <div class="channel-composer-row">
                    <textarea rows={2} aria-label={t("群聊消息", "Channel message")} value={drafts()[id()] ?? ""}
                      placeholder={t("输入消息，可用 @ 点名", "Message or @mention a member")}
                      onInput={(event) => setDrafts({ ...drafts(), [id()]: event.currentTarget.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
                          event.preventDefault();
                          void send();
                        }
                      }} />
                    <button type="submit" class="primary compact" aria-label={t("发送群聊消息", "Send channel message")}
                      disabled={!drafts()[id()]?.trim() || sendBusy()}><ArrowUp size={17} /></button>
                  </div>
                </form>
              </Show>
            </div>
          )}
        </Show>
      </div>
      <Show when={editing()} keyed>
        {(value) => <ChannelEditor active={value === "new" ? undefined : value} w={p.w} close={() => edit(undefined)}
          saved={async (channel) => { select(channel.id); edit(undefined); await Promise.all([refetch(), refetchDetail()]); }} />}
      </Show>
    </section>
  );
}

function ChannelEditor(p: { w: Workspace; active?: Channel; close(): void; saved(channel: Channel): Promise<void> }) {
  const [members, setMembers] = createSignal(p.active?.memberIds ?? []);
  const [lead, setLead] = createSignal(p.active?.leadAgentId ?? "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  return (
    <Modal title={p.active ? t("管理群聊", "Manage channel") : t("新建群聊", "New channel")} close={() => { if (!busy()) p.close(); }}>
      <form onSubmit={async (event) => {
        event.preventDefault();
        if (busy() || !lead() || !members().includes(lead())) return;
        const data = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        try {
          const { channel } = await api<{ channel: Channel }>(p.active ? `channels/${enc(p.active.id)}` : "channels",
            p.active ? "PATCH" : "POST", {
              title: data.get("title"), instructions: data.get("instructions"), leadAgentId: lead(), memberIds: members(),
            });
          await p.saved(channel);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          setBusy(false);
        }
      }}>
        <label class="field">{t("名称", "Name")}<input name="title" value={p.active?.title ?? ""} maxLength={160} required /></label>
        <label class="field">{t("群聊说明", "Channel instructions")}
          <textarea name="instructions" value={p.active?.instructions ?? ""} maxLength={4000} rows={2} />
        </label>
        <fieldset class="channel-member-options">
          <legend>{t("群成员", "Members")}</legend>
          <For each={p.w.agents()}>{(agent) => (
            <label><input type="checkbox" checked={members().includes(agent.id)} onChange={(event) => {
              const next = event.currentTarget.checked ? [...members(), agent.id] : members().filter((id) => id !== agent.id);
              setMembers(next);
              if (!next.includes(lead())) setLead(next[0] ?? "");
            }} />{agent.name}</label>
          )}</For>
        </fieldset>
        <div class="field">
          <span>{t("负责人", "Lead")}</span>
          <Select label={t("负责人", "Lead")} value={lead()} change={setLead}
            options={p.w.agents().filter(({ id }) => members().includes(id)).map(({ id, name }) => ({ value: id, label: name }))} />
        </div>
        <Show when={error()}><p role="alert" class="error">{error()}</p></Show>
        <div class="form-footer">
          <button type="button" onClick={p.close} disabled={busy()}>{t("取消", "Cancel")}</button>
          <button class="primary" disabled={busy() || !lead()}>{p.active ? t("保存", "Save") : t("创建", "Create")}</button>
        </div>
      </form>
    </Modal>
  );
}
