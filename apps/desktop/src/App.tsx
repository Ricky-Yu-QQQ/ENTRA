import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { Dynamic } from "solid-js/web";
import { ManagedRunnerIdSchema, parseWorkspaceItemId, resolveBotIdentity, type Agent, type Channel, type Conversation, type ProviderProfile, type RunnerUpdate, type Task } from "@entra/contracts";
import {
  Archive,
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  CloudDownload,
  Cpu,
  Messages,
  PanelLeft,
  Pin,
  Plus,
  Search,
  Settings as SettingsIcon,
  Waypoints,
  X,
} from "./icons";
import { CreateAgentPane } from "./agent-create";
import { AvatarConnectivity } from "./avatar";
import { AgentDetails, agentDetailsId, type DetailSelection } from "./agent-details";
import { PreviewContext, RightPane, createPreviewController } from "./preview";
import { ApiError, api, connect, connectionInfo, linuxNative, native, notificationDenied } from "./api";
import { LinuxTitlebar } from "./linux-titlebar";
import { Chat, type MessageFocus } from "./chat";
import { ChannelAvatar, ChannelEditor } from "./channel-editor";
import { ChannelsPage } from "./channels";
import { ChatIndicator, type ChatActivity } from "./chat-status";
import { ConversationTabs } from "./conversation-tabs";
import { createDesktopUpdates, DesktopUpdateNotice, type DesktopUpdates } from "./desktop-updates";
import { PageView, pages, pageLabel, settingsPages, workspacePages, type Page } from "./pages";
import { launchWorkspace } from "./launch/workspace";
import { chatFontSize, language, read, queueOnEnter, reduceMotion, replyBackground, save, setSavedNotificationDenial, t, theme } from "./preferences";
import { RunnerLoginDialog, RunnerPicker } from "./runners";
import { RuntimeIcon, runnerName } from "./runtime-display";
import { reasoningLabel } from "./runtime-model-picker";
import { SearchPalette, type SearchSection } from "./search-palette";
import { Avatar, EditDialog, IconButton, Modal, UpdateNotice, textField, type ActionForm } from "./ui";
import { clearUsageSnapshots } from "./usage-store";
import { createAlerts, createWorkspace, type Notice, type AgentCreation } from "./workspace";
import { WorkspacePopover } from "./workspace-popover";
import { JoinWorkspace, hostConnectionLabel, hostStatusLabel } from "./workspace-hosts";
import { isAgentSection, type AgentSection } from "./workbench";
import { cloudReasonLabel } from "./cloud-identity";
import { WorkspaceBrandIcon, WorkspaceWordmark } from "./workspace-brand";

type ChannelIndex = { notifications?: Record<string, Notice & { count: number }>; channels: Channel[]; unavailableHosts?: string[]; previews?: Record<string, string> };
const conversationPath = (id: string) => `#chat/${encodeURIComponent(id)}`;
const newChatPath = (agentId: string) => `#chat/new/${encodeURIComponent(agentId)}`;

