import { MemoryRuntimePicker } from "./memory-runtime-picker";
import { Match, Show, Switch, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { ConversationRuntimeSchema, type ConversationRuntime, AgentAvatarDesignSchema, AgentAvatarSchema, isGrayAvatarTint, WorkspaceHostIdSchema, type AgentAvatar } from "@entra/contracts";
import { ApiError, api, apiAt, requestId } from "./api";
import { read, save, t } from "./preferences";
import { RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import { Modal } from "./ui";
import { Select } from "./select";
import { remoteRuntime } from "./runtime-catalog";
import { defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { CreateAvatarPicker } from "./avatar-picker";
import type { AgentCreation, Workspace } from "./workspace";

type Draft = {
  name: string;
  color: AgentAvatar;
  design: StudioDesign;
  hostId: string;
  memoryRuntime?: ConversationRuntime|null;
  runtime: RuntimeSelection;
  requestId: string;
  greetingLanguage: string;
};
const emptyRuntime: RuntimeSelection = { providerId: "", modelName: "", reasoningEffort: "" };

function loadDraft(key: string): Draft {
  let saved: Partial<Draft> = {};
  try { saved = JSON.parse(read(key) ?? "{}") ?? {}; } catch { /* Ignore malformed preferences. */ }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  return {
    memoryRuntime: ConversationRuntimeSchema.nullish().safeParse(saved.memoryRuntime).data,
    hostId: WorkspaceHostIdSchema.safeParse(saved.hostId).data ?? "",
    requestId: string(saved.requestId),
    greetingLanguage: string(saved.greetingLanguage),
    name: string(saved.name),
    color: AgentAvatarSchema.safeParse(saved.color).data ?? "ocean",
    design: studioDesign(AgentAvatarDesignSchema.safeParse(saved.design).data ?? defaultAvatarDesign),
    runtime: {
      providerId: string(saved.runtime?.providerId),
      modelName: string(saved.runtime?.modelName),
      reasoningEffort: string(saved.runtime?.reasoningEffort),
    },
  };
}

function RemoteRuntimePicker(p: {
  w: Workspace;
  hostId: string;
  value: RuntimeSelection;
  change(runtime: RuntimeSelection): void;
  disabled: boolean;
}) {
  const { runners, refetch, catalog } = remoteRuntime(p.w, p.hostId);
  return <Switch>
    <Match when={runners.loading && !runners()}>
      <p class="runtime-picker-empty" role="status">{t("正在读取主机运行时…", "Loading host runtimes…")}</p>
    </Match>
    <Match when={runners()}>
      {(profiles) => <RuntimeModelPicker runtimes={profiles()} catalog={catalog!} value={p.value}
        change={p.change} disabled={p.disabled} />}
    </Match>
    <Match when={runners() === null}>
      <div class="runtime-picker-empty runtime-catalog-error" role="status">
        <span>{t("读取主机运行时失败。", "Could not load host runtimes.")}</span>
        <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button>
      </div>
    </Match>
  </Switch>;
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
    const hostId = draft.hostId;
    const previous = draft.requestId;
    const greetingLanguage = draft.greetingLanguage || t("zh-CN", "en");
    const id = previous || requestId();
    const input = { name, providerId, modelName, memoryRuntime: hostId ? undefined : draft.memoryRuntime, avatarId: draft.color, avatarDesign: draft.design,
      reasoningEffort: reasoningEffort || undefined, greetingLanguage };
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
              change={(hostId) => { if (hostId !== draft.hostId) update({ hostId, runtime: { ...emptyRuntime } }); }} />
          </div>
          <Show when={!draft.hostId}>
            <MemoryRuntimePicker value={draft.memoryRuntime} change={memoryRuntime=>update({memoryRuntime})} disabled={locked()} report={p.w.report}/>
            <RuntimeModelPicker runtimes={p.w.providers()} catalog={p.w.runtimeCatalog} value={draft.runtime}
              change={(runtime) => update({ runtime })} manage={p.manage} disabled={busy()} />
          </Show>
          <Show when={p.visible && host()?.online && draft.hostId} keyed>
            {(hostId) => <RemoteRuntimePicker w={p.w} hostId={hostId} value={draft.runtime}
              change={(runtime) => update({ runtime })} disabled={locked()} />}
          </Show>
        </div>
        <Show when={message()}>{(text) => <p class="error" role="alert">{text()}</p>}</Show>
        <div class="agent-create-actions">
          <button type="button" class="agent-create-cancel" disabled={busy()} onClick={close}>{draft.requestId ? t("关闭", "Close") : t("取消", "Cancel")}</button>
          <button type="submit" class="primary" aria-label={draft.requestId && !busy() ? t("重试创建", "Retry creation") : t("创建助手", "Create agent")}
            disabled={busy() || offline() || reserved() || !draft.name.trim()}>
            {busy() ? t("正在创建…", "Creating…") : draft.requestId ? t("重试创建", "Retry creation") : t("创建", "Create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
