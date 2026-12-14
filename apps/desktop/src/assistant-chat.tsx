import { For, Show, createEffect, createResource, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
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
  controls?: JSX.Element;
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
        {p.controls}
      </div>
      <footer class="assistant-chat-footer">
        <button ref={closeButton} type="button" onClick={p.close}>{t("关闭聊天", "Close chat")}</button>
      </footer>
      <Show when={attachment()} keyed>{({ item, items }) => <ArtifactPreview item={item} items={items} close={() => setAttachment(undefined)} />}</Show>
    </section>
  );
}