function cleanPreviewText(raw: string) {
  return raw
    .replace(/```[A-Za-z0-9_+-]*/gu, " ")
    .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gmu, "")
    .replace(/!?\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/`([^`]*)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)|(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/gu,
      (_, a, b, c, d, e, f) => a ?? b ?? c ?? d ?? e ?? f ?? "")
    .replace(/\*\*|~~|`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

type Route = { page: Page; agentId?: string; id?: string; draftAgentId?: string; detail?: DetailSelection };
function WorkspaceView(p: { scope: string; endpoint: string; desktopUpdates: DesktopUpdates }) {
  const w = createWorkspace(p.scope, p.desktopUpdates.restartingDaemon, openChat,
    () => !panelOpen() && chatActive());
  const parse = (): Route => {
    const [name, raw, section, record] = location.hash.slice(1).split("/");
    const page = Object.hasOwn(pages, name) && (name !== "desktop-updates" || native) ? (name as Page) : "chat";
    try {
      const id = raw ? decodeURIComponent(raw) : undefined;
      if (name === "tasks" || name === "memory" || name === "dream" || name === "skills") {
        return { page: "chat", detail: { section: name, recordId: id } };
      }
      if (page === "chat" && id === "new" && section) return { page, draftAgentId: decodeURIComponent(section) };
      if (name === "agents") {
        return isAgentSection(section) ? {
          page: "chat", agentId: id, detail: { section, recordId: record ? decodeURIComponent(record) : undefined },
        } : { page: "chat", agentId: id };
      }
      return { page, id };
    } catch {
      return { page };
    }
  };
  const [current, setCurrent] = createSignal(parse());
  const isPanel = (target: Page) => settingsPages.includes(target);
  const panelOpen = () => isPanel(current().page);
  const [underlay, setUnderlay] = createSignal<Route>(panelOpen() ? { page: "chat" } : current());
  let underlayHash = panelOpen() ? "" : location.hash;
  const narrow = matchMedia("(max-width: 620px)");
  const [mobile, setMobile] = createSignal(narrow.matches);
  const [mobileNavigation, setMobileNavigation] = createSignal(false);
  function settingsLabel(item: Page) {
    if (mobile()) {
      if (item === "settings") return t("外观", "Theme");
      if (item === "devices") return t("设备", "Devices");
      if (item === "desktop-updates") return t("更新", "Updates");
    }
    return pageLabel(item);
  }
  const view = () => panelOpen() ? underlay() : current();
  const page = () => view().page;
  createEffect(() => {
    // Only new errors restart the timer, even when the message text repeats.
    if (!w.error() || !untrack(() => w.loaded() && ["chat", "channels"].includes(current().page))) return;
    const timer = setTimeout(() => w.setError(""), 5000);
    onCleanup(() => clearTimeout(timer));
  });
  function resizeWorkspace() {
    setMobile(narrow.matches);
    if (!narrow.matches) setMobileNavigation(false);
  }
  const [foreground, setForeground] = createSignal(!document.hidden && document.hasFocus());
  const updateForeground = () => setForeground(!document.hidden && document.hasFocus());
  const [context, setContext] = createSignal(read("context") === "open");
  const [search, setSearch] = createSignal(false);
  const [chatInitialized, setChatInitialized] = createSignal(false);
  const [runnerTarget, setRunnerTarget] = createSignal<{
    agentId: string; conversationId?: string; draftKey?: string; trigger: HTMLButtonElement; source: "chat" | "details" | "workspace";
  }>();
  const [runnerLogin, setRunnerLogin] = createSignal<ProviderProfile>();
  const [creatingAgent, setCreatingAgent] = createSignal(read(p.scope + ".creatingAgent") === "1");
  const [creatingChannel, setCreatingChannel] = createSignal(false);
  const [joiningWorkspace, setJoiningWorkspace] = createSignal(false);
  const [channelIndex, { mutate: updateChannels }] = createResource(w.revision, async (_, { value }: { value: ChannelIndex | undefined }) => {
    try {
      const index = await api<ChannelIndex>("channels?previews=1");
      // Only retain rooms for explicitly unavailable, still authorized hosts.
      // A successful empty list or a revoked host must evict previous entries.
      if (index.unavailableHosts?.length && value) {
        const unavailable = new Set(index.unavailableHosts);
        for (const channel of value.channels) {
          const host = parseWorkspaceItemId(channel.id)?.hostId;
          if (!host || !unavailable.has(host)) continue;
          if (!index.channels.some(item => item.id === channel.id)) index.channels.push(channel);
          const preview = value.previews?.[channel.id];
          if (preview !== undefined) (index.previews ??= {})[channel.id] ??= preview;
        }
        index.channels.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      }
      return index;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) w.report(error);
      return { channels: [] } as ChannelIndex;
    }
  });
  const channels = () => channelIndex.latest?.channels ?? [];
  const sidebarChannels = createMemo(() => new Map(channels().map(item => [item.id, item])));
  const channelId = () => page() === "channels" ? view().id ?? channels().find((channel) => !channel.archivedAt)?.id ?? channels()[0]?.id : undefined;
  const syncChannelAlerts = createAlerts("channels",
    () => panelOpen() || creatingChannel() ? undefined : channelId(), id => route("channels", id));
  createEffect(() => syncChannelAlerts(channelIndex.latest?.notifications ?? {}));
  const mobileList = () => mobile() && page() === "chat" && !creatingAgent() && !creatingChannel() && !view().id && !view().draftAgentId;
  const sidebarVisible = () => !mobile() || mobileList();
  // Keep each button in place while a workspace refresh replaces the Bot records.
  const sidebarAgents = createMemo(() => new Map(w.agents().map((agent) => [agent.id, agent])));
  const chatActive = () => page() === "chat" && !creatingChannel() && !mobileList();
  const floatingChat = () => chatActive() && !!w.agent();
  const pendingPeer = () => parseWorkspaceItemId(w.id()) ? w.hostFor(w.id()) : undefined;
  const detailsOpen = () => context() && chatActive() && !!w.agent();
  const [detail, setDetail] = createSignal<DetailSelection & { agentId: string }>();
  const preview = createPreviewController();
  const [sideThreadForm, setSideThreadForm] = createSignal<ActionForm>();
  const [messageFocus, setMessageFocus] = createSignal<MessageFocus>();
  const activeDetail = createMemo(() => detail()?.agentId === w.agent()?.id ? detail() : undefined);
  const [pinned, setPinned] = createSignal(read(`${p.scope}.pin`) || "");
  const currentProviders = () => {
    const host = parseWorkspaceItemId(w.agent()?.id)?.hostId;
    return host ? w.remoteRecords.get(host)?.providers ?? [] : w.providers();
  };
  const provider = createMemo(() => currentProviders().find((x) => x.id === w.agent()?.providerId));
  const updateDismissalKey = (id: string) => `${p.scope}.runner-update.${id}`;
  const [daemonDismissed, setDaemonDismissed] = createSignal(false);
  const [dismissedUpdates, dismissUpdates] = createSignal(Object.fromEntries(
    ManagedRunnerIdSchema.options.map((id) => [id, read(updateDismissalKey(id))])));
  const runnerReminder = createMemo(() => w.runnerUpdates.updates().find((update) => update.updateAvailable &&
    update.phase === "idle" && update.latestVersion !== dismissedUpdates()[update.id]));
  function dismissRunnerUpdate(update: RunnerUpdate) {
    dismissUpdates((dismissed) => ({ ...dismissed, [update.id]: update.latestVersion }));
    save(updateDismissalKey(update.id), update.latestVersion);
  }
  const agentRunning = (id?: string) => !!id && w.chatsFor(id, true).some(w.isRunning);
  const currentAgentRunning = createMemo(() => agentRunning(w.agent()?.id));
  const defaultRuntimeBusy = createMemo(() => w.runtimeSaving(w.agent()?.id) || w.chats().some((chat) =>
    chat.agentId === w.agent()?.id && !chat.runtimeOverride && w.isRunning(chat)));
  const runtimeConversation = () => {
    const thread = w.threadFor(w.id());
    return thread && (thread.kind === "side" || thread.kind === "task") ? w.chat() : undefined;
  };
  const draftRuntimeOverride = () => {
    const draft = w.sideDraft();
    if (!draft) return undefined;
    return draft.runtime !== undefined ? draft.runtime : (w.agent()?.workspaceRuntime ?? null);
  };
  const chatRuntime = () => (w.sideDraft() ? draftRuntimeOverride() : runtimeConversation()?.runtimeOverride) ?? w.agent();
  const chatProvider = () => currentProviders().find(({ id }) => id === chatRuntime()?.providerId);
  const inheritingBotDefault = () => w.sideDraft()
    ? !draftRuntimeOverride()
    : Boolean(runtimeConversation() && !runtimeConversation()?.runtimeOverride);
  const runtimeHint = () => {
    const runtime = chatRuntime();
    const provider = chatProvider();
    const model = provider && w.runtimeCatalog.entries[provider.id]?.models?.find(({ id }) => id === runtime?.modelName);
    return [
      inheritingBotDefault()
        ? t("切换运行时 · 继承 Bot 默认", "Switch runtime · Inherits Bot default") : t("切换运行时", "Switch runtime"),
      provider && runnerName(provider), model?.name !== runtime?.modelName && model?.name, runtime?.modelName,
      runtime?.reasoningEffort && reasoningLabel(runtime.reasoningEffort),
    ].filter(Boolean).join(" · ");
  };
  const chatRuntimeBusy = () => {
    if (w.sideDraft()) return w.sending();
    const conversation = runtimeConversation();
    return conversation ? w.runtimeSaving(conversation.id) || w.isRunning(conversation) : defaultRuntimeBusy();
  };
  const connected = (agentId: string) => w.online() && w.hostFor(agentId)?.online !== false;
  function chatActivity(chat: Conversation): ChatActivity {
    if (connected(chat.agentId)) {
      if (w.waiting(chat.id)) return "waiting";
      if (w.isRunning(chat)) return "running";
      const dot = w.dotActivity();
      if (dot?.conversationId === chat.id && dot.entries.some(row => row.status === "IN_PROGRESS" &&
          (row.scope === "direct" || row.scope === "assistant"))) return "running";
    }
    return w.unread(chat.id) ? "unread" : undefined;
  }
  function countChats(agentId: string) {
    const counts = { active: 0, running: 0, waiting: 0, unread: 0 };
    // Hidden tasks still need attention in the main chat, including after reload.
    for (const chat of w.chatsFor(agentId, true)) {
      if (w.threadFor(chat.id)?.archivedAt) continue;
      const listed = !w.temporaryWorkspace(chat.id);
      if (listed) counts.active++;
      const activity = chatActivity(chat);
      if (activity === "waiting" || activity === "running") counts[activity]++;
      // A chat can receive an unread reply while another turn is still running.
      if (listed && w.unread(chat.id)) counts.unread++;
    }
    return counts;
  }
  const chatCounts = createMemo(() => countChats(w.agent()?.id ?? ""));
  const chatDescription = () => {
    const { active, running, waiting, unread } = chatCounts();
    return [
      t(`${active} 个活跃会话`, `${active} active chats`),
      running && t(`${running} 个会话运行中`, `${running} running`),
      waiting && t(`${waiting} 个会话等待操作`, `${waiting} needing attention`),
      unread && t(`${unread} 个会话未读`, `${unread} unread`),
    ].filter(Boolean).join(" · ") || undefined;
  };
  const showCreateAgent = (show: boolean) => {
    setCreatingAgent(show);
    save(p.scope + ".creatingAgent", show ? "1" : null);
  };
  function newAgent() {
    setCreatingChannel(false);
    showCreateAgent(true);
    route("chat");
  }
  function createdAgent(result: AgentCreation) {
    w.selectNewAgent(result);
    openChat(result.conversation?.id ?? "", result.agent.id);
    void w.refresh().catch(w.report);
  }
  function goHash(hash: string) {
    if (location.hash !== hash) location.hash = hash;
    else void applyRoute();
  }
  function activeChatPath() {
    const id = w.id(), agent = w.agent();
    return id ? conversationPath(id) : agent ? newChatPath(agent.id) : "#chat";
  }
  function route(target: Page, id?: string) {
    setCreatingChannel(false);
    if (target === "chat" && !id && !creatingAgent() && !mobile()) return goHash(activeChatPath());
    goHash(`#${target}${id ? `/${encodeURIComponent(id)}` : ""}`);
  }
  function closePanel() {
    goHash(underlayHash || (mobile() ? "#chat" : activeChatPath()));
  }
  function newChannel() {
    if (panelOpen()) closePanel();
    showCreateAgent(false);
    setCreatingChannel(true);
  }
  function updateChannel(channel: Channel) {
    updateChannels((data) => ({ ...data, channels: [channel, ...(data?.channels ?? []).filter(({ id }) => id !== channel.id)] }));
    w.changed();
  }
  let routeRequest = 0;
  async function applyRoute() {
    const request = ++routeRequest;
    setRunnerTarget(undefined);
    const original = location.hash;
    let r = parse();
    if (w.loaded() && isPanel(r.page) !== panelOpen()) w.setError("");
    const detailLink = r.detail;
    let openLinkedDetail = false;
    if (detailLink || r.agentId) {
      if (!w.loaded()) return;
      let owner = r.agentId ?? w.agent()?.id;
      if (!r.agentId && detailLink?.recordId) {
        try {
          if (detailLink.section === "tasks") {
            const record = await api<{ task: Task }>(`tasks/${encodeURIComponent(detailLink.recordId)}`).catch(async (error) => {
              if (!(error instanceof ApiError && error.status === 404)) throw error;
              const { tasks } = await api<{ tasks: Task[] }>("tasks");
              return { task: tasks.find(({ id }) => id === detailLink.recordId) };
            });
            owner = record.task?.agentId ?? owner;
          } else {
            const match = await api<{ agentId: string }>(
              `agent-links/${detailLink.section}/${encodeURIComponent(detailLink.recordId)}` +
              (owner ? "?agentId=" + encodeURIComponent(owner) : ""),
            );
            owner = match.agentId;
          }
        } catch (error) {
          if (request !== routeRequest || location.hash !== original) return;
          if (!(error instanceof ApiError && error.status === 404)) w.report(error);
        }
        if (request !== routeRequest || location.hash !== original) return;
      }
      let hash = activeChatPath();
      if (owner && w.agents().some(({ id }) => id === owner)) {
        const chat = owner === w.agent()?.id ? w.chat() : w.lastChatFor(owner);
        hash = chat ? conversationPath(chat.id) : newChatPath(owner);
        showCreateAgent(false);
        openLinkedDetail = true;
      } else if (r.agentId) {
        w.report(Error(t("找不到这个助手", "Agent not found")));
      }
      history.replaceState(history.state, "", hash);
      r = parse();
    }
    if (r.page === "chat" && !r.id && !r.draftAgentId && !creatingAgent() && w.loaded() && !mobile()) {
      const hash = activeChatPath();
      if (hash !== "#chat") {
        history.replaceState(history.state, "", hash);
        r = parse();
      }
    }
    setCurrent(r);
    if (!isPanel(r.page)) {
      underlayHash = location.hash;
      setUnderlay(r);
    }
    if (r.page === "chat" && r.id && (w.chats().some((c) => c.id === r.id) ||
        (parseWorkspaceItemId(r.id) && w.hostFor(r.id)))) {
      showCreateAgent(false);
      if (w.id() !== r.id) w.select(r.id);
    }
    if (r.page === "chat" && r.draftAgentId && w.agents().some((a) => a.id === r.draftAgentId)) {
      showCreateAgent(false);
      if (w.id() || w.agent()?.id !== r.draftAgentId) w.select("", r.draftAgentId);
    }
    if (openLinkedDetail) {
      if (detailLink) openDetail(detailLink.section, detailLink.recordId);
      else {
        setDetail(undefined);
        revealDetails();
      }
    }
  }
  function openChat(id: string, forAgent?: string) {
    setMessageFocus(undefined);
    setCreatingChannel(false);
    showCreateAgent(false);
    if (id) {
      if (w.id() !== id) w.select(id);
      route("chat", id);
      return;
    }
    const agentId = forAgent ?? w.agent()?.id;
    if (agentId && (w.id() || w.agent()?.id !== agentId)) w.select("", agentId);
    goHash(agentId ? newChatPath(agentId) : "#chat");
  }
  function openMessage(target: MessageFocus) {
    openChat(target.conversationId);
    setMessageFocus(target);
  }
  const mainChat = () => w.mainChatFor(w.agent()?.id ?? "");
  const sideChat = () => w.threadFor(w.id())?.kind === "side";
  function workspaceOriginLabel(id: string) {
    const origin = w.threadFor(id)?.workspaceOrigin;
    return origin === "bot" ? t("Bot 发起", "Started by Bot") : origin === "user" ? t("用户发起", "Started by user") : undefined;
  }
  function addSideThread(branchMessageId?: string) {
    const parent = branchMessageId ? w.chat() : mainChat();
    if (!parent) return;
    const thread = w.threadFor(parent.id);
    if (thread?.kind === "channel" || branchMessageId && (thread?.kind !== "side" || thread.archivedAt)) return;
    setSideThreadForm({
      title: branchMessageId ? t("从这条消息创建工作区", "Fork workspace from message") : t("新建工作区", "New workspace"),
      fields: [textField("title", t("名称", "Name"))],
      confirm: t("创建工作区", "Create workspace"),
      submit: async ({ title }) => {
        if (branchMessageId) return openChat(await w.createSideThread(parent.id, title, branchMessageId));
        w.startSideDraft(parent.id, title);
        openChat("", parent.agentId);
      },
    });
  }
  function archiveAction(id: string) {
    const thread = w.threadFor(id);
    if (!thread || thread.kind === "channel" || (thread.kind === "main" && !thread.archivedAt)) return;
    const autoArchive = thread.workspaceOrigin === "bot" ? thread.autoArchive : undefined;
    return {
      archived: !!thread.archivedAt,
      disabled: w.chats().some((chat) => chat.id === id && w.isRunning(chat)),
      run: () => void w.updateWorkspaceArchive(id, { archived: !thread.archivedAt }).then(() => {
        if (!thread.archivedAt && w.id() === id) {
          const main = mainChat();
          if (main) openChat(main.id);
        }
      }).catch(w.report),
      autoArchive: autoArchive === undefined ? undefined : {
        enabled: autoArchive,
        toggle: () => void w.updateWorkspaceArchive(id, { autoArchive: !autoArchive }).catch(w.report),
      },
    };
  }
  function sidebarChat(agentId: string) {
    return w.agent()?.id === agentId ? w.chat() : w.lastChatFor(agentId);
  }
  let chatHost!: HTMLDivElement, detailsTrigger: HTMLButtonElement | undefined;
  let focusComposer: number | undefined;
  function newChat() {
    const agent = w.agent();
    if (!chatActive() || !agent || agent.providerId === "external-dot-mcp") return;
    if (mainChat()) {
      addSideThread();
      return;
    }
    openChat("", agent.id);
    if (focusComposer !== undefined) cancelAnimationFrame(focusComposer);
    focusComposer = requestAnimationFrame(() => {
      if (chatActive() && !w.id() && w.agent()?.id === agent.id) chatHost.querySelector<HTMLElement>(".composer :is(textarea, .inline-draft):not([hidden])")?.focus();
    });
  }
  function chatStarted(id: string) {
    const currentRoute = parse();
    if (currentRoute.page !== "chat" || currentRoute.id || !chatActive() || w.id() !== id) return;
    if (currentRoute.draftAgentId && currentRoute.draftAgentId !== w.agent()?.id) return;
    history.replaceState(history.state, "", conversationPath(id));
    void applyRoute();
  }
  function openRunner(trigger: HTMLButtonElement, source: "chat" | "details" | "workspace") {
    const agent = w.agent();
    if (!agent || agent.providerId === "external-dot-mcp") return;
    const draft = source === "chat" ? w.sideDraft() : undefined;
    if (draft) {
      if (w.sending()) return;
      setRunnerTarget({ agentId: agent.id, draftKey: draft.key, trigger, source });
      return;
    }
    const conversation = source === "chat" ? runtimeConversation() : undefined;
    if (source !== "workspace" && (conversation ? w.isRunning(conversation) : defaultRuntimeBusy())) return;
    setRunnerTarget({ agentId: agent.id, conversationId: conversation?.id, trigger, source });
  }
  function connectRunner(runner: ProviderProfile) {
    setRunnerTarget(undefined);
    setRunnerLogin(runner);
  }
  function keys(e: KeyboardEvent) {
    if (e.key === "Escape" && detailsOpen() && !preview.isOpen() && !e.defaultPrevented && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      closeDetails();
    }
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch((v) => !v);
      }
      if (e.key.toLowerCase() === "n" && chatActive() && w.agent() && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        newChat();
      }
    }
  }
  createEffect(() => {
    const id = w.id();
    if (!foreground() || panelOpen() || !chatActive() || !id || (view().id && view().id !== id)) return;
    const newest = w.messages().findLast((message) => message.role === "assistant"
      || message.assistantInteraction?.kind === "reply" || message.assistantInteraction?.kind === "received");
    if (typeof newest?.seq === "number") w.markRead(id, newest.seq);
  });
  const previewScopeKey = createMemo(() => {
    const current = page();
    if (current === "channels") return `channels\0${channelId() ?? ""}`;
    if (current === "chat") return `chat\0${w.agent()?.id ?? ""}\0${w.id()}\0${w.sideDraft()?.key ?? ""}`;
    return current;
  });
  createEffect(on(previewScopeKey, () => preview.close(), { defer: true }));
  onCleanup(() => preview.close());
  createEffect(() => {
    const agentId = view().draftAgentId;
    if (w.sideDraft() || !chatActive() || !agentId || !parseWorkspaceItemId(agentId)) return;
    const existing = w.lastChatFor(agentId);
    if (existing && parse().draftAgentId === agentId) openChat(existing.id);
  });

  async function startWorkspace() {
    await w.start();
    await applyRoute();
    setChatInitialized(true);
  }
  onMount(async () => {
    narrow.addEventListener("change", resizeWorkspace);
    document.addEventListener("visibilitychange", updateForeground);
    window.addEventListener("focus", updateForeground);
    window.addEventListener("blur", updateForeground);
    window.addEventListener("hashchange", applyRoute);
    window.addEventListener("keydown", keys);
    try {
      await startWorkspace();
    } catch (e) {
      w.report(e);
    }
  });
  onCleanup(() => {
    routeRequest++;
    narrow.removeEventListener("change", resizeWorkspace);
    if (focusComposer !== undefined) cancelAnimationFrame(focusComposer);
    document.removeEventListener("visibilitychange", updateForeground);
    window.removeEventListener("focus", updateForeground);
    window.removeEventListener("blur", updateForeground);
    window.removeEventListener("hashchange", applyRoute);
    window.removeEventListener("keydown", keys);
  });
  function closeDetails(restoreFocus = true) {
    setContext(false);
    setDetail(undefined);
    save("context", "closed");
    if (restoreFocus) detailsTrigger?.focus({ preventScroll: true });
  }
  function revealDetails() {
    setContext(true);
    save("context", "open");
  }
  function openDetail(section: AgentSection, recordId?: string) {
    const agentId = w.agent()?.id;
    if (!agentId || !chatActive() || w.agent()?.providerId === "external-dot-mcp") return;
    setDetail({ agentId, section, recordId });
    revealDetails();
  }
  function backDetail() {
    const view = activeDetail();
    if (view?.recordId) openDetail(view.section);
    else setDetail(undefined);
  }
  function openChatFromDetails(id: string, messageId?: string) {
    if (innerWidth <= 880) closeDetails(false);
    if (messageId) openMessage({ conversationId: id, messageId, requestId: messageId, kind: "reply" });
    else openChat(id);
  }
  function toggleDetails() {
    if (detailsOpen()) return closeDetails();
    revealDetails();
    queueMicrotask(() => {
      document.querySelector<HTMLButtonElement>(`#${agentDetailsId} .context-head > button:last-child`)?.focus({ preventScroll: true });
    });
  }
  const createMenu = () => <WorkspacePopover label={t("新建", "Create")} placement="bottom" trigger={<Plus size={18} aria-hidden="true" />}>
    {(close) => <>
      <button type="button" class="nav-row" onClick={() => { close(); newAgent(); }}>
        <Plus size={16} aria-hidden="true" />{t("新建助手", "New agent")}
      </button>
      <button type="button" class="nav-row" disabled={!w.agents().length} onClick={() => { close(); newChannel(); }}>
        <Messages size={16} aria-hidden="true" />{t("创建群聊", "Create channel")}
      </button>
    </>}
  </WorkspacePopover>;
  const togglePin = (id: string) => {
    const next = pinned() === id ? "" : id;
    setPinned(next);
    save(p.scope + ".pin", next);
  };
  const chatHeader = (agent: () => Agent) => (
    <div class="chat-header-controls" data-tauri-drag-region>
      <div class="chat-header-leading" data-tauri-drag-region>
        <Show when={mobile()}>
          <IconButton icon={ArrowLeft} label={t("返回对话列表", "Back to chats")} onClick={() => route("chat")} />
        </Show>
        <Show when={agent().providerId !== "external-dot-mcp"}>
        <WorkspacePopover class="conversation-switcher" hover={!mobile()} placement="bottom"
          label={t("会话列表", "Chat list")} description={chatDescription()} trigger={<>
            <Messages size={16} aria-hidden="true" />
            <span class="chat-active-count">{t("会话", "Chats")} {chatCounts().active}</span>
            <Show when={chatCounts().running}>
              <span class="chat-running-count"><ChatIndicator activity="running" /><span class="chat-count-label">{t("运行中", "Running")}</span>{chatCounts().running}</span>
            </Show>
            <Show when={chatCounts().waiting}>
              <span class="chat-waiting-count"><ChatIndicator activity="waiting" /><span class="chat-count-label">{t("待处理", "Waiting")}</span>{chatCounts().waiting}</span>
            </Show>
            <Show when={chatCounts().unread}>
              <span class="chat-unread-count"><ChatIndicator activity="unread" /><span class="chat-count-label">{t("未读", "Unread")}</span>{chatCounts().unread}</span>
            </Show>
          </>}>
          {(close, mode) => <ConversationTabs agent={agent()} compact={mode() === "hover"} summary={chatDescription()}
          mainId={w.mainChatFor(agent().id)?.id ?? (!w.threadFor(w.id()) ? w.id() : undefined)}
          chats={[...w.chatsFor(agent().id).filter(({ id }) => !w.threadFor(id)?.archivedAt), ...w.archivedChats()]}
          selected={w.id()} pinned={pinned()} usage={w.usage} activity={chatActivity}
          open={(id) => { close(true); openChat(id); }} archiveAction={archiveAction}
          archivedAt={(id) => w.threadFor(id)?.archivedAt ?? undefined} originLabel={workspaceOriginLabel}
          preview={(id) => w.previewFor(id)?.content}
          pin={togglePin} create={() => { close(true); newChat(); }} />}
        </WorkspacePopover>
        <Show when={w.workspaceTitle()}>{(title) =>
          <span class="chat-workspace-title" data-hint={[title(), workspaceOriginLabel(w.id())].filter(Boolean).join(" · ")}>{title()}</span>
        }</Show>
        <Show when={w.temporaryWorkspace(w.id())}>
          <IconButton icon={Pin} label={t("保留工作区", "Keep workspace open")}
            onClick={() => void w.keepWorkspace(w.id()).catch(w.report)} />
        </Show>
        <Show when={sideChat() && !w.threadFor(w.id())?.archivedAt && archiveAction(w.id())}>{(action) =>
          <IconButton icon={Archive} label={t("归档工作区", "Archive workspace")}
            disabled={action().disabled} onClick={() => action().run()} />
        }</Show>
        </Show>
      </div>
      <button type="button" ref={detailsTrigger} class="bot-details-toggle"
        aria-label={t("查看助手资料：" + agent().name, "View agent details: " + agent().name)}
        aria-expanded={detailsOpen()} aria-controls={detailsOpen() ? agentDetailsId : undefined}
        onClick={toggleDetails}>
        <Avatar agent={agent()} size="tiny" state={w.avatarState(agent())} gaze={chatActive() ? "nearby" : undefined} />
        <span class="chat-bot-title" data-hint={agent().name}>{agent().name}</span>
        <Show when={w.workspaceTitle()}>{(title) =>
          <span class="chat-compact-workspace-title" data-hint={title()}>{title()}</span>
        }</Show>
        <Show when={!connected(agent().id)}>
          <small class="chat-host-status">
            <Show when={w.online() && w.hostFor(agent().id)} fallback={t("离线", "Offline")}>
              {(host) => hostConnectionLabel(host())}
            </Show>
          </small>
        </Show>
      </button>
      <div class="chat-header-tools" data-tauri-drag-region>
        <Show when={agent().providerId !== "external-dot-mcp"}>
        <button type="button" class="runner" aria-label={t("切换运行时", "Switch runtime")}
          aria-haspopup="dialog" aria-expanded={runnerTarget()?.source === "chat"}
          onClick={(event) => openRunner(event.currentTarget, "chat")} disabled={chatRuntimeBusy()}
          data-hint={runtimeHint()}>
          <RuntimeIcon kind={chatProvider()?.kind} size={14} />
          <span>{chatRuntime()?.modelName?.split("/").at(-1)?.replace(/^gemini-pro-orchestrator-/u, "gemini-orch-") ?? (chatProvider() ? runnerName(chatProvider()!) : t("运行时", "Runtime"))}
            {chatRuntime()?.reasoningEffort ? " " + reasoningLabel(chatRuntime()!.reasoningEffort!) : ""}</span>
        </button>
        </Show>
      </div>
    </div>
  );
  const workspaceLinks = (close: () => void) => <nav aria-label={t("主导航", "Main navigation")}>
    <For each={workspacePages}>{(item) => <button type="button" class="nav-row"
      classList={{ chosen: current().page === item }} aria-current={current().page === item ? "page" : undefined}
      onClick={() => { close(); route(item); }}>
      <Dynamic component={pages[item]} size={19} aria-hidden="true" />{pageLabel(item)}
    </button>}</For>
  </nav>;
  const searchSections = (): SearchSection[] => [
    { label: "Bot", items: w.agents().map((agent) => ({
      id: `agent/${agent.id}`, label: agent.name, keywords: agent.role,
      icon: <Avatar agent={agent} size="tiny" />, open: () => openChat(sidebarChat(agent.id)?.id ?? "", agent.id),
    })) },
    { label: t("聊天", "Chats"), items: [
      ...channels().map((channel) => ({ id: `channel/${channel.id}`, label: channel.title,
        keywords: t("群聊", "channel"), icon: <ChannelAvatar channel={channel} agents={w.agents()} stateFor={w.avatarStateFor} />,
        open: () => route("channels", channel.id) })),
      ...w.agents().flatMap((agent) => w.chatsFor(agent.id).filter((chat) => chat.id !== w.mainChatFor(agent.id)?.id).map((chat) => ({
        id: `chat/${chat.id}`, label: w.chatTitle(chat), meta: agent.name, keywords: agent.name,
        icon: w.threadFor(chat.id)?.kind === "side" ? <Waypoints size={17} aria-hidden="true" /> : <Avatar agent={agent} size="tiny" />,
        open: () => openChat(chat.id),
      }))),
    ] },
    { label: t("工作区", "Workspace"), items: workspacePages.map((item) => ({
      id: "page/" + item, label: pageLabel(item),
      icon: <Dynamic component={pages[item]} size={17} aria-hidden="true" />, open: () => route(item),
    })) },
    { label: t("设置", "Settings"), items: settingsPages.map((item) => ({
      id: `page/${item}`, label: pageLabel(item), keywords: t("设置", "settings"),
      icon: <Dynamic component={pages[item]} size={17} aria-hidden="true" />, open: () => route(item),
    })) },
    { label: t("操作", "Actions"), items: [
      { id: "new/agent", label: t("新建助手", "New agent"), keywords: "Bot", icon: <Plus size={17} aria-hidden="true" />, open: newAgent },
      ...(w.agents().length ? [{ id: "new/channel", label: t("创建群聊", "Create channel"),
        icon: <Messages size={17} aria-hidden="true" />, open: newChannel }] : []),
    ] },
  ];

  return (
    <AvatarConnectivity.Provider value={connected}>
    <PreviewContext.Provider value={preview}>
    <div class="shell" classList={{ "with-context": detailsOpen(), "with-preview": preview.isOpen(), "with-mobile-list": mobileList(), "with-floating-chat": floatingChat() }}>
      <Show when={mobile() && !floatingChat()}>
        <header class="mobile-header">
          <Show when={!mobileList()} fallback={
            <IconButton icon={PanelLeft} label={t("打开工作区导航", "Open workspace navigation")} onClick={() => setMobileNavigation(true)} />
          }>
            <IconButton icon={ArrowLeft} label={t("返回对话列表", "Back to chats")} onClick={() => {
              showCreateAgent(false);
              route("chat");
            }} />
          </Show>
          <Show when={page() === "chat" || page() === "channels"}>
            <strong>{creatingChannel() || mobileList() ? "" : page() === "chat" && creatingAgent() ? t("新建助手", "New agent") : pageLabel(page())}</strong>
          </Show>
          <Show when={mobileList() || page() === "channels" && !creatingChannel()}>{createMenu()}</Show>
        </header>
        <Show when={mobileNavigation()}>
          <Modal class="mobile-workspace-drawer" title={t("工作区", "Workspace")} showHeader={false} close={() => setMobileNavigation(false)}>
            <div class="mobile-drawer-identity">
              <button type="button" class="mobile-drawer-brand" aria-label={t("关闭工作区导航", "Close workspace navigation")}
                onClick={() => setMobileNavigation(false)}>
                <span class="account" aria-hidden="true">E</span>
                <span><strong>ENTRA</strong><span class="mobile-drawer-status"><i class="status-dot" classList={{ online: w.online() }} />
                  {w.online() ? t("已连接", "Connected") : t("重新连接中", "Reconnecting")}</span></span>
              </button>
              <IconButton class="workspace-settings-button" icon={SettingsIcon} label={t("设置", "Settings")}
                onClick={() => { setMobileNavigation(false); route("settings"); }} />
            </div>
            {workspaceLinks(() => setMobileNavigation(false))}
          </Modal>
        </Show>
      </Show>
      <div class="canvas">
        <Show when={sidebarVisible()}>
          <aside class="sidebar">
            <Show when={!mobile()}>
              <header class="titlebar sidebar-toolbar" classList={{ "mac-native": native && /Mac/.test(navigator.platform) }}
                data-tauri-drag-region>
                <IconButton icon={Search} class="workspace-search-button" label={t("快速查找", "Quick search")} onClick={() => setSearch(true)} />
                {createMenu()}
              </header>
            </Show>
            <Show when={mobileList()}><div class="mobile-list-label">{t("助手", "Bots")}</div></Show>
            <div class="chat-list" role="group" aria-label={t("会话列表", "Chat list")}>
              <For each={[...sidebarChannels().keys()]}>{(id) => {
                // Keep the native pointer target mounted during workspace refreshes.
                const channel = () => sidebarChannels().get(id)!;
                return (
                <button type="button" class="nav-row sidebar-agent sidebar-channel" data-channel-id={id}
                  classList={{ chosen: channelId() === id && !creatingChannel() }} aria-label={channel().title}
                  aria-current={channelId() === id && !creatingChannel() ? "true" : undefined}
                  onClick={() => route("channels", id)}>
                  <ChannelAvatar channel={channel()} agents={w.agents()} stateFor={w.avatarStateFor} />
                  <span class="sidebar-agent-content">
                    <span class="sidebar-agent-name">{channel().title}</span>
                    <span class="sidebar-agent-preview">{channel().archivedAt ? t("已归档", "Archived")
                      : cleanPreviewText(channelIndex.latest?.previews?.[id] ?? "") || t("暂无消息", "No messages yet")}</span>
                  </span>
                  <Show when={channelIndex.latest?.notifications?.[id]?.count}>{count =>
                    <span class="channel-unread-count" aria-label={t(`${count()} 条未读`, `${count()} unread`)}>{count()}</span>}
                  </Show>
                  <Show when={w.messageMarks.unread(id)}><i class="unread-dot" aria-label={t("未读", "Unread")} /></Show>
                </button>
              ); }}</For>
              <For each={[...sidebarAgents().keys()]} fallback={w.loaded() && !channels().length && <p class="empty-list">{t("暂无助手", "No agents")}</p>}>
                  {(agentId) => {
                    const agent = () => sidebarAgents().get(agentId);
                    const chosen = () => chatActive() && w.agent()?.id === agentId;
                    const cloud = () => agent()?.providerId === "external-dot-mcp";
                    const host = () => w.hostFor(agentId);
                    const dotIdentity = () => {
                      const item = agent();
                      return item && cloud() ? resolveBotIdentity({
                        id: item.id, name: item.name, providerId: item.providerId,
                        hostId: host()?.id, hostName: host()?.name, cloudIdentity: item.cloudIdentity,
                      }) : undefined;
                    };
                    const verifiedCloudHosts = () => {
                      const item = agent();
                      return dotIdentity()?.kind === "cloud_verified" ? item?.cloudIdentity?.hosts ?? [] : [];
                    };
                    const cloudBadgeHint = () => {
                      const identity = dotIdentity();
                      if (identity?.kind === "cloud_verified") {
                        const hosts = verifiedCloudHosts().map((h) => h.hostName).join("、");
                        return [t("已核验云端主体", "Verified cloud identity"), identity.accountLabel, hosts].filter(Boolean).join(" · ");
                      }
                      if (identity?.kind === "cloud_unverified") {
                        return [t("待核验", "Pending verification"), cloudReasonLabel(identity.reason)].join(" · ");
                      }
                      return "";
                    };
                    const hostLabel = () => {
                      const device = host();
                      return device ? `${device.name} · ${hostStatusLabel(device, w.directory()?.hostId)}` : "";
                    };
                    const activity = createMemo<ChatActivity>(() => {
                      const { waiting, running, unread } = countChats(agentId);
                      return waiting ? "waiting" : running ? "running" : unread ? "unread" : undefined;
                    });
                    const target = createMemo(() => sidebarChat(agentId));
                    const preview = () => {
                      const latest = w.previewFor(target()?.id || "");
                      const content = cleanPreviewText(latest?.content ?? "");
                      if (content) return content;
                      const count = latest?.attachmentCount ?? 0;
                      if (count) return t(`${count} 个附件`, count === 1 ? "1 attachment" : `${count} attachments`);
                      return t("暂无消息", "No messages yet");
                    };
                    return (
                      <button type="button" class="nav-row sidebar-agent" classList={{ chosen: chosen() }}
                        aria-label={agent()?.name} aria-current={chosen() ? "true" : undefined}
                        aria-description={[
                          hostLabel(),
                          preview(),
                          activity() === "waiting" ? t("有会话等待操作", "Chats need attention") :
                          activity() === "running" ? t("有会话运行中", "Has running chats") : activity() === "unread" ? t("有未读会话", "Has unread chats") : "",
                        ].filter(Boolean).join(t("。", ". "))}
                        onClick={() => openChat(target()?.id || "", agentId)}>
                        <Avatar agent={agent()} size="compact" state={w.avatarState(agent())} gaze="row" />
                        <span class="sidebar-agent-content">
                          <span class="sidebar-agent-summary">
                            <span class="sidebar-agent-name">{agent()?.name}</span>
                            <Show when={dotIdentity()?.kind === "cloud_verified"}>
                              <span class="sidebar-agent-host" data-hint={cloudBadgeHint()}>
                                {verifiedCloudHosts().length > 1
                                  ? t(`云端 · ${verifiedCloudHosts().length} 台主机`, `Cloud · ${verifiedCloudHosts().length} hosts`)
                                  : t("云端", "Cloud")}
                              </span>
                            </Show>
                            <Show when={dotIdentity()?.kind === "cloud_unverified"}>
                              <span class="sidebar-agent-host host-unverified" data-hint={cloudBadgeHint()}>
                                {host() ? host()!.name + " · " : ""}{t("待核验", "Unverified")}
                              </span>
                            </Show>
                            <Show when={!cloud() && host()}>{(device) => (
                              <span class="sidebar-agent-host" classList={{ "host-unreachable": !device().online }} data-hint={hostLabel()}>
                                {device().name}{!device().online ? " · " + hostConnectionLabel(device()) : ""}
                              </span>
                            )}</Show>
                          </span>
                          <span class="sidebar-agent-preview">{preview()}</span>
                        </span>
                        <Show when={mobileList() && target()}>{(chat) => (
                          <time class="mobile-chat-date" dateTime={chat().updatedAt}>
                            {new Date(chat().updatedAt).toLocaleDateString(language(), { month: "short", day: "numeric" })}
                          </time>
                        )}</Show>
                        <span class="sidebar-agent-status" aria-hidden="true">
                          <Show when={connected(agentId)} fallback={<i class="status-dot offline" />}>
                            <ChatIndicator activity={activity()} />
                          </Show>
                        </span>
                      </button>
                    );
                  }}
              </For>
            </div>
            <Show when={!w.error() && !panelOpen()}>
              <Switch>
                <Match when={p.desktopUpdates.daemonNeedsAttention() && !daemonDismissed()}>
                  <UpdateNotice icon={<Cpu size={18} aria-hidden="true" />} title={t("守护进程", "Daemon")}
                    detail={t("版本不一致", "Check version")} action={t("查看版本", "View")}
                    open={() => route("desktop-updates")} dismissLabel={t("关闭版本提醒", "Dismiss version reminder")}
                    dismiss={() => setDaemonDismissed(true)} />
                </Match>
                <Match when={p.desktopUpdates.reminder()}>{(version) => (
                  <DesktopUpdateNotice version={version()} progress={p.desktopUpdates.progress()}
                    open={() => route("desktop-updates")} dismiss={() => p.desktopUpdates.dismiss(version())} />
                )}</Match>
                <Match when={w.loaded() && runnerReminder()}>{(update) => {
                  const name = () => runnerName(w.providers().find(({ id }) => id === update().id) ?? { kind: update().id, name: update().id });
                  return <UpdateNotice icon={<RuntimeIcon kind={update().id} size={18} />} title={name()}
                    detail={t(`${update().latestVersion} 可更新`, `${update().latestVersion} is available`)}
                    action={t("更新", "Update")} open={() => {
                      const runner = update();
                      dismissRunnerUpdate(runner);
                      route("providers", runner.id);
                      void w.runnerUpdates.install(runner.id).catch(w.report);
                    }} dismissLabel={t("关闭更新提醒", "Dismiss update reminder")} dismiss={() => dismissRunnerUpdate(update())} />;
                }}</Match>
              </Switch>
            </Show>
            <Show when={mobileList()} fallback={
              <footer class="workspace-account">
                <div class="workspace-signature"><WorkspaceBrandIcon /><WorkspaceWordmark /></div>
                <For each={workspacePages}>{(item) =>
                  <IconButton class={`workspace-action action-${item}`} icon={pages[item]} label={pageLabel(item)}
                    current={current().page === item} onClick={() => route(item)} />
                }</For>
                <IconButton class="workspace-settings-button" icon={SettingsIcon} label={t("设置", "Settings")} onClick={() => route("settings")} />
                <Show when={p.desktopUpdates.available() && !p.desktopUpdates.reminder()}>
                  <IconButton class="workspace-update-button" icon={CloudDownload}
                    label={t("有可用更新，点击升级", "Update available")} onClick={() => route("desktop-updates")} />
                </Show>
              </footer>
            }>
              <button type="button" class="mobile-search-button" onClick={() => setSearch(true)}>
                <Search size={17} aria-hidden="true" />{t("搜索", "Search")}
              </button>
            </Show>
          </aside>
        </Show>
        <Show when={!mobile() && !floatingChat() && page() !== "channels"}>
          <header class="titlebar" data-tauri-drag-region>
            <Show when={!creatingChannel() && page() === "chat"}>
              <span class="tab"><Dynamic component={pages[page()]} size={14} />
                <b>{page() === "chat" && creatingAgent() ? t("新建助手", "New agent") : pageLabel(page())}</b>
              </span>
            </Show>
          </header>
        </Show>
        <Show when={page() !== "chat" && page() !== "channels" && !creatingChannel()}>
          <section class="page-scroller">
            <Show when={page()} keyed>
              {(_route) => (
                <PageView w={w} page={page()} recordId={view().id} connectRunner={connectRunner} desktopUpdates={p.desktopUpdates}
                  backToCreate={creatingAgent() ? () => route("chat") : undefined} />
              )}
            </Show>
          </section>
        </Show>
        <ChannelsPage w={w} reading={foreground() && !panelOpen()}
          notice={channelIndex.latest?.notifications?.[channelId() ?? ""]} index={channelIndex.latest?.channels} recordId={channelId()} active={page() === "channels" && !creatingChannel()}
          create={newChannel} changed={updateChannel} />
        <Show when={creatingChannel()}>
          <ChannelEditor agents={w.agents()} close={() => setCreatingChannel(false)} saved={(channel) => {
            updateChannel(channel);
            route("channels", channel.id);
          }} />
        </Show>
        <Show when={creatingAgent()}>
          <CreateAgentPane w={w} scope={p.scope} visible={page() === "chat" && !panelOpen()}
            close={() => showCreateAgent(false)} created={createdAgent} manage={(id) => route("providers", id)} />
        </Show>
        <div ref={chatHost} class="chat-content-host" id="active-conversation" hidden={!chatActive()}
          role={floatingChat() ? "tabpanel" : undefined}
          aria-label={floatingChat() ? sideChat() ? w.chat()?.title : w.agent()?.name : undefined}>
          <Show when={chatInitialized() && w.agent()} fallback={
            <main class="chat-main chat-onboarding">
              <Show when={chatInitialized() && w.loaded() && !pendingPeer()} fallback={
                <p class="muted" role="status">
                  <Show when={pendingPeer()} fallback={t("正在加载工作区…", "Loading workspace…")}>
                    {(host) => host().online ? t("正在读取会话…", "Loading conversation…") : hostStatusLabel(host())}
                  </Show>
                </p>
              }>
                <div class="chat-empty">
                  <h2>{t("还没有助手", "No agents yet")}</h2>
                  <p>{t("创建一个助手，选择模型后即可开始对话。", "Create an agent and choose a model to start chatting.")}</p>
                  <button class="primary" onClick={newAgent}>
                    {t("新建助手", "New agent")}
                  </button>
                  <button type="button" onClick={() => setJoiningWorkspace(true)}>
                    {t("加入已有工作区", "Join an existing workspace")}
                  </button>
                </div>
              </Show>
            </main>
          }>
            {(agent) => (
              <Chat w={w} go={openDetail} active={chatActive()} chatStarted={chatStarted} openMessage={openMessage}
                focus={messageFocus()} clearFocus={() => setMessageFocus(undefined)} branch={addSideThread} identity={chatHeader(agent)} />
            )}
          </Show>
          <RightPane
            active={chatActive()}
            hasInspector={chatInitialized() && detailsOpen() && !!w.agent()}
            inspector={
              <Show when={chatInitialized() && detailsOpen() && w.agent()}>
                {(agent) => (
                  <AgentDetails w={w} agent={agent()} provider={provider()}
                    running={currentAgentRunning()} runtimeBusy={defaultRuntimeBusy()} view={activeDetail()}
                    close={() => closeDetails()} back={backDetail} open={openDetail} openChat={openChatFromDetails}
                    switchRunner={(trigger, workspace) => openRunner(trigger, workspace ? "workspace" : "details")} runnerOpen={runnerTarget()?.source === "details"} workspaceRunnerOpen={runnerTarget()?.source === "workspace"} />
                )}
              </Show>
            }
            report={w.report}
            insertToDraft={(snippet) => {
              const thread = w.threadFor(w.id());
              if (!w.agent() || thread?.archivedAt || thread?.kind === "channel") return false;
              w.writeDraft([w.draft(), snippet].filter(Boolean).join("\n\n"));
              requestAnimationFrame(() => {
                chatHost?.querySelector<HTMLElement>(".composer :is(textarea, .inline-draft):not([hidden])")?.focus({ preventScroll: true });
              });
              return true;
            }}
          />
        </div>
      </div>
      <Show when={sideThreadForm()} keyed>
        {(form) => <EditDialog form={form} close={() => setSideThreadForm(undefined)} />}
      </Show>
      <Show when={w.error() && !panelOpen()}>
        <div class="toast workspace-alert" role="alert">
          <CircleAlert size={17} aria-hidden="true" />
          <span>{w.error()}</span>
          <Show when={!w.loaded()}>
            <button class="notice-action" onClick={() => {
              w.setError("");
              void startWorkspace().catch(w.report);
            }}>{t("重试", "Retry")}</button>
          </Show>
          <IconButton icon={X} label={t("关闭提示", "Dismiss")} onClick={() => w.setError("")} />
        </div>
      </Show>
      <Show when={runnerTarget()} keyed>
        {(target) => {
          const agent = () => w.agents().find(({ id }) => id === target.agentId);
          const conversation = () => w.chats().find(({ id }) => id === target.conversationId);
          const draft = () => target.draftKey && w.sideDraft()?.key === target.draftKey ? w.sideDraft() : undefined;
          const draftOverride = () => {
            const current = draft();
            return current ? (current.runtime !== undefined ? current.runtime : agent()?.workspaceRuntime ?? null) : undefined;
          };
          const hostId = parseWorkspaceItemId(target.agentId)?.hostId;
          return <Show when={agent() && (!target.draftKey || draft())}>
            <RunnerPicker
              value={(target.source === "workspace" ? agent()?.workspaceRuntime : target.draftKey ? draftOverride() : conversation()?.runtimeOverride) ?? agent()!}
              runners={w.providers()}
              catalog={w.runtimeCatalog}
              hostId={hostId}
              w={w}
              source={target.source === "workspace" ? "details" : target.source}
              trigger={target.trigger}
              conversation={target.draftKey ? { overridden: !!draftOverride() } : target.conversationId ? { overridden: !!conversation()?.runtimeOverride } : undefined}
              close={() => setRunnerTarget((current) => current === target ? undefined : current)}
              use={async (choice) => {
                if (target.source === "workspace" && choice) {
                  await w.updateAgentRuntime(target.agentId, choice, "workspace-runtime");
                  return;
                }
                if (target.draftKey) {
                  w.setSideDraftRuntime(target.draftKey, choice);
                  return;
                }
                const pending = w.saveRuntime(target.agentId, target.conversationId, choice);
                if (hostId) void pending.catch(w.report);
                else await pending;
              }}
              details={hostId ? undefined : (id) => {
                setRunnerTarget(undefined);
                route("providers", id);
              }}
            />
          </Show>;
        }}
      </Show>
      <Show when={runnerLogin()} keyed>
        {(login) => (
          <RunnerLoginDialog runner={login} refresh={() => w.refresh()}
            close={() => setRunnerLogin(undefined)} />
        )}
      </Show>
      <Show when={joiningWorkspace()}>
        <JoinWorkspace close={() => setJoiningWorkspace(false)} joined={() => {
          setJoiningWorkspace(false);
          void w.refresh().catch(w.report);
        }} />
      </Show>
      <Show when={panelOpen()}>
        <Modal class="workspace-settings-dialog" title={t("设置", "Settings")} close={closePanel} showHeader={false}>
          <div class="workspace-settings-layout">
            <nav aria-label={t("设置分类", "Settings sections")}>
              <h2>{t("设置", "Settings")}</h2>
              <For each={settingsPages}>{(item) => (
                <button type="button" class="nav-row" classList={{ chosen: current().page === item }}
                  aria-label={pageLabel(item)} autofocus={current().page === item}
                  aria-current={current().page === item ? "page" : undefined} onClick={() => route(item)}>
                  <Dynamic component={pages[item]} size={18} aria-hidden="true" /><span>{settingsLabel(item)}</span>
                  <Show when={
                    (item === "providers" && w.runnerUpdates.updates().some(({ updateAvailable }) => updateAvailable)) ||
                    (item === "desktop-updates" && (p.desktopUpdates.available() || p.desktopUpdates.daemonNeedsAttention()))
                  }>
                    <i class="unread-dot" title={t("有更新", "Update available")} aria-hidden="true" />
                  </Show>
                </button>
              )}</For>
            </nav>
            <div class="workspace-settings-content">
              <Show when={current().page} keyed>{(active) => (
                <PageView w={w} page={active} recordId={current().id} connectRunner={connectRunner} desktopUpdates={p.desktopUpdates}
                  backToCreate={creatingAgent() ? closePanel : undefined} />
              )}</Show>
              <Show when={current().page === "devices"}>
                <div class="settings-daemon" role="status" aria-label={p.endpoint} data-hint={p.endpoint}>
                  <i class="status-dot" classList={{ online: w.online() }} aria-hidden="true" />
                  <span>{p.endpoint}</span>
                </div>
              </Show>
            </div>
            <Show when={w.error()}>
              <div class="toast workspace-alert" role="alert">
                <CircleAlert size={17} aria-hidden="true" />
                <span>{w.error()}</span>
                <IconButton icon={X} label={t("关闭提示", "Dismiss")} onClick={() => w.setError("")} />
              </div>
            </Show>
            <IconButton class="workspace-settings-close" icon={X} label={t("关闭", "Close")} onClick={closePanel} />
          </div>
        </Modal>
      </Show>
      <Show when={search()}>
        <SearchPalette sections={searchSections()} close={() => setSearch(false)} />
      </Show>
    </div>
    </PreviewContext.Provider>
    </AvatarConnectivity.Provider>
  );
}
export default function App() {
  const desktopUpdates = createDesktopUpdates();
  let dismissLaunch: ReturnType<typeof launchWorkspace>;
  const [scope, setScope] = createSignal(""),
    [ready, setReady] = createSignal(false),
    [busy, setBusy] = createSignal(false),
    [port, setPort] = createSignal(3192),
    [token, setToken] = createSignal(""),
    [error, setError] = createSignal("");
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const [systemDark, setSystemDark] = createSignal(mq.matches);
  createEffect(() => {
    document.documentElement.lang = language();
    document.documentElement.dataset.theme =
      theme() === "system" ? (systemDark() ? "dark" : "light") : theme();
    document.documentElement.dataset.motion = reduceMotion() ? "reduced" : "auto";
    save("language", language());
    document.documentElement.dataset.replyBackground = replyBackground() ? "on" : "off";
    document.documentElement.dataset.chatFontSize = chatFontSize();
    save("queueOnEnter", queueOnEnter() ? "1" : "0");
    save("replyBackground", replyBackground() ? "1" : "0");
    save("chatFontSize", chatFontSize());
    save("theme", theme());
    save("reduceMotion", reduceMotion() ? "1" : "0");
  });
  async function enter(secret?: string) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      desktopUpdates.setDaemon(await connect(port(), secret));
      if (!native) await api("agents");
      const key = (await api<{ serverPubKey: string }>(`pairing/identity?nonce=${crypto.randomUUID()}`))
        .serverPubKey;
      setScope(key);
      setToken("");
    } catch (e) {
      if (secret || native || !(e instanceof ApiError && e.status === 401)) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setReady(true);
      setBusy(false);
    }
  }
  const unauthorized = () => {
    if (scope()) clearUsageSnapshots(scope());
    dismissLaunch?.();
    setScope("");
    setToken("");
    setReady(true);
  };
  const media = (e: MediaQueryListEvent) => setSystemDark(e.matches);
  onMount(async () => {
    mq.addEventListener("change", media);
    window.addEventListener("entra-unauthorized", unauthorized);
    try {
      const [servicePort] = await connectionInfo();
      setSavedNotificationDenial(await notificationDenied());
      setPort(servicePort);
      await enter();
    } catch (e) {
      setError(String(e));
      setReady(true);
    } finally {
      if (!scope()) dismissLaunch?.();
      else dismissLaunch?.ready();
    }
  });
  // Start the connection first. The overlay only blocks input, never workspace initialization.
  onMount(() => {
    if (!ready()) dismissLaunch = launchWorkspace();
  });
  onCleanup(() => {
    dismissLaunch?.();
    mq.removeEventListener("change", media);
    window.removeEventListener("entra-unauthorized", unauthorized);
  });
  return (
    <>
    <Show when={linuxNative}><LinuxTitlebar /></Show>
    <Show
      when={scope()}
      keyed
      fallback={
        <Show when={ready()} fallback={
          <main class="workspace-startup" role="status" aria-label={t("正在连接…", "Connecting…")}>
            <div data-tauri-drag-region />
            <span>{t("正在连接…", "Connecting…")}</span>
          </main>
        }>
          <div class="login">
            <div class="login-bar" data-tauri-drag-region />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void enter(token() || undefined);
              }}
            >
              <header class="workspace-entry-brand">
                <WorkspaceBrandIcon alt="ENTRA" />
                <WorkspaceWordmark />
                <h1>{t("连接本地工作区", "Connect to your workspace")}</h1>
              </header>
              <Show when={native}>
                <label class="field">
                  {t("守护进程端口", "Daemon port")}
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    value={port()}
                    onInput={(e) => setPort(Number(e.currentTarget.value))}
                  />
                </label>
              </Show>
              <label class="field">
                {t("本地访问令牌", "Local access token")}
                <input
                  type="password"
                  autocomplete="off"
                  spellcheck={false}
                  value={token()}
                  onInput={(e) => setToken(e.currentTarget.value)}
                />
              </label>
              <small>
                {t(
                  "令牌保存在守护进程数据目录的 local-token 文件中。",
                  "The local-token file is in the daemon’s data directory.",
                )}
              </small>
              <Show when={error()}>
                <p class="error" role="alert">
                  {error()}
                </p>
              </Show>
              <button class="primary" disabled={busy()}>
                {t("连接", "Connect")}
              </button>
            </form>
          </div>
        </Show>
      }
    >
      {(id) => <WorkspaceView scope={id} endpoint={native ? `127.0.0.1:${port()}` : location.host} desktopUpdates={desktopUpdates} />}
    </Show>
    </>
  );
}
