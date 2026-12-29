import { Show, createEffect, createMemo, createResource, createSignal, createUniqueId, on, onCleanup, onMount } from "solid-js";
import { parseWorkspaceItemId, type Agent, type ConversationRuntime, type ProviderProfile, type RuntimeModel, type WorkspaceHost } from "@entra/contracts";
import { ApiError, RemoteHostConnectionError, api, apiAt } from "./api";
import { ChevronDown, X } from "./icons";
import { t } from "./preferences";
import { RuntimeIcon } from "./runtime-display";
import type { RuntimeCatalog } from "./runtime-catalog";
import { RuntimeModelPicker, floatingPickerStyle, modelLabel, reasoningLabel, type RuntimeSelection } from "./runtime-model-picker";
import { Modal } from "./ui";
import type { Workspace } from "./workspace";

export type MemoryRuntimeModel = {
  providerId: string;
  modelName: string;
  name?: string;
  reasoningEfforts: NonNullable<RuntimeModel["reasoningEfforts"]>;
  defaultReasoningEffort?: NonNullable<RuntimeModel["defaultReasoningEffort"]>;
  free?: boolean;
};

export type MemoryUnavailableReason = "auth_required" | "unsupported_platform" | "runtime_unavailable" | "isolation_unavailable" | "no_models";

type MemoryRuntimesResponse = {
  models: MemoryRuntimeModel[];
  reason?: MemoryUnavailableReason;
  unavailable?: Record<string, MemoryUnavailableReason>;
};

export type MemoryCatalogState =
  | { status: "loading"; models: MemoryRuntimeModel[] }
  | ({ status: "ready" } & MemoryRuntimesResponse)
  | { status: "offline"; models: MemoryRuntimeModel[] }
  | { status: "forbidden"; models: MemoryRuntimeModel[] }
  | { status: "unsupported_daemon"; models: MemoryRuntimeModel[] }
  | { status: "error"; models: MemoryRuntimeModel[]; message: string };

const emptyCapabilities = {
  nativeSystemPrompt: false,
  projectInstructions: false,
  supportsResume: false,
  supportsSteer: false,
  supportsMcp: false,
  supportsMediaInput: false,
  reportsCacheMetrics: false,
};

const emptySelection: RuntimeSelection = { providerId: "", modelName: "", reasoningEffort: "" };

function classifyMemoryError(error: unknown): Exclude<MemoryCatalogState, { status: "loading" | "ready" }> {
  if (error instanceof RemoteHostConnectionError) return { status: "offline", models: [] };
  if (error instanceof ApiError) {
    if (error.status === 403 && error.message === "Admin credentials required") return { status: "forbidden", models: [] };
    if (error.status === 404 || (error.status === 403 && error.message === "This operation is outside the workspace connection")) {
      return { status: "unsupported_daemon", models: [] };
    }
  }
  return { status: "error", models: [], message: error instanceof Error ? error.message : String(error) };
}

export function createMemoryCatalog(target: () => { hostId: string; online: boolean }) {
  const key = createMemo(() => `${target().hostId}\0${target().online ? "1" : "0"}`);
  const [resource, { refetch }] = createResource(
    key,
    async (composite): Promise<MemoryCatalogState> => {
      const sep = composite.indexOf("\0");
      const hostId = composite.slice(0, sep);
      const online = composite.slice(sep + 1) === "1";
      if (!online) return { status: "offline", models: [] };
      try {
        const response = hostId
          ? await apiAt<MemoryRuntimesResponse>(hostId, "memory-runtimes")
          : await api<MemoryRuntimesResponse>("memory-runtimes");
        return {
          status: "ready",
          models: response.models ?? [],
          reason: response.reason,
          unavailable: response.unavailable,
        };
      } catch (error) {
        return classifyMemoryError(error);
      }
    },
  );
  const state = (): MemoryCatalogState =>
    resource.loading || !resource() ? { status: "loading", models: [] } : resource()!;
  return { state, refetch };
}

function findMemoryModel(value: ConversationRuntime, models: readonly MemoryRuntimeModel[]) {
  return models.find((item) => item.providerId === value.providerId && item.modelName === value.modelName);
}

