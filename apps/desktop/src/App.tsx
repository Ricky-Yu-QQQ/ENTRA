import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Agent, Conversation, ProviderProfile, Task } from "@entra/contracts";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Command,
  PanelLeft,
  Pin,
  Plus,
  Search,
  Settings as SettingsIcon,
  X,
  Waypoints,
  BookOpen,
} from "./icons";
import { CreateAgentPane } from "./agent-create";
import { AgentDetails, agentDetailsId, type DetailSelection } from "./agent-details";
import { ApiError, api, connect, connectionInfo, native } from "./api";
import { Chat } from "./chat";
import { ConversationTabs, conversationTabId } from "./conversation-tabs";
import { PageView, pages, pageLabel, type Page } from "./pages";
import { language, read, reduceMotion, save, t, theme } from "./preferences";
import { RunnerLoginDialog, RunnerPicker } from "./runners";
import { RuntimeIcon, runnerName } from "./runtime-display";
import { reasoningLabel, type RuntimeSelection } from "./runtime-model-picker";
import { Avatar, EditDialog, IconButton, Modal, textField, type ActionForm } from "./ui";
import { createWorkspace } from "./workspace";
import { ActivityTabs, find, isAgentSection, type ActivityFilter, type AgentSection } from "./workbench";

const nav: Page[] = ["chat", "channels", "routines", "outcomes", "usage"];
const settingsPages: Page[] = ["settings", "providers", "devices", "a2ui"];
const conversationPath = (id: string) => `#chat/${encodeURIComponent(id)}`;
const newChatPath = (agentId: string) => `#chat/new/${encodeURIComponent(agentId)}`;
type Route = { page: Page; agentId?: string; id?: string; draftAgentId?: string; detail?: DetailSelection };
function WorkspaceView(p: { scope: string; endpoint: string }) {
  const w = createWorkspace(p.scope);
  const parse = (): Route => {
    const [name, raw, section, record] = location.hash.slice(1).split("/");
    const page = Object.hasOwn(pages, name) ? (name as Page) : ("chat" as Page);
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
  const page = () => current().page;
  const railPage = () => page() === "a2ui" ? "settings" : page();
  const hasSidebar = () => page() === "chat" || settingsPages.includes(page());
  const [filter, setFilter] = createSignal("");
  const [chatStatus, setChatStatus] = createSignal<ActivityFilter>("all");
  const [foreground, setForeground] = createSignal(!document.hidden);
  const updateForeground = () => setForeground(!document.hidden);
  const [side, setSide] = createSignal(
      read("sidebar") === null ? innerWidth > 620 : read("sidebar") !== "closed",
    ),
    [context, setContext] = createSignal(read("context") === "open");
  const sidebarVisible = () => hasSidebar() && side();
  const [search, setSearch] = createSignal(false),
    [term, setTerm] = createSignal("");
  const [runnerAgentId, setRunnerAgentId] = createSignal<string>();
  const [runnerLogin, setRunnerLogin] = createSignal<ProviderProfile>();
  const [creatingAgent, setCreatingAgent] = createSignal(read(p.scope + ".creatingAgent") === "1");
  const chatActive = () => page() === "chat" && !creatingAgent();
  const detailsOpen = () => context() && chatActive() && !!w.agent();
  const [detail, setDetail] = createSignal<DetailSelection & { agentId: string }>();
  const [sideThreadForm, setSideThreadForm] = createSignal<ActionForm>();
  const [archives, setArchives] = createSignal(false);
  const activeDetail = createMemo(() => detail()?.agentId === w.agent()?.id ? detail() : undefined);
  const [pinned, setPinned] = createSignal(read(`${p.scope}.pin`) || "");
  const [back, setBack] = createSignal(false),
    [forward, setForward] = createSignal(false);
  const historySession = crypto.randomUUID();
  let pointer = -1,
    lastEntry = -1;
  function trackHistory() {
    const saved = history.state?.entraNavigation;
    if (saved?.session === historySession) pointer = saved.index;
    else {
      lastEntry = ++pointer;
      history.replaceState(
        { ...history.state, entraNavigation: { session: historySession, index: pointer } },
        "",
      );
    }
    setBack(pointer > 0);
    setForward(pointer < lastEntry);
  }
  const agentMatches = (agent: Agent) => find(filter(), agent.name, agent.description);
  const chatMatches = (agent: Agent, chat: Conversation) =>
    (chatStatus() === "all" || (chatStatus() === "running" ? w.isRunning(chat) : w.unread(chat.id))) &&
    (agentMatches(agent) || find(filter(), chat.title));
  const shownAgents = createMemo(() => w.agents().filter((agent) =>
    (chatStatus() === "all" && agentMatches(agent)) || w.chatsFor(agent.id).some((chat) => chatMatches(agent, chat)),
  ));
  const provider = createMemo(() => w.providers().find((x) => x.id === w.agent()?.providerId));
  const agentRunning = (id?: string) => !!id && w.chatsFor(id).some(w.isRunning);
  const currentAgentRunning = createMemo(() => agentRunning(w.agent()?.id));
  const showCreateAgent = (show: boolean) => {
    setCreatingAgent(show);
    save(p.scope + ".creatingAgent", show ? "1" : null);
  };
  function newAgent() {
    if (innerWidth <= 620) setSide(false);
    showCreateAgent(true);
    route("chat");
  }
  function createdAgent(agent: Agent) {
    w.selectNewAgent(agent);
    openChat("", agent.id);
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
    if (innerWidth <= 620 && settingsPages.includes(target)) setSide(false);
    if (target === "chat" && !id && !creatingAgent()) return goHash(activeChatPath());
    goHash(`#${target}${id ? `/${encodeURIComponent(id)}` : ""}`);
  }
  let routeRequest = 0;
  async function applyRoute() {
    const request = ++routeRequest;
    const original = location.hash;
    let r = parse();
    const detailLink = r.detail;
    let openLinkedDetail = false;
    if (detailLink || r.agentId) {
      if (!w.loaded()) return;
      let owner = r.agentId ?? w.agent()?.id;
      if (!r.agentId && detailLink?.recordId) {
        try {
          if (detailLink.section === "tasks") {
            const { tasks } = await api<{ tasks: Task[] }>("tasks");
            owner = tasks.find(({ id }) => id === detailLink.recordId)?.agentId ?? owner;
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
    if (r.page === "chat" && !r.id && !r.draftAgentId && !creatingAgent() && w.loaded()) {
      const hash = activeChatPath();
      if (hash !== "#chat") {
        history.replaceState(history.state, "", hash);
        r = parse();
      }
    }
    setCurrent(r);
    if (r.page === "chat" && r.id && w.chats().some((c) => c.id === r.id)) {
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
    trackHistory();
  }
  function travel(by: number) {
    const next = pointer + by;
    if (next < 0 || next > lastEntry) return;
    history.go(by);
  }
  function openChat(id: string, forAgent?: string) {
    if (innerWidth <= 620) setSide(false);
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
  function addSideThread(branchMessageId?: string) {
    const parent = w.chat();
    if (!parent) return;
    setSideThreadForm({
      title: branchMessageId ? t("从这条消息分支", "Branch from message") : t("新建侧线程", "New side thread"),
      fields: [textField("title", t("名称", "Name"))],
      confirm: t("创建侧线程", "Create side thread"),
      submit: async ({ title }) => openChat(await w.createSideThread(parent.id, title, branchMessageId)),
    });
  }
  function sidebarChat(agent: Agent) {
    const last = w.agent()?.id === agent.id ? w.chat() : w.lastChatFor(agent.id);
    const filtered = chatStatus() !== "all" || !agentMatches(agent);
    return filtered && (!last || !chatMatches(agent, last))
      ? w.chatsFor(agent.id).find((c) => chatMatches(agent, c)) : last;
  }
  let chatHost!: HTMLDivElement, detailsTrigger: HTMLButtonElement | undefined;
  let focusComposer: number | undefined;
  function newChat() {
    const agent = w.agent();
    if (!chatActive() || !agent) return;
    openChat("", agent.id);
    if (focusComposer !== undefined) cancelAnimationFrame(focusComposer);
    focusComposer = requestAnimationFrame(() => {
      if (chatActive() && !w.id() && w.agent()?.id === agent.id) chatHost.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
    });
  }
  function chatStarted(id: string) {
    const currentRoute = parse();
    if (currentRoute.page !== "chat" || currentRoute.id || !chatActive() || w.id() !== id) return;
    if (currentRoute.draftAgentId && currentRoute.draftAgentId !== w.agent()?.id) return;
    history.replaceState(history.state, "", conversationPath(id));
    void applyRoute();
  }
  function runner() {
    const agent = w.agent();
    if (agent && !currentAgentRunning()) setRunnerAgentId(agent.id);
  }
  function connectRunner(runner: ProviderProfile) {
    setRunnerAgentId(undefined);
    setRunnerLogin(runner);
  }
  async function useRunner(agentId: string, choice: RuntimeSelection) {
    await api(`agents/${encodeURIComponent(agentId)}/provider`, "PATCH", {
      providerId: choice.providerId, modelName: choice.modelName, reasoningEffort: choice.reasoningEffort || null,
    });
    await w.refresh();
  }
  function keys(e: KeyboardEvent) {
    if (e.key === "Escape" && detailsOpen() && !e.defaultPrevented && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      closeDetails();
    }
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setTerm("");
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
    if (!foreground() || !chatActive() || !id || (current().id && current().id !== id)) return;
    const newest = w.messages().findLast((message) => message.role === "assistant");
    if (typeof newest?.seq === "number") w.markRead(id, newest.seq);
  });

  onMount(async () => {
    trackHistory();
    document.addEventListener("visibilitychange", updateForeground);
    window.addEventListener("hashchange", applyRoute);
    window.addEventListener("keydown", keys);
    try {
      await w.start();
      applyRoute();
    } catch (e) {
      w.report(e);
    }
  });
  onCleanup(() => {
    routeRequest++;
    if (focusComposer !== undefined) cancelAnimationFrame(focusComposer);
    document.removeEventListener("visibilitychange", updateForeground);
    window.removeEventListener("hashchange", applyRoute);
    window.removeEventListener("keydown", keys);
  });
  function toggleSide() {
    const next = !side();
    if (next && innerWidth <= 620 && detailsOpen()) closeDetails(false);
    setSide(next);
    save("sidebar", next ? "open" : "closed");
  }
  function closeDetails(restoreFocus = true) {
    setContext(false);
    setDetail(undefined);
    save("context", "closed");
    if (restoreFocus) detailsTrigger?.focus({ preventScroll: true });
  }
  function revealDetails() {
    if (innerWidth <= 620) {
      setSide(false);
      save("sidebar", "closed");
    }
    setContext(true);
    save("context", "open");
  }
  function openDetail(section: AgentSection, recordId?: string) {
    const agentId = w.agent()?.id;
    if (!agentId || !chatActive()) return;
    setDetail({ agentId, section, recordId });
    revealDetails();
  }
  function backDetail() {
    const view = activeDetail();
    if (view?.recordId) openDetail(view.section);
    else setDetail(undefined);
  }
  function openChatFromDetails(id: string) {
    if (innerWidth <= 880) closeDetails(false);
    openChat(id);
  }
  function toggleDetails() {
    if (detailsOpen()) return closeDetails();
    revealDetails();
    queueMicrotask(() => {
      document.querySelector<HTMLButtonElement>(`#${agentDetailsId} .context-head > button:last-child`)?.focus({ preventScroll: true });
    });
  }
  return (
    <div class="shell" classList={{ "with-side": sidebarVisible(), "with-context": detailsOpen() }}>
      <header class="titlebar" data-tauri-drag-region>
        <div class="title-leading" data-tauri-drag-region>
          <div
            class="history"
            classList={{ "mac-native": native && /Mac/.test(navigator.platform) }}
            data-tauri-drag-region
          >
            <IconButton
              icon={ArrowLeft}
              label={t("后退", "Back")}
              disabled={!back()}
              onClick={() => travel(-1)}
            />
            <IconButton
              icon={ArrowRight}
              label={t("前进", "Forward")}
              disabled={!forward()}
              onClick={() => travel(1)}
            />
          </div>
          <div class="workspace-name" data-tauri-drag-region>
            <i
              class="status-dot"
              classList={{ online: w.online() }}
              title={w.online() ? t("已连接", "Connected") : t("重新连接中", "Reconnecting")}
            />
            <span>ENTRA</span>
          </div>
          <Show when={hasSidebar()}>
            <IconButton icon={PanelLeft} label={t("切换侧栏", "Toggle sidebar")} onClick={toggleSide} />
          </Show>
        </div>
        <div class="tab-strip" data-tauri-drag-region>
          <Show when={chatActive() && w.agent()} fallback={
            <span class="tab">
              <Dynamic component={pages[page()][0]} size={14} />
              <b>{page() === "chat" && creatingAgent() ? t("新建助手", "New agent") : pageLabel(page())}</b>
            </span>
          }>
            {(agent) => (
              <>
                <ConversationTabs agentName={agent().name} chats={w.chatsFor(agent().id)} selected={w.id()}
                  pinned={pinned()} unread={w.unread} running={w.isRunning} open={openChat} />
                <IconButton class="new-conversation" icon={Plus} label={t("新建对话", "New chat")} onClick={newChat} />
                <Show when={w.id() && !w.threadFor(w.id())?.archivedAt && w.threadFor(w.id())?.kind !== "channel"}>
                  <IconButton icon={Waypoints} label={t("新建侧线程", "New side thread")} onClick={() => addSideThread()} />
                </Show>
                <Show when={w.archivedChats().length}>
                  <IconButton icon={BookOpen} label={t("已归档线程", "Archived threads")} onClick={() => setArchives(true)} />
                </Show>
              </>
            )}
          </Show>
        </div>
        <Show when={chatActive() && w.agent()}>
          <button
            class="runner"
            aria-label={t("切换运行时", "Switch runtime")}
            onClick={runner}
            disabled={currentAgentRunning()}
            title={t("切换运行时", "Switch runtime")}
          >
            <RuntimeIcon kind={provider()?.kind} size={15} />
            <span>{provider() ? runnerName(provider()!) : t("运行时", "Runtime")}
              {w.agent()?.modelName ? " · " + w.agent()!.modelName!.split("/").at(-1) : ""}
              {w.agent()?.reasoningEffort ? " · " + reasoningLabel(w.agent()!.reasoningEffort!) : ""}</span>
            <ChevronDown size={12} />
          </button>
          <IconButton
            icon={Pin}
            label={t("置顶当前对话", "Pin current chat")}
            active={!!w.id() && pinned() === w.id()}
            disabled={!w.id()}
            onClick={() => {
              const id = pinned() === w.id() ? "" : w.id();
              setPinned(id);
              save(`${p.scope}.pin`, id);
            }}
          />
        </Show>
      </header>
      <nav class="rail" aria-label={t("主导航", "Main navigation")}>
        <For each={nav}>
          {(item) => (
            <IconButton
              icon={pages[item][0]}
              label={pageLabel(item)}
              current={railPage() === item}
              onClick={() => route(item)}
            />
          )}
        </For>
        <div class="rail-spacer" />
        <IconButton
          icon={Command}
          label={t("快速查找", "Quick search")}
          onClick={() => {
            setTerm("");
            setSearch(true);
          }}
        />
        <IconButton
          icon={pages.providers[0]}
          label={pageLabel("providers")}
          current={railPage() === "providers"}
          onClick={() => route("providers")}
        />
        <IconButton
          icon={pages.devices[0]}
          label={pageLabel("devices")}
          current={railPage() === "devices"}
          onClick={() => route("devices")}
        />
        <IconButton
          icon={SettingsIcon}
          label={t("设置", "Settings")}
          current={railPage() === "settings"}
          onClick={() => route("settings")}
        />
        <div class="rail-rule" />
        <button
          class="account"
          title={t("本地工作区", "Local workspace")}
          aria-label={t("本地工作区", "Local workspace")}
          onClick={() => route("settings")}
        >
          E
        </button>
      </nav>
      <div class="canvas">
        <Show when={sidebarVisible()}>
          <aside class="sidebar">
            <Show
              when={page() === "chat"}
              fallback={
                <>
                  <h2>{t("个人设置", "Settings")}</h2>
                  <For each={settingsPages}>
                    {(item) => (
                      <button
                        class="nav-row"
                        classList={{ chosen: page() === item }}
                        aria-current={page() === item ? "page" : undefined}
                        onClick={() => route(item)}
                      >
                        <Dynamic component={pages[item][0]} size={16} />
                        {pageLabel(item)}
                      </button>
                    )}
                  </For>
                  <div class="side-footer">
                    <i class="status-dot" classList={{ online: w.online() }} />
                    {p.endpoint}
                  </div>
                </>
              }
            >
              <div class="chat-search-row">
                <label class="search-box">
                  <Search size={15} />
                  <input
                    aria-label={t("搜索助手或对话", "Search agents or chats")}
                    placeholder={t("搜索", "Search")}
                    value={filter()}
                    onInput={(e) => setFilter(e.currentTarget.value)}
                  />
                </label>
                <IconButton class="add-chat" icon={Plus} label={t("新建助手", "New agent")} onClick={newAgent} />
              </div>
              <div class="list-tabs">
                <ActivityTabs value={chatStatus()} change={setChatStatus} />
              </div>
              <div class="chat-list" role="group" aria-label={t("助手列表", "Agents")}>
                <For each={shownAgents()} fallback={w.loaded() && <p class="empty-list">
                  {w.agents().length ? t("没有匹配的助手", "No matching agents") : t("暂无助手", "No agents")}
                </p>}>
                  {(agent) => {
                    const chosen = () => chatActive() && w.agent()?.id === agent.id;
                    const running = () => agentRunning(agent.id);
                    const unread = () => w.chatsFor(agent.id).some((chat) => w.unread(chat.id));
                    const target = createMemo(() => sidebarChat(agent));
                    const preview = () => {
                      const latest = w.previewFor(target()?.id || "");
                      const content = latest?.content.replace(/^\s*(?:#{1,6}|>|[-*+])\s+/u, "").replace(/\s+/gu, " ").trim();
                      if (content) return content;
                      const count = latest?.attachmentCount ?? 0;
                      if (count) return t(`${count} 个附件`, count === 1 ? "1 attachment" : `${count} attachments`);
                      return t("暂无消息", "No messages yet");
                    };
                    return (
                      <button type="button" class="nav-row sidebar-agent" classList={{ chosen: chosen() }}
                        aria-label={agent.name} aria-current={chosen() ? "true" : undefined}
                        aria-description={[
                          preview(),
                          running() ? t("有会话运行中", "Has running chats") : unread() ? t("有未读会话", "Has unread chats") : "",
                        ].filter(Boolean).join(t("。", ". "))}
                        onClick={() => openChat(target()?.id || "", agent.id)}>
                        <Avatar agent={agent} size="compact" gaze="row" />
                        <span class="sidebar-agent-content">
                          <span class="sidebar-agent-name">{agent.name}</span>
                          <span class="sidebar-agent-preview">{preview()}</span>
                        </span>
                        <span class="sidebar-agent-status" aria-hidden="true">
                          <Show when={running()} fallback={<Show when={unread()}><i class="unread-dot" aria-hidden="true" /></Show>}>
                            <i class="status-dot online" aria-hidden="true" />
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </aside>
        </Show>
        <Show when={page() !== "chat"}>
          <section class="page-scroller">
            <Show when={page()} keyed>
              {(_route) => (
                <PageView w={w} page={page()} recordId={current().id} connectRunner={connectRunner}
                  backToCreate={creatingAgent() ? () => route("chat") : undefined} />
              )}
            </Show>
          </section>
        </Show>
        <Show when={creatingAgent()}>
          <CreateAgentPane w={w} scope={p.scope} visible={page() === "chat"}
            close={() => showCreateAgent(false)} created={createdAgent} manage={(id) => route("providers", id)} />
        </Show>
        <div ref={chatHost} class="chat-content-host" id="active-conversation" hidden={!chatActive()}
          role={chatActive() && w.agent() ? "tabpanel" : undefined}
          aria-labelledby={chatActive() && w.agent() ? conversationTabId(w.chat()?.id || "") : undefined}>
          <Show when={w.agent()} fallback={
            <main class="chat-main chat-onboarding">
              <Show when={w.loaded()} fallback={<p class="muted" role="status">{t("正在加载工作区…", "Loading workspace…")}</p>}>
                <div class="chat-empty">
                  <h2>{t("还没有助手", "No agents yet")}</h2>
                  <p>{t("创建一个助手，选择模型后即可开始对话。", "Create an agent and choose a model to start chatting.")}</p>
                  <button class="primary" onClick={newAgent}>
                    {t("新建助手", "New agent")}
                  </button>
                </div>
              </Show>
            </main>
          }>
            {(agent) => (
              <Chat w={w} go={openDetail} active={chatActive()} chatStarted={chatStarted} branch={addSideThread} identity={
                <>
                <button type="button" ref={detailsTrigger} class="bot-details-toggle"
                  title={t("查看助手资料", "View agent details")}
                  aria-label={t(`查看助手资料：${agent().name}`, `View agent details: ${agent().name}`)}
                  aria-expanded={detailsOpen()} aria-controls={detailsOpen() ? agentDetailsId : undefined} onClick={toggleDetails}>
                  <Avatar agent={agent()} size="tiny" gaze={chatActive() ? "nearby" : undefined} />
                  <span>{agent().name}</span>
                  <ChevronRight class="bot-details-hint" size={13} aria-hidden="true" />
                </button>
                <Show when={w.id() && w.threadFor(w.id()) && w.threadFor(w.id())?.kind !== "channel"}>
                  <button class="thread-lifecycle" type="button" disabled={w.running()} onClick={() =>
                    void w.archiveConversation(w.id(), !w.threadFor(w.id())?.archivedAt).catch(w.report)}>
                    {w.threadFor(w.id())?.archivedAt ? t("恢复线程", "Reopen thread") : t("归档线程", "Archive thread")}
                  </button>
                </Show>
                </>
              } />
            )}
          </Show>
          <Show when={detailsOpen() && w.agent()}>
            {(agent) => (
              <AgentDetails w={w} agent={agent()} provider={provider()}
                running={currentAgentRunning()} view={activeDetail()}
                close={() => closeDetails()} back={backDetail} open={openDetail} openChat={openChatFromDetails}
                switchRunner={runner} />
            )}
          </Show>
        </div>
      </div>
      <Show when={sideThreadForm()} keyed>
        {(form) => <EditDialog form={form} close={() => setSideThreadForm(undefined)} />}
      </Show>
      <Show when={archives()}>
        <Modal title={t("已归档线程", "Archived threads")} close={() => setArchives(false)}>
          <div class="archived-threads">
            <For each={w.archivedChats()}>{(chat) => <button type="button" class="nav-row" onClick={() => {
              setArchives(false);
              openChat(chat.id);
            }}>{chat.title}</button>}</For>
          </div>
        </Modal>
      </Show>
      <Show when={w.error()}>
        <div class="toast" role="alert">
          {w.error()}
          <Show when={!w.loaded()}>
            <button onClick={() => void w.start().catch(w.report)}>{t("重试", "Retry")}</button>
          </Show>
          <IconButton icon={X} label={t("关闭提示", "Dismiss")} onClick={() => w.setError("")} />
        </div>
      </Show>
      <Show when={w.agents().find((agent) => agent.id === runnerAgentId())}>
        {(agent) => (
          <RunnerPicker
            agent={agent()}
            runners={w.providers()}
            catalog={w.runtimeCatalog}
            close={() => setRunnerAgentId(undefined)}
            use={(choice) => useRunner(agent().id, choice)}
            details={(id) => {
              setRunnerAgentId(undefined);
              route("providers", id);
            }}
          />
        )}
      </Show>
      <Show when={runnerLogin()} keyed>
        {(login) => (
          <RunnerLoginDialog runner={login} refresh={() => w.refresh()}
            close={() => setRunnerLogin(undefined)} />
        )}
      </Show>
      <Show when={search()}>
        <Modal title={t("快速查找", "Quick search")} close={() => setSearch(false)}>
          <input
            class="palette-input"
            autofocus
            placeholder={t("搜索页面或对话…", "Search pages or chats…")}
            value={term()}
            onInput={(e) => setTerm(e.currentTarget.value)}
          />
          <div class="palette-items">
            <For
              each={(Object.keys(pages) as Page[]).filter((k) =>
                pageLabel(k).toLowerCase().includes(term().toLowerCase()),
              )}
            >
              {(item) => (
                <button
                  onClick={() => {
                    route(item);
                    setSearch(false);
                  }}
                >
                  <Dynamic component={pages[item][0]} size={16} />
                  {pageLabel(item)}
                </button>
              )}
            </For>
            <For each={w.chats().filter((c) => c.title.toLowerCase().includes(term().toLowerCase()))}>
              {(c) => (
                <button
                  onClick={() => {
                    openChat(c.id);
                    setSearch(false);
                  }}
                >
                  <Avatar agent={w.agents().find((agent) => agent.id === c.agentId)} size="tiny" />
                  {c.title}
                </button>
              )}
            </For>
          </div>
        </Modal>
      </Show>
    </div>
  );
}
export default function App() {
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
    save("theme", theme());
    save("reduceMotion", reduceMotion() ? "1" : "0");
  });
  async function enter(secret?: string) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await connect(port(), secret);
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
      setPort(servicePort);
      await enter();
    } catch (e) {
      setError(String(e));
      setReady(true);
    }
  });
  onCleanup(() => {
    mq.removeEventListener("change", media);
    window.removeEventListener("entra-unauthorized", unauthorized);
  });
  return (
    <Show
      when={scope()}
      keyed
      fallback={
        <div class="login">
          <div class="login-bar" data-tauri-drag-region />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void enter(token() || undefined);
            }}
          >
            <Avatar />
            <h1>ENTRA</h1>
            <h2>
              {ready() ? t("连接本地工作区", "Connect to your workspace") : t("正在连接…", "Connecting…")}
            </h2>
            <Show when={ready()}>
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
            </Show>
          </form>
        </div>
      }
    >
      {(id) => <WorkspaceView scope={id} endpoint={native ? `127.0.0.1:${port()}` : location.host} />}
    </Show>
  );
}
