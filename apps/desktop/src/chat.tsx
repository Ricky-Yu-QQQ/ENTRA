import { AutomaticWakeBanner } from "./automatic-wakes";
import { UsageRing } from "./usage-ring";
import { createChatScroll } from "./chat-scroll";
import { TaskRow } from "./task-row";
import { DotConnection, DotReceipt } from "./dot-activity";
import { For, Index, Match, Show, Switch, createEffect, createMemo, createRenderEffect, createResource, createSignal, on, onCleanup, type Accessor, type JSX } from "solid-js";
import {
  Archive,
  ArrowUp,
  BookOpen,
  CalendarClock,
  CircleAlert,
  ChevronRight,
  ChevronDown,
  LoaderCircle,
  Plus,
  Square,
  WifiOff,
  X,
} from "./icons";
import { Markdown } from "./markdown";
import { ArtifactPreview, ArtifactTile, DraftAttachment, DraftImagePreview, isPreviewImage } from "./artifact-preview";
import { AssistantChatPane } from "./assistant-chat";
import { botColor, resolveAvatarColor } from "./avatar";
import { parseWorkspaceItemId, type ArtifactRef, type AssistantInteraction, type MemoryItem, type Task, type Message, type WorkspaceDelegation } from "@entra/contracts";
import { api, linuxNative, native, readClipboardImage } from "./api";
import { ApprovalCard } from "./approval-card";
import { BotMentionText, createBotMentions, inlineDraft } from "./bot-mentions";
import { continueOrderedList, trackDraftDeletions } from "./chat-editor";
import { language, queueOnEnter, t, stamp } from "./preferences";
import { MessageActions, ReplyPreview, UnreadMarker } from "./message-actions";
import { jumpToMessage, messageExcerpt, messageRowId } from "./message-marks";
import { elapsedBetween, RunProcess, TraceReading, type ReplyTrace } from "./run-trace";
import { Avatar, IconButton, Modal, fitChatEditor } from "./ui";
import { ConversationCard } from "./structured-message";
import type { Workspace } from "./workspace";
import { hostConnectionLabel } from "./workspace-hosts";
import { DelegationCard } from "./workspace-tasks";

export type MessageFocus = {
  conversationId: string; messageId?: string; requestId: string; kind: "sent" | "received" | "reply"; runId?: string;
};

function messageText(message: Message): string {
  const peer = message.assistantInteraction;
  if (!peer) return message.content;
  const prefix = `${peer.kind === "sent" ? "→" : "←"} ${peer.peerName}\n`;
  return message.content.startsWith(prefix) ? message.content.slice(prefix.length) : message.content;
}

const timestampGap = 30 * 60_000;
function timeDivider(previous: string | undefined, next: string) {
  return !previous || new Date(previous).toDateString() !== new Date(next).toDateString() ||
    Date.parse(next) - Date.parse(previous) >= timestampGap;
}
function consecutiveReplies(previous: Message | undefined, next: Message | undefined, hasTrace: boolean) {
  return previous?.role === "assistant" && next?.role === "assistant" &&
    !previous.assistantInteraction && !next.assistantInteraction &&
    !hasTrace && !previous.traceSteps?.length && !previous.traceMetrics && !timeDivider(previous.createdAt, next.createdAt);
}