export function isMemoryRuntimeAvailable(value: ConversationRuntime, models: readonly MemoryRuntimeModel[]) {
  const match = findMemoryModel(value, models);
  return !!match && (!value.reasoningEffort || match.reasoningEfforts.includes(value.reasoningEffort));
}

function toRuntimeModel(item: MemoryRuntimeModel): RuntimeModel {
  return {
    id: item.modelName,
    name: item.name || item.modelName,
    reasoningEfforts: item.reasoningEfforts,
    defaultReasoningEffort: item.defaultReasoningEffort,
    free: item.free,
  };
}

function buildMemoryPickerSource(models: readonly MemoryRuntimeModel[], hostProviders: readonly ProviderProfile[]) {
  const byProvider = new Map<string, RuntimeModel[]>();
  for (const item of models) {
    const list = byProvider.get(item.providerId) ?? [];
    list.push(toRuntimeModel(item));
    byProvider.set(item.providerId, list);
  }
  const entries: RuntimeCatalog["entries"] = Object.create(null);
  const runtimes: ProviderProfile[] = [];
  for (const [providerId, list] of byProvider) {
    const known = hostProviders.find((item) => item.id === providerId);
    runtimes.push(known ? { ...known, status: "ready" } : {
      id: providerId,
      name: providerId,
      kind: "acp-generic",
      command: "",
      args: [],
      isolatedHomeDir: "",
      isolationMode: "host",
      capabilities: emptyCapabilities,
      status: "ready",
      updatedAt: "",
    });
    entries[providerId] = { models: list, failed: false };
  }
  const catalog: RuntimeCatalog = { entries, retry: async () => undefined };
  return { runtimes, catalog };
}

export function formatMemoryRuntime(runtime: ConversationRuntime, models: readonly MemoryRuntimeModel[] = []) {
  const matched = findMemoryModel(runtime, models);
  const label = matched ? modelLabel(toRuntimeModel(matched)) : runtime.modelName;
  return [label, runtime.reasoningEffort && reasoningLabel(runtime.reasoningEffort)].filter(Boolean).join(" · ");
}

function memoryStatusText(state: MemoryCatalogState, hostPlatform?: WorkspaceHost["platform"]) {
  if (state.status === "loading") return { short: t("读取中…", "Loading…"), detail: t("正在读取记忆整理模型…", "Loading memory models…") };
  if (state.status === "offline") return {
    short: t("主机离线", "Host offline"),
    detail: t("目标主机当前离线，无法读取或修改记忆整理模型，已保留原有配置。", "The target host is offline. Memory model settings cannot be loaded or changed and the saved value is preserved."),
  };
  if (state.status === "forbidden") return {
    short: t("无管理权限", "Admin required"),
    detail: t("当前凭证没有管理权限，无法读取或修改记忆整理模型，已保留原有配置。", "Admin credentials are required to load or change the memory model. The saved value is preserved."),
  };
  if (state.status === "unsupported_daemon") return {
    short: t("目标主机不支持", "Daemon update required"),
    detail: t("目标主机守护进程尚未开放记忆整理模型接口，请更新后重试，已保留原有配置。", "The target host daemon does not support remote memory model settings yet. Update the daemon and retry. The saved value is preserved."),
  };
  if (state.status === "error") return {
    short: t("读取失败", "Load failed"),
    detail: state.message,
  };
  const reason = state.reason ?? (hostPlatform === "other" ? "unsupported_platform" : "no_models");
  if (reason === "unsupported_platform") return {
    short: t("当前平台不支持", "Unsupported platform"),
    detail: t("当前主机平台暂不支持隔离后台记忆整理。", "Isolated background memory runs are not supported on this host platform."),
  };
  if (reason === "auth_required") return {
    short: t("需要登录", "Sign-in required"),
    detail: t("请在所属主机登录运行时后重试。", "Sign in to the runtime on the owning host and retry."),
  };
  if (reason === "runtime_unavailable") return {
    short: t("运行时未就绪", "Runtime unavailable"),
    detail: t("支持记忆整理的运行时尚未就绪，请先配置并登录对应运行时。", "No memory-capable runtime is ready. Configure and sign in to the runtime first."),
  };
  if (reason === "isolation_unavailable") return {
    short: t("隔离能力不可用", "Isolation unavailable"),
    detail: t("当前主机的运行时未通过隔离后台执行检查，暂不可用于记忆整理。", "The runtime failed the isolated background execution check and cannot be used for memory runs."),
  };
  return {
    short: t("无可选模型", "No models available"),
    detail: t("当前主机没有返回可用于记忆整理的模型。", "This host did not advertise any models for memory runs."),
  };
}

