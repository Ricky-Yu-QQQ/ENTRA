import { For, Index, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup, type JSX } from "solid-js";
import {
  ArrowUp,
  BookOpen,
  Bot,
  CalendarClock,
  ChevronRight,
  FileText,
  LoaderCircle,
  Plus,
  Square,
  Waypoints,
} from "./icons";
import { Markdown } from "./markdown";
import { ArtifactPreview } from "./artifact-preview";
import { AssistantChatPane } from "./assistant-chat";
import { avatarColors, resolveAvatarColor } from "./avatar";
import { forgetMemoryApprovalTool, parseWorkspaceItemId, type Approval, type ArtifactRef, type MemoryItem, type Task, type Message, type WorkspaceDelegation } from "@entra/contracts";
import { api } from "./api";
import { t, stamp } from "./preferences";
import { MessageActions, PinnedMessages, ReplyPreview, UnreadMarker } from "./message-actions";
import { jumpToMessage, messageExcerpt, messageRowId } from "./message-marks";
import { elapsedBetween, RunProcess, TraceDialog } from "./run-trace";
import { Avatar, IconButton, fitChatEditor } from "./ui";
import { ConversationCard } from "./structured-message";
import type { Workspace } from "./workspace";
import { hostConnectionLabel } from "./workspace-hosts";
import { DelegateTaskDialog, DelegationCard, delegationTargets } from "./workspace-tasks";

function messageText(message: Message): string {
  const peer = message.assistantInteraction;
  if (!peer) return message.content;
  const prefix = `${peer.kind === "sent" ? "→" : "←"} ${peer.peerName}\n`;
  return message.content.startsWith(prefix) ? message.content.slice(prefix.length) : message.content;
}

function ChatApproval(p: { approval: Approval; report(error: unknown): void }) {
  const forgetMemory = () => p.approval.toolName === forgetMemoryApprovalTool;
  const resource = () => `approvals/${encodeURIComponent(p.approval.id)}`;
  const [preview] = createResource(() => forgetMemory() && resource(), (path) =>
    api<{ title: string; content: string }>(`${path}/memory`).catch(() => null));
  const [busy, setBusy] = createSignal(false);

  async function decide(approved: boolean) {
    setBusy(true);
    try {
      await api(`${resource()}/resolve`, "POST", { approved });
    } catch (error) {
      p.report(error);
    } finally {
      setBusy(false);
    }
  }

  return <section class="structured-message chat-approval">
    <header class="structured-choice-header">
      <strong>{forgetMemory() ? t("遗忘记忆", "Forget memory") : t("需要批准", "Approval required")}</strong>
      <Show when={!forgetMemory()}><span class="muted">{p.approval.toolName}</span></Show>
    </header>
    <Show when={forgetMemory()} fallback={<>
      <p>{p.approval.summary}</p>
      <code>{p.approval.commandOrArgs}</code>
    </>}>
      <Show when={preview()} keyed fallback={<p class="muted" role="status">
        {preview.loading ? t("正在加载记忆…", "Loading memory…") : t("无法读取待遗忘的记忆。", "The memory is unavailable.")}
      </p>}>
        {(memory) => <>
          <strong>{memory.title}</strong>
          <p class="memory-approval-content">{memory.content}</p>
        </>}
      </Show>
    </Show>
    <div class="structured-actions">
      <button type="button" disabled={busy()} onClick={() => void decide(false)}>{t("拒绝", "Reject")}</button>
      <button type="button" class="primary" disabled={busy() || (forgetMemory() && !preview())}
        onClick={() => void decide(true)}>{t("批准", "Approve")}</button>
    </div>
  </section>;
}

