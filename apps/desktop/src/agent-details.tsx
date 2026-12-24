import { AgentMemoryRuntimeRow } from "./memory-runtime-picker";
import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup } from "solid-js";
import { Dynamic } from "solid-js/web";
import { resolveBotIdentity, type Agent, type ArtifactRef, type ProviderProfile } from "@entra/contracts";
import { cloudReasonLabel } from "./cloud-identity";
import { api, RemoteHostConnectionError } from "./api";
import { AgentInstructions } from "./agent-instructions";
import { AgentProfileName, EditAgentAvatar } from "./agent-profile";
import { ArtifactPreview, AttachmentIcon, type PreviewArtifact } from "./artifact-preview";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Copy, Folder, Pencil, X } from "./icons";
import { AgentDream, AgentMemory } from "./memory";
import { AgentOutcomes, AgentRoutines, AgentTasks } from "./planning";
import { t } from "./preferences";
import { RuntimeIcon, runnerName } from "./runtime-display";
import { reasoningLabel } from "./runtime-model-picker";
import { AgentSkills } from "./skills";
import { Avatar, EditDialog, IconButton } from "./ui";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { agentSectionOrder, agentSections, createRecordActions, sectionLabel, type AgentSection, type AgentSectionProps } from "./workbench";
import type { Workspace } from "./workspace";
import { hostStatusLabel } from "./workspace-hosts";

