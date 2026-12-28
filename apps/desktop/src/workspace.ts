import { createDotActivity } from "./dot-activity";
import { createRemoteRecords } from "./remote-records";
import { createUsageStore } from "./usage-store";
import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { createRuntimeCatalog } from "./runtime-catalog";
import {
  A2uiSurfaceSchema,
  ApprovalSchema,
  ReplyPositionSchema,
  MessageSchema,
  maxChatAttachmentBytes,
  maxChatAttachmentTotalBytes,
  maxChatAttachments,
  type QueuedChatPrompt,
  parseWorkspaceItemId,
  TaskEventSchema,
  TraceMetricsSchema,
  TraceStepSchema,
  type A2uiSurface,
  type Agent,
  type Approval,
  type Conversation,
  type ConversationRuntime,
  type ConversationThread,
  type Message,
  type ProviderProfile,
  type TaskEvent,
  type TraceMetrics,
  type TraceStep,
} from "@entra/contracts";
import { createStore, reconcile } from "solid-js/store";
import { ApiError, RemoteHostConnectionError, api, apiAt, submissionProtocol, followJournal, linuxNative, notifyBackground, requestId, type Cursor } from "./api";
import { createMessageMarks } from "./message-marks";
import { notificationMode, quietNight, read, save, savedNotificationDenial, t } from "./preferences";
import { createRemoteChatCache, type ChatHistory } from "./remote-chat-cache";
import { createRunnerUpdates } from "./runner-updates";
import { addressWorkspaceData, setLocalWorkspaceHost, workspaceAddress, type WorkspaceDirectory } from "./workspace-address";

export type LiveRun = {
  id: string;
  startedAt: string;
  parts: ReadonlyMap<string, { messageId?: string; stepEnd: number; content: string; createdAt: string; afterMessageSeq?: number }>;
  userBoundaries: ReadonlyMap<string, number>;
  stepIndexes: Map<string, number>;
  steps: (TraceStep & { hasDetail?: boolean; revision?: number })[];
  surfaces: A2uiSurface[];
  metrics?: TraceMetrics;
  finished?: boolean;
};

type PendingPrompt = { key: string; target: string; runId: string; followUp: boolean; dispatched: boolean; stopped: boolean };

export function encodeAttachment(file: File) {
  return new Promise<{ name: string; mimeType: string; bytes: string }>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve({ name: file.name, mimeType: file.type || "application/octet-stream",
      bytes: String(reader.result).split(",", 2)[1] });
    reader.readAsDataURL(file);
  });
}

const noChats: readonly Conversation[] = [];
const emptyHistory: ChatHistory = { messages: [] };
const remoteCatchupDelays = [200, 400, 800, 1600, 3200] as const;
const positiveSeq = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0;
const latestVisibleSeq = (messages: readonly Message[]) =>
  messages.reduce((max, item) => Math.max(max, positiveSeq(item.seq)), 0);
type ChatPreview = { seq?: number; content: string; attachmentCount: number };
type AlertTarget = {messageId: string; seq: number; version: number};
export type Notice = AlertTarget & { read?: boolean; candidates?: {standard?: AlertTarget; active?: AlertTarget} };
type ChatIndex = {
  notifications?: Record<string, Notice>;
  conversations: Conversation[]; threads?: ConversationThread[]; waitingConversationIds?: string[]; replySeqs?: Record<string, number>;
  previews?: Record<string, ChatPreview>; maxSeq?: number; journalGeneration?: string;
};
type HistorySync = "saved" | "retrying" | "failed";
type ReplyReference = { replyToMessageId: string; replyToPartIndex?: number };
type AgentProfileChanges = Partial<Pick<Agent, "name" | "avatarId" | "avatarDesign">>;
export type AgentCreation = { agent: Agent; conversation?: Conversation; thread?: ConversationThread };

function readReplyReference(value?: string): ReplyReference | undefined {
  if (!value) return;
  if (!value.startsWith("{")) return { replyToMessageId: value };
  try {
    const { replyToMessageId, replyToPartIndex } = JSON.parse(value);
    if (typeof replyToMessageId === "string" && Number.isSafeInteger(replyToPartIndex) && replyToPartIndex >= 0) {
      return { replyToMessageId, replyToPartIndex };
    }
  } catch { /* Ignore an invalid saved reference. */ }
}

function readReplyMarks(key: string): Record<string, number> | undefined {
  try {
    const value: unknown = JSON.parse(read(key) ?? "null");
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).filter(([, seq]) => Number.isSafeInteger(seq) && seq > 0));
    }
  } catch {
    // A malformed preference is replaced by the next journal snapshot.
  }
}

export function createAlerts(source: "channels" | "conversations", active: () => string | undefined, select: (id: string) => void) {
  // A click may already be queued when the OS replaces a banner. Keep the
  // target stable only while the same thread stays continuously unread.
  const alerts = new Map<string, { banner: Notification }>();
  const tried = new Map<string,string>();
  const client = read("notificationClient") ?? requestId();
  save("notificationClient",client);
  let notifications: Record<string, Notice> = {};
  let closed = false;
  onCleanup(() => {
    closed = true;
    for (const target of alerts.values()) target.banner.close();
  });
  return (index: Record<string, Notice>) => {
    const mode = notificationMode();
    // Keep the index intact for badge counts and read receipts. Older hosts
    // expose only the latest message, without per-mode targets.
    notifications = {};
    for (const [thread, notice] of Object.entries(index)) {
      const item = notice.candidates
        ? mode === "active" ? notice.candidates.active : notice.candidates.standard
        : notice;
      if (item && !notice.read) notifications[thread] = item;
    }
    for (const [thread,target] of alerts) {
      if (!notifications[thread] || notifications[thread].read || notificationMode()==="quiet") {
        alerts.delete(thread);
        target.banner.close();
      }
    }
    for (const [thread,item] of Object.entries(notifications)) {
      if (mode==="quiet" || item.read || tried.get(thread)===item.messageId) continue;
      tried.set(thread,item.messageId);
      const path=source+"/"+encodeURIComponent(thread)+"/notifications/delivery";
      const foreground=()=>!document.hidden && document.hasFocus() && active()===thread;
      const input={messageId:item.messageId,version:item.version,client,mode,foreground:foreground(),
        zone:Intl.DateTimeFormat().resolvedOptions().timeZone,...(quietNight()?{start:1320,end:480}:{})};
      void api<{decision:string}>(path,"POST",input).then(async ({decision})=>{
        if (decision!=="deliver") return;
        const current=()=>!closed && notifications[thread]?.messageId===item.messageId && !notifications[thread].read;
        let result="suppressed";
        if (current() && !foreground() && notificationMode()===mode && quietNight()===(input.start!==undefined)) {
          if (typeof Notification==="undefined") result="unsupported";
          else if (savedNotificationDenial() || Notification.permission!=="granted") result="denied";
          else try {
            const previous = alerts.get(thread);
            previous?.banner.close();
            // WebKitGTK can transfer a closing banner's D-Bus ID by tag.
            // Its delayed NotificationClosed then unregisters the new action.
            // We already close the previous banner explicitly above.
            const alert = new Notification("ENTRA", {
              body:t("有新的助手消息","New assistant message"),
              ...(linuxNative ? {} : {tag:source+"/"+thread}),
            });
            const target = previous ?? { banner: alert };
            target.banner = alert;
            alerts.set(thread, target);
            alert.onclick = () => {
              const valid = !closed && alerts.get(thread) === target && !!notifications[thread] && !notifications[thread].read;
              const trace = linuxNative && read("notificationTrace") === "1";
              if (trace) console.debug("Notification click", {valid, replaced: target.banner !== alert, focused: document.hasFocus()});
              if (valid) {
                alerts.delete(thread);
                select(thread);
                target.banner.close();
                // GTK presents the window with the timestamp of the native click.
                if (!linuxNative) {
                  try { window.focus(); } catch { /* The window manager may refuse activation. */ }
                }
                if (trace) requestAnimationFrame(() => console.debug("Notification navigation", {
                  selected: active() === thread, focused: document.hasFocus(),
                }));
              }
            };
            result="shown";
          } catch {result="failed";}
        }
        await api(path,"POST",{...input,result});
      }).catch(()=>{if(tried.get(thread)===item.messageId) tried.delete(thread);});
    }
  }
}

