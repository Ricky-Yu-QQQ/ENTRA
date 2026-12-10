import { Show, createResource, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { AgentAvatarDesignSchema, AgentAvatarSchema, WorkspaceHostIdSchema, type AgentAvatar, type ProviderProfile } from "@entra/contracts";
import { ApiError, RemoteHostConnectionError, api, apiAt, requestId } from "./api";
import { read, save, t } from "./preferences";
import { RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import { Modal } from "./ui";
import { Select } from "./select";
import { createRuntimeCatalog } from "./runtime-catalog";
import { defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { CreateAvatarPicker } from "./avatar-picker";
import type { AgentCreation, Workspace } from "./workspace";

type PendingCreation = { requestId: string; greetingLanguage: "zh-CN" | "en" };
type Draft = {
  name: string;
  color: AgentAvatar;
  design: StudioDesign;
  hostId: string;
  runtime: RuntimeSelection;
  pending?: PendingCreation;
};
const emptyRuntime: RuntimeSelection = { providerId: "", modelName: "", reasoningEffort: "" };

function loadDraft(key: string): Draft {
  let saved: Partial<Draft> = {};
  try { saved = JSON.parse(read(key) ?? "{}") ?? {}; } catch { /* Ignore malformed preferences. */ }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  const hostId = WorkspaceHostIdSchema.safeParse(saved.hostId).data ?? "";
  const pending = saved.pending;
  return {
    hostId,
    pending: hostId && typeof pending?.requestId === "string" &&
      (pending.greetingLanguage === "en" || pending.greetingLanguage === "zh-CN") ? pending : undefined,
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
  hostId: string;
  online: boolean;
  value: RuntimeSelection;
  change(runtime: RuntimeSelection): void;
  disabled: boolean;
}) {
  const [runners, { refetch }] = createResource(() => p.online ? p.hostId : false, async (hostId) => {
    try {
      return (await apiAt<{ providers: ProviderProfile[] }>(hostId, "providers")).providers;
    } catch { return null; }
  });
  const providers = () => p.online && !runners.loading ? runners() ?? [] : [];
  const catalog = createRuntimeCatalog(providers, (id) => apiAt<{ models: unknown }>(p.hostId, `providers/${encodeURIComponent(id)}/models`));
  return <>
    <RuntimeModelPicker runtimes={providers()} catalog={catalog} value={p.value} change={p.change}
      disabled={p.disabled || !p.online || runners.loading || runners() === null} compact />
    <Show when={p.online && runners.loading}>
      <p class="runtime-picker-empty" role="status">{t("正在读取主机运行时…", "Loading host runtimes…")}</p>
    </Show>
    <Show when={p.online && !runners.loading && runners() === null}>
      <div class="runtime-picker-empty runtime-catalog-error" role="status">
        <span>{t("读取主机运行时失败。", "Could not load host runtimes.")}</span>
        <button type="button" disabled={p.disabled} onClick={() => void refetch()}>{t("重试", "Retry")}</button>
      </div>
    </Show>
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
  const directory = p.w.directory;
  const localHost = () => directory()?.hosts.find(({ id }) => id === directory()?.hostId);
  const host = () => directory()?.hosts.find(({ id }) => id === draft.hostId);
  const peers = () => directory()?.hosts.filter(({ id }) => id !== directory()?.hostId) ?? [];
  const locked = () => busy() || !!draft.pending;
  const offline = () => !!draft.hostId && !host()?.online;
  const unconfirmed = () => t("创建结果未确认。请重试以确认同一次创建。", "Creation is unconfirmed. Retry to check the same request.");
  const unavailable = () => host() || !directory()
    ? t("目标主机离线。主机上线后可以重试。", "The target host is offline. Retry when it reconnects.")
    : t("目标主机已不在工作区。", "The target host is no longer in the workspace.");
  const message = () => error() || (!busy() && [draft.pending && unconfirmed(), offline() && unavailable()].filter(Boolean).join(" "));
  function close() {
    if (busy()) return;
    if (!draft.pending) save(key, null);
    p.close();
  }
  function update(changes: Partial<Draft>) {
    setDraft(changes);
    save(key, JSON.stringify(draft));
    setError("");
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy() || offline()) return;
    const name = draft.name.trim();
    const { providerId, modelName, reasoningEffort } = draft.runtime;
    if (!name || !providerId || !modelName) {
      setError(t("请填写名称并选择一个模型。", "Enter a name and choose a model."));
      return;
    }
    const hostId = draft.hostId;
    const previous = draft.pending;
    const greetingLanguage = previous?.greetingLanguage ?? (t("zh-CN", "en") === "en" ? "en" : "zh-CN");
    const pending = hostId ? previous ?? { requestId: requestId(), greetingLanguage } : undefined;
    const input = { name, providerId, modelName, avatarId: draft.color, avatarDesign: draft.design,
      reasoningEffort: reasoningEffort || undefined, greetingLanguage };
    setBusy(true);
    setError("");
    if (pending) update({ pending });
    try {
      const result = pending
        ? await apiAt<AgentCreation>(hostId, "agents/workspace-create", "POST", { ...input, requestId: pending.requestId })
        : await api<AgentCreation>("agents", "POST", input);
      save(key, null);
      p.created(result);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const offlineBeforeSend = err instanceof RemoteHostConnectionError && detail === "The target host is offline";
      const rejected = err instanceof ApiError && err.status < 500;
      if (!pending || (!previous && (rejected || offlineBeforeSend)) || (err instanceof ApiError && err.status === 410)) {
        if (pending) update({ pending: undefined });
        setError(offlineBeforeSend ? unavailable() : detail === "This operation is outside the workspace connection"
          ? t("请更新两台主机的守护进程后重试。", "Update the daemons on both hosts and retry.") : detail);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal class="agent-create-modal" title={t("创建新 Bot", "Create a Bot")} close={close} open={p.visible}>
      <form class="agent-create-form" onSubmit={(event) => void submit(event)}>
        <CreateAvatarPicker design={draft.design} color={draft.color} disabled={locked()}
          changeDesign={(design) => update({ design })} changeColor={(color) => update({ color })}
          name={<input class="agent-create-name" aria-label={t("助手名称", "Agent name")} value={draft.name}
            placeholder={t("Bot 名称", "Bot name")} required maxLength={100} disabled={locked()}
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
          <Show when={draft.hostId} keyed fallback={
            <RuntimeModelPicker runtimes={p.w.providers()} catalog={p.w.runtimeCatalog} value={draft.runtime}
              change={(runtime) => update({ runtime })} manage={p.manage} disabled={busy()} compact />
          }>
            {(hostId) => <RemoteRuntimePicker hostId={hostId} online={p.visible && !offline()}
              value={draft.runtime} change={(runtime) => update({ runtime })} disabled={locked()} />}
          </Show>
        </div>
        <Show when={message()}>{(text) => <p class="error" role="alert">{text()}</p>}</Show>
        <div class="agent-create-actions">
          <button type="button" class="agent-create-cancel" disabled={busy()} onClick={close}>{draft.pending ? t("关闭", "Close") : t("取消", "Cancel")}</button>
          <button type="submit" class="primary" aria-label={draft.pending && !busy() ? t("重试创建", "Retry creation") : t("创建助手", "Create agent")}
            disabled={busy() || offline()}>
            {busy() ? t("正在创建…", "Creating…") : draft.pending ? t("重试创建", "Retry creation") : t("创建", "Create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
