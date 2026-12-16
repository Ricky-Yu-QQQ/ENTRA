import { continueOrderedList } from "./chat-editor";
import { For, Show, createEffect, createResource, createSignal, on, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ArtifactPreview, ArtifactTile, DraftAttachment, DraftImagePreview } from "./artifact-preview";
import { DotActivity } from "./dot-activity";
import { encodeAttachment } from "./workspace";
import type { ArtifactRef, Channel, ChannelMessage } from "@entra/contracts";
import { api } from "./api";
import { botColor } from "./avatar";
import { ChannelDetails, channelDetailsId } from "./channel-details";
import { ChannelAvatar } from "./channel-editor";
import { ArrowUp, ChevronRight, LoaderCircle, Plus } from "./icons";
import { Markdown } from "./markdown";
import { MessageActions, ReplyPreview, UnreadMarker } from "./message-actions";
import { jumpToMessage } from "./message-marks";
import { language, stamp, t } from "./preferences";
import { TraceDialog } from "./run-trace";
import { Avatar, fitChatEditor } from "./ui";
import type { Workspace } from "./workspace";

type ChannelRun = { conversationId: string; requestId: string; durationMs: number | null };
type ChannelSnapshot = {
  channel: Channel;
  messages: ChannelMessage[];
  members: { agentId: string; threadId: string }[];
  pending: number;
  nextBefore: number | null;
  runs?: Record<string, ChannelRun>;
};

const enc = encodeURIComponent;