export function createWorkspace(scope: string, restartingDaemon: () => boolean,
  openChat: (id: string) => void, viewingChat: () => boolean) {
  const [directory, setDirectory] = createSignal<WorkspaceDirectory>();
  const [remoteIndexes, setRemoteIndexes] = createSignal(new Map<string, ChatIndex>());
  // Keep acknowledged creations visible while the peer's cached roster and chat index catch up.
  const remoteCreations = new Map<string, Required<AgentCreation> & { hostId: string }>();
  const remoteReads = new Map<string, Promise<ChatIndex>>();
  const remoteCursors = new Map<string, Cursor>();
  const histories = new Map<string, ChatHistory>();
  // Protect only the most recent handoff in each cached, unpaged transcript.
  // Keep identities, never a second copy of the body.
  let handoffs = new WeakMap<ChatHistory, { runId: string; ids: Set<string> }>();
  const remoteRecords = createRemoteRecords(scope);
  const remoteCache = createRemoteChatCache(scope);
  const usage = createUsageStore(scope);
  const historyRequests = new Map<string, number>();
  const [historySync, writeHistorySync] = createStore<Partial<Record<string, HistorySync>>>({});
  const setHistorySync = (conversationId: string, status: HistorySync | undefined) => writeHistorySync(conversationId, status);
  const hostFor = (id: string) => {
    const data = directory();
    if (!data) return;
    const address = parseWorkspaceItemId(id);
    return data.hosts.find((host) => host.id === (address?.hostId ?? data.hostId));
  };
  const [pendingModels, setPendingModels] = createSignal(new Map<string, ConversationRuntime | null>());
  const runtimeSaving = (key?: string) => !!key && pendingModels().has(key);
  const [savedAgents, setAgents] = createSignal<Agent[]>([]);
  const agents = createMemo(() => savedAgents().map(row => {
    const pending = pendingModels().get(row.id);
    return pending ? { ...row, ...pending } : row;
  }));
  const profileWrites = new Map<string, Promise<void>>();
  const [providers, setProviders] = createSignal<ProviderProfile[]>([]);
  const runtimeCatalog = createRuntimeCatalog(providers);
  const runnerUpdates = createRunnerUpdates(refresh, (error) => report(error));
  const [savedChats, setChats] = createSignal<Conversation[]>([]);
  const chats = createMemo(() => savedChats().map(row => runtimeSaving(row.id)
    ? { ...row, runtimeOverride: pendingModels().get(row.id) } : row));
  const [threads, setThreads] = createSignal<Record<string, ConversationThread>>({});
  const threadFor = (id: string) => threads()[id];
  const temporaryWorkspace = (id: string) => {
    const thread = threadFor(id);
    return thread?.kind === "side" && thread.workspaceOrigin === "bot" && thread.autoArchive !== false;
  };
  const chatsByAgent = createMemo(() => {
    const groups = new Map<string, Conversation[]>();
    for (const chat of chats()) {
      const group = groups.get(chat.agentId);
      if (group) group.push(chat);
      else groups.set(chat.agentId, [chat]);
    }
    return groups;
  });
  function mainChatFor(agentId: string) {
    return chatsByAgent().get(agentId)?.find((chat) => threadFor(chat.id)?.kind === "main");
  }
  function chatTitle(chat: Conversation) {
    return threadFor(chat.id)?.kind === "main"
      ? agents().find(({ id }) => id === chat.agentId)?.name ?? chat.title
      : chat.title;
  }
  function chatsFor(agentId: string, includeTemporary = false) {
    return (chatsByAgent().get(agentId) ?? noChats).filter((chat) => {
      const thread = threadFor(chat.id);
      if (!includeTemporary && temporaryWorkspace(chat.id)) return false;
      if (chat.id === id() || !thread) return true;
      return !thread.archivedAt && (thread.kind === "main" || thread.kind === "side");
    });
  }
  const lastChatKey = (agentId: string) => `${scope}.lastChat.${agentId}`;
  function remoteIndexPending(agentId: string) {
    const address = parseWorkspaceItemId(agentId);
    return !!address && !remoteIndexes().has(address.hostId);
  }
  function lastChatFor(agentId: string) {
    const selected = read(lastChatKey(agentId));
    const available = (chatsByAgent().get(agentId) ?? noChats).filter(({ id }) => {
      const entry = threadFor(id);
      return !temporaryWorkspace(id) && !entry?.archivedAt && entry?.kind !== "task" && entry?.kind !== "channel";
    });
    return selected === "" && !parseWorkspaceItemId(agentId) ? undefined : available.find(({ id }) => id === selected)
      ?? available.find(({ id }) => threadFor(id)?.kind === "main") ?? available[0];
  }
  const replyMarksKey = `${scope}.readReplies`;
  const messageMarks = createMessageMarks(scope);
  const [readReplies, setReadReplies] = createSignal(readReplyMarks(replyMarksKey));
  const [replySeqs, setReplySeqs] = createSignal<Record<string, number>>({});
  const [previews, setPreviews] = createSignal<Record<string, ChatPreview>>({});
  const previewFor = (conversationId: string) => previews()[conversationId];
  const unread = (conversationId: string) => Boolean(messageMarks.unread(conversationId))
    || (replySeqs()[conversationId] ?? 0) > (readReplies()?.[conversationId] ?? 0);
  const [id, setId] = createSignal(read(`${scope}.conversation`) || "");
  const [historyChecked, setHistoryChecked] = createSignal(false);
  const [historyLoaded, setHistoryLoaded] = createSignal(false);
  const [historyState, setHistoryState] = createStore<ChatHistory>({ messages: [], replyParts: {} });
  const messages = () => historyState.messages;
  const queuedPrompts = () => historyState.queuedPrompts ?? [];
  function remoteHistoryStatus(): HistorySync | undefined {
    if (!messages().length || !parseWorkspaceItemId(id())) return;
    return hostFor(id())?.online === false ? "saved" : historySync[id()];
  }
  const replyParts = (messageId: string) => historyState.replyParts?.[messageId];
  const replyPosition = (messageId: string) => historyState.replyPositions?.[messageId];
  const canReplyToParts = () => historyState.canReplyToParts === true;
  const setHistory = ({
    messages, pageStart, traceRefs, promptFailures = {}, approvals = [], executionVersion, taskRows, queuedPrompts = [], replyParts = {}, replyPositions = {}, replyTargets = {}, canReplyToParts = false, editableMessageId,
  }: ChatHistory) => setHistoryState(reconcile({ messages, pageStart, traceRefs, promptFailures, approvals, executionVersion, taskRows, queuedPrompts, replyParts, replyPositions, replyTargets, canReplyToParts, editableMessageId }));
  // Consume the journal synchronously, but render at most one stream snapshot per frame.
  // Start, finish, removal and reset publish immediately, even in a hidden window.
  type LiveIndex = Record<string, LiveRun>;
  let currentRuns: LiveIndex = {};
  const [live, publishRuns] = createSignal<LiveIndex>(currentRuns);
  let streamFrame: number | undefined;
  function setLive(change: LiveIndex | ((previous: LiveIndex) => LiveIndex), defer = false) {
    currentRuns = typeof change === "function" ? change(currentRuns) : change;
    if (defer) {
      streamFrame ??= requestAnimationFrame(() => {
        streamFrame = undefined;
        publishRuns(currentRuns);
      });
    } else {
      if (streamFrame !== undefined) cancelAnimationFrame(streamFrame);
      streamFrame = undefined;
      publishRuns(currentRuns);
    }
  }
  const [approvals, setApprovals] = createSignal<Record<string, Approval>>({});
  const [inputRequests, setInputRequests] = createSignal(new Set<string>());
  const waitingChats = createMemo(() => new Set([
    ...inputRequests(), ...Object.values(approvals()).map((item) => item.conversationId),
  ]));
  const [approvalDecisions, setApprovalDecisions] = createSignal<Record<string, Exclude<Approval["status"], "pending"> | undefined>>({});
  const storedApprovals = createMemo(() => new Map(historyState.approvals?.map((item) => [item.id, item])));
  const approvalFor = (id: string) => storedApprovals().get(id) ?? approvals()[id];
  const [error, setError] = createSignal("", { equals: false });
  const [online, setOnline] = createSignal(false);
  const dotActivity = createDotActivity(() => online()
    ? agents().find(a => a.providerId === "external-dot-mcp" && !parseWorkspaceItemId(a.id))?.id : undefined);
  const [loaded, setLoaded] = createSignal(false);
  const [revision, setRevision] = createSignal(0);
  const [pending, setPending] = createSignal<PendingPrompt>();
  const [stops, setStops] = createSignal<ReadonlySet<string>>(new Set());
  const [draftFiles, setDraftFiles] = createSignal<Record<string, File[]>>({});
  const [failedSendDraft, setFailedSendDraft] = createSignal<string>();
  const [draft, setDraft] = createSignal("");
  const [savedReply, setSavedReply] = createSignal<string>();
  const replyReference = createMemo(() => readReplyReference(savedReply()));
  const replyTo = createMemo(() => {
    const target = replyReference();
    if (!target) return;
    const message = messages().find(({ id }) => id === target.replyToMessageId);
    if (!message) return;
    const index = target.replyToPartIndex;
    return { message, partIndex: index, partContent: index === undefined ? undefined : replyParts(message.id)?.[index] };
  });
  const [draftAgent, setDraftAgent] = createSignal(read(`${scope}.draftAgent`) || "");
  const chat = createMemo(() => chats().find((row) => row.id === id()));
  const agent = createMemo(() => {
    const owner = chat()?.agentId;
    if (parseWorkspaceItemId(id())) return agents().find((row) => row.id === owner);
    return agents().find((row) => row.id === (owner || draftAgent())) ?? agents()[0];
  });
  const archivedChats = createMemo(() => (chatsByAgent().get(agent()?.id ?? "") ?? noChats).filter((chat) => {
    const thread = threadFor(chat.id);
    return !temporaryWorkspace(chat.id) && thread?.archivedAt && (thread.kind === "main" || thread.kind === "side");
  }));
  const run = createMemo(() => live()[id()]);
  // Keep the conversation picker independent of tool details and text deltas.
  const liveStatus = createMemo(() => new Map(Object.entries(live()).map(([key, run]) =>
    [key, run.finished ? "done" : run.parts.size || run.steps.length || run.surfaces.length ? "working" : "thinking"] as const
  )), undefined, { equals: (a, b) => !!a && a.size === b.size && [...b].every(([key, value]) => a.get(key) === value) });
  const isRunning = (chat: Conversation) => {
    const status = liveStatus().get(chat.id);
    return status ? status !== "done" : Boolean(chat.activeRunId);
  };
  const [reactions, setReactions] = createSignal<Record<string, "success" | "error">>({});
  const reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function reactToRun(key: string, result?: "success" | "error") {
    if (!result && !reactionTimers.has(key)) return;
    clearTimeout(reactionTimers.get(key));
    reactionTimers.delete(key);
    setReactions((previous) => {
      const next = { ...previous };
      if (result) next[key] = result;
      else delete next[key];
      return next;
    });
    if (result) reactionTimers.set(key, setTimeout(() => reactToRun(key), 2450));
  }

  // The list, header and profile represent the assistant across chats. Only
  // conversation-specific surfaces (such as the composer) pass a conversation.
  function avatarState(owner = agent(), conversation?: Conversation) {
    if (!owner || !online() || hostFor(owner.id)?.online === false || owner.status === "paused") return "sleep";
    // Channel threads stay out of the private conversation picker, but contribute
    // to the same Bot's activity wherever its avatar appears.
    const items = conversation ? [conversation] : (chatsByAgent().get(owner.id) ?? noChats).filter(item => {
      const thread = threadFor(item.id);
      return !thread?.archivedAt && thread?.kind !== "task";
    });
    if (items.some(({ id }) => waitingChats().has(id))) return "waiting";
    if (!conversation && owner.providerId === "external-dot-mcp") {
      const dot = dotActivity();
      if (dot?.agentId === owner.id && dot.entries.some(entry => entry.status === "IN_PROGRESS")) return "working";
    }
    const outcome = reactions();
    const active = items.find((item) => isRunning(item) && !outcome[item.id]);
    if (active) {
      return liveStatus().get(active.id) === "working" ? "working" : "thinking";
    }
    for (const item of items) if (outcome[item.id]) return outcome[item.id];
    return "idle";
  }

  const portraitStates = createMemo(() => new Map(agents().map(owner => [owner.id, avatarState(owner)] as const)));
  const avatarStateFor = (id: string) => portraitStates().get(id);

  const running = createMemo(() => {
    const current = run();
    return current ? !current.finished : Boolean(chat()?.activeRunId);
  });
  let historyRequest = 0,
    indexRequest = 0,
    selectionVersion = 0,
    disposed = false;
  let stopJournal: (() => void) | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let remoteTimer: ReturnType<typeof setInterval> | undefined;
  let remotePoll = false;
  let selectionWrite = Promise.resolve<unknown>(undefined);
  const report = (e: unknown) => {
    if (!disposed && !(e instanceof RemoteHostConnectionError)) setError(e instanceof Error ? e.message : String(e));
  };
  type SideDraft = { parentId: string; title: string; key: string; runtime?: ConversationRuntime | null };
  const [sideDraft, setSideDraft] = createSignal<SideDraft>();
  const draftKey = () => {
    const workspace = sideDraft();
    const key = workspace ? `workspace.${workspace.key}` : id() || `new.${agent()?.id || ""}`;
    return `${scope}.draft.${key}`;
  };
  const pendingHere = () => {
    const entry = pending();
    return entry && (entry.key === draftKey() || (entry.target && entry.target === id())) ? entry : undefined;
  };
  const attachments = () => draftFiles()[draftKey()] ?? [];
  function addAttachment(file: File, key = draftKey()) {
    const files = draftFiles()[key] ?? [];
    if (!file.size || file.size > maxChatAttachmentBytes) {
      const limit = maxChatAttachmentBytes / (1024 * 1024);
      throw Error(t(`请选择 ${limit} MB 以内的非空文件`, `Choose a nonempty file up to ${limit} MB`));
    }
    if (files.length >= maxChatAttachments) {
      throw Error(t(`每条消息最多添加 ${maxChatAttachments} 个附件`, `A message can have up to ${maxChatAttachments} files`));
    }
    if (files.reduce((total, item) => total + item.size, file.size) > maxChatAttachmentTotalBytes) {
      const limit = maxChatAttachmentTotalBytes / (1024 * 1024);
      throw Error(t(`附件总大小不能超过 ${limit} MB`, `Combined attachments must be ${limit} MB or less`));
    }
    setDraftFiles((previous) => ({ ...previous, [key]: [...files, file] }));
  }
  function removeAttachment(file: File, key = draftKey()) {
    const files = draftFiles()[key]?.filter((item) => item !== file) ?? [];
    setDraftFiles((previous) => {
      const next = { ...previous };
      if (files.length) next[key] = files;
      else delete next[key];
      return next;
    });
  }
  let notifications: NonNullable<ChatIndex["notifications"]> = {};
  const syncAlerts = createAlerts("conversations", () => viewingChat() ? id() : undefined, openChat);
  const reading = new Set<string>();
  function markRead(conversationId: string, seq: number) {
    const notification = notifications[conversationId];
    if (notification && !notification.read && notification.seq <= seq && !reading.has(notification.messageId)) {
      const {messageId}=notification;
      reading.add(messageId);
      void api(`conversations/${encodeURIComponent(conversationId)}/notifications/read`,"POST",{messageId})
        .then(()=>{notification.read=true;},()=>{}).finally(()=>reading.delete(messageId));
    }
    const previous = readReplies();
    if (!previous || seq <= (previous[conversationId] ?? 0)) return;
    const stored = readReplyMarks(replyMarksKey);
    const next = { ...previous, ...stored, [conversationId]: Math.max(seq, stored?.[conversationId] ?? 0) };
    setReadReplies(next);
    save(replyMarksKey, JSON.stringify(next));
  }
  function writeDraft(value: string) {
    setDraft(value);
    if (!sideDraft()) save(draftKey(), value || null);
  }
  function writeReply(messageId?: string, partIndex?: number) {
    const value = messageId && partIndex !== undefined
      ? JSON.stringify({ replyToMessageId: messageId, replyToPartIndex: partIndex }) : messageId;
    setSavedReply(value);
    save(`${draftKey()}.reply`, value ?? null);
  }
  let executionRefresh: ReturnType<typeof setTimeout> | undefined;
  const remoteHistoryPending = new Map<string, { again: boolean; forced: boolean; promise: Promise<void> }>();
  type RemoteCatchup = { hostId: string; conversationId: string; targetSeq: number; attempt: number; timer?: ReturnType<typeof setTimeout> };
  let remoteCatchup: RemoteCatchup | undefined;
  const remoteExpectedSeq = (conversationId: string) => {
    const peer = parseWorkspaceItemId(conversationId);
    const index = peer && remoteIndexes().get(peer.hostId);
    return index ? Math.max(positiveSeq(index.previews?.[conversationId]?.seq), positiveSeq(index.replySeqs?.[conversationId])) : 0;
  };
  function stopRemoteCatchup(conversationId?: string) {
    if (!remoteCatchup || (conversationId !== undefined && remoteCatchup.conversationId !== conversationId)) return;
    clearTimeout(remoteCatchup.timer);
    remoteCatchup = undefined;
  }
  function scheduleRemoteCatchup(conversationId: string, expectedSeq: number, options?: { immediate?: boolean; reset?: boolean }) {
    const peer = parseWorkspaceItemId(conversationId);
    if (disposed || !peer || conversationId !== id() || hostFor(conversationId)?.online === false || historySync[conversationId]) return;
    const actualSeq = latestVisibleSeq((histories.get(conversationId) ?? remoteCache.read(conversationId))?.messages ?? []);
    if (actualSeq >= expectedSeq) {
      stopRemoteCatchup(conversationId);
      return;
    }
    const same = !options?.reset && remoteCatchup?.hostId === peer.hostId
      && remoteCatchup.conversationId === conversationId && remoteCatchup.targetSeq >= expectedSeq;
    if (same) {
      if (remoteCatchup!.timer || remoteCatchup!.attempt >= remoteCatchupDelays.length) return;
    } else {
      stopRemoteCatchup();
    }
    if (historyRequests.has(conversationId)) {
      if (!same) remoteCatchup = { hostId: peer.hostId, conversationId, targetSeq: expectedSeq, attempt: 0 };
      return;
    }
    const attempt = same ? remoteCatchup!.attempt : 0;
    const immediate = Boolean(options?.immediate && attempt === 0);
    remoteCatchup = {
      hostId: peer.hostId, conversationId, targetSeq: expectedSeq, attempt: immediate ? 0 : attempt + 1,
      timer: setTimeout(() => {
        remoteCatchup!.timer = undefined;
        if (id() === conversationId && !historyRequests.has(conversationId)) void history(true).catch(report);
      }, immediate ? 0 : remoteCatchupDelays[attempt]),
    };
  }
  // Bound repair reads independently of ordinary refreshes and peer backoff.
  let repair: { conversation: string; attempt: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  function stopRepair() {
    clearTimeout(repair?.timer);
    repair = undefined;
  }
  function retryIncomplete(conversation: string): boolean {
    if (conversation !== id() || repair?.timer) return true;
    const attempt = repair?.attempt ?? 0;
    if (attempt >= 5) return false;
    repair = { conversation, attempt: attempt + 1, timer: setTimeout(() => {
      if (repair) repair.timer = undefined;
      if (!disposed && id() === conversation && !historyRequests.has(conversation)) void history(true).catch(report);
    }, 100 * 2 ** attempt) };
    return true;
  }
  const retryAfter = new Map<string, { delay: number; at: number }>();
  function history(background = false) {
    const target = id();
    if (!parseWorkspaceItemId(target)) return readHistory();
    if (background && (retryAfter.get(target)?.at ?? 0) > Date.now()) return Promise.resolve();
    const pending = remoteHistoryPending.get(target);
    if (pending && historyRequests.has(target)) {
      pending.again = true;
      if (!background) pending.forced = true;
      return pending.promise;
    }
    const job = { again: false, forced: false, promise: Promise.resolve() };
    remoteHistoryPending.set(target, job);
    job.promise = readHistory().finally(() => {
      if (remoteHistoryPending.get(target) !== job) return;
      remoteHistoryPending.delete(target);
      if (job.again && !disposed && target === id() && (job.forced || !historySync[target])) {
        if (job.forced) retryAfter.delete(target);
        return history(!job.forced);
      }
    });
    return job.promise;
  }
  async function readHistory() {
    const current = id(),
      request = ++historyRequest;
    if (!current) return;
    const peer = parseWorkspaceItemId(current);
    historyRequests.set(current, request);
    let cached = peer && (histories.get(current) ?? remoteCache.read(current));
    if (peer && !cached) {
      const local = await api<{ cached?: ChatHistory }>(`workspace/hosts/${peer.hostId}/chat-cache?conversation=${encodeURIComponent(peer.id)}`)
        .catch(() => undefined);
      if (disposed || historyRequests.get(current) !== request) return;
      if (local?.cached) {
        const saved = addressWorkspaceData(peer.hostId, local.cached);
        cached = saved;
        histories.set(current, saved);
        if (current === id()) batch(() => { setHistory(saved); setHistoryLoaded(true); });
      }
    }
    if (peer && hostFor(current)?.online === false) {
      historyRequests.delete(current);
      return;
    }
    const version = cached?.historyVersion;
    const suffix = peer ? "&historyVersion=" + (version && /^\d+-[a-f0-9]{64}$/u.test(version) ? version : "0") + "&limit=30" : "&compact=1";
    if (peer && historySync[current] === "saved") setHistorySync(current, undefined);
    let catchupSeq = 0;
    try {
      const delta = await api<ChatHistory & { from?: number; executionPending?: boolean }>(`conversations/${encodeURIComponent(current)}/messages?replyParts=1${suffix}`);
      if (disposed || historyRequests.get(current) !== request) return;
      // Acknowledged prompts may extend the cached prefix. Replace that tail with the authoritative delta.
      // A user may have paged backwards while this delta was in flight.
      const latest = histories.get(current);
      if (peer && latest && latest.historyVersion === version) cached = latest;
      const count = (delta.from ?? 0) - (cached?.pageStart ?? 0);
      const result = cached && delta.from && count >= 0 && count <= cached.messages.length && version?.startsWith(delta.from + "-") ? {
        ...delta, pageStart: cached.pageStart, messages: cached.messages.slice(0, count).concat(delta.messages),
        traceRefs: { ...cached.traceRefs, ...delta.traceRefs },
        replyParts: { ...cached.replyParts, ...delta.replyParts },
        replyPositions: { ...cached.replyPositions, ...delta.replyPositions },
        replyTargets: { ...cached.replyTargets, ...delta.replyTargets },
      } : delta;
      if (peer) {
        const existing = latest ?? cached;
        const existingSeq = existing ? latestVisibleSeq(existing.messages) : 0;
        const expectedSeq = remoteExpectedSeq(current);
        const mismatched = delta.messages.some((message) => message.conversationId !== current);
        const incomingSeq = mismatched ? -1 : latestVisibleSeq(result.messages);
        if (mismatched || incomingSeq < existingSeq) {
          catchupSeq = expectedSeq > existingSeq ? expectedSeq : 0;
          if (!catchupSeq) stopRemoteCatchup(current);
          return;
        }
        if (incomingSeq < expectedSeq) {
          catchupSeq = expectedSeq;
          if (existing && incomingSeq === existingSeq) {
            retryAfter.delete(current);
            setHistorySync(current, undefined);
            if (current === id()) setHistoryChecked(true);
            return;
          }
        } else {
          stopRemoteCatchup(current);
        }
      }
      // Request order does not imply snapshot order. Even an equal-length
      // snapshot may contain segment two while omitting the saved first one.
      // A local snapshot taken before the active prompt cannot replace its
      // transcript while the response is already visible.
      const live = currentRuns[current];
      if (!peer && live?.parts.size && latest) {
        const prompt = latest.messages.find(m => m.role === "user" && m.runId === live.id);
        if (prompt?.seq !== undefined && (result.messages.at(-1)?.seq ?? 0) < prompt.seq &&
            !result.messages.some(m => m.id === prompt.id)) {
          retryIncomplete(current);
          return;
        }
      }
      const handoff = !peer && latest && handoffs.get(latest);
      if (handoff) {
        const present = new Set(result.messages.filter(m => m.runId === handoff.runId && m.role === "assistant").map(m => m.id));
        if ([...handoff.ids].some(key => !present.has(key))) {
          retryIncomplete(current);
          return;
        }
        handoffs.set(result, handoff);
      }
      retryAfter.delete(current);
      histories.delete(current);
      histories.set(current, result);
      if (histories.size > 24) {
        const oldest = histories.keys().next().value!;
        histories.delete(oldest);
        setHistorySync(oldest, undefined);
      }
      batch(() => {
        if (peer && historySync[current]) setHistorySync(current, undefined);
        if (current === id()) {
          setHistory(result);
          setHistoryLoaded(true);
          setHistoryChecked(true);
        }
        // currentRuns includes deltas not yet published by the animation frame.
        // A same-run acknowledgement does not identify a saved stream segment.
        const streamed = currentRuns[current];
        if (streamed) {
          const saved = result.messages.filter(m => m.role === "assistant" && m.runId === streamed.id);
          const ids = new Set(saved.map(m => m.id));
          const parts = new Map(streamed.parts);
          const matched = handoff && handoff.runId === streamed.id ? handoff.ids : new Set<string>();
          for (const [key, part] of parts) {
            if (part.messageId) {
              if (!ids.has(part.messageId)) continue;
              matched.add(part.messageId);
            } else if (!streamed.finished || !saved.some(m => m.content === part.content)) continue;
            parts.delete(key);
          }
          if (!peer && matched.size) handoffs.set(result, { runId: streamed.id, ids: matched });
          const hasSavedTrace = result.messages.some(m => m.runId === streamed.id &&
            (Boolean(result.traceRefs?.[m.id]?.count) || m.traceSteps.length > 0));
          const waitingTrace = streamed.finished && !parts.size && streamed.steps.length > 0 && !saved.length && !hasSavedTrace;
          if (streamed.finished && !parts.size && !waitingTrace) clearLiveRun(current, streamed.id);
          else if (parts.size !== streamed.parts.size)
            setLive(previous => ({ ...previous, [current]: { ...streamed, parts } }));
          if (streamed.finished && (parts.size || waitingTrace)) {
            if (!retryIncomplete(current) && waitingTrace) clearLiveRun(current, streamed.id);
            return;
          }
        }
        if (repair?.conversation === current) stopRepair();
      });
      if (!peer && current === id()) {
        clearTimeout(executionRefresh);
        if (delta.executionPending === true) executionRefresh = setTimeout(() => {
          if (!disposed && current === id() && !historyRequests.has(current)) void history(true).catch(report);
        }, 750);
      }
      const conversation = peer && chats().find(({ id }) => id === current);
      if (conversation) remoteCache.remember(conversation, threadFor(current), result);
    } catch (error) {
      if (disposed || historyRequests.get(current) !== request) return;
      if (peer) {
        const transient = !(error instanceof ApiError) || error.status >= 500;
        if (transient) {
          const delay = Math.min(30_000, (retryAfter.get(current)?.delay ?? 500) * 2);
          retryAfter.set(current, { delay, at: Date.now() + delay });
        } else {
          stopRemoteCatchup(current);
        }
        setHistorySync(current, transient ? "retrying" : "failed");
        return;
      }
      throw error;
    } finally {
      const active = historyRequests.get(current) === request;
      if (active) historyRequests.delete(current);
      if (active && catchupSeq > 0 && !remoteHistoryPending.get(current)?.again) scheduleRemoteCatchup(current, catchupSeq);
    }
  }
  const [olderPending, setOlderPending] = createSignal("");
  const [olderFailed, setOlderFailed] = createSignal("");
  const hasOlder = () => (historyState.pageStart ?? 0) > 0;
  async function loadOlder() {
    const current = id();
    const existing = histories.get(current) ?? remoteCache.read(current);
    const before = existing?.messages[0]?.id;
    if (!existing?.pageStart || !before || olderPending() === current) return false;
    setOlderPending(current);
    setOlderFailed("");
    try {
      const page = await api<ChatHistory>(`conversations/${encodeURIComponent(current)}/messages?replyParts=1&historyVersion=${existing.historyVersion ?? "0"}&limit=30&before=${encodeURIComponent(before)}`);
      if (disposed || id() !== current) return false;
      const latest = histories.get(current) ?? remoteCache.read(current);
      if (!latest || latest.messages[0]?.id !== before) return false;
      if (page.pageStart === undefined || !page.messages.length || page.pageStart + page.messages.length !== latest.pageStart) {
        throw Error("Invalid history page");
      }
      const merged = {
        ...latest, pageStart: page.pageStart, messages: page.messages.concat(latest.messages),
        replyParts: { ...page.replyParts, ...latest.replyParts }, replyPositions: { ...page.replyPositions, ...latest.replyPositions },
        replyTargets: { ...page.replyTargets, ...latest.replyTargets },
        traceRefs: { ...page.traceRefs, ...latest.traceRefs },
      };
      histories.set(current, merged);
      setHistory(merged);
      return true;
    } catch (error) {
      if (!disposed && current === id()) {
        setOlderFailed(current);
        if (error instanceof ApiError && error.status === 409) void history().catch(report);
      }
      return false;
    } finally {
      if (olderPending() === current) setOlderPending("");
    }
  }
  function startSideDraft(parentId: string, title: string) {
    select("", agent()?.id, false, { parentId, title, key: requestId() });
  }
  function setSideDraftRuntime(key: string, runtime: ConversationRuntime | null) {
    setSideDraft((current) => current?.key === key ? { ...current, runtime } : current);
  }
  function select(value: string, forAgent?: string, remember = true, workspace?: SideDraft) {
    if (value !== id()) {
      stopRepair();
      stopRemoteCatchup();
    }
    selectionVersion++;
    const owner = value ? chats().find(({ id }) => id === value)?.agentId : forAgent ?? agent()?.id;
    batch(() => {
      if (sideDraft() && !pending()) {
        const abandoned = draftKey();
        setDraftFiles(({ [abandoned]: _, ...rest }) => rest);
      }
      setSideDraft(workspace);
      setId(value);
      if (owner) {
        setDraftAgent(owner);
        save(`${scope}.draftAgent`, owner);
        if (!workspace) save(lastChatKey(owner), value);
      }
      const cached = histories.get(value) ?? remoteCache.read(value);
      setHistory(cached ?? emptyHistory);
      setHistoryChecked(false);
      setHistoryLoaded(!value || !!cached);
      setDraft(read(draftKey()) || "");
      setSavedReply(read(`${draftKey()}.reply`) ?? undefined);
    });
    if (!workspace) save(`${scope}.conversation`, value);
    const shared = directory();
    if (remember && value && shared && shared.hosts.length > 1) {
      const address = parseWorkspaceItemId(value);
      const selection = { hostId: address?.hostId ?? shared.hostId, conversationId: address?.id ?? value };
      selectionWrite = selectionWrite.then(() => api("workspace/selection", "POST", selection)).catch(() => undefined);
    }
    if (!historyRequests.has(value)) void history().catch(report);
  }
  function addConversation(conversation: Conversation, thread?: ConversationThread) {
    batch(() => {
      setChats((rows) => [conversation, ...rows.filter(({ id }) => id !== conversation.id)]);
      if (thread) setThreads((rows) => ({ ...rows, [thread.id]: thread }));
    });
  }
  function selectNewAgent(result: AgentCreation) {
    const { agent, conversation, thread } = result;
    const remote = parseWorkspaceItemId(agent.id);
    // The workspace creation route always returns a Bot, its main conversation and the thread.
    if (remote) remoteCreations.set(agent.id, { hostId: remote.hostId, agent, conversation: conversation!, thread: thread! });
    batch(() => {
      setAgents((rows) => [agent, ...rows.filter(({ id }) => id !== agent.id)]);
      if (conversation) addConversation(conversation, thread);
      select(conversation?.id ?? "", agent.id);
    });
  }
  async function updateAgentProfile(id: string, changes: AgentProfileChanges) {
    // A user can reopen an editor while the last save is still on its way to the owning host.
    const previous = profileWrites.get(id) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(async () => {
      if (disposed) return;
      try {
        const { agent: updated } = await api<{ agent: Agent }>(`agents/${encodeURIComponent(id)}`, "PATCH", changes);
        if (disposed) return;
        setAgents((rows) => rows.map((agent) => agent.id === updated.id && agent.updatedAt <= updated.updatedAt ? updated : agent));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          throw new Error(t("请更新工作区守护进程后再编辑助手。", "Update the workspace daemon to edit this agent."));
        }
        throw error;
      }
      void refresh().catch(report);
    });
    profileWrites.set(id, pending);
    try {
      await pending;
    } finally {
      if (profileWrites.get(id) === pending) profileWrites.delete(id);
    }
  }
  async function saveRuntime(agentId: string, conversationId: string | undefined, choice: ConversationRuntime | null) {
    const key = conversationId ?? agentId;
    if (runtimeSaving(key)) return;
    const remote = parseWorkspaceItemId(key);
    if (remote) setPendingModels(previous => new Map(previous).set(key, choice));
    try {
      if (conversationId) await updateConversationRuntime(conversationId, choice);
      else if (choice) await updateAgentRuntime(agentId, choice);
    } catch (error) {
      if (!remote) throw error;
      setError(t("保存模型失败，请重新选择后重试。", "Could not save model. Select it again to retry. ") +
        (error instanceof Error ? error.message : String(error)));
    } finally {
      if (remote) setPendingModels(previous => {
        const next = new Map(previous);
        next.delete(key);
        return next;
      });
    }
  }
  async function updateAgentRuntime(id: string, runtime: ConversationRuntime, path: "provider" | "workspace-runtime" = "provider") {
    const { agent: updated } = await api<{ agent: Agent }>(`agents/${encodeURIComponent(id)}/${path}`, "PATCH", runtime);
    if (disposed) return;
    setAgents((rows) => rows.map((agent) => agent.id === updated.id && agent.updatedAt <= updated.updatedAt ? updated : agent));
    void refresh().catch(report);
  }
  async function updateAgentMemoryRuntime(id: string, runtime: ConversationRuntime | null) {
    const { agent: updated } = await api<{ agent: Agent }>(`agents/${encodeURIComponent(id)}/memory-runtime`, "PATCH", { runtime });
    if (disposed) return;
    setAgents((rows) => rows.map((agent) => agent.id === updated.id && agent.updatedAt <= updated.updatedAt ? updated : agent));
    void refresh().catch(report);
  }
  async function updateConversationRuntime(id: string, runtime: ConversationRuntime | null) {
    const hostId = parseWorkspaceItemId(id)?.hostId;
    const { conversation } = await api<{ conversation: Conversation }>(
      `conversations/${encodeURIComponent(id)}/runtime`, "PATCH", { runtime },
    ).catch((error) => {
      // Older peers reject the route at the relay, and older local daemons have no handler.
      if (error instanceof ApiError && (
        error.status === 404 && /^Route PATCH[ :]\/api\/conversations\/[^/]+\/runtime not found$/u.test(error.message) ||
        hostId && error.status === 403 && error.message === "This operation is outside the workspace connection"
      )) throw new Error(t("请升级工作区守护进程后再设置会话模型。", "Update the workspace daemon to set the conversation model."));
      throw error;
    });
    if (disposed) return;
    const update = (rows: Conversation[]) => rows.map((row) => row.id === id
      ? { ...row, runtimeOverride: conversation.runtimeOverride } : row);
    const index = hostId && remoteIndexes().get(hostId);
    if (hostId) {
      remoteReads.delete(hostId);
      if (index) setRemoteIndexes((previous) => new Map(previous).set(hostId, {
        ...index, conversations: update(index.conversations),
      }));
    }
    setChats(update);
    void refresh().catch(report);
  }
  async function refresh(withCursor = false) {
    const request = ++indexRequest;
    const [c, a, p, workspace] = await Promise.all([
      api<ChatIndex>(
        "conversations?replies=1&previews=1&threads=1" + (withCursor ? "&cursor=1" : ""),
      ),
      api<{ agents: Agent[] }>("agents"),
      api<{ providers: ProviderProfile[] }>("providers"),
      api<WorkspaceDirectory>("workspace?cached=1").catch(() => directory()),
    ]);
    if (disposed) return;
    if (request !== indexRequest) return withCursor ? c : undefined;
    if (workspace) setLocalWorkspaceHost(workspace.hostId);
    const others = workspace?.hosts.filter((host) => host.id !== workspace.hostId) ?? [];
    const peerIds = new Set(others.map(({ id }) => id));
    const offlinePeers = new Set(others.filter(({ online }) => !online).map(({ id }) => id));
    const workspaceChanged = directory()?.workspaceId !== workspace?.workspaceId;
    const known = new Map(remoteIndexes());
    for (const hostId of new Set([...known.keys(), ...remoteReads.keys(), ...remoteCursors.keys()])) {
      if (workspaceChanged || !peerIds.has(hostId)) {
        known.delete(hostId);
        remoteReads.delete(hostId);
        remoteCursors.delete(hostId);
      }
    }
    if (workspaceChanged) remoteCreations.clear();
    if (workspace) remoteCache.sync(workspace);
    for (const { hostId, agent } of remoteCreations.values()) {
      if (!peerIds.has(hostId)) remoteCreations.delete(agent.id);
    }
    for (const id of new Set([...histories.keys(), ...historyRequests.keys()])) {
      const peer = parseWorkspaceItemId(id);
      if (!peer) continue;
      if (workspaceChanged || !peerIds.has(peer.hostId)) {
        histories.delete(id);
        retryAfter.delete(id);
        historyRequests.delete(id);
        stopRemoteCatchup(id);
        setHistorySync(id, undefined);
      } else if (offlinePeers.has(peer.hostId)) {
        // Responses from before the outage cannot acknowledge a refresh after it.
        historyRequests.delete(id);
        stopRemoteCatchup(id);
        if (histories.get(id)?.messages.length) setHistorySync(id, "saved");
      }
    }
    const selectedPeer = parseWorkspaceItemId(id());
    const clearHistory = selectedPeer && (!peerIds.has(selectedPeer.hostId) || workspaceChanged && !!directory());
    const indexes = () => [c, ...others.map(({ id }) => remoteIndexes().get(id) ?? remoteCache.index(id))];
    const publishedAgents = [...a.agents, ...others.flatMap((host) => addressWorkspaceData(host.id, host.agents))];
    const publishedIds = new Set(publishedAgents.map(({ id }) => id));
    batch(() => {
      remoteRecords.sync(workspace);
      if (workspace) usage.sync(workspace);
      setDirectory(workspace);
      setRemoteIndexes(known);
      if (clearHistory) {
        setHistory(emptyHistory);
        setHistoryLoaded(false);
      }
      const current = new Map(savedAgents().map((agent) => [agent.id, agent]));
      const roster = new Map([
        ...Array.from(remoteCreations.values(), ({ agent }) => agent),
        ...publishedAgents,
      ].map((agent) => [agent.id, agent]));
      setAgents(Array.from(roster.values(), (agent) => {
        const known = current.get(agent.id);
        return known && known.updatedAt > agent.updatedAt ? known : agent;
      }));
      setProviders(p.providers);
      showIndexes(indexes(), false, publishedIds);
      if (workspace) usage.reconcileConversations(workspace.hostId, c.conversations);
    });
    for (const host of others) {
      if (known.has(host.id)) continue;
      void api<{ cached?: ChatIndex }>(`workspace/hosts/${host.id}/chat-cache`).then(({ cached }) => {
        if (!cached || disposed || request !== indexRequest || remoteIndexes().has(host.id)) return;
        const index = addressWorkspaceData(host.id, cached);
        batch(() => {
          setRemoteIndexes(previous => new Map(previous).set(host.id, index));
          showIndexes(indexes(), false, publishedIds);
        });
      }).catch(() => undefined);
    }
    const refreshPeers = async () => {
      await Promise.all(others.map(async (host) => {
        if (!host.online) {
          remoteCursors.delete(host.id);
          return;
        }
        const initialize = !remoteCursors.has(host.id);
        try {
          const index = await readRemoteIndex(host.id, initialize);
          if (disposed || request !== indexRequest) return;
          remoteCache.reconcile(host.id, index.conversations, index.threads ?? []);
          usage.reconcileConversations(host.id, index.conversations);
          for (const conversation of index.conversations) {
            const history = histories.get(conversation.id);
            if (history) remoteCache.remember(conversation, index.threads?.find(({ id }) => id === conversation.id), history);
          }
          batch(() => {
            setRemoteIndexes((previous) => new Map(previous).set(host.id, index));
            showIndexes(indexes(), false, publishedIds);
          });
          const current = id();
          if (parseWorkspaceItemId(current)?.hostId === host.id) {
            if (initialize) retryAfter.delete(current);
            const expectedSeq = remoteExpectedSeq(current);
            if (expectedSeq > 0) scheduleRemoteCatchup(current, expectedSeq, { immediate: true, reset: initialize });
          }
          if (initialize && index.maxSeq !== undefined && index.journalGeneration) {
            const through = index.maxSeq;
            const events = await readActive(index, through);
            if (disposed || request !== indexRequest) return;
            batch(() => {
              clearHostRuns(host.id);
              for (const event of events) apply(event, true);
            });
            remoteCursors.set(host.id, { lastSeq: through, journalGeneration: index.journalGeneration });
          }
        } catch { /* Keep the previous index while this host reconnects. */ }
      }));
      if (!disposed && request === indexRequest) batch(() => showIndexes(indexes(), true, publishedIds));
    };
    if (withCursor) void refreshPeers().catch(report);
    else await refreshPeers();
    return c;
  }
  function readRemoteIndex(hostId: string, initialize: boolean): Promise<ChatIndex> {
    const existing = remoteReads.get(hostId);
    if (existing) return existing;
    const pending = apiAt<ChatIndex>(hostId, "conversations?replies=1&previews=1&threads=1" + (initialize ? "&cursor=1" : ""))
      .finally(() => { if (remoteReads.get(hostId) === pending) remoteReads.delete(hostId); });
    remoteReads.set(hostId, pending);
    return pending;
  }
  function showIndexes(indexes: ChatIndex[], settled: boolean, publishedIds: ReadonlySet<string>) {
    const conversations = indexes.flatMap(({ conversations }) => conversations);
    const nextThreads = Object.fromEntries(indexes.flatMap(({ threads }) => threads ?? []).map((thread) => [thread.id, thread]));
    for (const { agent, conversation, thread } of remoteCreations.values()) {
      if (!conversations.some(({ id }) => id === conversation.id)) {
        conversations.unshift(conversation);
        nextThreads[thread.id] = thread;
      } else if (publishedIds.has(agent.id)) {
        remoteCreations.delete(agent.id);
      }
    }
    setChats(conversations);
    setThreads(nextThreads);
    setInputRequests(new Set(indexes.flatMap((index) => index.waitingConversationIds ?? [])));
    setPreviews(Object.assign({}, ...indexes.map(({ previews }) => previews ?? {})));
    if (!indexes[0]?.replySeqs || (!settled && !readReplies())) return;
    const replies = Object.assign({}, ...indexes.map(({ replySeqs }) => replySeqs ?? {})) as Record<string, number>;
    if (!readReplies()) {
      // Upgrade existing workspaces without marking their entire conversation history unread.
      setReadReplies(replies);
      save(replyMarksKey, JSON.stringify(replies));
    }
    notifications = Object.assign({}, ...indexes.map(index=>index.notifications ?? {}));
    syncAlerts(notifications);
    for (const [id,item] of Object.entries(notifications)) if (item.read) markRead(id,item.seq);
    setReplySeqs(replies);
  }
  async function readActive(index: ChatIndex, through: number) {
    const results = await Promise.all(index.conversations.flatMap((conversation) => !conversation.activeRunId ? [] : [(async () => {
      const { run } = await api<{ run: { taskId: string } }>(
        `runs/${encodeURIComponent(conversation.activeRunId!)}/trace?summary=1`);

      const { events } = await api<{ events: TaskEvent[] }>(`tasks/${encodeURIComponent(run.taskId)}/events` +
        "?compact=1&runId=" + encodeURIComponent(conversation.activeRunId!));
      return events.filter((event) => event.runId === conversation.activeRunId && event.seq <= through);
    })()]));
    return results.flat();
  }
  function clearHostRuns(id: string) {
    const fromAnotherHost = ([key]: [string, unknown]) => parseWorkspaceItemId(key)?.hostId !== id;
    for (const key of reactionTimers.keys()) if (parseWorkspaceItemId(key)?.hostId === id) reactToRun(key);
    setLive((records) => Object.fromEntries(Object.entries(records).filter(fromAnotherHost)));
    setApprovals((records) => Object.fromEntries(Object.entries(records).filter(fromAnotherHost)));
    setApprovalDecisions((records) => Object.fromEntries(Object.entries(records).filter(fromAnotherHost)));
  }
  function removeApproval(id: string) {
    setApprovals((records) => {
      if (!Object.hasOwn(records, id)) return records;
      const next = { ...records };
      delete next[id];
      return next;
    });
  }
  function recordApprovalDecision({ id, status }: Approval) {
    if (status === "pending") return;
    removeApproval(id);
    setApprovalDecisions((records) => Object.fromEntries([...Object.entries(records).slice(-127), [id, status]]));
    queueRefresh();
  }
  function clearLiveRun(conversationId: string, runId: string) {
    setLive((previous) => {
      if (previous[conversationId]?.id !== runId) return previous;
      const next = { ...previous };
      delete next[conversationId];
      return next;
    });
  }
  const legacyEventCursors = new WeakSet<Cursor>();
  async function pollHosts() {
    const selected = id();
    if (historySync[selected] === "retrying" && hostFor(selected)?.online && !historyRequests.has(selected)) {
      void history(true).catch(report);
    }
    const peers = directory()?.hosts.filter(({ id }) => id !== directory()?.hostId) ?? [];
    if (!peers.length || remotePoll || disposed) return;
    remotePoll = true;
    try {
      await Promise.all(peers.map(async ({ id, online }) => {
        const cursor = remoteCursors.get(id);
        if (!online || !cursor) return;
        try {
          const params = new URLSearchParams({ lastSeq: String(cursor.lastSeq), journalGeneration: cursor.journalGeneration! });
          if (cursor.lastEventId) params.set("lastEventId", cursor.lastEventId);
          if (!legacyEventCursors.has(cursor)) params.set("compact", "1");
          const read = () => api<{ reset: boolean; events: unknown[] }>(`workspace/hosts/${id}/events?${params}`);
          const page = await read().catch(error => {
            // Older peers reject unknown cursor keys. Negotiate once per journal connection.
            if (!(error instanceof ApiError) || error.status !== 400 || !params.has("compact")) throw error;
            legacyEventCursors.add(cursor);
            params.delete("compact");
            return read();
          });
          if (disposed || remoteCursors.get(id) !== cursor) return;
          if (page.reset) {
            remoteCursors.delete(id);
            clearHostRuns(id);
            usage.markHostStale(id);
            queueRefresh();
            return;
          }
          const updated = new Set<"tasks" | "outcomes" | "routines">();
          for (const item of page.events) {
            const event = TaskEventSchema.safeParse(item);
            if (!event.success || event.data.seq <= cursor.lastSeq) continue;
            cursor.lastSeq = event.data.seq;
            cursor.lastEventId = event.data.id;
            if (event.data.type === "task_updated") updated.add("tasks");
            if (event.data.type === "outcome_updated") updated.add("outcomes");
            if (event.data.type === "routine_updated") updated.add("routines");
            apply(addressWorkspaceData(id, event.data), false);
          }
          for (const resource of updated) remoteRecords.invalidate(id, resource);
        } catch { queueRefresh(); }
      }));
      if (peers.some(({ id, online }) => online && !remoteCursors.has(id) && !remoteReads.has(id))) queueRefresh();
    } finally { remotePoll = false; }
  }
  function queueRefresh() {
    if (refreshTimer || restartingDaemon()) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (restartingDaemon()) return;
      const selected = id();
      const offline = hostFor(selected)?.online === false;
      void Promise.all([refresh().then(() => {
        if (offline && selected === id() && hostFor(selected)?.online) return history();
      }), history(!offline)]).catch((error) => {
        if (!restartingDaemon()) report(error);
      });
      setRevision((v) => v + 1);
    }, 50);
  }
  createEffect(on(restartingDaemon, (restarting) => {
    if (!restarting && loaded()) queueRefresh();
  }, { defer: true }));
  function apply(event: TaskEvent, replay: boolean) {
    const { type, payload, conversationId, runId } = event;
    if (!replay && !(type === "run_finished" && conversationId && threadFor(conversationId)?.kind === "side")) notifyBackground(type);
    if (type === "approval_requested" || type === "human_interrupt" || type === "approval_resolved") {
      const parsed = ApprovalSchema.safeParse(payload.approval);
      if (parsed.success) {
        const approval = parsed.data;
        if (approval.status === "pending") setApprovals((previous) => ({ ...previous, [approval.id]: approval }));
        else if (replay) removeApproval(approval.id);
        else recordApprovalDecision(approval);
      }
    }
    if (type === "device_updated") setRevision((v) => v + 1);
    if (!replay && ["message_added", "thread_updated", "channel_updated", "task_updated", "outcome_updated", "routine_updated", "skill_updated", "workspace_updated"].includes(type))
      queueRefresh();
    if (!conversationId || !runId) return;
    if (type === "run_finished" || type === "run_failed" || type === "run_cancelled") {
      if (!replay) usage.markFinished(conversationId);
      for (const approval of Object.values(approvals())) if (approval.runId === runId) removeApproval(approval.id);
      const current = currentRuns[conversationId];
      if (!replay && (!current || current.id === runId)) {
        reactToRun(conversationId, type === "run_failed" ? "error" : type === "run_finished" ? "success" : undefined);
      }
      if (conversationId === id() && current?.id === runId && (current.parts.size || current.steps.length)) {
        // Keep the stream in place until the saved transcript replaces it in one render.
        setLive((previous) => ({ ...previous, [conversationId]: { ...current, finished: true } }));
      } else clearLiveRun(conversationId, runId);
      // History anchors the failure to the last saved reply or the original prompt.
      if (!replay) queueRefresh();
      return;
    }
    if (!replay && type === "trace_metrics") usage.markChanged(conversationId);
    if (type === "run_started" && !replay) queueRefresh();
    const current = currentRuns[conversationId];
    if (type !== "run_started" && current?.id !== runId) return;
    const next: LiveRun =
      current?.id === runId ? { ...current } : { id: runId, startedAt: event.createdAt, parts: new Map(), userBoundaries: new Map(), stepIndexes: new Map(), steps: [], surfaces: [] };
    switch (type) {
      case "run_started":
        reactToRun(conversationId);
        break;
      case "message_delta": {
        if (typeof payload.delta !== "string" || !payload.delta) return;
        const itemId = typeof payload.itemId === "string" ? payload.itemId : "";
        const parts = new Map(next.parts);
        const previous = parts.get(itemId);
        if (previous) parts.set(itemId, { ...previous, content: previous.content + payload.delta });
        else {
          const position = ReplyPositionSchema.safeParse(payload.replyPosition).data;
          const stepEnd = typeof payload.stepEnd === "number" && Number.isSafeInteger(payload.stepEnd) && payload.stepEnd >= 0
            ? payload.stepEnd : next.steps.length;
          parts.set(itemId, { messageId: typeof payload.messageId === "string" ? payload.messageId : undefined,
            stepEnd, content: payload.delta, createdAt: event.createdAt, ...position });
        }
        next.parts = parts;
        break;
      }
      case "message_added": {
        const message = payload.message && typeof payload.message === "object"
          ? payload.message as { id?: unknown; role?: unknown } : undefined;
        if (typeof message?.id !== "string" || message.role !== "user") return;
        const stepEnd = typeof payload.stepEnd === "number" && Number.isSafeInteger(payload.stepEnd) && payload.stepEnd >= 0
          ? payload.stepEnd : next.steps.length;
        if (!stepEnd && !next.userBoundaries.has(message.id)) return;
        const userBoundaries = new Map(next.userBoundaries);
        userBoundaries.set(message.id, stepEnd);
        next.userBoundaries = userBoundaries;
        break;
      }
      case "trace_metrics": {
        const m = TraceMetricsSchema.safeParse(payload.metrics);
        if (m.success) next.metrics = m.data;
        break;
      }
      case "tool_call":
      case "tool_update":
      case "plan_updated": {
        // The append-only index belongs to this run. Avoid rebuilding a Map for every output delta.
        const steps = next.steps.slice();
        for (const item of Array.isArray(payload.traceSteps) ? payload.traceSteps : [payload.step]) {
          const step = TraceStepSchema.safeParse(item);
          if (!step.success) continue;
          const index = next.stepIndexes.get(step.data.id) ?? steps.length;
          next.stepIndexes.set(step.data.id, index);
          steps[index] = {
            ...step.data, revision: event.seq, hasDetail: !!(item as { hasDetail?: boolean }).hasDetail,
          };
        }
        next.steps = steps;
        break;
      }
      case "a2ui_surface": {
        if (payload.deleted) next.surfaces = next.surfaces.filter((s) => s.surfaceId !== payload.surfaceId);
        else {
          const s = A2uiSurfaceSchema.safeParse(payload.surface);
          if (s.success)
            next.surfaces = [...next.surfaces.filter((x) => x.surfaceId !== s.data.surfaceId), s.data];
        }
        break;
      }
      default:
        return;
    }
    setLive((previous) => ({ ...previous, [conversationId]: next }),
      !replay && (type === "message_delta" || type === "tool_call" || type === "tool_update" || type === "trace_metrics"));
  }
  async function start() {
    const selectionAtStart = selectionVersion;
    const snapshot = await refresh(true);
    if (disposed || !snapshot) return;
    let cursor: Cursor | undefined;
    if (typeof snapshot.maxSeq === "number" && snapshot.journalGeneration) {
      // Rebuild only unfinished replies. All writes after the snapshot are replayed by the journal.
      try {
        const events = await readActive(snapshot, snapshot.maxSeq);
        if (disposed) return;
        batch(() => { for (const event of events) apply(event, true); });
        cursor = { lastSeq: snapshot.maxSeq, journalGeneration: snapshot.journalGeneration };
      } catch { /* The journal can recover the active conversations from the beginning. */ }
    }
    if (disposed) return;
    if (selectionVersion === selectionAtStart) {
      const shared = directory()?.selection;
      const remembered = shared && workspaceAddress(shared.hostId, shared.conversationId);
      const restorable = (selection: string) => {
        const peer = parseWorkspaceItemId(selection);
        return chats().some((chat) => chat.id === selection) || !!peer && !!directory()?.hosts.some(({ id }) => id === peer.hostId);
      };
      const selection = remembered && restorable(remembered) ? remembered : read(`${scope}.conversation`);
      select(selection !== null && (selection === "" || restorable(selection))
        ? selection : chats().find(({ id }) => {
          const thread = threadFor(id);
          return !thread?.archivedAt && (!thread || thread.kind === "main");
        })?.id || "", undefined, false);
    }
    setLoaded(true);
    stopJournal = followJournal(
      {
        event: apply,
        synced() {
          const current = id();
          if (parseWorkspaceItemId(current)) {
            retryAfter.delete(current);
            stopRemoteCatchup(current);
          }
          queueRefresh();
        },
        status(connected) {
          setOnline(connected);
          usage.setDaemonOnline(connected);
        },
        reset() {
          batch(() => {
            for (const key of reactionTimers.keys()) reactToRun(key);
            handoffs = new WeakMap();
            stopRepair();
            stopRemoteCatchup();
            setLive({});
            setApprovals({});
            setApprovalDecisions({});
          });
          usage.markAllStale();
          queueRefresh();
        },
      },
      cursor,
    );
    remoteTimer = setInterval(() => void pollHosts(), 1_000);
  }
  async function createConversation(agentId: string, title: string) {
    const { conversation, thread } = await api<{ conversation: Conversation; thread?: ConversationThread }>("conversations", "POST", {
      agentId,
      title,
      ensureMain: true,
    });
    addConversation(conversation, thread);
    return conversation.id;
  }
  async function createSideThread(parentId: string, title: string, branchMessageId?: string, draftId?: string, runtime?: ConversationRuntime | null) {
    const resource = `conversations/${encodeURIComponent(parentId)}/side-threads${draftId ? "?draftId=" + draftId : ""}`;
    let result: { conversation: Conversation; thread: ConversationThread };
    try {
      result = await api(resource, "POST", { title, branchMessageId, ...(runtime !== undefined ? { runtime } : {}) });
    } catch (error) {
      if (runtime === undefined || !(error instanceof ApiError && error.status === 400 && /Unrecognized key\(s\) in object: 'runtime'/u.test(error.message))) throw error;
      const created = await api<{ conversation: Conversation; thread: ConversationThread }>(resource, "POST", { title, branchMessageId });
      const { conversation } = await api<{ conversation: Conversation }>(`conversations/${encodeURIComponent(created.conversation.id)}/runtime`, "PATCH", { runtime });
      result = { conversation, thread: created.thread };
    }
    addConversation(result.conversation, result.thread);
    return result.conversation.id;
  }
  async function updateWorkspaceArchive(id: string, changes: { archived?: boolean; autoArchive?: boolean }) {
    const { thread } = await api<{ thread: ConversationThread }>(
      `conversations/${encodeURIComponent(id)}/archive`, "PATCH", changes,
    );
    setThreads((rows) => ({ ...rows, [thread.id]: thread }));
    await refresh();
  }
  const retries = new Map<string, { id: string; text: string; reply?: string; files: File[] }>();
  async function send(onChatStarted?: (id: string) => void, followUpMode: "steer" | "queue" = "steer") {
    const text = draft().trim(),
      author = agent();
    const selected = threadFor(id());
    const files = attachments();
    if ((!text && !files.length) || !author || (!id() && remoteIndexPending(author.id)) || pending() || selected?.archivedAt || selected?.kind === "channel") return;
    if (runtimeSaving(id()) || runtimeSaving(author.id)) {
      report(t("模型正在保存，请稍后发送。", "Saving the model. Send again when ready."));
      return;
    }
    const originalKey = draftKey(), originalDraft = draft(), originalReply = savedReply();
    const retry = retries.get(originalKey);
    const matchingRetry = Boolean(retry && retry.text === text && retry.reply === originalReply &&
      retry.files.length === files.length && retry.files.every((file, index) => file === files[index]));
    const latestSeq = Math.max(replySeqs()[id()] ?? 0, previewFor(id())?.seq ?? 0);
    if (!matchingRetry && historyLoaded() && parseWorkspaceItemId(id()) && latestSeq > (messages().at(-1)?.seq ?? 0)) {
      report(t("有新消息尚未同步，请阅读后再发送。", "New messages are syncing. Review them before sending."));
      await history().catch(report);
      return;
    }
    const reference = replyReference();
    if (reference?.replyToPartIndex !== undefined && (!canReplyToParts() || replyTo()?.partContent === undefined)) {
      report(t("无法引用这段历史回复，请重新选择。", "This reply part is unavailable. Select it again."));
      return;
    }
    const workspace = sideDraft();
    // The ID lets the host match a stop even before the send has been acknowledged.
    const idForSend = matchingRetry ? retry!.id : requestId();
    retries.delete(originalKey);
    const started = performance.now();
    const initial: PendingPrompt = { key: originalKey, target: id(), runId: idForSend, followUp: running(), dispatched: false, stopped: false };
    const clearPending = () => setPending((entry) => entry?.runId === idForSend ? undefined : entry);
    setPending(initial);
    setFailedSendDraft(undefined);
    setError("");
    let target = id();
    let clearedEarly = false;
    function clearSubmitted() {
      const key = `${scope}.draft.${target}`;
      files.forEach((file) => removeAttachment(file, key));
      if (id() === target && draft() === originalDraft) writeDraft("");
      else if (read(key) === originalDraft) save(key, null);
      if (originalReply) {
        if (id() === target && savedReply() === originalReply) writeReply();
        else if (read(`${key}.reply`) === originalReply) save(`${key}.reply`, null);
      }
    }
    try {
      // Daemons that predate the capability field may reject or silently ignore newer prompt fields.
      if (files.length > 4) {
        const resource = "conversations?attachmentLimits=1";
        const peer = parseWorkspaceItemId(target || author.id);
        const limits = await (peer ? apiAt<{ maxChatAttachments?: number }>(peer.hostId, resource)
          : api<{ maxChatAttachments?: number }>(resource));
        if (pending()?.stopped) return;
        const max = limits.maxChatAttachments ?? 4;
        if (files.length > max) {
          throw Error(t(`此主机每条消息最多支持 ${max} 张图片，草稿已保留。`,
            `This host supports up to ${max} images per message. Your draft was kept.`));
        }
      }
      const encoded = await Promise.all(files.map(encodeAttachment));
      if (pending()?.stopped) return;
      if (!target) {
        target = workspace ? await createSideThread(workspace.parentId, workspace.title, undefined, workspace.key, workspace.runtime)
          : await createConversation(author.id, author.name);
        const currentDraft = draftKey() === originalKey ? draft() : read(originalKey) ?? originalDraft;
        const targetKey = `${scope}.draft.${target}`;
        save(targetKey, currentDraft);
        setDraftFiles((previous) => {
          const next = { ...previous, [targetKey]: previous[originalKey] ?? [] };
          delete next[originalKey];
          return next;
        });
        setPending((entry) => entry && { ...entry, target });
        if (!id() && draftKey() === originalKey) {
          select(target);
          onChatStarted?.(target);
        }
        save(originalKey, null);
      }
      if (pending()?.stopped) return;
      const protocol = await submissionProtocol(parseWorkspaceItemId(target)?.hostId);
      if (pending()?.stopped || disposed) return;
      setPending((entry) => entry && { ...entry, dispatched: true });
      // Dot persists the message before its webhook acknowledges delivery.
      // Clear only once so a second identical draft survives the late response.
      if (author.providerId === "external-dot-mcp" && draftKey() === originalKey && draft() === originalDraft) {
        batch(clearSubmitted);
        clearedEarly = true;
      }
      const accepted = await api<{ runId?: string; requestId?: string; taskId?: string; turnId?: string; delivery?: string; message?: Message; processingMs?: number }>(`conversations/${encodeURIComponent(target)}/prompt`, "POST", {
        content: text, ...reference, runId: initial.runId, allowFollowUp: true, followUpMode, ...(encoded.length ? { attachments: encoded } : {}),
      });
      const acceptedId = accepted?.requestId ?? parseWorkspaceItemId(accepted?.runId)?.id ?? accepted?.runId;
      if (encoded.length && acceptedId !== initial.runId) {
        // An older daemon can accept the text while ignoring the attachment fields.
        await Promise.all([refresh(), history()]);
        throw Error(t("主机未确认附件，草稿已保留。", "The host did not confirm the attachments. Your draft was kept."));
      }
      const dot = author.providerId === "external-dot-mcp";
      const binding = dot ? accepted?.message?.id : protocol === 2 ? accepted?.turnId : accepted?.taskId;
      if (protocol && (acceptedId !== initial.runId || !binding ||
          (dot && (parseWorkspaceItemId(binding)?.id ?? binding) !== initial.runId))) {
        await Promise.all([refresh(), history()]).catch(report);
        throw Error(t("主机回执与请求不匹配，请核对聊天记录后再发送。", "The host receipt does not match. Check the conversation before resending."));
      }
      if (accepted?.delivery === "steered" && accepted.runId && acceptedId && !disposed) {
        const peer = parseWorkspaceItemId(target);
        const steeredId = accepted.message?.id ?? (peer ? workspaceAddress(peer.hostId, acceptedId) : acceptedId);
        if (currentRuns[target]?.id === accepted.runId && !currentRuns[target].userBoundaries.has(steeredId)) {
          setLive(previous => {
            const active = previous[target];
            if (!active || active.id !== accepted.runId || active.userBoundaries.has(steeredId)) return previous;
            const userBoundaries = new Map(active.userBoundaries);
            userBoundaries.set(steeredId, Infinity);
            return { ...previous, [target]: { ...active, userBoundaries } };
          });
        }
      }
      if (parseWorkspaceItemId(target) && acceptedId === initial.runId && !disposed) {
        const ack = performance.now();
        const receipt = MessageSchema.safeParse(accepted.message);
        const cached = histories.get(target) ?? remoteCache.read(target) ?? { messages: [] };
        if (receipt.success && receipt.data.conversationId === target && receipt.data.role === "user" &&
            receipt.data.runId === accepted.runId && receipt.data.seq !== undefined &&
            receipt.data.seq > (cached.messages.at(-1)?.seq ?? 0) && !cached.messages.some(m => m.id === receipt.data.id)) {
          // Invalidate any older read, retaining the last server cursor for reconciliation.
          historyRequests.delete(target);
          const next = { ...cached, editableMessageId: undefined, messages: [...cached.messages, receipt.data] };
          histories.set(target, next);
          const conversation = chats().find(chat => chat.id === target);
          if (conversation) remoteCache.remember(conversation, threadFor(target), next);
          if (id() === target) {
            setHistory(next);
            setHistoryLoaded(true);
            requestAnimationFrame(() => {
              if (id() === target && !disposed) console.debug("Remote prompt", {
                ref: initial.runId.slice(-8), acceptedMs: Math.round(ack - started),
                processingMs: typeof accepted.processingMs === "number" ? accepted.processingMs : undefined, renderMs: Math.round(performance.now() - ack),
              });
            });
          }
        }
      }
      if (!clearedEarly) clearSubmitted();
      clearPending();
      await Promise.all([refresh(), history()]).catch(report);
    } catch (error) {
      if (clearedEarly && target) {
        await history().catch(()=>undefined);
        if (histories.get(target)?.messages.some(m=>m.id===initial.runId)) return;
        const key = `${scope}.draft.${target}`;
        const current = draftKey() === key;
        if (!(current ? draft() : read(key)) && !draftFiles()[key]?.length && !read(key + ".reply")) {
          save(key, originalDraft || null);
          save(key + ".reply", originalReply ?? null);
          if (files.length) setDraftFiles(previous => ({ ...previous, [key]: files }));
          if (current) batch(() => { setDraft(originalDraft); setSavedReply(originalReply); });
        }
      }
      if (target && pending()?.dispatched && (!(error instanceof ApiError) || error.status >= 500)) {
        retries.set(`${scope}.draft.${target}`, { id: idForSend, text, reply: originalReply, files });
      }
      if (!disposed && error instanceof RemoteHostConnectionError) setFailedSendDraft(target ? `${scope}.draft.${target}` : originalKey);
      else if (error instanceof ApiError && error.status === 409 && error.message === "This conversation already has an active run") {
        report(t("此主机暂不支持运行中追加，草稿已保留。",
          "This host does not support follow-ups during a reply. Your draft was kept."));
      } else if (error instanceof ApiError && error.status === 413) {
        report(t("消息请求过大，请缩短正文或移除部分图片。草稿已保留。",
          "The message request is too large. Shorten the text or remove some images. Your draft was kept."));
      } else report(error);
    } finally {
      clearPending();
    }
  }

  async function reprocess(message: Message, content: string) {
    const resource = `conversations/${encodeURIComponent(message.conversationId)}/messages/${encodeURIComponent(message.id)}/reprocess`;
    await api(resource, "POST", { content, expectedRunId: message.runId });
    await Promise.all([refresh(), history()]).catch(report);
  }

  const [queueActions, setQueueActions] = createSignal(new Map<string, "steer" | "withdraw" | "resolve">());
  async function changeQueued(requestId: string, runId?: string, received?: boolean) {
    const target = id();
    if (!target || queueActions().has(requestId)) return;
    setQueueActions(previous => new Map(previous).set(requestId, received !== undefined ? "resolve" : runId ? "steer" : "withdraw"));
    try {
      await api(`conversations/${encodeURIComponent(target)}/${received !== undefined ? "resolve-steer" : runId ? "steer-queued" : "withdraw-queued"}`, "POST", {
        requestId: parseWorkspaceItemId(requestId)?.id ?? requestId,
        received, runId: runId ? parseWorkspaceItemId(runId)?.id ?? runId : undefined,
      });
    } catch (error) {
      if (target === id()) report(error instanceof ApiError && error.status === 409
        ? !runId && received === undefined ? t("消息已出队，无法撤回", "This message has left the queue and cannot be withdrawn.")
        : t("当前回复或队列已经变化，请查看最新消息。", "The turn or queue changed. Check the latest messages.")
        : error);
    } finally {
      setQueueActions(previous => {
        const next = new Map(previous);
        next.delete(requestId);
        return next;
      });
      if (!disposed && target === id()) await history();
    }
  }

  const stopping = () => Boolean(pendingHere()?.stopped || stops().has(id()));
  const pendingStart = () => {
    const prompt = pendingHere();
    return prompt?.followUp ? undefined : prompt;
  };
  async function cancel() {
    if (stopping()) return;
    const active = running() ? run()?.id ?? chat()?.activeRunId : undefined;
    const entry = active ? undefined : pendingStart();
    const target = entry?.target || id();
    if (entry) setPending({ ...entry, stopped: true });
    if (entry && !entry.dispatched) return;
    const runId = active ?? entry?.runId;
    if (!target || !runId) return;
    setStops((previous) => new Set([...previous, target]));
    try {
      await api(`conversations/${encodeURIComponent(target)}/cancel`, "POST", { runId });
      await refresh();
    } catch (error) {
      if (pending()?.runId === runId) setPending((value) => value && { ...value, stopped: false });
      throw error;
    } finally {
      setStops((previous) => {
        const next = new Set(previous);
        next.delete(target);
        return next;
      });
    }
  }
  function revalidateCurrent() {
    const current = !disposed && loaded() && !restartingDaemon() ? id() : "";
    if (!current) return;
    if (parseWorkspaceItemId(current)) {
      retryAfter.delete(current);
      stopRemoteCatchup(current);
      setHistorySync(current, undefined);
      void Promise.all([refresh(), history()]).catch(report);
    } else {
      void history().catch(report);
    }
  }
  const onVisibilityChange = () => {
    if (!document.hidden) revalidateCurrent();
  };
  const syncReadReplies = (event: StorageEvent) => {
    if (event.key === `entra.${replyMarksKey}`) setReadReplies(readReplyMarks(replyMarksKey));
  };
  onMount(() => {
    window.addEventListener("storage", syncReadReplies);
    document.addEventListener("visibilitychange", onVisibilityChange);
  });
  onCleanup(() => {
    disposed = true;

    clearTimeout(executionRefresh);
    stopRepair();
    stopRemoteCatchup();
    if (streamFrame !== undefined) cancelAnimationFrame(streamFrame);
    stopJournal?.();
    clearTimeout(refreshTimer);
    for (const timer of reactionTimers.values()) clearTimeout(timer);
    clearInterval(remoteTimer);
    window.removeEventListener("storage", syncReadReplies);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });
  return {
    agents,
    directory,
    remoteRecords,
    usage,
    hostFor,
    providers,
    runtimeCatalog,
    runnerUpdates,
    chats,
    chatsFor,
    mainChatFor,
    remoteIndexPending,
    historyLoaded, historyChecked, hasOlder, loadOlder,
    loadingOlder: () => !!id() && olderPending() === id(),
    olderFailed: () => !!id() && olderFailed() === id(),
    taskRows: (messageId: string) => historyState.taskRows?.filter(row => row.messageId === messageId),
    traceRef: (messageId: string) => historyState.traceRefs?.[messageId],
    queuedPrompts, queueActions, steerQueued: (id: string, run: string) => changeQueued(id, run),
    resolveSteer: (id: string, received: boolean) => changeQueued(id, undefined, received),
    withdrawQueued: (id: string) => changeQueued(id),
    remoteHistoryStatus,
    historyReadFailed: () => !historyLoaded() && (historySync[id()] === "failed" || historySync[id()] === "retrying"),
    retryHistory: () => history().catch(report),
    chatTitle,
    threadFor,
    temporaryWorkspace,
    keepWorkspace: (id: string) => updateWorkspaceArchive(id, { archived: false, autoArchive: false }),
    archivedChats,
    createSideThread,
    sideDraft,
    startSideDraft,
    setSideDraftRuntime,
    workspaceTitle: () => sideDraft()?.title ?? (threadFor(id())?.kind === "side" ? chat()?.title : undefined),
    updateWorkspaceArchive,
    lastChatFor,
    previewFor,
    unread,
    messageMarks,
    isRunning,
    avatarState, avatarStateFor,
    waiting: (id: string) => waitingChats().has(id),
    markRead,
    id,
    chat,
    agent,
    messages,
    promptFailure: (id: string) => historyState.promptFailures?.[id],
    editableMessageId: () => historyState.editableMessageId,
    replyParts,
    replyPosition,
    replyTarget: (messageId: string) => historyState.replyTargets?.[messageId],
    canReplyToParts,
    run,
    running,
    approvals,
    pendingExecutionApprovals: () => historyState.executionVersion !== 2 || parseWorkspaceItemId(id()) ? [] :
      [...storedApprovals().values()].filter(a => a.status === "pending" && a.conversationId === id() &&
        !approvalDecisions()[a.id] && !approvals()[a.id]),
    approvalFor,
    approvalDecision: (id: string) => approvalDecisions()[id] ?? approvalFor(id)?.status,
    recordApprovalDecision,
    draft,
    draftKey,
    writeDraft,
    attachments,
    filesForDraft: (key: string) => draftFiles()[key] ?? [],
    dotActivity,
    addAttachment,
    removeAttachment,
    replyTo,
    writeReply,
    sending: () => Boolean(pendingHere()),
    canStop: () => Boolean(running() || pendingStart() || stopping()),
    sendBusy: () => Boolean(pending()),
    stopping,
    sendConnectionFailed: () => Boolean(draft().trim() || attachments().length) && failedSendDraft() === draftKey(),
    online,
    loaded,
    error,
    setError,
    report,
    select,
    selectNewAgent,
    updateAgentProfile,
    saveRuntime, runtimeSaving, updateAgentRuntime, updateAgentMemoryRuntime,
    send,
    reprocess,
    cancel,
    refresh,
    history,
    start,
    revision,
    changed: () => setRevision((v) => v + 1),
  };
}
export type Workspace = ReturnType<typeof createWorkspace>;