function formatMemorySaveError(error: unknown) {
  const classified = classifyMemoryError(error);
  if (classified.status === "offline") return t("目标主机离线，原配置已保留。", "The target host is offline. The saved setting was kept.");
  if (classified.status === "forbidden") return t("当前凭证没有管理权限，原配置已保留。", "Admin credentials are required. The saved setting was kept.");
  if (classified.status === "unsupported_daemon") return t("目标主机不支持远程修改记忆整理模型，请更新守护进程。", "Update the target host daemon to edit the memory model remotely.");
  return classified.message;
}

function selectionFromRuntime(runtime?: ConversationRuntime | null): RuntimeSelection {
  return runtime
    ? { providerId: runtime.providerId, modelName: runtime.modelName, reasoningEffort: runtime.reasoningEffort ?? "" }
    : { ...emptySelection };
}

function sameRuntime(a: ConversationRuntime, b?: ConversationRuntime | null) {
  return a.providerId === b?.providerId
    && a.modelName === b?.modelName
    && (a.reasoningEffort ?? null) === (b?.reasoningEffort ?? null);
}

function MemoryStatusPanel(p: {
  id?: string;
  title?: string;
  close?(): void;
  status: MemoryCatalogState["status"];
  saved?: ConversationRuntime | null;
  detail: string;
  disabled?: boolean;
  retry(): void;
  disable(): void;
}) {
  const canDisable = () => !!p.saved && p.status === "ready";
  return (
    <div class="memory-runtime-status-panel" classList={{ "memory-runtime-popup": !!p.close }} id={p.id} role="status">
      <Show when={p.close}>
        <div class="memory-runtime-status-head">
          <strong>{p.title}</strong>
          <button type="button" disabled={p.disabled} aria-label={t("取消", "Cancel")} onClick={() => p.close!()}><X size={14} /></button>
        </div>
      </Show>
      <Show when={p.saved}>{(saved) => (
        <p class="memory-runtime-saved">
          <strong>{formatMemoryRuntime(saved())}</strong>
          <span class="memory-runtime-unavailable">
            {p.status === "ready" ? t("不可用", "Unavailable") : t("已保留", "Preserved")}
          </span>
        </p>
      )}</Show>
      <p class="muted">{p.detail}</p>
      <Show when={canDisable() || p.status === "error"}>
        <div class="memory-runtime-status-actions">
          <Show when={p.status === "error"}>
            <button type="button" disabled={p.disabled} onClick={p.retry}>{t("重试", "Retry")}</button>
          </Show>
          <Show when={canDisable()}>
            <button type="button" disabled={p.disabled} onClick={p.disable}>{t("关闭", "Off")}</button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function hostNotice(state: MemoryCatalogState, name?: string, platform?: WorkspaceHost["platform"]) {
  const target = [name, platform].filter(Boolean).join(" · ") || t("此电脑", "This computer");
  const unavailable = state.status === "ready" && state.unavailable?.["antigravity-acp"];
  return [
    t("所属主机 ", "Host ") + target,
    unavailable && t("Antigravity 未通过独立登录与无工具隔离验证。", "Antigravity has no verified isolated sign-in and tool-free execution."),
  ].filter(Boolean).join(" · ");
}

export function CreateMemoryRuntimePicker(p: {
  hostId: string;
  hostOnline: boolean;
  hostPlatform?: WorkspaceHost["platform"];
  hostName?: string;
  providers: readonly ProviderProfile[];
  value?: ConversationRuntime | null;
  change(runtime: ConversationRuntime | null): void;
  disabled?: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const panelId = createUniqueId();
  const { state, refetch } = createMemoryCatalog(() => ({ hostId: p.hostId, online: p.hostOnline }));
  const source = createMemo(() => buildMemoryPickerSource(state().models, p.providers));
  const label = () => t("记忆整理模型", "Memory model");
  const hasModels = () => state().status === "ready" && state().models.length > 0;
  const invalidSaved = () => !!p.value && state().status === "ready" && !isMemoryRuntimeAvailable(p.value, state().models);
  const notice = () => hostNotice(state(), p.hostName ?? (p.hostId || undefined), p.hostPlatform);
  const status = () => memoryStatusText(state(), p.hostPlatform);
  const summaryValue = () => {
    if (p.value) {
      const formatted = formatMemoryRuntime(p.value, state().models);
      return invalidSaved() ? `${formatted} · ${t("不可用", "Unavailable")}` : formatted;
    }
    return t("关闭", "Off");
  };
  const fallbackValue = () => p.value
    ? `${formatMemoryRuntime(p.value)} · ${state().status === "ready" ? t("不可用", "Unavailable") : status().short}`
    : status().short;
  return (
    <Show when={hasModels()} fallback={
      <div class="runtime-picker runtime-picker-compact runtime-picker-summary">
        <button type="button" class="runtime-picker-trigger" aria-expanded={p.open} aria-controls={panelId}
          aria-label={label()} disabled={p.disabled} onClick={() => {
            const next = !p.open;
            p.onOpenChange(next);
            if (next) requestAnimationFrame(() => document.getElementById(panelId)?.scrollIntoView({ block: "nearest" }));
          }}>
          <span class="runtime-select-row">
            <span>{label()}</span>
            <span classList={{ "runtime-summary-warning": state().status !== "loading" }}>
              {fallbackValue()} <ChevronDown size={13} />
            </span>
          </span>
        </button>
        <Show when={p.open}>
          <MemoryStatusPanel id={panelId} status={state().status} saved={p.value} detail={notice() + " · " + status().detail}
            disabled={p.disabled} retry={() => void refetch()} disable={() => p.change(null)} />
        </Show>
      </div>
    }>
      <RuntimeModelPicker
        runtimes={source().runtimes}
        catalog={source().catalog}
        value={selectionFromRuntime(p.value)}
        change={(selection) => p.change({
          providerId: selection.providerId,
          modelName: selection.modelName,
          reasoningEffort: selection.reasoningEffort || null,
        })}
        disabled={p.disabled}
        open={p.open}
        onOpenChange={p.onOpenChange}
        triggerLabel={label()}
        summary={{ label: label(), value: summaryValue(), warning: invalidSaved() }}
        statusNotice={notice() + (invalidSaved() ? " · " + t("已选模型当前不可用，可重新选择或关闭。", "The selected model is unavailable. Choose another model or turn it off.") : "")}
        actions={
          <Show when={p.value}>
            <button type="button" disabled={p.disabled} onClick={() => p.change(null)}>{t("关闭", "Off")}</button>
          </Show>
        }
      />
    </Show>
  );
}

export function AgentMemoryRuntimeRow(p: { w: Workspace; agent: Agent }) {
  const remoteHostId = () => parseWorkspaceItemId(p.agent.id)?.hostId;
  const host = () => p.w.hostFor(p.agent.id);
  const hostOnline = () => !remoteHostId() || host()?.online !== false;
  const hostProviders = () => {
    const id = remoteHostId();
    return id ? p.w.remoteRecords.get(id)?.providers ?? [] : p.w.providers();
  };
  const { state, refetch } = createMemoryCatalog(() => ({ hostId: remoteHostId() ?? "", online: hostOnline() }));
  const source = createMemo(() => buildMemoryPickerSource(state().models, hostProviders()));
  const [dialog, setDialog] = createSignal<{ trigger: HTMLButtonElement; bounds: DOMRect }>();
  const [viewport, setViewport] = createSignal([window.innerWidth, window.innerHeight]);
  const [choice, setChoice] = createSignal<RuntimeSelection>(selectionFromRuntime(p.agent.memoryRuntime));
  const [busy, setBusy] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  const label = () => t("记忆整理模型", "Memory model");
  const hasModels = () => state().status === "ready" && state().models.length > 0;
  const invalidSaved = () => !!p.agent.memoryRuntime && state().status === "ready" && !isMemoryRuntimeAvailable(p.agent.memoryRuntime, state().models);
  const notice = () => hostNotice(state(), host()?.name ?? remoteHostId(), host()?.platform);
  const status = () => memoryStatusText(state(), host()?.platform);
  const savedProvider = () => hostProviders().find((item) => item.id === p.agent.memoryRuntime?.providerId);
  const warningText = () => {
    if (!p.agent.memoryRuntime) return !hasModels() && state().status !== "loading" ? status().short : "";
    if (invalidSaved()) return t("不可用", "Unavailable");
    return state().status !== "ready" && state().status !== "loading" ? status().short : "";
  };
  const buttonText = () => {
    if (p.agent.memoryRuntime) {
      const formatted = formatMemoryRuntime(p.agent.memoryRuntime, state().models);
      return warningText() ? `${formatted} · ${warningText()}` : formatted;
    }
    return hasModels() || state().status === "loading" ? t("关闭", "Off") : status().short;
  };
  const selectedRuntime = (): ConversationRuntime | null =>
    choice().providerId && choice().modelName
      ? { providerId: choice().providerId, modelName: choice().modelName, reasoningEffort: choice().reasoningEffort || null }
      : null;
  const canApply = () => {
    const candidate = selectedRuntime();
    return !!candidate && isMemoryRuntimeAvailable(candidate, state().models) && !sameRuntime(candidate, p.agent.memoryRuntime);
  };
  onMount(() => {
    const resize = () => setViewport([window.innerWidth, window.innerHeight]);
    window.addEventListener("resize", resize);
    onCleanup(() => window.removeEventListener("resize", resize));
  });
  createEffect(on(createMemo(() => p.agent.id), () => {
    setDialog(undefined);
    setSaveError("");
  }, { defer: true }));
  function dismiss() {
    const trigger = dialog()?.trigger;
    setDialog(undefined);
    setSaveError("");
    queueMicrotask(() => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }); });
  }
  function close() {
    if (!busy()) dismiss();
  }
  async function apply(next: ConversationRuntime | null) {
    if (busy()) return;
    setBusy(true);
    setSaveError("");
    try {
      await p.w.updateAgentMemoryRuntime(p.agent.id, next);
      dismiss();
    } catch (error) {
      setSaveError(formatMemorySaveError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <dt>{label()}</dt>
      <dd>
        <button type="button" class="context-runtime-button" aria-label={label()}
          aria-haspopup="dialog" aria-expanded={!!dialog()}
          onClick={(event) => {
            setChoice(selectionFromRuntime(p.agent.memoryRuntime));
            setSaveError("");
            setDialog({ trigger: event.currentTarget, bounds: event.currentTarget.getBoundingClientRect() });
          }}>
          <Show when={p.agent.memoryRuntime && savedProvider()}>
            {(provider) => <RuntimeIcon kind={provider().kind} size={14} />}
          </Show>
          <span class="context-runtime-text" classList={{ "memory-runtime-unavailable": !!warningText() }}>
            {buttonText()}
          </span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </dd>
      <Show when={dialog()} keyed>{({ bounds }) => {
        const [width, height] = viewport();
        return (
          <Modal class="runner-picker-dialog runner-picker-details" style={floatingPickerStyle(bounds, width, height)}
            title={label()} showHeader={false} close={close}>
            <Show when={hasModels()} fallback={
              <MemoryStatusPanel title={label()} close={close} status={state().status}
                saved={p.agent.memoryRuntime} detail={notice() + " · " + status().detail} disabled={busy()}
                retry={() => void refetch()} disable={() => void apply(null)} />
            }>
              <RuntimeModelPicker
                runtimes={source().runtimes}
                catalog={source().catalog}
                value={choice()}
                change={setChoice}
                close={close}
                disabled={busy()}
                statusNotice={notice() + (invalidSaved() ? " · " + t("当前保存的模型已失效，可重新选择或关闭。", "The saved model is unavailable. Choose another model or turn it off.") : "")}
                actions={<>
                  <Show when={p.agent.memoryRuntime}>
                    <button type="button" disabled={busy()} onClick={() => void apply(null)}>{t("关闭", "Off")}</button>
                  </Show>
                  <Show when={canApply()}>
                    <button type="button" class="runtime-apply" disabled={busy()} onClick={() => void apply(selectedRuntime())}>
                      {t("应用", "Apply")}
                    </button>
                  </Show>
                </>}
              />
            </Show>
            <Show when={saveError()}><p class="error" role="alert">{saveError()}</p></Show>
          </Modal>
        );
      }}</Show>
    </div>
  );
}
