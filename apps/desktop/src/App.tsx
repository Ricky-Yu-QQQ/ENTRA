import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Dynamic } from "solid-js/web";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Command,
  Folder,
  PanelLeft,
  PanelRight,
  Pin,
  Plus,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  X,
} from "lucide-solid";
import { ApiError, api, connect, connectionInfo, native } from "./api";
import { Chat } from "./chat";
import { PageView, pages, pageLabel, type Page } from "./pages";
import { language, read, reduceMotion, save, stamp, t, theme } from "./preferences";
import { Avatar, EditDialog, IconButton, Modal, type ActionForm } from "./ui";
import { createWorkspace } from "./workspace";

const nav: Page[] = ["chat", "agents", "tasks", "routines", "usage", "memory", "skills"];
const workPages: Page[] = ["tasks", "outcomes", "routines", "memory", "dream", "skills", "usage"];
const settingsPages: Page[] = ["settings", "agents", "providers", "devices"];
function WorkspaceView(p: { scope: string; endpoint: string }) {
  const w = createWorkspace(p.scope);
  const parse = () => {
    const [name, id] = location.hash.slice(1).split("/");
    return { page: Object.hasOwn(pages, name) ? (name as Page) : ("chat" as Page), id };
  };
  const [page, setPage] = createSignal<Page>(parse().page),
    [filter, setFilter] = createSignal(""),
    [onlyActive, setOnlyActive] = createSignal(false);
  const [side, setSide] = createSignal(read("sidebar") === null ? innerWidth > 620 : read("sidebar") !== "closed"),
    [context, setContext] = createSignal(read("context") === "open");
  const [search, setSearch] = createSignal(false),
    [term, setTerm] = createSignal(""),
    [form, setForm] = createSignal<ActionForm>();
  const [more, setMore] = createSignal(false),
    [pinned, setPinned] = createSignal(read(`${p.scope}.pin`) || "");
  const [back, setBack] = createSignal(false),
    [forward, setForward] = createSignal(false);
  let timeline: string[] = [location.hash],
    pointer = 0;
  const shown = () =>
    w
      .chats()
      .filter((c) => (!onlyActive() || c.activeRunId) && c.title.toLowerCase().includes(filter().toLowerCase()))
      .sort((a, b) => Number(b.id === pinned()) - Number(a.id === pinned()));
  const provider = createMemo(() => w.providers().find((x) => x.id === w.agent()?.providerId));
  function route(target: Page, id?: string) {
    const hash = `#${target}${id ? `/${encodeURIComponent(id)}` : ""}`;
    if (location.hash !== hash) location.hash = hash;
    else applyRoute();
  }
  function applyRoute() {
    const r = parse();
    setPage(r.page);
    setMore(false);
    if (r.page === "chat" && r.id && w.chats().some((c) => c.id === r.id) && w.id() !== r.id) w.select(r.id);
    const hash = location.hash;
    if (hash !== timeline[pointer]) {
      timeline = [...timeline.slice(0, pointer + 1), hash];
      pointer++;
    }
    setBack(pointer > 0);
    setForward(pointer < timeline.length - 1);
  }
  function travel(by: number) {
    const next = pointer + by;
    if (next < 0 || next >= timeline.length) return;
    pointer = next;
    history.go(by);
  }
  function openChat(id: string) {
    if (innerWidth <= 620) setSide(false);
    if (id) w.select(id);
    route("chat", id);
  }
  function newChat() {
    setForm({
      title: t("新建对话", "New chat"),
      fields: [
        {
          key: "agentId",
          label: t("助手", "Agent"),
          type: "select",
          initial: w.agent()?.id,
          choices: w.agents().map((a) => ({ value: a.id, label: a.name })),
        },
        { key: "title", label: t("对话名称（可选）", "Chat title (optional)"), optional: true },
      ],
      confirm: t("开始对话", "Start chat"),
      submit: async (v) => {
        if (v.title.trim()) {
          const id = await w.create(v.agentId, v.title.trim());
          route("chat", id);
        } else {
          w.select("", v.agentId);
          route("chat");
        }
      },
    });
  }
  function runner() {
    const agent = w.agent();
    if (!agent) return;
    setForm({
      title: t("切换运行器", "Switch runner"),
      fields: [
        {
          key: "providerId",
          label: `${agent.name} · ${t("运行器", "Runner")}`,
          type: "select",
          initial: agent.providerId,
          choices: w
            .providers()
            .filter((r) => r.status === "ready" || r.id === agent.providerId)
            .map((r) => ({ value: r.id, label: r.name })),
        },
      ],
      submit: async (v) => {
        if (v.providerId === agent.providerId) return;
        try {
          await api(`agents/${encodeURIComponent(agent.id)}/provider`, "PATCH", v);
        } catch (e) {
          if (e instanceof ApiError && e.status === 404)
            throw Error(
              t(
                "当前守护进程尚未提供切换运行器接口。请用新版 ENTRA 守护进程打开此工作区。",
                "This daemon needs an update to switch runners in place.",
              ),
            );
          throw e;
        }
        await w.refresh();
      },
    });
  }
  function keys(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setTerm("");
        setSearch((v) => !v);
      }
      if (e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (!document.querySelector("dialog[open]")) newChat();
      }
    }
    if (e.key === "Escape") setMore(false);
  }
  onMount(async () => {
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
    window.removeEventListener("hashchange", applyRoute);
    window.removeEventListener("keydown", keys);
  });
  const settings = () => settingsPages.includes(page());
  function toggleSide() {
    const next = !side();
    setSide(next);
    save("sidebar", next ? "open" : "closed");
  }
  function toggleContext() {
    const next = !context();
    setContext(next);
    save("context", next ? "open" : "closed");
  }
  return (
    <div class="shell" classList={{ "with-side": side(), "with-context": context() && page() === "chat" }}>
      <header class="titlebar" data-tauri-drag-region>
        <div class="title-leading" data-tauri-drag-region>
          <div
            class="history"
            classList={{ "mac-native": native && /Mac/.test(navigator.platform) }}
            data-tauri-drag-region
          >
            <IconButton icon={ArrowLeft} label={t("后退", "Back")} disabled={!back()} onClick={() => travel(-1)} />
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
          <IconButton icon={PanelLeft} label={t("切换侧栏", "Toggle sidebar")} onClick={toggleSide} />
        </div>
        <div class="tab-strip" data-tauri-drag-region>
          <span class="tab">
            {page() === "chat" ? <Avatar small /> : <Dynamic component={pages[page()][0]} size={14} />}
            <b>{page() === "chat" ? w.agent()?.name || pageLabel("chat") : pageLabel(page())}</b>
          </span>
          <IconButton icon={Plus} label={t("新建对话", "New chat")} onClick={newChat} />
        </div>
        <Show when={page() === "chat"}>
          <button
            class="runner"
            aria-label={t("切换运行器", "Switch runner")}
            onClick={runner}
            disabled={!w.agent() || w.running()}
            title={t("切换运行器", "Switch runner")}
          >
            <Bot size={14} />
            {provider()?.name || t("运行器", "Runner")}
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
          <span class="top-divider" />
          <IconButton
            icon={PanelRight}
            label={t("切换上下文面板", "Toggle context panel")}
            active={context()}
            onClick={toggleContext}
          />
        </Show>
      </header>
      <nav class="rail" aria-label={t("主导航", "Main navigation")}>
        <For each={nav}>
          {(item) => (
            <IconButton
              icon={pages[item][0]}
              label={pageLabel(item)}
              active={page() === item}
              onClick={() => route(item)}
            />
          )}
        </For>
        <IconButton
          icon={SlidersHorizontal}
          label={t("更多页面", "More pages")}
          active={more()}
          onClick={() => setMore((v) => !v)}
        />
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
          icon={pages.devices[0]}
          label={pageLabel("devices")}
          active={page() === "devices"}
          onClick={() => route("devices")}
        />
        <IconButton
          icon={SettingsIcon}
          label={t("设置", "Settings")}
          active={page() === "settings"}
          onClick={() => route("settings")}
        />
        <div class="rail-rule" />
        <button
          class="account"
          title={t("本地工作区", "Local workspace")}
          aria-label={t("本地工作区", "Local workspace")}
          onClick={() => route("agents")}
        >
          E
        </button>
      </nav>
      <Show when={more()}>
        <div class="popover">
          <For each={Object.keys(pages) as Page[]}>
            {(item) => (
              <button onClick={() => route(item)}>
                <Dynamic component={pages[item][0]} size={15} />
                {pageLabel(item)}
              </button>
            )}
          </For>
        </div>
      </Show>
      <div class="canvas">
        <Show when={side()}>
          <aside class="sidebar">
            <Show
              when={page() === "chat"}
              fallback={
                <>
                  <h2>{settings() ? t("个人设置", "Settings") : t("工作区", "Workspace")}</h2>
                  <For each={settings() ? settingsPages : workPages}>
                    {(item) => (
                      <button class="nav-row" classList={{ chosen: page() === item }} onClick={() => route(item)}>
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
              <div class="list-toolbar">
                <label class="search-box">
                  <Search size={15} />
                  <input
                    aria-label={t("搜索对话", "Search chats")}
                    placeholder={t("搜索", "Search")}
                    value={filter()}
                    onInput={(e) => setFilter(e.currentTarget.value)}
                  />
                </label>
                <IconButton class="add-chat" icon={Plus} label={t("添加对话", "Add chat")} onClick={newChat} />
              </div>
              <div class="list-tabs">
                <button classList={{ selected: !onlyActive() }} onClick={() => setOnlyActive(false)}>
                  {t("全部", "All")}
                </button>
                <button classList={{ selected: onlyActive() }} onClick={() => setOnlyActive(true)}>
                  {t("运行中", "Running")}
                </button>
                <span />
                <IconButton
                  icon={Search}
                  label={t("全局搜索", "Search workspace")}
                  onClick={() => {
                    setTerm("");
                    setSearch(true);
                  }}
                />
              </div>
              <div class="chat-list">
                <For each={shown()} fallback={<p class="empty-list">{t("暂无对话", "No chats")}</p>}>
                  {(c) => (
                    <button
                      class="chat-row"
                      classList={{ chosen: c.id === w.id() }}
                      onClick={() => openChat(c.id)}
                    >
                      <Avatar />
                      <span class="row-lines">
                        <span>
                          <strong>{c.title}</strong>
                          <time>{stamp(c.updatedAt)}</time>
                        </span>
                        <small>
                          {c.id === w.id() && w.messages().length
                            ? w.messages().at(-1)?.content
                            : w.agents().find((a) => a.id === c.agentId)?.name}
                        </small>
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </aside>
        </Show>
        <Show
          when={page() === "chat"}
          fallback={
            <section class="page-scroller">
              <Show when={page()} keyed>
                {(item) => <PageView w={w} page={item} openChat={openChat} />}
              </Show>
            </section>
          }
        >
          <Chat w={w} go={route} />
          <Show when={context()}>
            <aside class="context">
              <div class="context-head">
                <h2>{t("上下文", "Context")}</h2>
                <IconButton icon={X} label={t("收起上下文", "Close context")} onClick={toggleContext} />
              </div>
              <div class="context-items">
                <div class="context-agent">
                  <Avatar />
                  <strong>{w.agent()?.name}</strong>
                  <small>{provider()?.name}</small>
                </div>
                <For each={["tasks", "memory", "skills", "agents"] as Page[]}>
                  {(item) => (
                    <button onClick={() => route(item)}>
                      <Dynamic component={pages[item][0]} size={16} />
                      {pageLabel(item)}
                      <ChevronRight size={14} />
                    </button>
                  )}
                </For>
                <Show when={w.chat()?.workspacePath}>
                  <p class="path">
                    <Folder size={14} />
                    {w.chat()?.workspacePath}
                  </p>
                </Show>
              </div>
            </aside>
          </Show>
        </Show>
      </div>
      <Show when={w.error()}>
        <div class="toast" role="alert">
          {w.error()}
          <Show when={!w.loaded()}>
            <button onClick={() => void w.start().catch(w.report)}>{t("重试", "Retry")}</button>
          </Show>
          <IconButton icon={X} label={t("关闭提示", "Dismiss")} onClick={() => w.setError("")} />
        </div>
      </Show>
      <Show when={form()} keyed>
        {(f) => <EditDialog form={f} close={() => setForm(undefined)} />}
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
                  <Avatar small />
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
    document.documentElement.dataset.theme = theme() === "system" ? (systemDark() ? "dark" : "light") : theme();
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
      if (secret || native) setError(e instanceof Error ? e.message : String(e));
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
      const [servicePort, auto] = await connectionInfo();
      setPort(servicePort);
      if (auto) await enter();
      else setReady(true);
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
            <h2>{ready() ? t("连接本地工作区", "Connect to your workspace") : t("正在连接…", "Connecting…")}</h2>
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