export function Chat(p: {
  w: Workspace;
  active: boolean;
  identity: JSX.Element;
  go(section: "memory" | "tasks", recordId?: string): void;
  chatStarted(id: string): void;
  openChat(id: string): void;
  branch(messageId: string): void;
}) {
  const w = p.w;
  const offlineHost = () => {
    const agent = w.agent();
    const host = agent && w.hostFor(agent.id);
    return host && !host.online ? host : undefined;
  };
  const [delegating, setDelegating] = createSignal(false);
  const [delegations, { refetch: refreshDelegations }] = createResource(
    () => w.id() && w.messages().some((message) => message.assistantInteraction?.workspaceDelegationId
      && message.assistantInteraction.kind === "sent") && ([w.id(), w.revision()] as const),
    async ([conversationId]) => {
      try {
        const result = await api<{ delegations: WorkspaceDelegation[] }>(`workspace/delegations?conversationId=${encodeURIComponent(conversationId)}`);
        return { conversationId, records: result.delegations };
      } catch { return { conversationId, records: [] }; }
    },
  );
  const delegationFor = (id: string | undefined) => delegations.latest?.conversationId === w.id()
    ? delegations.latest.records.find((entry) => entry.id === id) : undefined;
  const [related] = createResource(
    () => w.id() && w.agent() && ([w.id(), w.agent()!.id, w.revision()] as const),
    async ([chatId, agentId]) => {
      try {
        const query = `?agentId=${encodeURIComponent(agentId)}`;
        const [memories, tasks] = await Promise.all([
          api<{ memories: MemoryItem[] }>("memories" + query),
          api<{ tasks: Task[] }>("tasks" + query),
        ]);
        return {
          chatId,
          memories: memories.memories,
          tasks: tasks.tasks.filter((task) => task.conversationId === chatId),
        };
      } catch (error) {
        w.report(error);
        return { chatId, memories: [], tasks: [] };
      }
    },
  );
  const annotations = createMemo(() => {
    const data = related(),
      messages = w.messages();
    const memories = new Map<string, Set<string>>(),
      tasks = new Map<string, Task[]>();
    if (data?.chatId === w.id()) {
      for (const m of data.memories)
        for (const source of m.sources) {
          if (!source.messageId) continue;
          const ids = memories.get(source.messageId) || new Set<string>();
          ids.add(m.id);
          memories.set(source.messageId, ids);
        }
      // Prompt runs create their own task. Show separately scheduled work on its nearest message.
      for (const task of data.tasks) {
        if (
          messages.some(
            (m) => m.role === "user" && m.content === task.description && m.createdAt === task.createdAt,
          )
        )
          continue;
        const after = messages.findLast((m) => m.createdAt <= task.createdAt);
        if (after) tasks.set(after.id, [...(tasks.get(after.id) || []), task]);
      }
    }
    return { memories, tasks };
  });
  let scroll!: HTMLDivElement, feed!: HTMLDivElement, editor!: HTMLTextAreaElement, picker!: HTMLInputElement;
  let follow = true,
    lastId = "",
    lastOffset = 0,
    unreadOnOpen: string | undefined,
    composing = false;
  const [artifact, setArtifact] = createSignal<ArtifactRef>();
  const [trace, setTrace] = createSignal<string>();
  const [assistantChat, setAssistantChat] = createSignal<{ conversationId: string; messageId: string; trigger: HTMLButtonElement }>();
  const [canStop, setCanStop] = createSignal(false);
  const sending = () => w.sending() && !w.running();
  const composerAction = () => w.running() ? t("停止生成", "Stop generating")
    : sending() ? t("正在发送", "Sending") : t("发送", "Send");
  createEffect(on(() => w.run()?.id ?? w.chat()?.activeRunId, (runId) => {
    setCanStop(false);
    if (!runId) return;
    // Give the new stop control time to appear before accepting a repeated click in the same spot.
    const timer = setTimeout(() => setCanStop(true), 500);
    onCleanup(() => clearTimeout(timer));
  }));
  const pins = () => w.messageMarks.pins(w.id());
  const unread = () => w.messageMarks.unread(w.id());
  const writable = () => !w.threadFor(w.id())?.archivedAt && w.threadFor(w.id())?.kind !== "channel";
  const approvals = createMemo(() => Object.values(w.approvals()).filter((a) => a.conversationId === w.id()));
  const messagesById = createMemo(() => new Map(w.messages().map((message) => [message.id, message])));
  const messageRowIds = createMemo(() => new Set(w.messages().flatMap(({ id }) => [
    id, ...(w.replyParts(id)?.map((_, index) => messageRowId(id, index)) ?? []),
  ])));
  const runStarts = createMemo(() => new Map(w.messages().flatMap((message) => message.runId && message.role !== "assistant"
    ? [[message.runId, message.createdAt] as const] : [])));
  const duration = (message: Message) => message.role === "assistant" && message.runId
    ? elapsedBetween(runStarts().get(message.runId), message.createdAt) ?? message.traceMetrics?.durationMs : undefined;
  function author(message: Message) {
    if (message.assistantInteraction) return message.assistantInteraction.kind === "sent"
      ? w.agent()?.name || t("助手", "Assistant") : message.assistantInteraction.peerName;
    if (message.role === "user") return t("你", "You");
    return message.role === "assistant" ? w.agent()?.name || t("助手", "Assistant") : t("系统", "System");
  }
  function jump(messageId: string, partIndex?: number) {
    if (jumpToMessage(scroll, messageId, partIndex)) follow = false;
  }
  function taskLink(task: Task) {
    return (
      <button type="button" class="timeline-link" onClick={() => p.go("tasks", task.id)}>
        <CalendarClock size={14} aria-hidden="true" />
        <span>{t("关联任务", "Linked task")}</span>
        <span class="timeline-name" title={task.title}>{task.title}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button>
    );
  }
  createEffect(on(() => [w.id(), p.active], () => {
    setArtifact(undefined);
    setTrace(undefined);
    setAssistantChat(undefined);
  }, { defer: true }));
  async function attach(file?: File) {
    if (!file) return;
    try {
      if (file.size > 256 * 1024)
        throw Error(t("请选择 256 KB 以内的文本文件", "Choose a text file up to 256 KB"));
      const text = await file.text();
      if (text.includes("\0")) throw Error(t("只支持文本文件", "Choose a text file"));
      w.writeDraft([w.draft(), `${file.name}\n\n${text}`].filter(Boolean).join("\n\n"));
      editor.focus();
    } catch (e) {
      w.report(e);
    } finally {
      picker.value = "";
    }
  }
  createEffect(
    on(
      () => [p.active, w.id(), w.messages(), w.run()?.parts] as const,
      ([active], previous) => {
        if (lastId !== w.id()) {
          lastId = w.id();
          follow = true;
          lastOffset = 0;
          unreadOnOpen = unread();
        }
        if (!active || (!follow && previous?.[0])) return;
        const frame = requestAnimationFrame(() => {
          if (!p.active) return;
          if (unreadOnOpen && jumpToMessage(scroll, unreadOnOpen)) {
            unreadOnOpen = undefined;
            follow = false;
          } else scroll.scrollTop = follow ? scroll.scrollHeight : lastOffset;
        });
        onCleanup(() => cancelAnimationFrame(frame));
      },
    ),
  );
  createEffect(() => {
    const observer = new ResizeObserver(() => {
      if (p.active && follow) scroll.scrollTop = scroll.scrollHeight;
    });
    observer.observe(feed);
    onCleanup(() => observer.disconnect());
  });
  return (
    <div class="chat-panel">
    <main class="chat-main" aria-hidden={assistantChat() ? "true" : undefined}
      style={{ "--chat-agent-color": avatarColors[resolveAvatarColor(w.agent()?.avatarId, w.agent()?.id)] }}>
      <div class="chat-identity-bar">{p.identity}</div>
      <PinnedMessages pins={pins().filter(({ id }) => messageRowIds().has(id))}
        jump={(pin) => jump(pin.id)} unpin={(pin) => w.messageMarks.togglePin(w.id(), pin)} />
      <div
        ref={scroll}
        class="transcript"
        onScroll={() => {
          if (!p.active) return;
          lastOffset = scroll.scrollTop;
          follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 70;
        }}
      >
        <div ref={feed} class="feed">
          <Show
            when={w.messages().length || w.running()}
            fallback={
              <div class="chat-empty">
                <Avatar agent={w.agent()} gaze={p.active ? "nearby" : undefined} />
                <h2>{w.agent()?.name || "ENTRA"}</h2>
                <p>{w.agent()?.description || t("从一条消息开始对话", "Start with a message")}</p>
              </div>
            }
          >
            <For each={w.messages()}>
              {(m, i) => {
                const peer = () => m.assistantInteraction;
                const body = () => messageText(m);
                const parts = () => w.replyParts(m.id);
                const lastPart = (index?: number) => index === undefined || index === (parts()?.length ?? 0) - 1;
                const runId = () => m.runId ?? peer()?.traceRunId;
                const linkedThread = () => peer()?.peerConversationId !== w.id() ? peer()?.peerConversationId : undefined;
                const ownThread = () => peer()?.peerAgentId === w.agent()?.id && linkedThread()
                  ? w.chats().find(({ id }) => id === linkedThread()) : undefined;
                const openLinkedThread = () => {
                  const id = linkedThread();
                  if (id) p.openChat(id);
                };
                const original = () => m.replyToMessageId ? messagesById().get(m.replyToMessageId) : undefined;
                const hasTrace = () => m.traceSteps?.length > 0 || !!m.traceMetrics;
                const elapsed = () => duration(m);
                const isUnread = (partIndex?: number) => unread() === messageRowId(m.id, partIndex)
                  || (partIndex === 0 && unread() === m.id);
                const actions = (text = body, partIndex?: number) => {
                  const rowId = messageRowId(m.id, partIndex);
                  const pinId = () => partIndex === 0 && pins().some(({ id }) => id === m.id) ? m.id : rowId;
                  return (
                    <Show when={p.active}>
                      <MessageActions content={text()} requestId={peer()?.requestId} runId={runId()}
                        createdAt={m.createdAt} report={w.report}
                        pinned={pins().some(({ id }) => id === pinId())} unread={isUnread(partIndex)}
                        togglePin={() => w.messageMarks.togglePin(w.id(), { id: pinId(), preview: messageExcerpt(text()) })}
                        toggleUnread={() => w.messageMarks.markUnread(w.id(), isUnread(partIndex) ? undefined : rowId)}
                        trace={runId() ? () => setTrace(runId()) : undefined}
                        openThread={linkedThread() ? openLinkedThread : undefined}
                        reply={writable() && (partIndex === undefined || w.canReplyToParts())
                          ? () => { w.writeReply(m.id, partIndex); editor.focus(); } : undefined}
                        branch={writable() && lastPart(partIndex) ? () => p.branch(m.id) : undefined} />
                    </Show>
                  );
                };
                const row = (text = body, partIndex?: number) => (
                  <>
                    <Show when={isUnread(partIndex)}>
                      <UnreadMarker clear={() => w.messageMarks.markUnread(w.id())} />
                    </Show>
                    <article class={`turn message-turn ${m.role}`} tabIndex={-1} data-message-id={messageRowId(m.id, partIndex)}
                      data-reply-message-id={partIndex === undefined ? undefined : m.id} data-reply-part-index={partIndex}>
                      <div class="message-line">
                        <div class="message-content">
                          <Show when={m.replyToMessageId}>
                            <ReplyPreview author={original() ? author(original()!) : undefined}
                              content={m.replyToPart?.content ?? (original() ? messageText(original()!) : "")}
                              jump={original() ? () => jump(m.replyToMessageId!, m.replyToPart?.index) : undefined} />
                          </Show>
                          <Show when={text()}>
                            <div class="bubble">
                              {m.role === "assistant" || peer() ? <Markdown text={text()} report={w.report} /> : text()}
                            </div>
                          </Show>
                          <Show when={lastPart(partIndex)}>
                            <Show when={m.artifacts?.length}>
                              <div class="message-artifacts">
                                <For each={m.artifacts}>{(a) => (
                                  <button class="artifact" onClick={() => setArtifact(a)}>
                                    <FileText size={15} />{a.name}
                                  </button>
                                )}</For>
                              </div>
                            </Show>
                            <For each={m.a2uiSurfaces}>
                              {(s) => (
                                <ConversationCard
                                  value={s}
                                  conversationId={m.conversationId}
                                  messageId={m.id}
                                  runId={m.runId}
                                  updated={() => void w.history().catch(w.report)}
                                />
                              )}
                            </For>
                          </Show>
                        </div>
                        {actions(text, partIndex)}
                      </div>
                    </article>
                  </>
                );
                return <>
                  <Show
                    when={
                      i() > 0 &&
                      new Date(m.createdAt).toDateString() !==
                        new Date(w.messages()[i() - 1].createdAt).toDateString()
                    }
                  >
                    <div class="day">
                      {new Date(m.createdAt).toLocaleDateString(undefined, { month: "long", day: "numeric" })} ·{" "}
                      {stamp(m.createdAt)}
                    </div>
                  </Show>
                  <Show when={peer()} fallback={
                    <>
                      <Show when={parts()} fallback={row()}>
                        {(items) => <Index each={items()}>{(text, index) => row(text, index)}</Index>}
                      </Show>
                      <Show when={hasTrace()}>
                        <RunProcess steps={m.traceSteps ?? []} metrics={m.traceMetrics} durationMs={elapsed()} />
                      </Show>
                    </>
                  }>{(interaction) => (
                    <Show when={ownThread()} fallback={<Show when={!interaction().workspaceDelegationId && !parseWorkspaceItemId(interaction().peerAgentId) &&
                        !parseWorkspaceItemId(interaction().peerConversationId)} fallback={
                      <Show when={interaction().kind === "sent" && delegationFor(interaction().workspaceDelegationId)} fallback={row()}>
                        {(entry) => <DelegationCard entry={entry()} w={w} updated={() => void refreshDelegations()} />}
                      </Show>
                    }>
                    <>
                      <Show when={isUnread()}>
                        <UnreadMarker clear={() => w.messageMarks.markUnread(w.id())} />
                      </Show>
                      <article class="message-activity" tabIndex={-1} data-message-id={m.id} data-peer-kind={interaction().kind}>
                        <div class="activity-line">
                          <button type="button" class="timeline-summary peer-link"
                            title={t("查看 Bot 私聊", "View bot chat")}
                            onClick={(event) => setAssistantChat({ conversationId: m.conversationId, messageId: m.id, trigger: event.currentTarget })}>
                            <span>{interaction().kind === "sent" ? t("已发消息给", "Message sent to") : t("消息来自", "Message from")}</span>
                            <Show when={w.agents().find(({ id }) => id === interaction().peerAgentId)} fallback={<Bot size={14} aria-hidden="true" />}>
                              {(agent) => <Avatar agent={agent()} size="tiny" />}
                            </Show>
                            <span class="timeline-name" title={interaction().peerName}>{interaction().peerName}</span>
                            <ChevronRight size={14} aria-hidden="true" />
                          </button>
                          {actions()}
                        </div>
                      </article>
                    </>
                    </Show>}>{(target) => <>
                      <Show when={interaction().kind !== "sent"}>{row()}</Show>
                      <button type="button" class="timeline-link" onClick={openLinkedThread}>
                        <Waypoints size={14} aria-hidden="true" />
                        <span>{w.threadFor(target().id)?.kind === "main" ? t("打开主聊天", "Open main chat") : t("打开工作区", "Open workspace")}</span>
                        <span class="timeline-name" title={target().title}>{target().title}</span>
                        <Show when={w.isRunning(target())}><i class="status-dot online" aria-label={t("运行中", "Running")} /></Show>
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    </>}</Show>
                  )}</Show>
                  <Show when={annotations().memories.get(m.id)}>
                    {(ids) => (
                      <button type="button" class="timeline-link" onClick={() => p.go("memory", ids().size === 1 ? ids().values().next().value : undefined)}>
                        <BookOpen size={14} aria-hidden="true" />
                        <span>{t(`记忆已保存 ${ids().size} 条`, `${ids().size} ${ids().size === 1 ? "memory" : "memories"} saved`)}</span>
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    )}
                  </Show>
                  <Show when={annotations().tasks.get(m.id)}>
                    {(tasks) => (
                      <Show when={tasks().length > 1} fallback={taskLink(tasks()[0])}>
                        <details class="timeline-tasks">
                          <summary class="timeline-summary">
                            <CalendarClock size={14} aria-hidden="true" />
                            <span>{t(`${tasks().length} 个关联任务`, `${tasks().length} linked tasks`)}</span>
                            <ChevronRight class="trace-chevron" size={14} aria-hidden="true" />
                          </summary>
                          <For each={tasks()}>{taskLink}</For>
                        </details>
                      </Show>
                    )}
                  </Show>
                </>;
              }}
            </For>
            <Show when={w.run()}>
              {(r) => (
                <>
                  <For each={[...r().parts.keys()]}>
                    {(itemId) => (
                      <div class="turn message-turn assistant">
                        <div class="bubble streaming"><Markdown text={r().parts.get(itemId) ?? ""} report={w.report} /></div>
                      </div>
                    )}
                  </For>
                  <For each={r().surfaces}>
                    {(s) => (
                      <div class="turn message-turn assistant">
                        <ConversationCard
                          value={s}
                          runId={r().id}
                          conversationId={w.id()}
                          updated={() => void w.history().catch(w.report)}
                        />
                      </div>
                    )}
                  </For>
                </>
              )}
            </Show>
            <For each={approvals()}>
              {(a) => (
                <div class="turn message-turn assistant">
                  <ChatApproval approval={a} report={w.report} />
                </div>
              )}
            </For>
            <Show when={w.run()}>
              {(r) => <RunProcess steps={r().steps} metrics={r().metrics} startedAt={r().startedAt} active waitingApproval={approvals().length > 0} />}
            </Show>
          </Show>
        </div>
      </div>
      <Show when={offlineHost() || w.sendConnectionFailed()}>
        <p class="thread-readonly host-unreachable" role="status">
          <Show when={offlineHost()}>{(host) => <>{host().name} · {hostConnectionLabel(host())}</>}</Show>
          <Show when={w.sendConnectionFailed()}>
            {offlineHost() ? " · " : ""}{t("未收到发送确认，草稿已保留。", "Could not confirm delivery. Your draft was kept.")}
          </Show>
        </p>
      </Show>
      <Show when={writable()} fallback={
        <p class="thread-readonly muted">
          {w.threadFor(w.id())?.archivedAt ? t("恢复工作区后可以继续发消息。", "Reopen the workspace to continue.")
            : t("在群聊页面发送消息。", "Send messages from the channel.")}
        </p>
      }>
      <Show when={w.replyTo()}>{(target) => (
        <div class="composer-reply">
          <ReplyPreview author={author(target().message)}
            content={target().partIndex === undefined ? messageText(target().message) : target().partContent ?? ""}
            jump={() => jump(target().message.id, target().partIndex)}
            cancel={() => { w.writeReply(); editor.focus(); }} />
        </div>
      )}</Show>
      <form
        class="composer"
        onSubmit={(e) => {
          e.preventDefault();
          follow = true;
          void w.send(p.chatStarted);
        }}
      >
        <input
          class="file-input"
          ref={picker}
          type="file"
          accept="text/*,.md,.csv,.json,.yaml,.yml,.log"
          onChange={(e) => void attach(e.currentTarget.files?.[0])}
        />
        <IconButton
          class="plus"
          icon={Plus}
          label={t("附加文本文件", "Attach a text file")}
          onClick={() => picker.click()}
        />
        <Show when={p.active && delegationTargets(w).length}>
          <IconButton class="plus" icon={Waypoints} label={t("委派任务", "Delegate task")} onClick={() => setDelegating(true)} />
        </Show>
        <textarea
          ref={(element) => {
            editor = element;
            fitChatEditor(element, w.draft);
          }}
          rows={1}
          aria-label={t("消息", "Message")}
          placeholder={`${t("发消息给", "Message")} ${w.agent()?.name || "ENTRA"}`}
          value={w.draft()}
          onInput={(e) => w.writeDraft(e.currentTarget.value)}
          onCompositionStart={() => {
            composing = true;
          }}
          onCompositionEnd={() => {
            composing = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !composing && e.keyCode !== 229) {
              e.preventDefault();
              follow = true;
              void w.send(p.chatStarted);
            }
          }}
        />
        <button
          type={w.running() ? "button" : "submit"}
          classList={{ send: !w.running(), stop: w.running() }}
          aria-label={composerAction()}
          title={composerAction()}
          aria-busy={sending() || undefined}
          disabled={w.running() ? !canStop() : !w.draft().trim() || w.sending() || !w.agent()}
          onClick={(event) => {
            if (!w.running()) return;
            event.preventDefault();
            if (canStop() && event.detail <= 1) void w.cancel().catch(w.report);
          }}
        >
          <Switch fallback={<ArrowUp size={17} aria-hidden="true" />}>
            <Match when={w.running()}><Square size={17} aria-hidden="true" /></Match>
            <Match when={sending()}><LoaderCircle size={17} class="run-spinner" aria-hidden="true" /></Match>
          </Switch>
        </button>
      </form>
      </Show>
      <Show when={artifact()} keyed>
        {(item) => <ArtifactPreview item={item} close={() => setArtifact(undefined)} />}
      </Show>
      <Show when={trace()} keyed>
        {(runId) => <TraceDialog runId={runId} revision={w.revision()} close={() => setTrace(undefined)} />}
      </Show>
      <Show when={delegating()}>
        <DelegateTaskDialog w={w} close={() => setDelegating(false)} saved={() => {
          setDelegating(false);
          void w.history().catch(w.report);
        }} />
      </Show>
    </main>
    <Show when={assistantChat()} keyed>{(entry) => (
      <AssistantChatPane conversationId={entry.conversationId} messageId={entry.messageId} agents={w.agents()} report={w.report}
        close={() => {
          setAssistantChat(undefined);
          queueMicrotask(() => entry.trigger.focus({ preventScroll: true }));
        }} />
    )}</Show>
    </div>
  );
}
