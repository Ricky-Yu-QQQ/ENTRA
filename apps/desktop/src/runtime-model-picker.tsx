import { type JSX, For, Match, Show, Switch, createMemo, createSignal, createUniqueId } from "solid-js";
import type { ProviderProfile, RuntimeModel } from "@entra/contracts";
import { Check, ChevronDown, Plus, Search, X, Zap } from "./icons";
import { t } from "./preferences";
import { RuntimeIcon, runnerName, runnerStatus } from "./runtime-display";
import type { RuntimeCatalog } from "./runtime-catalog";

export type RuntimeSelection = { providerId: string; modelName: string; reasoningEffort: string };

const effortLabels: Record<string, [string, string]> = {
  none: ["关闭", "Off"], minimal: ["极低", "Minimal"], low: ["低", "Low"], medium: ["中", "Medium"],
  high: ["高", "High"], xhigh: ["很高", "Extra high"], max: ["最高", "Maximum"], auto: ["自动", "Auto"],
};
export const reasoningLabel = (effort: string) => {
  const labels = effortLabels[effort];
  return labels ? t(...labels) : effort;
};

export function modelLabel(model: RuntimeModel) {
  if (!model.id.startsWith("opencode/")) return model.name;
  const name = model.name.replace(/^OpenCode\//u, "");
  return model.free ? name.replace(/ Free$/iu, "") : name;
}

export function floatingPickerStyle(bounds: DOMRect, width: number, height: number): JSX.CSSProperties {
  const above = bounds.top - 16, below = height - bounds.bottom - 16;
  const upward = below < Math.min(380, above);
  return {
    right: `${Math.max(16, width - Math.max(bounds.right, Math.min(384, width - 16)))}px`,
    top: upward ? "auto" : `${bounds.bottom + 6}px`,
    bottom: upward ? `${height - bounds.top + 6}px` : "auto",
    "max-height": `${Math.max(0, upward ? above : below)}px`,
  };
}

export function RuntimeModelPicker(p: {
  runtimes: readonly ProviderProfile[];
  catalog: RuntimeCatalog;
  value: RuntimeSelection;
  change(value: RuntimeSelection): void;
  manage?(id?: string): void;
  disabled?: boolean;
  close?(): void;
  actions?: JSX.Element;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  triggerLabel?: string;
  summary?: { label: string; value: string; warning?: boolean };
  statusNotice?: JSX.Element;
}) {
  const [internalOpen, setInternalOpen] = createSignal(false);
  const open = () => p.open ?? internalOpen();
  const setOpen = (next: boolean) => {
    if (p.open === undefined) setInternalOpen(next);
    p.onOpenChange?.(next);
  };
  const [tab, setTab] = createSignal(p.value.providerId);
  const [query, setQuery] = createSignal("");
  const panelId = createUniqueId();
  const runtimes = createMemo(() => p.runtimes.filter((runtime) => runtime.kind !== "simulated"));
  const runtime = createMemo(() => runtimes().find(({ id }) => id === tab()) ??
    runtimes().find(({ status }) => status === "ready") ?? runtimes()[0]);
  const choiceRuntime = createMemo(() => runtimes().find(({ id }) => id === p.value.providerId));
  const choiceModel = createMemo(() => p.catalog.entries[p.value.providerId]?.models?.find(({ id }) => id === p.value.modelName));
  const term = () => query().trim().toLocaleLowerCase();
  const sources = createMemo(() => runtimes().filter((item) => item.status === "ready" && (term() || item === runtime())));
  const visible = createMemo(() => sources().flatMap((provider) =>
    (p.catalog.entries[provider.id]?.models ?? [])
      .filter(({ name, id }) => [runnerName(provider), provider.id, name, id].some((text) => text.toLocaleLowerCase().includes(term())))
      .map((model) => ({ provider, model }))));
  const loading = () => sources().some(({ id }) => !p.catalog.entries[id]?.models && !p.catalog.entries[id]?.failed);
  const levels = () => choiceModel()?.reasoningEfforts ?? [];
  const effort = () => p.value.reasoningEffort || choiceModel()?.defaultReasoningEffort || "";
  const index = () => Math.max(0, levels().indexOf(effort()));
  const checked = (provider: ProviderProfile, model: RuntimeModel) =>
    p.value.providerId === provider.id && p.value.modelName === model.id;
  function pick(current: ProviderProfile, model: RuntimeModel) {
    setTab(current.id);
    if (p.close) setQuery("");
    if (checked(current, model)) return;
    const recommended = model.defaultReasoningEffort ?? "";
    p.change({
      providerId: current.id,
      modelName: model.id,
      reasoningEffort: model.reasoningEfforts?.includes(recommended) ? recommended : "",
    });
  }
  return (
    <div class="runtime-picker" classList={{ "runtime-picker-compact": !p.close, "runtime-picker-summary": !!p.summary }}>
      <Show when={!p.close}>
        <button type="button" class="runtime-picker-trigger" aria-expanded={open()} aria-controls={panelId}
          aria-label={p.triggerLabel ?? t("运行时和模型", "Runtime and model")} disabled={p.disabled} onClick={(event) => {
            const next = !open();
            const showLevels = next && !p.summary && levels().length > 1 && event.target.closest(".runtime-effort-row");
            setOpen(next);
            if (next) requestAnimationFrame(() => {
              const panel = document.getElementById(panelId);
              if (showLevels) {
                const slider = panel?.querySelector<HTMLInputElement>('input[type="range"]');
                slider?.closest(".runtime-reasoning")?.scrollIntoView({ block: "nearest" });
                slider?.focus({ preventScroll: true });
              } else {
                panel?.scrollIntoView({ block: "nearest" });
              }
            });
          }}>
            <Show when={p.summary} fallback={<>
              <span class="runtime-select-row"><span>{t("运行时", "Runtime")}</span>
                <span>{choiceRuntime() ? runnerName(choiceRuntime()!) : t("选择运行时", "Choose a runtime")} <ChevronDown size={13} /></span></span>
              <span class="runtime-select-row"><span>{t("默认模型", "Default model")}</span>
                <span>{choiceModel() ? modelLabel(choiceModel()!) : p.value.modelName || t("选择模型", "Choose a model")} <ChevronDown size={13} /></span></span>
              <span class="runtime-select-row runtime-effort-row"><span>{t("推理强度", "Reasoning effort")}</span>
                <span>{levels().length ? reasoningLabel(effort() || levels()[0]) : choiceModel() ? t("无可调档位", "No adjustable levels") : t("按模型设置", "Model default")}
                  {levels().length === 1 && t("（固定）", " (fixed)")}
                  <Show when={levels().length > 1}><ChevronDown size={13} /></Show></span></span>
            </>}>
              {(summary) => (
                <span class="runtime-select-row">
                  <span>{summary().label}</span>
                  <span classList={{ "runtime-summary-warning": summary().warning }}>
                    {summary().value} <ChevronDown size={13} />
                  </span>
                </span>
              )}
            </Show>
        </button>
      </Show>
      <Show when={p.close || open()}>
        <div class="runtime-picker-panel" id={panelId} onKeyDown={(event) => {
          if (event.key !== "Escape" || event.isComposing || !p.close) return;
          event.preventDefault();
          event.stopPropagation();
          if (!p.disabled) p.close();
        }}>
          <Show when={p.statusNotice}>{(notice) => <div class="memory-runtime-notice" role="status">{notice()}</div>}</Show>
          <div class="runtime-model-search">
            <span inert><Search size={14} /></span>
            <input type="search" aria-label={t("搜索模型", "Search models")}
              placeholder={t("搜索所有模型和运行时…", "Search all models and agents...")}
              value={query()} onInput={(event) => setQuery(event.currentTarget.value)} />
            <Show when={p.close}>
              <button type="button" disabled={p.disabled} aria-label={t("取消", "Cancel")} onClick={() => p.close!()}><X size={14} /></button>
            </Show>
          </div>
          <div class="runtime-picker-tabs" role="group" aria-label={t("运行时", "Runtime")}>
            <For each={runtimes()}>{(item) =>
              <button type="button" class="runtime-picker-tab" aria-pressed={!term() && runtime()?.id === item.id}
                aria-label={runnerName(item)} title={[runnerName(item), runnerStatus(item.status), item.version, item.command].filter(Boolean).join(" · ")}
                disabled={p.disabled} onClick={() => { setTab(item.id); setQuery(""); }}>
                <RuntimeIcon kind={item.kind} size={17} />
              </button>}
            </For>
            <Show when={p.manage}>
              <button type="button" class="runtime-picker-tab" aria-label={t("添加运行时", "Add runtime")}
                title={t("添加运行时", "Add runtime")} disabled={p.disabled} onClick={() => p.manage!()}><Plus size={16} /></button>
            </Show>
          </div>
          <div class="runtime-model-list" role="group" aria-label={t("模型", "Models")}>
            <Switch>
              <Match when={!runtime()}><p class="runtime-picker-empty">{t("请在所选主机上添加运行时。", "Add a runtime on the selected host.")}</p></Match>
              <Match when={!term() && runtime()?.status !== "ready"}>
                <p class="runtime-picker-empty">{runnerName(runtime()!)} · {runnerStatus(runtime()!.status)}</p>
                <Show when={p.manage} fallback={<p class="runtime-picker-empty">{t("请在所选主机上配置此运行时。", "Set up this runtime on the selected host.")}</p>}>
                  <button type="button" class="runtime-configure" onClick={() => p.manage!(runtime()!.id)}>{t("前往运行时配置", "Set up runtime")}</button>
                </Show>
              </Match>
              <Match when={visible().length}>
                <For each={visible()}>{({ provider, model }) =>
                  <button type="button" class="runtime-model-row" aria-pressed={checked(provider, model)}
                    title={runnerName(provider) + " · " + model.id} disabled={p.disabled} onClick={() => pick(provider, model)}>
                    <Show when={term()}><RuntimeIcon kind={provider.kind} size={14} /></Show>
                    <span>{modelLabel(model)}</span>
                    <Show when={model.free}><small>{t("免费", "Free")}</small></Show>
                    <Show when={checked(provider, model)}><Check size={14} /></Show>
                  </button>}
                </For>
              </Match>
              <Match when={loading()}><p class="runtime-picker-empty" role="status">{t("正在读取模型…", "Loading models…")}</p></Match>
              <Match when={!sources().some(({ id }) => p.catalog.entries[id]?.failed)}>
                <p class="runtime-picker-empty">{term() ? t("没有匹配的模型", "No matching models") : t("当前运行时没有提供可选模型", "No selectable models advertised")}</p>
              </Match>
            </Switch>
            <For each={sources()}>{(item) =>
              <Show when={p.catalog.entries[item.id]?.failed}>
                <div class="runtime-picker-empty runtime-catalog-error" role="status">
                  <Show when={term()}>{runnerName(item)}</Show>
                  <span>{p.catalog.entries[item.id]?.models ? t("模型列表更新失败。", "Could not refresh models.") : t("读取模型失败。", "Could not load models.")}</span>
                  <button type="button" disabled={p.disabled} onClick={() => void p.catalog.retry(item.id)}>{t("重试", "Retry")}</button>
                </div>
              </Show>}
            </For>
          </div>
          <div class="runtime-reasoning">
            <Show when={levels().length} fallback={<span>{choiceModel() ? t("无可调档位", "No adjustable levels") : t("请选择模型", "Choose a model")}</span>}>
              <button type="button" aria-label={t("重置推理强度", "Reset reasoning effort")} title={t("重置推理强度", "Reset reasoning effort")}
                disabled={p.disabled} onClick={() => p.change({ ...p.value, reasoningEffort: choiceModel()?.defaultReasoningEffort ?? "" })}>
                {effort() === "medium" ? "Med" : reasoningLabel(effort() || (levels().length === 1 ? levels()[0] : "")) || t("默认", "Auto")}
              </button>
              <Show when={levels().length > 1}>
                <div class="runner-effort-slider" style={{ "--progress": index() / (levels().length - 1) * 100 + "%" }}>
                  <For each={levels()}>{() => <i />}</For>
                  <input type="range" min="0" max={levels().length - 1} step="1" value={index()} disabled={p.disabled}
                    aria-label={t("推理强度", "Reasoning effort")} aria-valuetext={reasoningLabel(levels()[index()])}
                    onInput={(event) => p.change({ ...p.value, reasoningEffort: levels()[Number(event.currentTarget.value)] })} />
                </div>
              </Show>
            </Show>
            <div class="runtime-picker-actions">
              {p.actions}
              <button class="runtime-fast" type="button" disabled title={t("运行时暂不支持 Fast", "Fast is unavailable")}><Zap size={13} />Fast</button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