export const agentDetailsId = "bot-details";
export type DetailSelection = { section: AgentSection; recordId?: string };
type ListedArtifact = PreviewArtifact & Pick<ArtifactRef, "sizeBytes"> & { conversationTitle: string };
function AgentFiles(p: { w: Workspace; agentId: string; revision: number }) {
  const [file, setFile] = createSignal<ListedArtifact>();
  type Files = { artifacts: ListedArtifact[] };
  const cache = p.w.remoteRecords.entry(p.agentId, "files");
  const [items, { refetch }] = createResource(() => p.revision, async () => {
    try {
      const files = await api<Files>(`agents/${encodeURIComponent(p.agentId)}/artifacts`);
      cache?.put(files);
      return files;
    } catch (error) {
      if (error instanceof RemoteHostConnectionError && cache?.value) return cache.value as Files;
      cache?.put(undefined);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, { initialValue: cache?.value as Files | undefined });
  const [filter, setFilter] = createSignal<"all" | "media" | "files">("all");
  const shown = createMemo(() => {
    const data = items();
    if (!data || !("artifacts" in data)) return [];
    if (filter() === "all") return data.artifacts;
    return data.artifacts.filter(({ mimeType }) => /^(?:image|audio|video)\//u.test(mimeType) === (filter() === "media"));
  });
  const error = () => {
    const data = items();
    return data && "error" in data ? data.error : undefined;
  };
  return (
    <>
      <div class="context-file-filters" role="group" aria-label={t("附件类型", "Attachment type")}>
        <For each={["all", "media", "files"] as const}>
          {(type) => (
            <button type="button" aria-pressed={filter() === type} onClick={() => setFilter(type)}>
              {type === "all" ? t("全部", "All") : type === "media" ? t("媒体", "Media") : t("文件", "Files")}
            </button>
          )}
        </For>
      </div>
      <Show when={items() || !items.loading} fallback={<p class="context-empty" role="status">{t("正在读取附件…", "Loading attachments…")}</p>}>
        <Show when={!error()} fallback={
          <div class="context-empty">
            <p class="error" role="alert">{error()}</p>
            <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
          </div>
        }>
          <ul class="context-files">
            <For each={shown()} fallback={
              <li class="context-empty">{filter() === "all" ? t("暂无附件", "No attachments yet") : t("没有此类附件", "No attachments of this type")}</li>
            }>
              {(item) => (
                <li>
                  <button type="button" class="context-file" data-hint={item.displayName || item.name} onClick={() => setFile(item)}>
                    <AttachmentIcon item={item} />
                    <span>
                      <strong>{item.displayName || item.name}</strong>
                      <small>{item.conversationTitle} · {item.sizeBytes < 1024 ? `${item.sizeBytes} B` : `${Math.round(item.sizeBytes / 1024)} KiB`}</small>
                    </span>
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={file()} keyed>{(item) => <ArtifactPreview item={item} items={shown()} close={() => setFile(undefined)} />}</Show>
    </>
  );
}

function AgentProfileHeader(p: {
  w: Workspace; agent: Agent; running: boolean;
  editingAvatar: boolean; toggleAvatar(trigger: HTMLButtonElement): void;
}) {
  const editLabel = () => t("编辑助手形象", "Edit avatar");
  return (
    <div class="context-profile">
      <button type="button" class="context-portrait-button" aria-expanded={p.editingAvatar}
        aria-label={editLabel()} title={editLabel()} onClick={(event) => p.toggleAvatar(event.currentTarget)}>
        <Avatar agent={p.agent} state={p.w.avatarState(p.agent)} gaze="nearby" />
        <span class="context-portrait-pencil"><Pencil size={12} aria-hidden="true" /></span>
      </button>
      <AgentProfileName agent={p.agent} save={p.w.updateAgentProfile} report={p.w.report} />
      <span class="context-status">
        <Show when={p.running}><i class="status-dot online" aria-hidden="true" /></Show>
        <span>{p.running ? t("运行中", "Running") : p.agent.status === "paused" ? t("已暂停", "Paused") : t("空闲", "Idle")}</span>
        <Show when={p.w.hostFor(p.agent.id)}>{(host) => <> · {host().name}</>}</Show>
      </span>
    </div>
  );
}

function AgentDirectories(p: { w: Workspace; agent: Agent }) {
  const [copied, setCopied] = createSignal<string>();
  const paths = createMemo(() => [...new Set([
    p.agent.workspacePath,
    ...p.w.chatsFor(p.agent.id).map(({ workspacePath }) => workspacePath),
  ].filter(Boolean))]);
  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(path);
    } catch {
      p.w.report(new Error(t("复制路径失败，可以选中路径后手动复制。", "Could not copy the path. Select the path to copy it manually.")));
    }
  }
  return (
    <Show when={paths().length}>
      <details class="context-directories">
        <summary aria-label={t("工作目录", "Working directories")}>
          <Folder size={16} aria-hidden="true" />
          <span>{t("工作目录", "Working directories")}</span>
          <ChevronRight class="context-directory-chevron" size={14} aria-hidden="true" />
        </summary>
        <ul>
          <For each={paths()}>{(path) => (
            <li>
              <div class="context-directory-entry">
                <span>{path === p.agent.workspacePath ? t("默认目录", "Default directory") : t("会话目录", "Conversation directory")}</span>
                <div class="context-directory-path">{path}</div>
              </div>
              <IconButton class="context-directory-copy" icon={copied() === path ? Check : Copy}
                label={copied() === path ? t("已复制路径", "Path copied") : t("复制路径", "Copy path")}
                onClick={() => void copyPath(path)} />
            </li>
          )}</For>
        </ul>
      </details>
    </Show>
  );
}

function AgentSummary(p: {
  w: Workspace;
  agent: Agent;
  provider?: ProviderProfile;
  running: boolean;
  open(section: AgentSection): void;
  runtimeBusy: boolean;
  switchRunner(trigger: HTMLButtonElement, workspaceDefault?: boolean): void;
  runnerOpen: boolean;
  workspaceRunnerOpen: boolean;
}) {
  const [tab, setTab] = createSignal("info");
  const [avatarEdit, setAvatarEdit] = createSignal<{ agentId: string; trigger: HTMLButtonElement }>();
  const editingAvatar = () => {
    const edit = avatarEdit();
    return edit?.agentId === p.agent.id ? edit : undefined;
  };
  const runtime = () => p.provider ? runnerName(p.provider) : p.agent.providerId;
  const model = () => [p.agent.modelName, p.agent.reasoningEffort && reasoningLabel(p.agent.reasoningEffort)].filter(Boolean).join(" · ");
  const workspaceModel = () => {
    const target = p.agent.workspaceRuntime;
    if (!target?.modelName) return t("未设置", "Not set");
    return `${target.modelName} · ${target.reasoningEffort ? reasoningLabel(target.reasoningEffort) : t("默认强度", "Default effort")}`;
  };
  const dotIdentity = () => p.agent.providerId === "external-dot-mcp"
    ? resolveBotIdentity({
        id: p.agent.id, name: p.agent.name, providerId: p.agent.providerId,
        hostId: p.w.hostFor(p.agent.id)?.id, hostName: p.w.hostFor(p.agent.id)?.name,
        cloudIdentity: p.agent.cloudIdentity,
      })
    : undefined;
  return (
    <>
      <Show when={p.agent.id} keyed>
        {(id) => <AgentProfileHeader w={p.w} agent={p.agent} running={p.running} editingAvatar={!!editingAvatar()}
          toggleAvatar={(trigger) => {
            setTab("info");
            setAvatarEdit(editingAvatar() ? undefined : { agentId: id, trigger });
          }} />}
      </Show>
      <div class="context-tabs" role="group" aria-label={t("资料栏目", "Agent details sections")}>
        <For each={navigation.assistantTabs}>{({ id, zh, en }) =>
          <button type="button" aria-pressed={tab() === id} onClick={() => {
            if (id !== "info") setAvatarEdit(undefined);
            setTab(id);
          }}>{t(zh, en)}</button>}
        </For>
      </div>
      <Show when={tab() === "info"} fallback={
        <Show when={p.agent.id} keyed>{(id) => <AgentFiles w={p.w} agentId={id} revision={p.w.revision()} />}</Show>
      }>
        <Show when={editingAvatar()} keyed>{({ trigger }) => (
          <EditAgentAvatar agent={p.agent} trigger={trigger} save={p.w.updateAgentProfile} report={p.w.report}
            close={() => setAvatarEdit(undefined)} />
        )}</Show>
        <h3 class="context-section-caption">{t("环境与模型", "Environment and model")}</h3>
        <dl class="context-facts">
          <Show when={p.w.hostFor(p.agent.id)}>{(host) => (
            <div>
              <dt>{t("所在主机", "Host")}</dt>
              <dd class="context-host">
                <span classList={{ "host-unreachable": !host().online }}>{host().name}</span>
                <small>{hostStatusLabel(host(), p.w.directory()?.hostId)}</small>
              </dd>
            </div>
          )}</Show>
          <div>
            <dt>{t("运行时与模型", "Runtime and model")}</dt>
            <dd>
              <Show when={p.agent.providerId !== "external-dot-mcp"} fallback={<span>OpenAI Dot · {t("云端", "Cloud")}</span>}>
              <button type="button" class="context-runtime-button" disabled={p.runtimeBusy}
                aria-label={t("切换运行时与模型", "Switch runtime and model")} aria-haspopup="dialog" aria-expanded={p.runnerOpen}
                onClick={(event) => p.switchRunner(event.currentTarget)}>
                <RuntimeIcon kind={p.provider?.kind} size={14} />
                <span class="context-runtime-text">
                  {runtime()}<Show when={model()}>{(name) => <> · {name()}</>}</Show>
                </span>
                <ChevronDown size={12} aria-hidden="true" />
              </button>
              </Show>
            </dd>
          </div>
          <Show when={dotIdentity()}>{(identity) => {
            const detail = () => {
              const current = identity();
              return current.kind === "cloud_verified"
                ? current.accountLabel ?? current.principalId
                : cloudReasonLabel(p.agent.cloudIdentity?.reason);
            };
            return (<>
            <div>
              <dt>{t("云端主体身份", "Cloud identity")}</dt>
              <dd class="context-host-stack">
                <span classList={{ "host-unverified": !identity().verified }}>
                  {identity().verified ? t("已核验", "Verified") : t("待核验", "Pending verification")}
                </span>
                <small>{detail()}</small>
              </dd>
            </div>
            <Show when={identity().kind === "cloud_verified" && p.agent.cloudIdentity?.hosts?.length}>
              <div>
                <dt>{t("关联主机", "Bound hosts")}</dt>
                <dd class="context-host-stack">
                  <For each={p.agent.cloudIdentity!.hosts!}>{(binding) => (
                    <small>{binding.hostName} · {binding.hostId === p.w.directory()?.hostId
                      ? t("此电脑", "This computer")
                      : binding.online ? t("在线", "Online") : t("离线", "Offline")}</small>
                  )}</For>
                </dd>
              </div>
            </Show>
          </>);
          }}</Show>
          <Show when={p.agent.providerId !== "external-dot-mcp"}>
            <div>
              <dt>{t("新工作区默认模型", "New workspace model")}</dt>
              <dd>
                <button type="button" class="context-runtime-button" aria-haspopup="dialog" aria-expanded={p.workspaceRunnerOpen}
                  aria-label={t("新工作区默认模型", "New workspace model")}
                  onClick={(event) => p.switchRunner(event.currentTarget, true)}>
                  <span class="context-runtime-text">{workspaceModel()}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </dd>
            </div>
          </Show>
          <Show when={p.agent.providerId !== "external-dot-mcp"}>
            <AgentMemoryRuntimeRow w={p.w} agent={p.agent} />
          </Show>
          <Show when={p.agent.role && p.agent.role !== "Assistant"}>
            <div><dt>{t("角色", "Role")}</dt><dd>{p.agent.role}</dd></div>
          </Show>
        </dl>
        <Show when={p.agent.providerId !== "external-dot-mcp"}>
        <h3 class="context-section-caption">{t("工作区与能力", "Workspace and capabilities")}</h3>
        <div class="context-links context-workbench-links">
          <Show when={p.agent.id} keyed>
            {(_id) => <AgentDirectories w={p.w} agent={p.agent} />}
          </Show>
          <For each={agentSectionOrder}>
            {(section) => (
              <button type="button" onClick={() => p.open(section)}>
                <Dynamic component={agentSections[section]} size={16} aria-hidden="true" />
                {sectionLabel(section)}
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            )}
          </For>
        </div>
        </Show>
      </Show>
    </>
  );
}

export function AgentSectionContent(p: {
  w: Workspace;
  agent: Agent;
  view?: DetailSelection;
  open(section: AgentSection, recordId?: string): void;
  openChat(id: string, messageId?: string): void;
}) {
  const actions = createRecordActions(p.w);
  let active = true;
  onCleanup(() => { active = false; });
  const props: AgentSectionProps = {
    w: p.w,
    get agent() { return p.agent; },
    get recordId() { return p.view?.recordId; },
    get busy() { return actions.busy; },
    act: actions.act,
    show: actions.show,
    open: p.open,
    openChat: p.openChat,
    isViewing: (id) => active && !!p.view && p.view.recordId === id,
  };
  return (
    <>
      <Switch>
        <Match when={p.view?.section === "outcomes"}><AgentOutcomes {...props} /></Match>
        <Match when={p.view?.section === "tasks"}>
          <AgentTasks {...props} />
        </Match>
        <Match when={p.view?.section === "automations"}><AgentRoutines {...props} /></Match>
        <Match when={p.view?.section === "memory"}><AgentMemory {...props} /></Match>
        <Match when={p.view?.section === "dream"}><AgentDream {...props} /></Match>
        <Match when={p.view?.section === "skills"}><AgentSkills {...props} /></Match>
        <Match when={p.view?.section === "instructions"}><AgentInstructions w={p.w} agent={p.agent} /></Match>
      </Switch>
      <Show when={actions.form()} keyed>
        {(form) => <EditDialog form={form} close={actions.closeForm} />}
      </Show>
    </>
  );
}

export function AgentDetails(p: {
  w: Workspace;
  agent: Agent;
  provider?: ProviderProfile;
  running: boolean;
  view?: DetailSelection;
  close(): void;
  back(): void;
  open(section: AgentSection, recordId?: string): void;
  openChat(id: string, messageId?: string): void;
  runtimeBusy: boolean;
  switchRunner(trigger: HTMLButtonElement, workspaceDefault?: boolean): void;
  runnerOpen: boolean;
  workspaceRunnerOpen: boolean;
}) {
  let heading!: HTMLHeadingElement, body!: HTMLDivElement;
  createEffect(on(
    () => [p.view?.section, p.view?.recordId] as const,
    () => {
      body.scrollTop = 0;
      if (!document.querySelector("dialog[open]")) heading.focus({ preventScroll: true });
    },
    { defer: true },
  ));
  return (
    <aside class="context" id={agentDetailsId} aria-label={t("助手资料", "Agent details")}>
      <div class="context-head" classList={{ "context-summary-head": !p.view }}>
        <Show when={p.view}>
          {(view) => <IconButton icon={ArrowLeft} label={view().recordId
            ? t("返回列表", "Back to list") : t("返回助手资料", "Back to agent details")} onClick={p.back} />}
        </Show>
        <h2 ref={heading} tabIndex={-1}>{p.view ? sectionLabel(p.view.section) : t("助手资料", "Agent details")}</h2>
        <IconButton icon={X} label={t("收起助手资料", "Close agent details")} onClick={p.close} />
      </div>
      <div ref={body} class="context-scroll" classList={{ "context-section": Boolean(p.view) }}>
        <Show when={p.view && p.agent.id + "/" + p.view.section} keyed fallback={
          <AgentSummary w={p.w} agent={p.agent} provider={p.provider} running={p.running}
            open={p.open} runtimeBusy={p.runtimeBusy} switchRunner={p.switchRunner} runnerOpen={p.runnerOpen} workspaceRunnerOpen={p.workspaceRunnerOpen} />
        }>
          {(_key) => <AgentSectionContent w={p.w} agent={p.agent} view={p.view} open={p.open} openChat={p.openChat} />}
        </Show>
      </div>
    </aside>
  );
}