export function ChannelsPage(p: {
  w: Workspace;
  active: boolean;
  recordId?: string;
  create(): void;
  changed(channel: Channel): void;
}) {
  const id = () => p.recordId ?? "";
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
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const fileKey = () => "channel:" + id();
  const files = () => p.w.filesForDraft(fileKey());
  const [preview, setPreview] = createSignal<ArtifactRef>();
  const [draftPreview, setDraftPreview] = createSignal<File>();
  let picker!: HTMLInputElement;
  function attach(items: File[]) {
    try { for (const file of items) p.w.addAttachment(file, fileKey()); }
    catch (error) { p.w.report(error); }
  }
  const [reply, setReply] = createSignal<ChannelMessage>();
  const [sendBusy, setSendBusy] = createSignal(false);
  const [older, setOlder] = createSignal<ChannelMessage[]>([]);
  const [olderRuns, setOlderRuns] = createSignal<Record<string, ChannelRun>>({});
  const [olderCursor, setOlderCursor] = createSignal<number | null>();
  const [olderError, setOlderError] = createSignal("");
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [trace, setTrace] = createSignal<string>();
  const unread = () => p.w.messageMarks.unread(id());
  let transcript: HTMLDivElement | undefined, detailsTrigger: HTMLButtonElement | undefined, following = true;
  function agent(agentId: string | null) {
    return p.w.agents().find((one) => one.id === agentId);
  }
  const author = (message: ChannelMessage) => agent(message.authorAgentId)?.name
    ?? (message.authorAgentId ? t("助手", "Assistant") : t("你", "You"));
  const runFor = (runId?: string | null) => runId ? detail()?.runs?.[runId] ?? olderRuns()[runId] : undefined;
  const [feed, updateFeed] = createStore<{ messages: ChannelMessage[] }>({ messages: [] });
  const messages = () => feed.messages;
  createEffect(() => {
    const messages = new Map([...older(), ...(detail()?.messages ?? [])].map((message) => [message.id, message]));
    updateFeed("messages", reconcile([...messages.values()].sort((left, right) => left.seq - right.seq)));
  });
  createEffect(on(id, () => {
    following = true;
    setPreview(undefined);
    setDraftPreview(undefined);
    setDetailsOpen(false);
    setReply(undefined);
    setOlderError("");
    setOlder([]);
    setOlderRuns({});
    setOlderCursor(undefined);
    setTrace(undefined);
  }));
  createEffect(on([() => detail()?.messages.at(-1)?.id, detailsOpen], () => {
    const frame = requestAnimationFrame(() => {
      if (p.active && transcript && following) transcript.scrollTop = transcript.scrollHeight;
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));
  const cursor = () => olderCursor() === undefined ? detail()?.nextBefore : olderCursor();
  async function loadOlder() {
    const channelId = id(), before = cursor();
    if (!before || loadingOlder()) return false;
    setOlderError("");
    setLoadingOlder(true);
    try {
      const page = await api<ChannelSnapshot>(`channels/${enc(channelId)}?before=${before}`);
      if (channelId !== id()) return false;
      setOlder((rows) => [...page.messages, ...rows]);
      setOlderRuns((rows) => ({ ...rows, ...page.runs }));
      setOlderCursor(page.nextBefore);
      return page.messages.length > 0;
    } catch (error) {
      if (channelId === id()) setOlderError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setLoadingOlder(false);
    }
  }
  async function jump(messageId: string) {
    const selected = id();
    while (selected === id() && !jumpToMessage(transcript, messageId) && cursor()) {
      if (!await loadOlder()) break;
    }
  }
  async function send() {
    const channelId = id(), content = drafts()[channelId]?.trim() ?? "";
    const selected = files(), key = fileKey(), replyToMessageId = reply()?.id;
    if ((!content && !selected.length) || sendBusy() || detail()?.channel.archivedAt) return;
    setSendBusy(true);
    try {
      await api(`channels/${enc(channelId)}/messages`, "POST", {
        content, requestId: crypto.randomUUID(), replyToMessageId,
        ...(selected.length ? { attachments: await Promise.all(selected.map(encodeAttachment)) } : {}),
      });
      for (const file of selected) p.w.removeAttachment(file, key);
      setDrafts((rows) => ({ ...rows, [channelId]: rows[channelId]?.trim() === content ? "" : rows[channelId] }));
      if (channelId === id()) {
        following = true;
        setReply(undefined);
      }
      await refetchDetail();
    } catch (error) {
      p.w.report(error);
    } finally {
      setSendBusy(false);
    }
  }
  function closeDetails() {
    setDetailsOpen(false);
    detailsTrigger?.focus({ preventScroll: true });
  }
  async function channelChanged(channel: Channel) {
    p.changed(channel);
    if (id() === channel.id) await refetchDetail();
  }
  const day = (message: ChannelMessage) => new Date(message.createdAt).toDateString();
  function sameGroup(before: ChannelMessage | undefined, after: ChannelMessage | undefined) {
    return !!before?.authorAgentId && !!after && before.authorAgentId === after.authorAgentId &&
      after.id !== unread() && day(before) === day(after);
  }

  return (
    <section class="channels-page" classList={{ "with-context": detailsOpen() }} hidden={!p.active}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || !detailsOpen() || document.querySelector("dialog[open]")) return;
        event.preventDefault();
        closeDetails();
      }}>
      <Show when={detail()} fallback={
        <div class="channel-empty">
          <p class="muted">{snapshot.loading ? t("正在读取群聊…", "Loading channel…") : t("选择或新建一个群聊。", "Choose or create a channel.")}</p>
          <button type="button" disabled={!p.w.agents().length} onClick={p.create}>{t("创建群聊", "Create channel")}</button>
        </div>
      }>
          {(room) => <>
            <div class="channel-room">
              <header class="chat-identity-bar">
                <button type="button" class="bot-details-toggle channel-details-toggle" ref={detailsTrigger}
                  aria-label={t(`查看群聊资料：${room().channel.title}`, `View channel details: ${room().channel.title}`)}
                  aria-expanded={detailsOpen()} aria-controls={detailsOpen() ? channelDetailsId : undefined}
                  onClick={() => detailsOpen() ? closeDetails() : setDetailsOpen(true)}>
                  <ChannelAvatar channel={room().channel} agents={p.w.agents()} />
                  <span title={room().channel.title}>{room().channel.title}</span>
                  <ChevronRight class="bot-details-hint" size={13} aria-hidden="true" />
                </button>
                <Show when={room().channel.memberIds.some(member => agent(member)?.providerId === "external-dot-mcp")}>
                  <DotActivity state={p.w.dotActivity()} channel={id()} />
                </Show>
              </header>
              <div ref={transcript} class="channel-feed" role="log" aria-label={t("群聊消息", "Channel messages")}
                onScroll={(event) => {
                  const view = event.currentTarget;
                  following = view.scrollHeight - view.scrollTop - view.clientHeight < 80;
                }}>
                <div class="channel-feed-content">
                <Show when={cursor()}>
                  <Show when={olderError()}><div role="alert" class="error">{olderError()}</div></Show>
                  <button type="button" class="compact" disabled={loadingOlder()} onClick={() => void loadOlder()}>{t("更早的消息", "Earlier messages")}</button>
                </Show>
                <For each={messages()}>
                  {(message, index) => {
                    const original = () => messages().find(({ id }) => id === message.replyToMessageId);
                    const run = () => runFor(message.runId);
                    const previous = () => messages()[index() - 1];
                    const continues = () => sameGroup(previous(), message);
                    const followedBySameBot = () => sameGroup(message, messages()[index() + 1]);
                    return <>
                    <Show when={!previous() || day(previous()!) !== day(message)}>
                      <div class="day">{new Date(message.createdAt).toLocaleDateString(language(), { month: "long", day: "numeric" })} · {stamp(message.createdAt)}</div>
                    </Show>
                    <Show when={unread() === message.id}><UnreadMarker clear={() => p.w.messageMarks.markUnread(id())} /></Show>
                    <article class="channel-message" style={{ "--bot-color": message.authorAgentId
                      ? botColor(agent(message.authorAgentId) ?? { id: message.authorAgentId }) : undefined }}
                      classList={{ "channel-user": !message.authorAgentId,
                      "channel-continuation": continues(), "channel-followed": followedBySameBot() }}
                      data-message-id={message.id} tabIndex={-1}>
                      <Show when={message.authorAgentId}>
                        <div class="channel-message-avatar">
                          <Show when={!followedBySameBot()}>
                            <Avatar agent={agent(message.authorAgentId) ?? { id: message.authorAgentId! }} size="tiny" />
                          </Show>
                        </div>
                      </Show>
                      <div class="channel-message-body">
                        <Show when={message.authorAgentId && !continues()}>
                          <div class="channel-author">
                            {author(message)}
                          </div>
                        </Show>
                        <Show when={message.replyToMessageId && !message.authorAgentId}>
                          <ReplyPreview author={original() ? author(original()!) : undefined} content={original()?.content ?? ""}
                            jump={() => void jump(message.replyToMessageId!)} />
                        </Show>
                        <div class="channel-message-line">
                          <div class="channel-bubble">
                            <Show when={message.content}><Markdown text={message.content} report={p.w.report} /></Show>
                            <Show when={message.artifacts?.length}>
                              <div class="message-artifacts"><For each={message.artifacts}>{item =>
                                <ArtifactTile item={item} open={() => setPreview(item)} />}</For></div>
                            </Show>
                          </div>
                          <MessageActions content={message.content} runId={message.runId}
                            requestId={message.authorAgentId ? run()?.requestId : message.id}
                            createdAt={message.createdAt}
                            unread={unread() === message.id}
                            toggleUnread={() => p.w.messageMarks.markUnread(id(), unread() === message.id ? undefined : message.id)}
                            trace={message.runId ? () => setTrace(message.runId!) : undefined}
                            openThread={run()?.conversationId ? () => {
                              location.hash = `chat/${enc(run()!.conversationId)}`;
                            } : undefined}
                            jumpToReply={message.authorAgentId && message.replyToMessageId ? () => void jump(message.replyToMessageId!) : undefined}
                            reply={!room().channel.archivedAt ? () => {
                              setReply(message);
                              transcript?.parentElement?.querySelector<HTMLTextAreaElement>(".channel-compose textarea")?.focus();
                            } : undefined}
                            report={p.w.report} />
                        </div>
                      </div>
                    </article>
                    </>;
                  }}
                </For>
                <Show when={room().pending > 0}>
                  <p class="channel-progress muted" role="status">
                    <LoaderCircle size={15} class="run-spinner" aria-hidden={true} />
                    {t(`${room().pending} 个回合待处理或运行中`, `${room().pending} turns queued or running`)}
                  </p>
                </Show>
                </div>
              </div>
              <div class="chat-dock">
              <Show when={!room().channel.archivedAt} fallback={<p class="channel-progress muted">{t("已归档。", "Archived.")}</p>}>
                <form class="channel-compose" onSubmit={(event) => { event.preventDefault(); void send(); }}>
                  <Show when={reply()}>
                    {(value) => <ReplyPreview author={author(value())} content={value().content}
                      jump={() => void jump(value().id)} cancel={() => setReply(undefined)} />}
                  </Show>
                  <input class="file-input" ref={picker} type="file" multiple onChange={event => {
                    attach(Array.from(event.currentTarget.files ?? []));
                    event.currentTarget.value = "";
                  }} />
                  <Show when={files().length}><div class="composer-files">
                    <For each={files()}>{file => <DraftAttachment file={file} open={() => setDraftPreview(file)}
                      remove={() => p.w.removeAttachment(file, fileKey())} />}</For>
                  </div></Show>
                  <div class="channel-composer-row">
                    <button type="button" class="channel-attach" aria-label={t("添加群聊附件", "Attach channel files")}
                      onClick={() => picker.click()}><Plus size={17} /></button>
                    <textarea rows={1} aria-label={t("群聊消息", "Channel message")} value={drafts()[id()] ?? ""}
                      ref={(element) => fitChatEditor(element, () => drafts()[id()] ?? "")}
                      placeholder={t("输入消息，可用 @ 点名", "Message or @mention a member")}
                      onPaste={event => {
                        if (event.clipboardData?.files.length) { event.preventDefault(); attach(Array.from(event.clipboardData.files)); }
                      }}
                      onInput={(event) => setDrafts({ ...drafts(), [id()]: event.currentTarget.value })}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
                        if (event.shiftKey) {
                          if (continueOrderedList(event.currentTarget, (value) => setDrafts({ ...drafts(), [id()]: value }))) event.preventDefault();
                        } else {
                          event.preventDefault();
                          void send();
                        }
                      }} />
                    <button type="submit" class="send" aria-label={t("发送群聊消息", "Send channel message")}
                      disabled={(!drafts()[id()]?.trim() && !files().length) || sendBusy()}><ArrowUp size={17} /></button>
                  </div>
                </form>
              </Show>
              </div>
            </div>
            <Show when={p.active && preview()}>{item => <ArtifactPreview item={item()} close={() => setPreview(undefined)} />}</Show>
            <Show when={p.active && draftPreview()}>{file => <DraftImagePreview file={file()} files={files()} close={() => setDraftPreview(undefined)} />}</Show>
            <Show when={p.active && detailsOpen()}>
              <ChannelDetails channel={room().channel} agents={p.w.agents()} memberThreads={room().members}
                changed={channelChanged} close={closeDetails} />
            </Show>
          </>}
        </Show>
      <Show when={trace()} keyed>
        {(runId) => <TraceDialog runId={runId} revision={p.w.revision()} close={() => setTrace(undefined)} />}
      </Show>
    </section>
  );
}
