import { For, Show, createEffect, createResource, createSignal, on, onCleanup, onMount } from "solid-js";
import { AssistantChatSchema, type Agent, type ArtifactRef } from "@entra/contracts";
import { api } from "./api";
import { ArtifactPreview, ArtifactTile } from "./artifact-preview";
import { Repeat2 } from "./icons";
import { Markdown } from "./markdown";
import { language, stamp, t } from "./preferences";
import { botColor } from "./avatar";
import { Avatar } from "./ui";

export function AssistantChatPane(p: {
  conversationId: string;
  messageId: string;
  agents: Agent[];
  revision: number;
  close(): void;
  report(error: unknown): void;
}) {
  const [history, { refetch }] = createResource(() => p.revision, async () => {
    try {
      const path = `conversations/${encodeURIComponent(p.conversationId)}/messages/${encodeURIComponent(p.messageId)}/assistant-chat`;
      return { data: AssistantChatSchema.parse(await api(path)) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  createEffect(() => {
    if (history()?.data?.messages.some(m => m.deliveryStatus === "pending")) {
      const timer = setTimeout(() => void refetch(), 2000);
      onCleanup(() => clearTimeout(timer));
    }
  });
  const [retrying, setRetrying] = createSignal(false);
  async function retry(requestId: string) {
    if (retrying()) return;
    setRetrying(true);
    try {
      await api(`conversations/${encodeURIComponent(p.conversationId)}/replies/${encodeURIComponent(requestId)}/retry`, "POST");
    } catch (error) {
      p.report(error);
    } finally {
      await refetch();
      setRetrying(false);
    }
  }
  const [attachment, setAttachment] = createSignal<{ item: ArtifactRef; items: ArtifactRef[] }>();
  let closeButton!: HTMLButtonElement, feed: HTMLDivElement | undefined;
  onMount(() => closeButton.focus({ preventScroll: true }));
  createEffect(on(() => history.latest?.data?.focusMessageId, (focusId) => {
    if (!focusId) return;
    const frame = requestAnimationFrame(() => {
      feed?.querySelector(`[data-assistant-message="${CSS.escape(focusId)}"]`)?.scrollIntoView({ block: "center" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));
  const speaker = (id: string) => p.agents.find((agent) => agent.id === id) ?? { id };
  const avatar = (id: string) => <Avatar agent={speaker(id)} size="tiny" />;
  return (
    <section class="assistant-chat-pane" aria-label={t("Bot 私聊记录", "Bot chat history")} onKeyDown={(event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        p.close();
      }
    }}>
      <header class="assistant-chat-header">
        <Show when={history.latest?.data} fallback={<span>{t("Bot 私聊记录", "Bot chat history")}</span>}>
          {(chat) => <div class="assistant-chat-participants">
            <For each={chat().participants}>{(participant, index) => <>
              <Show when={index() === 1}><Repeat2 size={16} aria-hidden="true" /></Show>
              <span title={participant.name}>{avatar(participant.id)}<b>{participant.name}</b></span>
            </>}</For>
          </div>}
        </Show>
      </header>
      <div ref={feed} class="assistant-chat-feed">
        <Show when={history.latest} fallback={<p class="assistant-chat-status" role="status">{t("正在读取私聊记录…", "Loading bot chat…")}</p>}>
          {(result) => <Show when={result().data} fallback={
            <div class="assistant-chat-status" role="alert">
              <p>{t("无法读取私聊记录。", "Could not load bot chat.")} {result().error}</p>
              <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
            </div>
          }>{(chat) => <For each={chat().messages}>{(message, index) => {
            const author = () => chat().participants.find(({ id }) => id === message.authorAgentId);
            const day = () => new Date(message.createdAt).toDateString();
            return <>
              <Show when={index() > 0 && day() !== new Date(chat().messages[index() - 1].createdAt).toDateString()}>
                <div class="day">{new Date(message.createdAt).toLocaleDateString(language(), { month: "long", day: "numeric" })}</div>
              </Show>
              <article class="assistant-chat-message" data-assistant-message={message.id}
                style={{ "--bot-color": botColor(speaker(message.authorAgentId)) }}
                classList={{ "assistant-chat-message-focused": message.id === chat().focusMessageId }}>
                {avatar(message.authorAgentId)}
                <div class="assistant-chat-message-body">
                  <header><strong>{author()?.name}</strong><time dateTime={message.createdAt}>{stamp(message.createdAt)}</time></header>
                  <div class="assistant-chat-bubble"><Markdown text={message.content} report={p.report} /></div>
                  <Show when={message.deliveryStatus}>{status =>
                    <small role="status" classList={{error: ["original_chat", "rejected", "offline", "cancelled"].includes(status())}}>
                      {{
                        pending: t("发送中", "Sending"),
                        delivered: t("已送达", "Delivered"),
                        original_chat: t("发送失败。原请求由主聊天接收，当前工作区无权回复。请返回接收请求的主聊天，找到原消息并从那里回复。", "Send failed. Only the main chat that received the request can reply. Return there to respond."),
                        unknown: t("送达状态未知，请先核对回执", "Delivery unknown. Check the receipt first."),
                        rejected: t("发送失败，对端拒绝接收", "Send failed. Recipient rejected the reply."),
                        offline: t("发送失败，对端离线", "Send failed. Recipient offline."),
                        cancelled: t("发送失败，请求已取消", "Send failed. Request cancelled."),
                      }[status()]}
                      <Show when={status() === "offline"}>
                        <button type="button" disabled={retrying()} onClick={() => void retry(message.requestId)}>{t("重试", "Retry")}</button>
                      </Show>
                    </small>
                  }</Show>
                  <Show when={message.artifacts.length}>
                    <div class="message-artifacts"><For each={message.artifacts}>{(file) =>
                      <ArtifactTile item={file} open={() => setAttachment({ item: file, items: message.artifacts })} />
                    }</For></div>
                  </Show>
                </div>
              </article>
            </>;
          }}</For>}</Show>}
        </Show>
      </div>
      <footer class="assistant-chat-footer">
        <button ref={closeButton} type="button" onClick={p.close}>{t("关闭聊天", "Close chat")}</button>
      </footer>
      <Show when={attachment()} keyed>{({ item, items }) => <ArtifactPreview item={item} items={items} close={() => setAttachment(undefined)} />}</Show>
    </section>
  );
}
