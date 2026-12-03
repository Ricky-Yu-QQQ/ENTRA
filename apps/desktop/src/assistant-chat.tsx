import { For, Show, createEffect, createResource, createSignal, onCleanup, onMount } from "solid-js";
import { AssistantChatSchema, type Agent, type ArtifactRef } from "@entra/contracts";
import { api } from "./api";
import { ArtifactPreview } from "./artifact-preview";
import { FileText, Repeat2 } from "./icons";
import { Markdown } from "./markdown";
import { stamp, t } from "./preferences";
import { Avatar } from "./ui";

export function AssistantChatPane(p: {
  conversationId: string;
  messageId: string;
  agents: Agent[];
  close(): void;
  report(error: unknown): void;
}) {
  const [history, { refetch }] = createResource(async () => {
    try {
      const path = `conversations/${encodeURIComponent(p.conversationId)}/messages/${encodeURIComponent(p.messageId)}/assistant-chat`;
      return { data: AssistantChatSchema.parse(await api(path)) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  const [attachment, setAttachment] = createSignal<ArtifactRef>();
  let closeButton!: HTMLButtonElement, feed: HTMLDivElement | undefined;
  onMount(() => closeButton.focus({ preventScroll: true }));
  createEffect(() => {
    const focusId = history()?.data?.focusMessageId;
    if (!focusId) return;
    const frame = requestAnimationFrame(() => {
      feed?.querySelector(`[data-assistant-message="${CSS.escape(focusId)}"]`)?.scrollIntoView({ block: "center" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const avatar = (id: string) => <Avatar agent={p.agents.find((agent) => agent.id === id) ?? { id }} size="tiny" />;
  return (
    <section class="assistant-chat-pane" aria-label={t("Bot 私聊记录", "Bot chat history")} onKeyDown={(event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        p.close();
      }
    }}>
      <header class="assistant-chat-header">
        <Show when={history()?.data} fallback={<span>{t("Bot 私聊记录", "Bot chat history")}</span>}>
          {(chat) => <div class="assistant-chat-participants">
            <For each={chat().participants}>{(participant, index) => <>
              <Show when={index() === 1}><Repeat2 size={16} aria-hidden="true" /></Show>
              <span title={participant.name}>{avatar(participant.id)}<b>{participant.name}</b></span>
            </>}</For>
          </div>}
        </Show>
      </header>
      <div ref={feed} class="assistant-chat-feed">
        <Show when={history()} fallback={<p class="assistant-chat-status" role="status">{t("正在读取私聊记录…", "Loading bot chat…")}</p>}>
          {(result) => <Show when={result().data} fallback={
            <div class="assistant-chat-status" role="alert">
              <p>{t("无法读取私聊记录。", "Could not load bot chat.")} {result().error}</p>
              <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
            </div>
          }>{(chat) => <For each={chat().messages}>{(message, index) => {
            const author = () => chat().participants.find(({ id }) => id === message.authorAgentId);
            const day = () => new Date(message.createdAt).toDateString();
            return <>
              <Show when={index() === 0 || day() !== new Date(chat().messages[index() - 1].createdAt).toDateString()}>
                <div class="day">{new Date(message.createdAt).toLocaleDateString(undefined, { month: "long", day: "numeric" })}</div>
              </Show>
              <article class="assistant-chat-message" data-assistant-message={message.id}>
                {avatar(message.authorAgentId)}
                <div class="assistant-chat-message-body">
                  <header><strong>{author()?.name}</strong><time dateTime={message.createdAt}>{stamp(message.createdAt)}</time></header>
                  <div class="assistant-chat-bubble"><Markdown text={message.content} report={p.report} /></div>
                  <Show when={message.artifacts.length}>
                    <div class="message-artifacts"><For each={message.artifacts}>{(file) =>
                      <button type="button" class="artifact" onClick={() => setAttachment(file)}><FileText size={15} />{file.name}</button>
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
      <Show when={attachment()} keyed>{(file) => <ArtifactPreview item={file} close={() => setAttachment(undefined)} />}</Show>
    </section>
  );
}