export function Chat(p: {
  w: Workspace;
  active: boolean;
  identity: JSX.Element;
  go(section: "memory" | "tasks" | "outcomes" | "automations", recordId?: string): void;
  chatStarted(id: string): void;
  focus?: MessageFocus;
  clearFocus(): void;
  openMessage(focus: MessageFocus): void;
  branch(messageId: string): void;
}) {
  const w = p.w;
  const dot = () => w.agent()?.providerId === "external-dot-mcp";
  const offlineHost = () => {
    const agent = w.agent();
    const host = agent && w.hostFor(agent.id);
    return host && !host.online ? host : undefined;
  };
  const disconnected = () => !!offlineHost() || (!w.online() && !!w.agent());
  const pendingConversation = () => !w.id() && w.remoteIndexPending(w.agent()?.id ?? "");
  const loadingHistory = () => pendingConversation() || !w.historyLoaded();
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
    () => !!w.id() && w.agent() && !dot() && !offlineHost() && { chatId: w.id(), agentId: w.agent()!.id, revision: w.revision() },
    async ({ chatId, agentId }) => {
      try {
        const query = `?agentId=${encodeURIComponent(agentId)}`;
        const host = parseWorkspaceItemId(agentId)?.hostId;
        const cache = w.remoteRecords.entry(agentId, "memories");
        const [memories, tasks] = await Promise.all([
          api<{ memories: MemoryItem[] }>("memories" + query),
          host ? w.remoteRecords.load(host, "tasks").then(rows => ({ tasks: rows.filter(row => row.agentId === agentId) }))
            : api<{ tasks: Task[] }>("tasks" + query),
        ]);
        cache?.put(memories.memories);
        return {
          chatId,
          memories: memories.memories,
          tasks: tasks.tasks,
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
        if (task.conversationId !== data.chatId) continue;
        if (
          messages.some((m) => (m.role === "user" || m.assistantInteraction?.kind === "received") &&
            m.createdAt === task.createdAt && messageText(m) === task.description)
        )
          continue;
        const after = messages.findLast((m) => m.createdAt <= task.createdAt);
        if (after) tasks.set(after.id, [...(tasks.get(after.id) || []), task]);
      }
    }
    return { memories, tasks };
  });
  let scroll!: HTMLDivElement, feed!: HTMLDivElement, editor!: HTMLTextAreaElement, picker!: HTMLInputElement;
  let lastId = "",
    unreadOnOpen: string | undefined,
    composing = false;
  const [artifact, setArtifact] = createSignal<ArtifactRef>();
  const [previewImage, setPreviewImage] = createSignal<{ file: File } | { item: ArtifactRef; items: ArtifactRef[] }>();
  const [historyExpanded, setHistoryExpanded] = createSignal(false);
  const imageMode = () => !!previewImage();
  const historyVisible = () => !imageMode() || historyExpanded();
  const scrolling = createChatScroll(() => scroll, () => p.active && historyVisible(), () => {
    if (w.hasOlder() && !w.loadingOlder() && !w.olderFailed()) void earlier();
  });
  const historyToggle = () => historyExpanded() ? t("收起聊天记录", "Collapse chat history") : t("展开聊天记录", "Expand chat history");

  function openImage(image: NonNullable<ReturnType<typeof previewImage>>) {
    if (!imageMode()) {
      scrolling.remember();
      setHistoryExpanded(false);
    }
    setPreviewImage(image);
  }
  function closeImage() {
    setPreviewImage(undefined);
    surface()?.focus({ preventScroll: true });
  }
  createEffect(on(historyVisible, (visible) => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      if (scrolling.state.follow) scrolling.toEnd();
      else scrolling.toOffset(scrolling.state.lastOffset);
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }, { defer: true }));
  const workbench = createMemo(() => w.threadFor(w.id())?.kind === "side");
  const [assistantChat, setAssistantChat] = createSignal<{
    conversationId: string; messageId: string; trigger: HTMLButtonElement;
  }>();
  const [retrying, setRetrying] = createSignal(false);
  const [editing, setEditing] = createSignal<Message>();
  let inline!: HTMLDivElement;
  let syncInline: () => void;
  const surface = () => editor?.hidden ? inline : editor;
  const mentions = createBotMentions(w.agents, w.writeDraft, (id) => w.hostFor(id)?.name, surface);
  const mainChat = () => w.threadFor(w.id())?.kind === "main";
  const sendMode = (ctrl = false) => workbench() && queueOnEnter() !== ctrl ? "queue" : "steer";
  function editorKeyDown(e: KeyboardEvent) {
    if (linuxNative && e.ctrlKey && !e.altKey && e.key.toLowerCase() === "v") {
      const sequence = pasteCount;
      const key = w.draftKey();
      clearTimeout(pasteTimer);
      // Some WebKitGTK versions omit the paste event for image-only clipboard data.
      pasteTimer = window.setTimeout(() => {
        if (pasteCount === sequence && surface() === document.activeElement) void pasteNativeImage(key);
      }, 50);
    }
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (e.key === "Enter" || e.key === "Backspace" || e.key === "Delete") syncInline();
    if (mentions.keydown(e, editor) || e.key !== "Enter") return;
    if (e.shiftKey) {
      if (continueOrderedList(editor, w.writeDraft)) e.preventDefault();
      else if (editor.hidden) {
        e.preventDefault();
        editor.setRangeText("\n", editor.selectionStart, editor.selectionEnd, "end");
        w.writeDraft(editor.value);
      }
    } else {
      e.preventDefault();
      scrolling.state.follow = true;
      mentions.dismiss();
      void w.send(p.chatStarted, sendMode(e.ctrlKey));
    }
  }
  function updateMentions() {
    syncInline();
    if (!composing) mentions.update(editor);
  }
  const editorEvents = {
    onInput() {
      if (composing) return;
      syncInline();
      w.writeDraft(editor.value);
      mentions.update(editor);
    },
    onClick: updateMentions,
    onScroll: mentions.reposition,
    onKeyUp(e: KeyboardEvent) {
      if (/^(?:Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/u.test(e.key)) updateMentions();
    },
    onBlur: mentions.dismiss,
    onPaste: paste,
    onCompositionStart() { composing = true; mentions.dismiss(); },
    onCompositionEnd() { composing = false; editorEvents.onInput(); },
    onKeyDown: editorKeyDown,
  };
  const hasContent = () => !!w.draft().trim() || w.attachments().length > 0;
  const showStop = () => w.canStop() && (w.sendBusy() || w.stopping() || !hasContent());
  const stopLabel = () => w.stopping() ? t("正在停止", "Stopping") : t("停止生成", "Stop generating");
  const sendLabel = () => !w.running() ? t("发送", "Send")
    : mainChat() ? t("优先发送", "Prioritize message")
    : sendMode() === "queue" ? t("排队发送", "Queue message") : t("追加发送", "Send follow-up");
  const sendHint = () => !w.running() || !workbench() ? sendLabel()
    : sendMode() === "queue" ? t("Enter 排队 · Ctrl+Enter 追加", "Enter to queue · Ctrl+Enter to steer")
    : t("Enter 追加 · Ctrl+Enter 排队", "Enter to steer · Ctrl+Enter to queue");
  const unread = () => w.messageMarks.unread(w.id());
  const writable = () => !w.threadFor(w.id())?.archivedAt && w.threadFor(w.id())?.kind !== "channel";
  const execution = createMemo<"thinking" | "working" | undefined>(() => {
    const chat = w.chat();
    if (!p.active || !chat || !w.running() || w.stopping()) return;
    const state = w.avatarState(w.agent(), chat);
    return state === "thinking" || state === "working" ? state : undefined;
  });
  const executionId = createMemo(() => w.run()?.id ?? w.chat()?.activeRunId);
  const promptExcerpt = createMemo(() => {
    const runId = executionId();
    const prompt = runId && w.messages().findLast((item) => item.runId === runId && item.role === "user");
    if (!prompt) return "";
    return messageExcerpt(prompt.content, 36) || (prompt.artifacts.length ? t("处理附件", "Processing attachments") : "");
  });
  const executionLabel = createMemo(() => {
    if (!execution()) return;
    const step = !workbench() && w.run()?.steps.findLast(item => item.status === "running")?.label.trim();
    const content = step ? messageExcerpt(step, 36) : promptExcerpt();
    const phase = execution() === "thinking" ? t("思考中", "Thinking") : t("执行中", "Working");
    return content ? phase + " · " + content : phase;
  });
  const approvals = createMemo(() => [...Object.values(w.approvals()).filter((a) => a.conversationId === w.id()), ...w.pendingExecutionApprovals()]);
  const approvalMessageIds = createMemo(() => new Set(w.messages().flatMap(({ assistantInteraction }) => assistantInteraction?.approvalId ?? [])));
  const messagesById = createMemo(() => new Map(w.messages().map((message) => [message.id, message])));
  const timeline = createMemo(() => {
    const liveParts = new Map<string, string>();
    let lastSeq = 0;
    const rows = w.messages().filter(message => {
      const activity = message.assistantInteraction;
      return !(workbench() && activity?.workspaceActivity === "completed" && !activity.workspaceDelivery && !messageText(message).trim() && !message.artifacts.length);
    }).map((message) => {
      lastSeq = message.seq ?? lastSeq;
      const position = w.replyPosition(message.id);
      return { id: message.id, order: position ? position.afterMessageSeq + 0.5 : lastSeq };
    });
    const run = w.run();
    if (run) for (const [itemId, part] of run.parts) {
      const id = `${run.id}:live:${itemId}`;
      liveParts.set(id, itemId);
      rows.push({ id, order: part.afterMessageSeq === undefined ? Infinity : part.afterMessageSeq + 0.5 });
    }
    // Replies stay between the messages that preceded and followed their first chunk.
    rows.sort((first, second) => first.order - second.order);
    return { ids: rows.map(({ id }) => id), liveParts };
  });
  function livePart(id: string) {
    const itemId = timeline().liveParts.get(id);
    return itemId === undefined ? undefined : w.run()?.parts.get(itemId);
  }
  function timelineTime(id: string | undefined) {
    return id === undefined ? undefined : livePart(id)?.createdAt ?? w.replyPosition(id)?.createdAt ?? messagesById().get(id)?.createdAt;
  }
  const [today, setToday] = createSignal(new Date().toDateString());
  let midnight: number;
  function updateDay() {
    clearTimeout(midnight);
    const now = new Date();
    setToday(now.toDateString());
    midnight = window.setTimeout(updateDay, new Date(now).setHours(24, 0, 0, 0) - now.getTime());
  }
  updateDay();
  document.addEventListener("visibilitychange", updateDay);
  onCleanup(() => {
    clearTimeout(midnight);
    document.removeEventListener("visibilitychange", updateDay);
  });
  function dateDivider(index: Accessor<number>, createdAt: string) {
    return <Show when={timeDivider(timelineTime(timeline().ids[index() - 1]), createdAt)}>
      <div class="day">
        {new Date(createdAt).toDateString() === today() ? t("今天", "Today") : new Date(createdAt).toLocaleDateString(language(), { month: "long", day: "numeric" })} ·{" "}{stamp(createdAt)}
      </div>
    </Show>;
  }
  function renderLivePart(id: string, index: Accessor<number>) {
    const adjacentStream = (offset: number) => timeline().liveParts.has(timeline().ids[index() + offset]);
    return <Show when={livePart(id)}>{(part) => <>
      {dateDivider(index, part().createdAt)}
      {liveProcess(() => traceLayout().liveSegments.get(id))}
      <div class="turn message-turn assistant live-message" tabIndex={-1} data-message-id={id} classList={{
        "message-joined-previous": !traceLayout().liveSegments.has(id) && adjacentStream(-1),
        "message-joined-next": adjacentStream(1) && !traceLayout().liveSegments.has(timeline().ids[index() + 1]),
      }}>
        <div class="message-line">
          <div class="message-content">
            <div class="bubble streaming"><Markdown streaming text={part().content} report={w.report} /></div>
          </div>
          <Show when={p.active && w.run()}>{(run) =>
            <MessageActions content={part().content} createdAt={part().createdAt} runId={run().id}
              report={w.report} />
          }</Show>
        </div>
      </div>
    </>}</Show>;
  }
  // A run may persist several replies or steered prompts, each owning a consecutive slice of its trace.
  const readings = createMemo(on(w.id, () => new Map<string, TraceReading>()));
  function liveReading(id: string) {
    const map = readings();
    if (!map.has(id)) {
      // A completed handoff no longer needs its preview once the next run starts.
      map.clear();
      map.set(id, new TraceReading(id));
    }
    return map.get(id)!;
  }
  type LiveSegment = { start: number; steps: NonNullable<ReturnType<Workspace["run"]>>["steps"]; closed: boolean };
  const hasSavedTrace = (m: Message) => (m.role === "assistant" || m.role === "user") && !m.assistantInteraction &&
    Boolean(w.traceRef(m.id)?.count || m.traceSteps?.length);
  const traceLayout = createMemo(() => {
    const savedStarts = new Map<string, number>(), runEnds = new Map<string, number>();
    const liveSegments = new Map<string, LiveSegment>();
    const run = workbench() ? w.run() : undefined;
    if (run && run.steps.length) liveReading(run.id).steps = run.steps;
    let liveCursor = 0;
    for (const id of timeline().ids) {
      const m = messagesById().get(id);
      if (m) {
        if (!m.runId) continue;
        const savedCount = hasSavedTrace(m) ? (w.traceRef(m.id)?.count || m.traceSteps?.length || 0) : 0;
        if (savedCount > 0) {
          const start = runEnds.get(m.runId) ?? 0;
          savedStarts.set(m.id, start);
          runEnds.set(m.runId, start + savedCount);
          if (run && m.runId === run.id) liveCursor = Math.max(liveCursor, start + savedCount);
        } else if (run && m.runId === run.id) {
          const stepEnd = run.userBoundaries.get(m.id);
          if (stepEnd !== undefined) {
            const end = Math.min(stepEnd, run.steps.length);
            if (end > liveCursor) {
              liveSegments.set(m.id, { start: liveCursor, steps: run.steps.slice(liveCursor, end), closed: true });
              liveCursor = end;
            }
          }
        }
      } else if (run) {
        const part = livePart(id);
        if (part) {
          const end = Math.min(part.stepEnd, run.steps.length);
          if (end > liveCursor) {
            liveSegments.set(id, { start: liveCursor, steps: run.steps.slice(liveCursor, end), closed: true });
            liveCursor = end;
          }
        }
      }
    }
    const tail: LiveSegment | undefined = run && run.steps.length > liveCursor
      ? { start: liveCursor, steps: run.steps.slice(liveCursor), closed: false } : undefined;
    return { savedStarts, liveSegments, tail };
  });
  const hasRenderedProcess = (msg: Message | undefined) => !!msg && workbench() && (hasSavedTrace(msg) || traceLayout().liveSegments.has(msg.id));
  function liveProcess(segment: Accessor<LiveSegment | undefined>) {
    return <Show when={p.active && !!segment()?.steps.length && w.run()?.id} keyed>{id =>
      <Show when={segment()?.steps[0]?.id} keyed>{_first =>
        <RunProcess live closed={segment()?.closed} reading={liveReading(id)} reply={{
          steps: segment()?.steps ?? [], start: segment()?.start,
          resource: `runs/${encodeURIComponent(id)}/trace?live=1`,
        }} report={w.report} />
      }</Show>
    }</Show>;
  }

  const replyTiming = createMemo(() => {
    const starts = new Map<string, string>();
    const result = new Map<string, Pick<ReplyTrace, "durationMs" | "metrics">>();
    const seen = new Set<string>();
    for (const id of timeline().ids) {
      const m = messagesById().get(id);
      if (!m || !m.runId || m.assistantInteraction) continue;
      if (m.role === "assistant" || hasSavedTrace(m)) {
        const metrics = !seen.has(m.runId) && m.traceMetrics ? m.traceMetrics : undefined;
        if (metrics) seen.add(m.runId);
        result.set(m.id, { durationMs: elapsedBetween(starts.get(m.runId), m.createdAt) ?? metrics?.durationMs, metrics });
      }
      starts.set(m.runId, m.createdAt);
    }
    return result;
  });
  function author(message: Message) {
    if (message.assistantInteraction) return message.assistantInteraction.kind === "sent"
      ? w.agent()?.name || t("助手", "Assistant") : message.assistantInteraction.peerName;
    if (message.role === "user") return t("你", "You");
    return message.role === "assistant" ? w.agent()?.name || t("助手", "Assistant") : t("系统", "System");
  }
  function savedTrace(message: Message): ReplyTrace {
    const ref = w.traceRef(message.id);
    const reading = message.runId && readings().get(message.runId);
    const start = traceLayout().savedStarts.get(message.id) ?? 0;
    const preview = ref && reading && reading.groups.size ? reading.steps.slice(start, start + ref.count) : undefined;
    return {
      count: ref?.count, steps: preview ?? message.traceSteps ?? [], ...replyTiming().get(message.id),
      resource: ref && `conversations/${encodeURIComponent(message.conversationId)}/messages/${encodeURIComponent(message.id)}/trace?version=${ref.version}`,
    };
  }
  async function earlier() {
    const current = w.id();
    const height = scroll.scrollHeight;
    const offset = scroll.scrollTop;
    if (!await w.loadOlder() || w.id() !== current || !scroll.isConnected) return false;
    scrolling.state.follow = false;
    scrolling.toOffset(offset + scroll.scrollHeight - height);
    return true;
  }
  async function jump(messageId: string, partIndex?: number) {
    while (!messagesById().has(messageId) && w.hasOlder()) {
      if (!await earlier()) return;
    }
    if (jumpToMessage(scroll, messageId, partIndex)) {
      scrolling.state.follow = false;
      scrolling.remember();
    }
  }
  function taskLink(task: Task) {
    return (
      <button type="button" class="timeline-link" onClick={() => p.go("tasks", task.id)}>
        <CalendarClock size={14} aria-hidden="true" />
        <span>{t("关联任务", "Linked task")}</span>
        <span class="timeline-name" data-hint={task.title}>{task.title}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button>
    );
  }
  createEffect(on(() => [w.id(), p.active], () => {
    setArtifact(undefined);
    setPreviewImage(undefined);
    setHistoryExpanded(false);
    setAssistantChat(undefined);
    setEditing(undefined);
    mentions.dismiss();
  }, { defer: true }));
  async function attach(files: File[]) {
    const key = w.draftKey();
    try {
      for (const file of files) {
        if (key !== w.draftKey()) return;
        if (file.type.startsWith("image/")) {
          w.addAttachment(file, key);
          continue;
        }
        if (file.size > 256 * 1024)
          throw Error(t("请选择 256 KB 以内的文本文件", "Choose a text file up to 256 KB"));
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        } catch {
          throw Error(t("无法读取文件，请选择图片或 UTF-8 文本文件", "Could not read file. Choose an image or UTF-8 text file"));
        }
        if (!text || text.includes("\0")) throw Error(t("只支持图片和文本文件", "Choose an image or text file"));
        if (key !== w.draftKey()) return;
        w.writeDraft([w.draft(), `${file.name}\n\n${text}`].filter(Boolean).join("\n\n"));
      }
      surface().focus();
    } catch (error) {
      w.report(error);
    } finally {
      picker.value = "";
    }
  }

  let lastPasteSecond = 0, pasteIndex = 0;
  function pastedImage(blob: Blob) {
    // WebKit and Chromium give unrelated clipboard images the same placeholder name.
    if (blob instanceof File && blob.name && !/^(?:image|clipboard|pasted[-_ ]?image|untitled)(?:\.\w+)?$/i.test(blob.name)) return blob;
    const now = new Date();
    const second = Math.floor(now.getTime() / 1000);
    pasteIndex = second === lastPasteSecond ? pasteIndex + 1 : 1;
    lastPasteSecond = second;
    const pad = (n: number) => String(n).padStart(2, "0");
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join("-");
    const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const extension = blob.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
    const suffix = pasteIndex > 1 ? `-${pasteIndex}` : "";
    return new File([blob], `${t("图片", "Image")} ${time}${suffix} ${date}.${extension}`, { type: blob.type });
  }

  let pasteCount = 0;
  let pasteTimer: number | undefined;
  onCleanup(() => clearTimeout(pasteTimer));
  async function pasteNativeImage(key: string, sequence = pasteCount) {
    try {
      const content = await readClipboardImage();
      if (!content || sequence !== pasteCount || key !== w.draftKey() || !p.active) return;
      const bytes = Uint8Array.from(atob(content), (byte) => byte.charCodeAt(0));
      w.addAttachment(pastedImage(new Blob([bytes], { type: "image/png" })), key);
    } catch (error) {
      w.report(error);
    }
  }

  function paste(event: ClipboardEvent) {
    pasteCount++;
    const data = event.clipboardData;
    const images = [...(data?.files ?? [])].filter((file) => file.type.startsWith("image/"));
    if (!images.length) {
      for (const item of data?.items ?? []) {
        const file = item.kind === "file" && item.type.startsWith("image/") ? item.getAsFile() : null;
        if (file) images.push(file);
      }
    }
    if (images.length) {
      event.preventDefault();
      for (const file of images) {
        try {
          w.addAttachment(pastedImage(file));
        } catch (error) {
          w.report(error);
          break;
        }
      }
    } else if (linuxNative && !data?.types.includes("text/plain")) {
      void pasteNativeImage(w.draftKey());
    }
  }

  createEffect(
    on(
      () => [p.active, w.id(), w.messages(), w.run()?.parts] as const,
      ([active], previous) => {
        if (lastId !== w.id()) {
          lastId = w.id();
          scrolling.reset();
          unreadOnOpen = unread();
        }
        if (!active || !historyVisible() || (!scrolling.state.follow && previous?.[0])) return;
        const frame = requestAnimationFrame(() => {
          if (!p.active) return;
          if (unreadOnOpen && jumpToMessage(scroll, unreadOnOpen)) {
            unreadOnOpen = undefined;
            scrolling.state.follow = false;
            scrolling.remember();
          } else if (scrolling.state.follow) scrolling.toEnd();
          else scrolling.toOffset(scrolling.state.lastOffset);
        });
        onCleanup(() => cancelAnimationFrame(frame));
      },
    ),
  );
  createEffect(() => {
    const target = p.focus;
    if (!p.active || !target || target.conversationId !== w.id()) return;
    const linked = (target.messageId ? messagesById().get(target.messageId) : undefined) ?? w.messages().find(({ assistantInteraction }) =>
      assistantInteraction?.requestId === target.requestId && assistantInteraction.kind === target.kind)
      ?? (target.kind === "reply" && target.runId ? w.messages().findLast((message) =>
        message.runId === target.runId && message.role === "assistant") : undefined);
    // Completion links can target the hidden delivery receipt. Focus the actual reply.
    const match = linked && !timeline().ids.includes(linked.id) && linked.assistantInteraction?.traceRunId
      ? w.messages().findLast(message => message.runId === linked.assistantInteraction?.traceRunId && message.role === "assistant" && !message.assistantInteraction)
      : linked;
    if (!match) {
      if (w.historyChecked() && w.hasOlder()) {
        if (!w.loadingOlder() && !w.olderFailed()) void earlier();
      } else if (w.historyChecked()) {
        p.clearFocus();
        w.report(new Error(t("找不到关联消息", "Linked message not found")));
      }
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (jumpToMessage(scroll, match.id)) {
        scrolling.state.follow = false;
        unreadOnOpen = undefined;
        scrolling.remember();
        p.clearFocus();
      }
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  createEffect(() => scrolling.observe(scroll, feed));
  return (
    <div class="chat-panel">
    <main class="chat-main" aria-hidden={assistantChat() ? "true" : undefined}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer?.types.includes("Files")) return;
        event.preventDefault();
        if (p.active && writable() && !assistantChat() && w.agent()) void attach(Array.from(event.dataTransfer.files));
      }}
      data-bot-tone={resolveAvatarColor(w.agent()?.avatarId, w.agent()?.id)}
      classList={{ "chat-image-mode": imageMode(), "chat-history-collapsed": !historyVisible() }}
      onKeyDown={(event) => {
        if (imageMode() && event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !composing &&
            !(event.target instanceof Element && event.target.closest("dialog[open]"))) {
          event.stopPropagation();
          closeImage();
        }
      }}
      style={{ "--bot-color": botColor(w.agent()) }}>
      <header class="chat-identity-bar">
        <div class="chat-header-row" classList={{ "native-chat-header": native }} data-tauri-drag-region>{p.identity}</div>
      </header>
      <Show when={previewImage()} keyed>
        {(image) => "file" in image
          ? <DraftImagePreview file={image.file} files={w.attachments()} close={closeImage} />
          : <ArtifactPreview item={image.item} items={image.items} close={closeImage} inline />}
      </Show>
      <Show when={imageMode()}>
        <button class="chat-image-history" type="button" aria-label={historyToggle()} aria-expanded={historyExpanded()}
          onClick={() => {
            if (historyExpanded()) scrolling.remember();
            setHistoryExpanded(!historyExpanded());
          }}>
          <span><Show when={w.chat()} fallback={w.agent()?.name}>{(conversation) => w.chatTitle(conversation())}</Show></span>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </Show>
      <div
        ref={scroll}
        class="transcript"
        on:click={(event) => {
          // Pause bottom following before Solid's delegated click opens a row.
          // Its placeholder and lazy output can resize the feed on separate frames.
          const button = event.target instanceof Element && event.target.closest<HTMLElement>(".run-process button");
          if (button && scroll.scrollHeight > scroll.clientHeight) scrolling.holdOffset(button);
        }}
      >
        <div ref={feed} class="feed" data-workbench={workbench() || undefined}>
          <Show
            when={w.messages().length || w.run() || w.running()}
            fallback={
              <Show when={!loadingHistory()} fallback={
                <p class="chat-loading muted" role="status">
                  <Show when={!offlineHost() && w.historyReadFailed()} fallback={offlineHost() ? hostConnectionLabel(offlineHost()!)
                    : t("正在读取会话…", "Loading conversation…")}>
                    {t("会话读取失败", "Could not load conversation")} <button type="button" onClick={w.retryHistory}>{t("重试", "Retry")}</button>
                  </Show>
                </p>
              }>
                <div class="chat-empty">
                  <Avatar agent={w.agent()} state={w.avatarState(w.agent())} gaze={p.active ? "nearby" : undefined} />
                  <h2>{w.agent()?.name || "ENTRA"}</h2>
                  <p>{t("从一条消息开始对话", "Start with a message")}</p>
                </div>
              </Show>
            }
          >
            <Show when={w.hasOlder()}>
              <button type="button" class="earlier-messages" disabled={w.loadingOlder()} onClick={() => void earlier()}>
                {w.loadingOlder() ? t("正在读取…", "Loading…") : w.olderFailed()
                  ? t("读取失败，重试", "Could not load. Retry") : t("查看更早消息", "Load earlier messages")}
              </button>
            </Show>
            <For each={timeline().ids}>
              {(id, i) => {
                const m = messagesById().get(id);
                if (!m) return renderLivePart(id, i);
                const createdAt = () => w.replyPosition(m.id)?.createdAt ?? m.createdAt;
                const peer = () => m.assistantInteraction;
                const speaker = () => {
                  const interaction = peer();
                  if (!interaction || interaction.kind === "sent") return w.agent();
                  return w.agents().find(({ id }) => id === interaction.peerAgentId) ?? { id: interaction.peerAgentId };
                };
                const body = () => messageText(m);
                const parts = () => w.replyParts(m.id);
                const lastPart = (index?: number) => index === undefined || index === (parts()?.length ?? 0) - 1;
                const inlineImage = (text: string) => m.role === "user" && !!m.replyToMessageId && !!text &&
                  m.artifacts?.length === 1 && isPreviewImage(m.artifacts[0].mimeType);
                const attachment = (item: ArtifactRef, compact = false) =>
                  <ArtifactTile item={item} compact={compact} open={() => {
                    if (isPreviewImage(item.mimeType)) openImage({ item, items: m.artifacts });
                    else setArtifact(item);
                  }} />;
                const previous = () => messagesById().get(timeline().ids[i() - 1]);
                const next = () => messagesById().get(timeline().ids[i() + 1]);
                const runId = () => m.runId ?? peer()?.traceRunId;
                const linkedThread = () => peer()?.peerConversationId !== w.id() ? peer()?.peerConversationId : undefined;
                const own = () => peer()?.peerAgentId === w.agent()?.id;
                const peerIdentity = (interaction: AssistantInteraction) => <>
                  <Avatar agent={w.agents().find(({ id }) => id === interaction.peerAgentId) ?? { id: interaction.peerAgentId }} size="tiny" />
                  <span class="timeline-name" data-hint={interaction.peerName}>{interaction.peerName}</span>
                </>;
                const openLinkedInteraction = (interaction: AssistantInteraction | null | undefined) => {
                  const id = interaction?.peerConversationId;
                  if (id && id !== w.id() && interaction) p.openMessage({ conversationId: id, messageId: interaction.peerMessageId,
                    requestId: interaction.requestId,
                    kind: interaction.kind === "received" ? "sent" : interaction.kind === "sent" ? "received" : "reply",
                    runId: interaction.traceRunId,
                  });
                };
                const openLinkedMessage = () => openLinkedInteraction(peer());
                const original = () => m.replyToMessageId ? messagesById().get(m.replyToMessageId) : undefined;
                const workspaceResult = () => {
                  const interaction = original()?.assistantInteraction;
                  return m.role === "assistant" && interaction?.kind === "reply" && interaction.workspaceTitle &&
                    !interaction.taskNeedsUserInput &&
                    interaction.peerAgentId === w.agent()?.id ? interaction : undefined;
                };
                const isUnread = (partIndex?: number) => unread() === messageRowId(m.id, partIndex)
                  || (partIndex === 0 && unread() === m.id);
                const actions = (text = body, partIndex?: number) => {
                  const rowId = messageRowId(m.id, partIndex);
                  return (
                    <Show when={p.active}>
                      <MessageActions content={text()} requestId={peer()?.requestId} runId={runId()}
                        createdAt={createdAt()} report={w.report}
                        unread={isUnread(partIndex)}
                        toggleUnread={() => w.messageMarks.markUnread(w.id(), isUnread(partIndex) ? undefined : rowId)}
                        openThread={linkedThread() ? openLinkedMessage : undefined}
                        reply={writable() && (partIndex === undefined || w.canReplyToParts())
                          ? () => { w.writeReply(m.id, partIndex); surface().focus(); } : undefined}
                        branch={w.threadFor(w.id())?.kind === "side" && !dot() && writable() && lastPart(partIndex) ? () => p.branch(m.id) : undefined}
                        edit={!dot() && writable() && !w.sending() && w.editableMessageId() === m.id && m.runId
                          ? () => setEditing({ ...m }) : undefined} />
                    </Show>
                  );
                };
                const row = (text = body, partIndex?: number, activity?: "origin" | "reply") => (
                  <>
                    <Show when={activity !== "reply" && isUnread(partIndex)}>
                      <UnreadMarker clear={() => w.messageMarks.markUnread(w.id())} />
                    </Show>
                    <article class={`turn message-turn ${m.role}${activity === "origin" ? " workspace-origin-message" : ""}`} classList={{
                      "collaboration-message": !!peer(),
                      "message-joined-previous": (partIndex !== undefined && partIndex > 0) || (!hasRenderedProcess(m) && consecutiveReplies(previous(), m, !!w.traceRef(previous()?.id ?? ""))),
                      "message-joined-next": !lastPart(partIndex) || (!hasRenderedProcess(next()) && consecutiveReplies(m, next(), !!w.traceRef(m.id))),
                    }}
                      style={{ "--bot-color": botColor(speaker()) }}
                      tabIndex={-1} data-message-id={activity === "reply" ? undefined : messageRowId(m.id, partIndex)}
                      data-reply-message-id={partIndex === undefined ? undefined : m.id} data-reply-part-index={partIndex}>
                      <Show when={m.replyToMessageId && !original()?.assistantInteraction?.taskNeedsUserInput && !workspaceResult()?.taskId}>
                        <ReplyPreview author={original() ? author(original()!) : undefined}
                          content={workspaceResult() ? t("查看工作台回复", "View workspace reply")
                            : m.replyToPart?.content ?? (original() ? messageText(original()!) : "")}
                          jump={original() || w.hasOlder() ? () => {
                            const result = workspaceResult();
                            if (result) openLinkedInteraction(result);
                            else jump(m.replyToMessageId!, m.replyToPart?.index);
                          } : undefined} />
                      </Show>
                      <div class="message-line">
                        <div class="message-content">
                          <Show when={text()}>
                            <div class="bubble">
                              <Show when={inlineImage(text())}>{attachment(m.artifacts[0], true)}</Show>
                              {m.role === "assistant" || peer() ? <Markdown messageId={m.id} text={text()} report={w.report} />
                                : <BotMentionText text={text()} agents={w.agents()} />}
                            </div>
                          </Show>
                          <Show when={lastPart(partIndex)}>
                            <Show when={m.artifacts?.length && !inlineImage(text())}>
                              <div class="message-artifacts">
                                <For each={m.artifacts}>{(item) => attachment(item)}</For>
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
                        <Show when={activity !== "reply"}>{actions(text, partIndex)}</Show>
                      </div>
                      <Show when={dot() && lastPart(partIndex) && m.role === "user"}>
                        <DotReceipt state={w.dotActivity()} target={w.id()} id={m.id} />
                      </Show>
                      <Show when={lastPart(partIndex) && w.promptFailure(m.id)}>{reason =>
                        <div class="prompt-failure" role="status">
                          <CircleAlert size={14} aria-hidden="true" />
                          <div>{reason() === "routing" ? t("运行失败，无法发现工作区路由。", "Workspace routing discovery failed.")
                            : reason() === "grok_quota" ? <>
                              <strong>Grok API · 402 Payment Required · spending-limit</strong>
                              <div>{t("额度已用尽或需要 Grok 订阅。请检查用量和订阅后重试。", "You have run out of credits or need a Grok subscription.")}</div>
                              <details><summary>{t("查看 API 报错", "API error")}</summary>
                                <code>API error (status 402 Payment Required) · spending-limit: You have run out of credits or need a Grok subscription.</code>
                              </details>
                            </>
                            : reason() === "agy_config" ? t("暂时无法获取 Antigravity 模型配置，请检查网络后重试。", "Antigravity model configuration is unavailable. Check your connection and retry.")
                            : reason() === "agy_missing" ? t("Antigravity 返回的模型列表中没有当前模型，请刷新列表后重新选择。", "The selected model is absent from the Antigravity catalog. Refresh the list and choose a model.")
                            : reason() === "internal" ? t("运行时返回内部错误，任务未完成。", "The runtime returned an internal error. The task did not finish.")
                            : m.role === "assistant" ? t("回复中断，任务未完成。", "Reply interrupted. The task did not finish.")
                            : t("运行失败，未收到回复。", "Run failed before a reply arrived.")}</div>
                          <Show when={writable() && w.editableMessageId() === m.id && m.runId && !w.running()}>
                            <button type="button" disabled={retrying() || w.sending()} onClick={async () => {
                              if (retrying()) return;
                              setRetrying(true);
                              try { await w.reprocess(m, m.content); }
                              catch (error) { w.report(error); }
                              finally { setRetrying(false); }
                            }}>{t("重试", "Retry")}</button>
                          </Show>
                        </div>}
                      </Show>
                    </article>
                  </>
                );
                const [expanded,setExpanded]=createSignal(false);
                const activity = (label: JSX.Element, open: (trigger: HTMLButtonElement) => void, title?: string, linkOnly = false, details?: () => JSX.Element) => (
                  <>
                    <Show when={!linkOnly && isUnread()}>
                      <UnreadMarker clear={() => w.messageMarks.markUnread(w.id())} />
                    </Show>
                    <article class="message-activity" tabIndex={-1} data-message-id={linkOnly ? undefined : m.id} data-peer-kind={peer()?.kind}>
                      <div class="activity-line">
                        <button type="button" class="timeline-summary collaboration-link" data-hint={title}
                          onClick={(event) => open(event.currentTarget)}>
                          {label}
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                        <Show when={details && delegationFor(peer()?.workspaceDelegationId)}>
                          <button type="button" class="timeline-summary" aria-expanded={expanded()} onClick={()=>setExpanded(v=>!v)}>{t("消息详情","Message details")}</button>
                        </Show>
                        <Show when={!linkOnly}>{actions()}</Show>
                      </div>
                      <Show when={expanded()}>{details?.()}</Show>
                    </article>
                  </>
                );
                return <>
                  {dateDivider(i, createdAt())}
                  <Show when={p.active && workbench() && hasSavedTrace(m)} fallback={liveProcess(() => traceLayout().liveSegments.get(m.id))}>
                    <RunProcess reading={m.runId ? readings().get(m.runId) : undefined} reply={savedTrace(m)} report={w.report} />
                  </Show>
                  <Show when={peer()} fallback={
                    <>
                      <Show when={parts()} fallback={row()}>
                        {(items) => <Index each={items()}>{(text, index) => row(text, index)}</Index>}
                      </Show>
                    </>
                  }>{(interaction) => (
                    <Switch fallback={row()}>
                      <Match when={interaction().approvalId}>{(approvalId) => {
                        const result = () => w.approvalDecision(approvalId());
                        const record = () => w.approvalFor(approvalId());
                        return <article class="turn message-turn assistant task-approval-notice" data-message-id={m.id}
                          data-approval-id={approvalId()} tabIndex={-1}>
                          <div class="task-approval-context">{interaction().taskTitle || interaction().workspaceTitle}</div>
                          <Show when={result() === "pending" && record()} fallback={
                            <div class="structured-message chat-approval" role="status" data-approval-status={result()}>
                              <strong>{result() === "approved" ? t("已批准", "Approved")
                                : result() === "rejected" ? t("已拒绝", "Rejected") : t("审批请求", "Approval request")}</strong>
                              <p>{body()}</p>
                            </div>
                          }>
                            {(approval) => <ApprovalCard approval={approval()} disabled={!!offlineHost()} resolved={w.recordApprovalDecision} />}
                          </Show>
                        </article>;
                      }}</Match>
                      <Match when={own() && interaction().outcomeId}>{(id) =>
                        activity(<><span>{t("目标更新", "Outcome updated")}</span><strong class="timeline-name">{body()}</strong></>,
                          () => p.go("outcomes", id()))
                      }</Match>
                      <Match when={own() && interaction().routineId}>{(id) =>
                        activity(<><span>{t("已创建自动化", "Automation created")}</span><strong class="timeline-name">{body()}</strong></>,
                          () => p.go("automations", id()))
                      }</Match>
                      <Match when={interaction().backgroundNotice}>
                        <div class="activity-line">{t("后台等待结束", "Background wait ended")}</div>
                        {row(body)}
                      </Match>
                      <Match when={!own()}>
                        {activity(<>
                          <span>{interaction().kind !== "sent" ? t("消息来自", "Message from")
                            : delegationFor(interaction().workspaceDelegationId)?.status === "PENDING_DELIVERY" ? t("等待发送给", "Waiting to send to")
                            : t("已发消息给", "Message sent to")}</span>
                          {peerIdentity(interaction())}
                        </>, (trigger) => setAssistantChat({ conversationId: m.conversationId, messageId: m.id,
                          trigger }), t("查看 Bot 私聊", "View bot chat"), false,
                          interaction().kind === "sent" ? () =>
                            <Show when={delegationFor(interaction().workspaceDelegationId)}>{task => <div class="delegation-details"><DelegationCard entry={task()} w={w} updated={() => void refreshDelegations()} /></div>}</Show> : undefined)}
                        <Show when={w.threadFor(w.id())?.kind === "side" && interaction().kind !== "sent"}>
                          {row(body, undefined, "reply")}
                        </Show>
                      </Match>
                      <Match when={linkedThread() && interaction().kind === "received"}>
                        {activity(<span>{interaction().taskUpdateByUser ? t("查看用户补充", "View user update")
                          : t("查看发起消息", "View originating message")}</span>, openLinkedMessage, undefined, true)}
                        {row(body, undefined, "origin")}
                      </Match>
                      <Match when={linkedThread() && interaction().kind === "reply" && !interaction().taskId && w.threadFor(w.id())?.kind === "side"}>
                        {/* A workspace result is not evidence of business closure. Nonempty
                            replies already link to the parent through MessageActions. */}
                        <Show when={interaction().workspaceActivity === "completed" && !body() && interaction().workspaceDelivery}>
                          {activity(<span>{t("查看主聊天", "View main chat")}</span>, openLinkedMessage)}
                        </Show>
                        <Show when={interaction().workspaceActivity !== "completed"}>
                          {activity(<span>{interaction().workspaceActivity === "progress"
                            ? t("上报任务进度", "Task progress sent")
                            : interaction().workspaceDelivery === "reported" ? t("已回复主聊天", "Replied to the main chat") : t("查看主聊天", "View main chat")}</span>, openLinkedMessage)}
                        </Show>
                        <Show when={body() && (interaction().workspaceActivity !== "progress" ||
                          interaction().taskNeedsUserInput || interaction().traceRunId || m.artifacts.length)}>
                          {row(body, undefined, interaction().workspaceActivity === "completed" ? undefined : "reply")}
                        </Show>
                      </Match>
                      <Match when={interaction().taskId}>{(id) =>
                        <>
                        <Show when={isUnread()}><UnreadMarker clear={() => w.messageMarks.markUnread(w.id())} /></Show>
                        <article class="message-activity" tabIndex={-1} data-message-id={m.id} data-peer-kind={peer()?.kind}>
                          <div class="activity-line">
                          <TaskRow item={interaction()} open={() => {
                          if (!workbench() && interaction().workspaceActivity === "completed" && linkedThread() && linkedThread() !== w.id() && interaction().peerMessageId)
                            return openLinkedMessage();
                          if (interaction().workspaceActivity !== "started") return p.go("tasks", id());
                          if (!linkedThread() || linkedThread() === w.id()) {
                            return w.report(new Error(t("找不到派发消息对应的工作台", "Dispatch workspace unavailable")));
                          }
                          openLinkedMessage();
                        }} />
                        {actions()}
                        </div></article>
                        </>
                      }</Match>
                      <Match when={linkedThread()}>
                        {row(body)}
                      </Match>
                    </Switch>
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
                  <For each={w.taskRows(m.id)}>{item =>
                    <TaskRow item={{ taskTitle: item.taskTitle, resultReceived: item.stage === "received",
                      taskStatus: item.stage === "delivered" ? "COMPLETED" : item.stage === "failed" ? "FAILED" : undefined }} />
                  }</For>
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
            {liveProcess(() => traceLayout().tail)}
            <Show when={dot() && w.dotActivity()?.agentId === w.agent()?.id}><DotConnection state={w.dotActivity()} /></Show>
            <Show when={w.run()}>
              {(r) => (
                <>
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
            <For each={approvals().filter(({ id }) => !approvalMessageIds().has(id))}>
              {(a) => (
                <div class="turn message-turn assistant">
                  <ApprovalCard approval={a} disabled={!!offlineHost()} resolved={w.recordApprovalDecision} />
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
      <div class="chat-dock">
      <Show when={disconnected() || w.sendConnectionFailed() || w.remoteHistoryStatus()}>
        <div class="chat-connection-notice" role="status">
          <Show when={disconnected() || w.sendConnectionFailed()}><WifiOff size={16} aria-hidden="true" /></Show>
          <Show when={disconnected()}>
            <span class="chat-connection-host">
              <Show when={offlineHost()} fallback={t("正在重连", "Reconnecting")}>{(host) =>
                <><span data-hint={host().name}>{host().name}</span> · {hostConnectionLabel(host())}</>
              }</Show>
            </span>
          </Show>
          <Show when={w.sendConnectionFailed()} fallback={
            <Switch>
              <Match when={w.remoteHistoryStatus()}>
                <span>{t("正在显示已保存的消息", "Showing saved messages")}</span>
                <Switch>
                  <Match when={w.remoteHistoryStatus() === "retrying"}><span>{t("暂时无法刷新，正在自动重试", "Could not refresh. Retrying automatically")}</span></Match>
                  <Match when={w.remoteHistoryStatus() === "failed"}><span>{t("刷新消息失败", "Could not refresh messages")}</span></Match>
                </Switch>
              </Match>
            </Switch>
          }>
            <span>{t("未收到发送确认，草稿已保留。", "Could not confirm delivery. Your draft was kept.")}</span>
          </Show>
        </div>
      </Show>
      <Show when={p.active && !imageMode() && w.id() && !dot() && !disconnected() && !parseWorkspaceItemId(w.id()) && w.threadFor(w.id())?.kind==="main"}>
        <AutomaticWakeBanner revision={w.revision()} running={!!w.running()} />
      </Show>
      <Show when={!execution() && w.sending() && !w.stopping()}>
        <div class="composer-activity" role="status">{t("发送中…", "Sending…")}</div>
      </Show>
      <Show when={w.queuedPrompts().length}>
        <ul class="queued-chat-prompts" aria-label={t("待处理的消息", "Pending messages")} aria-live="polite">
          <For each={w.queuedPrompts()}>{(entry) => <li classList={{"pending-steer":entry.deliveryUnknown}}>
            <Show when={!mainChat() && entry.status === "queued" && entry.steerRunId}><small>{entry.steerUnsupported ? t("追加被拒，已排队","Steer declined, queued") : t("排队中", "Queued")}</small></Show>
            <span title={entry.content}>{entry.content.trim() || t(`${entry.artifacts.length} 个附件`, `${entry.artifacts.length} attachments`)}</span>
            <Show when={!mainChat() && entry.status === "queued" && !w.stopping() && entry.steerRunId} fallback={<small><Switch>
              <Match when={entry.status === "queued" && mainChat()}>
                {t("当前回复结束后优先处理", "Up next after the current reply")}
              </Match>
              <Match when={entry.status === "queued" && entry.steerUnsupported}>
                {t("追加不可用，当前回复结束后处理", "Steering unavailable. Queued for after this reply.")}
              </Match>
              <Match when={entry.status === "queued"}>{t("等待当前回复结束", "Waiting for the current reply")}</Match>
              <Match when={entry.deliveryUnknown}>{t("追加结果待核对，不会自动重发", "Verify delivery. No automatic retry.")}</Match>
              <Match when={entry.status === "failed"}>{t("消息未处理", "Message could not be processed")}</Match>
              <Match when={entry.status === "cancelled"}>{t("已取消", "Cancelled")}</Match>
            </Switch></small>}>
              {(runId) => <button type="button" disabled={w.queueActions().has(entry.id)}
                onClick={() => void w.steerQueued(entry.id, runId()).catch(w.report)}>
                <ArrowUp size={13} aria-hidden="true" />
                {w.queueActions().get(entry.id) === "steer" ? t("追加中…", "Sending…") : t("改为追加", "Send now")}
              </button>}
            </Show>
            <Show when={entry.deliveryUnknown && writable()}>
              <button type="button" disabled={w.queueActions().has(entry.id)}
                onClick={() => void w.resolveSteer(entry.id,true).catch(w.report)}>{t("已收到","Received")}</button>
              <button type="button" disabled={w.queueActions().has(entry.id)}
                onClick={() => void w.resolveSteer(entry.id,false).catch(w.report)}>{t("确认未收到，排队","Not received, queue")}</button>
            </Show>
            <Show when={entry.status === "queued" && writable()}>
              <button type="button" disabled={w.queueActions().has(entry.id)}
                onClick={() => void w.withdrawQueued(entry.id).catch(w.report)}>
                {w.queueActions().get(entry.id) === "withdraw" ? t("撤回中…", "Withdrawing…") : t("撤回", "Withdraw")}
              </button>
            </Show>
          </li>}</For>
        </ul>
      </Show>
      <Show when={writable()} fallback={
        <Show when={w.threadFor(w.id())?.archivedAt} fallback={<p class="thread-readonly muted">{t("在群聊页面发送消息。", "Send messages from the channel.")}</p>}>
          <div class="thread-readonly composer-archived">
            <Archive size={16} aria-hidden="true" />
            <span>{t("恢复工作区后可以继续发消息。", "Reopen the workspace to continue.")}</span>
            <button type="button" onClick={() => void w.updateWorkspaceArchive(w.id(), { archived: false }).catch(w.report)}>
              {t("恢复工作区", "Reopen workspace")}
            </button>
          </div>
        </Show>
      }>
      <Show when={execution()}>{(state) =>
        <div class="composer-activity" role="status">
          <Avatar agent={w.agent()} size="tiny" state={state()} />
          <span class="composer-activity-label">{executionLabel()}</span>
        </div>
      }</Show>
      <form
        class="composer"
        classList={{ "composer-stacked": !!w.replyTo() || w.attachments().length > 0 }}
        onSubmit={(e) => {
          e.preventDefault();
          scrolling.state.follow = true;
          scrolling.state.scrollInputUntil = 0;
          mentions.dismiss();
          void w.send(p.chatStarted, sendMode());
        }}
      >
        <input
          class="file-input"
          ref={picker}
          type="file"
          multiple
          accept="image/*,text/*,.md,.csv,.json,.yaml,.yml,.log"
          onChange={(e) => void attach(Array.from(e.currentTarget.files ?? []))}
        />
        <mentions.Menu />
        <Show when={w.replyTo()}>{(target) => (
          <div class="composer-reply">
            <ReplyPreview author={author(target().message)}
              content={target().partIndex === undefined ? messageText(target().message) : target().partContent ?? ""}
              jump={() => jump(target().message.id, target().partIndex)}
              cancel={() => { w.writeReply(); surface().focus(); }} />
          </div>
        )}</Show>
        <Show when={w.attachments().length}>
          <div class="composer-files">
            <For each={w.attachments()}>{(file) => <DraftAttachment file={file} open={() => openImage({ file })}
              remove={() => { w.removeAttachment(file); surface().focus(); }} />}</For>
          </div>
        </Show>
        <textarea
          ref={(element) => {
            editor = element;
            createRenderEffect(() => {
              const value = w.draft();
              if (element.value !== value) element.value = value;
            });
            fitChatEditor(element, w.draft);
            if (linuxNative) trackDraftDeletions(element, w.draftKey, w.draft);
          }}
          rows={1}
          aria-label={t("消息", "Message")}
          aria-autocomplete="list"
          aria-controls={mentions.controls()}
          aria-activedescendant={mentions.activeOption()}
          placeholder={w.workspaceTitle()
            ? t("在「" + w.workspaceTitle() + "」中发消息", "Message in " + w.workspaceTitle())
            : t("发消息给", "Message") + " " + (w.agent()?.name || "ENTRA")}
          {...editorEvents}
        />
        <div ref={(element) => {
          inline = element;
          inline.hidden = true;
          syncInline = inlineDraft(editor, inline, w.draft, w.agents);
        }} class="inline-draft" contenteditable="plaintext-only" role="textbox" aria-multiline="true"
          aria-label={t("消息", "Message")} aria-autocomplete="list" aria-controls={mentions.controls()}
          aria-activedescendant={mentions.activeOption()} {...editorEvents} />
        <div class="composer-toolbar">
          <IconButton class="plus" icon={Plus} label={t("附加文件", "Attach a file")} onClick={() => picker.click()} />
          <Show when={showStop()} fallback={
            <button type="submit" class="send" aria-label={sendLabel()} data-hint={sendHint()}
              disabled={!hasContent() || w.sendBusy() || !w.agent() || pendingConversation()}>
              <ArrowUp size={17} aria-hidden="true" />
            </button>
          }>
            <button type="button" class="stop" aria-label={stopLabel()} data-hint={stopLabel()} aria-busy={w.stopping() || undefined}
              disabled={w.stopping()} onClick={() => void w.cancel().catch(w.report)}>
              <Show when={w.stopping()} fallback={<Square size={17} aria-hidden="true" />}>
                <LoaderCircle size={17} class="run-spinner" aria-hidden="true" />
              </Show>
            </button>
          </Show>
          <Show when={w.id() && !dot()}><UsageRing id={w.id()} running={w.running()} updated={w.chat()?.updatedAt} usage={w.usage} /></Show>
        </div>
      </form>
      </Show>
      </div>
      <Show when={artifact()} keyed>
        {(item) => <ArtifactPreview item={item} close={() => setArtifact(undefined)} />}
      </Show>
      <Show when={editing()} keyed>{(message) =>
        <ReprocessMessage message={message} close={() => setEditing(undefined)} submit={w.reprocess} />
      }</Show>
    </main>
    <Show when={assistantChat()} keyed>{(entry) => (
      <AssistantChatPane conversationId={entry.conversationId} messageId={entry.messageId} agents={w.agents()} report={w.report}
        revision={w.revision()}
        close={() => {
          setAssistantChat(undefined);
          queueMicrotask(() => entry.trigger.focus({ preventScroll: true }));
        }} />
    )}</Show>
    </div>
  );
}


function ReprocessMessage(p: { message: Message; close(): void; submit(message: Message, content: string): Promise<void> }) {
  const title = () => t("编辑并重新处理", "Edit and reprocess");
  const [content, setContent] = createSignal(p.message.content);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!content().trim() || busy()) return;
    setBusy(true);
    setError("");
    try {
      await p.submit(p.message, content().trim());
      p.close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={title()} close={() => { if (!busy()) p.close(); }}>
    <form onSubmit={submit}>
      <label class="field">{t("消息", "Message")}
        <textarea rows={5} value={content()} onInput={(event) => setContent(event.currentTarget.value)} autofocus disabled={busy()} />
      </label>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <div class="form-footer">
        <button type="button" onClick={p.close} disabled={busy()}>{t("取消", "Cancel")}</button>
        <button class="primary" disabled={!content().trim() || busy()}>{t("重新处理", "Reprocess")}</button>
      </div>
    </form>
  </Modal>;
}
