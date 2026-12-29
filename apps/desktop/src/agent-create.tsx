import { CreateMemoryRuntimePicker } from "./memory-runtime-picker";
import { Match, Show, Switch, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { ConversationRuntimeSchema, type ConversationRuntime, AgentAvatarDesignSchema, AgentAvatarSchema, isGrayAvatarTint, WorkspaceHostIdSchema, type AgentAvatar, type ProviderProfile, type WorkspaceHost } from "@entra/contracts";
import { ApiError, api, apiAt, requestId } from "./api";
import { read, save, t } from "./preferences";
import { RuntimeModelPicker, modelLabel, reasoningLabel, type RuntimeSelection } from "./runtime-model-picker";
import { Modal } from "./ui";
import { Select } from "./select";
import { remoteRuntime, type RuntimeCatalog } from "./runtime-catalog";
import { defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { CreateAvatarPicker } from "./avatar-picker";
import type { AgentCreation, Workspace } from "./workspace";

type PickerSection = "main" | "workspace" | "memory" | null;
type Draft = {
  name: string;
  color: AgentAvatar;
  design: StudioDesign;
  hostId: string;
  memoryRuntime?: ConversationRuntime | null;
  runtime: RuntimeSelection;
  workspaceRuntime: RuntimeSelection;
  requestId: string;
  greetingLanguage: string;
};
const emptyRuntime: RuntimeSelection = { providerId: "", modelName: "", reasoningEffort: "" };

function loadDraft(key: string): Draft {
  let saved: Partial<Draft> = {};
  try { saved = JSON.parse(read(key) ?? "{}") ?? {}; } catch { /* Ignore malformed preferences. */ }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  const loadRuntime = (value?: Partial<RuntimeSelection>): RuntimeSelection => ({
    providerId: string(value?.providerId),
    modelName: string(value?.modelName),
    reasoningEffort: string(value?.reasoningEffort),
  });
  return {
    memoryRuntime: ConversationRuntimeSchema.nullish().safeParse(saved.memoryRuntime).data,
    hostId: WorkspaceHostIdSchema.safeParse(saved.hostId).data ?? "",
    requestId: string(saved.requestId),
    greetingLanguage: string(saved.greetingLanguage),
    name: string(saved.name),
    color: AgentAvatarSchema.safeParse(saved.color).data ?? "ocean",
    design: studioDesign(AgentAvatarDesignSchema.safeParse(saved.design).data ?? defaultAvatarDesign),
    runtime: loadRuntime(saved.runtime),
    workspaceRuntime: loadRuntime(saved.workspaceRuntime),
  };
}

function AgentModelPickers(p: {
  runtimes: readonly ProviderProfile[];
  catalog: RuntimeCatalog;
  runtime: RuntimeSelection;
  workspaceRuntime: RuntimeSelection;
  changeRuntime(runtime: RuntimeSelection): void;
  changeWorkspaceRuntime(workspaceRuntime: RuntimeSelection): void;
  manage?(id?: string): void;
  disabled: boolean;
  openPicker: PickerSection;
  togglePicker(section: Exclude<PickerSection, null>): (open: boolean) => void;
}) {
  const modelFor = (selection: RuntimeSelection) =>
    p.catalog.entries[selection.providerId]?.models?.find(({ id }) => id === selection.modelName);
  const workspaceSummary = () => {
    if (p.workspaceRuntime.modelName) {
      const matched = modelFor(p.workspaceRuntime);
      const label = matched ? modelLabel(matched) : p.workspaceRuntime.modelName;
      return [label, p.workspaceRuntime.reasoningEffort && reasoningLabel(p.workspaceRuntime.reasoningEffort)]
        .filter(Boolean).join(" · ");
    }
    const fallback = modelFor(p.runtime);
    const label = fallback ? modelLabel(fallback) : p.runtime.modelName;
    return label ? `${t("跟随主模型", "Follow main model")}（${label}）` : t("跟随主模型", "Follow main model");
  };
  const workspaceLabel = () => t("新工作区默认模型", "New workspace model");
  return <>
    <RuntimeModelPicker runtimes={p.runtimes} catalog={p.catalog} value={p.runtime}
      change={p.changeRuntime} manage={p.manage} disabled={p.disabled}
      open={p.openPicker === "main"} onOpenChange={p.togglePicker("main")} />
    <RuntimeModelPicker runtimes={p.runtimes} catalog={p.catalog} value={p.workspaceRuntime}
      change={p.changeWorkspaceRuntime} manage={p.manage} disabled={p.disabled}
      open={p.openPicker === "workspace"} onOpenChange={p.togglePicker("workspace")}
      triggerLabel={workspaceLabel()}
      summary={{ label: workspaceLabel(), value: workspaceSummary() }}
      actions={
        <Show when={p.workspaceRuntime.modelName}>
          <button type="button" disabled={p.disabled}
            onClick={() => p.changeWorkspaceRuntime({ ...emptyRuntime })}>
            {t("跟随主模型", "Follow main model")}
          </button>
        </Show>
      } />
  </>;
}

function RemoteAgentRuntimes(p: {
  w: Workspace;
  hostId: string;
  hostPlatform?: WorkspaceHost["platform"];
  hostName?: string;
  runtime: RuntimeSelection;
  workspaceRuntime: RuntimeSelection;
  memoryRuntime?: ConversationRuntime | null;
  changeRuntime(runtime: RuntimeSelection): void;
  changeWorkspaceRuntime(workspaceRuntime: RuntimeSelection): void;
  changeMemoryRuntime(memoryRuntime: ConversationRuntime | null): void;
  disabled: boolean;
  openPicker: PickerSection;
  togglePicker(section: Exclude<PickerSection, null>): (open: boolean) => void;
}) {
  const { runners, refetch, catalog } = remoteRuntime(p.w, p.hostId);
  return <>
    <Switch>
      <Match when={runners.loading && !runners()}>
        <p class="runtime-picker-empty" role="status">{t("正在读取主机运行时…", "Loading host runtimes…")}</p>
      </Match>
      <Match when={runners()}>
        {(profiles) => <AgentModelPickers runtimes={profiles()} catalog={catalog!}
          runtime={p.runtime} workspaceRuntime={p.workspaceRuntime}
          changeRuntime={p.changeRuntime} changeWorkspaceRuntime={p.changeWorkspaceRuntime}
          disabled={p.disabled} openPicker={p.openPicker} togglePicker={p.togglePicker} />}
      </Match>
      <Match when={runners() === null}>
        <div class="runtime-picker-empty runtime-catalog-error" role="status">
          <span>{t("读取主机运行时失败。", "Could not load host runtimes.")}</span>
          <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
        </div>
      </Match>
    </Switch>
    <CreateMemoryRuntimePicker hostId={p.hostId} hostOnline={true} hostPlatform={p.hostPlatform} hostName={p.hostName}
      providers={runners() ?? []} value={p.memoryRuntime} change={p.changeMemoryRuntime}
      disabled={p.disabled} open={p.openPicker === "memory"} onOpenChange={p.togglePicker("memory")} />
  </>;
}

export function CreateAgentPane(p: {
  w: Workspace;
  scope: string;
  visible: boolean;
  close(): void;
  created(result: AgentCreation): void;
  manage(id?: string): void;
}) {
  const key = p.scope + ".newAgentDraft";
  const [draft, setDraft] = createStore(loadDraft(key));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [openPicker, setOpenPicker] = createSignal<PickerSection>(null);
  const togglePicker = (section: Exclude<PickerSection, null>) => (open: boolean) => setOpenPicker(open ? section : null);
  const directory = p.w.directory;
  const localHost = () => directory()?.hosts.find(({ id }) => id === directory()?.hostId);
  const host = () => directory()?.hosts.find(({ id }) => id === draft.hostId);
  const peers = () => directory()?.hosts.filter(({ id }) => id !== directory()?.hostId) ?? [];
  const locked = () => busy() || !!draft.requestId;
  const offline = () => !!draft.hostId && !host()?.online;
  const unconfirmed = () => t("创建结果未确认。请重试以确认同一次创建。", "Creation is unconfirmed. Retry to check the same request.");
  const unavailable = () => t("目标主机离线或不可用。连接恢复后可以重试。", "The target host is unavailable. Retry when it reconnects.");
  const reserved = () => !draft.requestId && isGrayAvatarTint(draft.design.tint);
  const message = () => error() || (!busy() && [draft.requestId && unconfirmed(), offline() && unavailable()].filter(Boolean).join(" "));
  function close() {
    if (busy()) return;
    if (!draft.requestId) save(key, null);
    p.close();
  }
  function update(changes: Partial<Draft>) {
    setDraft(changes);
    save(key, JSON.stringify(draft));
    setError("");
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy() || offline() || reserved()) return;
    const name = draft.name.trim();
    const { providerId, modelName, reasoningEffort } = draft.runtime;
    if (!name || !providerId || !modelName) {
      setError(t("请填写名称并选择一个模型。", "Enter a name and choose a model."));
      return;
    }
    const ws = draft.workspaceRuntime;
    const workspaceRuntime = ws.providerId && ws.modelName
      ? { providerId: ws.providerId, modelName: ws.modelName, reasoningEffort: ws.reasoningEffort || null }
      : undefined;
    const hostId = draft.hostId;
    const previous = draft.requestId;
    const greetingLanguage = draft.greetingLanguage || t("zh-CN", "en");
    const id = previous || requestId();
    const input = {
      name,
      providerId,
      modelName,
      ...(workspaceRuntime ? { workspaceRuntime } : {}),
      ...(draft.memoryRuntime !== undefined ? { memoryRuntime: draft.memoryRuntime } : {}),
      avatarId: draft.color,
      avatarDesign: draft.design,
      reasoningEffort: reasoningEffort || undefined,
      greetingLanguage,
    };
    setBusy(true);
    setError("");
    update({ requestId: id, greetingLanguage });
    try {
      const result = hostId
        ? await apiAt<AgentCreation>(hostId, "agents/workspace-create", "POST", { ...input, requestId: id })
        : await api<AgentCreation>("agents/workspace-create", "POST", { ...input, requestId: id });
      save(key, null);
      p.created(result);
    } catch (err) {
      if (err instanceof ApiError && err.status < 500 && (!previous || [400, 410, 422].includes(err.status))) {
        update({ requestId: "", greetingLanguage: "" });
        const detail = err instanceof Error ? err.message : String(err);
        setError(detail === "This operation is outside the workspace connection"
          ? t("请更新两台主机的守护进程后重试。", "Update the daemons on both hosts and retry.") : detail);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal class="agent-create-modal" title={t("新建助手", "Create an agent")} close={close} open={p.visible}>
      <form class="agent-create-form" onSubmit={(event) => void submit(event)}>
        <div class="agent-create-body">
          <CreateAvatarPicker design={draft.design} color={draft.color} disabled={locked()}
            changeDesign={(design) => update({ design })} changeColor={(color) => update({ color })}
            name={<input class="agent-create-name" aria-label={t("助手名称", "Agent name")} value={draft.name}
              placeholder={t("助手名称", "Agent name")} required maxLength={100} disabled={locked()}
              onInput={(e) => update({ name: e.currentTarget.value })} />} />
          <div class="agent-create-runtime">
            <div class="agent-create-host">
              <span>{t("所在主机", "Host")}</span>
              <Select label={t("所在主机", "Host")} value={draft.hostId}
                options={[{ value: "", label: localHost()?.name ?? t("此电脑", "This computer") },
                  ...peers().map(({ id, name, online }) => ({ value: id, label: online ? name : `${name} · ${t("离线", "Offline")}` }))]}
                placeholder={t("主机不可用", "Host unavailable")} disabled={locked() || (!draft.hostId && !peers().length)}
                change={(hostId) => {
                  if (hostId === draft.hostId) return;
                  setOpenPicker(null);
                  update({ hostId, runtime: { ...emptyRuntime }, workspaceRuntime: { ...emptyRuntime }, memoryRuntime: undefined });
                }} />
            </div>
            <Show when={!draft.hostId}>
              <AgentModelPickers runtimes={p.w.providers()} catalog={p.w.runtimeCatalog}
                runtime={draft.runtime} workspaceRuntime={draft.workspaceRuntime}
                changeRuntime={(runtime) => update({ runtime })}
                changeWorkspaceRuntime={(workspaceRuntime) => update({ workspaceRuntime })}
                manage={p.manage} disabled={locked()} openPicker={openPicker()} togglePicker={togglePicker} />
              <CreateMemoryRuntimePicker hostId="" hostOnline={true} hostPlatform={localHost()?.platform} hostName={localHost()?.name}
                providers={p.w.providers()} value={draft.memoryRuntime}
                change={(memoryRuntime) => update({ memoryRuntime })} disabled={locked()}
                open={openPicker() === "memory"} onOpenChange={togglePicker("memory")} />
            </Show>
            <Show when={p.visible && host()?.online && draft.hostId} keyed>
              {(hostId) => <RemoteAgentRuntimes w={p.w} hostId={hostId} hostPlatform={host()?.platform} hostName={host()?.name}
                runtime={draft.runtime} workspaceRuntime={draft.workspaceRuntime} memoryRuntime={draft.memoryRuntime}
                changeRuntime={(runtime) => update({ runtime })}
                changeWorkspaceRuntime={(workspaceRuntime) => update({ workspaceRuntime })}
                changeMemoryRuntime={(memoryRuntime) => update({ memoryRuntime })}
                disabled={locked()} openPicker={openPicker()} togglePicker={togglePicker} />}
            </Show>
            <Show when={p.visible && draft.hostId && !host()?.online}>
              <CreateMemoryRuntimePicker hostId={draft.hostId} hostOnline={false} hostPlatform={host()?.platform} hostName={host()?.name}
                providers={[]} value={draft.memoryRuntime}
                change={(memoryRuntime) => update({ memoryRuntime })} disabled={locked()}
                open={openPicker() === "memory"} onOpenChange={togglePicker("memory")} />
            </Show>
          </div>
        </div>
        <div class="agent-create-footer">
          <Show when={message()}>{(text) => <p class="error" role="alert">{text()}</p>}</Show>
          <div class="agent-create-actions">
            <button type="button" class="agent-create-cancel" disabled={busy()} onClick={close}>{draft.requestId ? t("关闭", "Close") : t("取消", "Cancel")}</button>
            <button type="submit" class="primary" aria-label={draft.requestId && !busy() ? t("重试创建", "Retry creation") : t("创建助手", "Create agent")}
              disabled={busy() || offline() || reserved() || !draft.name.trim()}>
              {busy() ? t("正在创建…", "Creating…") : draft.requestId ? t("重试创建", "Retry creation") : t("创建", "Create")}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
