import { For, Match, Show, Switch, createMemo, createSignal, createUniqueId } from "solid-js";
import type { ProviderProfile, RuntimeModel } from "@entra/contracts";
import { Check, ChevronDown, Plus, Search } from "./icons";
import { t } from "./preferences";
import { Select } from "./select";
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

function modelLabel(model: RuntimeModel) {
  if (!model.id.startsWith("opencode/")) return model.name;
  const name = model.name.replace(/^OpenCode\//u, "");
  return model.free ? name.replace(/ Free$/iu, "") : name;
}

export function RuntimeModelPicker(p: {
  runtimes: readonly ProviderProfile[];
  catalog: RuntimeCatalog;
  value: RuntimeSelection;
  change(value: RuntimeSelection): void;
  manage?(id?: string): void;
  disabled?: boolean;
  expanded?: boolean;
  compact?: boolean;
  capsule?: boolean;
}) {
  const [open, setOpen] = createSignal(p.expanded ?? false);
  const [tab, setTab] = createSignal(p.value.providerId);
  const [query, setQuery] = createSignal("");
  const panelId = createUniqueId();
  const runtimes = createMemo(() => p.runtimes.filter((runtime) => runtime.kind !== "simulated"));
  const runtime = createMemo(() => runtimes().find(({ id }) => id === tab()) ??
    runtimes().find(({ status }) => status === "ready") ?? runtimes()[0]);
  const choiceRuntime = createMemo(() => runtimes().find(({ id }) => id === p.value.providerId));
  const catalog = () => p.catalog.entries[runtime()?.id ?? ""];
  const choiceModel = createMemo(() => p.catalog.entries[p.value.providerId]?.models?.find(({ id }) => id === p.value.modelName));
  const selected = () => runtime()?.id === p.value.providerId ? choiceModel() : undefined;
  const visible = createMemo(() => {
    const term = query().trim().toLocaleLowerCase();
    return (catalog()?.models ?? []).filter(({ name, id }) => (name + " " + id).toLocaleLowerCase().includes(term));
  });
  function pick(model: RuntimeModel) {
    const current = runtime();
    if (!current || selected()?.id === model.id) return;
    const recommended = model.defaultReasoningEffort ?? "";
    p.change({
      providerId: current.id,
      modelName: model.id,
      reasoningEffort: model.reasoningEfforts?.includes(recommended) ? recommended : "",
    });
  }
  return (
    <div class="runtime-picker" classList={{ "runtime-picker-compact": p.compact, "runtime-picker-capsule": p.capsule }}>
      <button type="button" class="runtime-picker-trigger" aria-expanded={open()} aria-controls={panelId}
        aria-label={p.compact || p.capsule ? t("运行时和模型", "Runtime and model") : undefined}
        disabled={p.disabled} onClick={() => setOpen(!open())}>
        <Show when={p.capsule} fallback={
          <Show when={p.compact} fallback={<>
            <strong>{t("运行时和模型", "Runtime and model")}</strong>
            <span class="runtime-picker-value">
              <Show when={choiceRuntime() && p.value.modelName} fallback={<span class="muted">{t("选择模型", "Choose a model")}</span>}>
                <RuntimeIcon kind={choiceRuntime()?.kind} />
                <span>{runnerName(choiceRuntime()!)} · {choiceModel() ? modelLabel(choiceModel()!) : p.value.modelName}
                  {p.value.reasoningEffort ? " · " + reasoningLabel(p.value.reasoningEffort) : ""}</span>
              </Show>
              <ChevronDown size={15} />
            </span>
          </>}>
            <span class="runtime-select-row"><span>{t("运行时", "Runtime")}</span>
              <span>{choiceRuntime() ? runnerName(choiceRuntime()!) : t("选择运行时", "Choose a runtime")} <ChevronDown size={13} /></span></span>
            <span class="runtime-select-row"><span>{t("默认模型", "Default model")}</span>
              <span>{choiceModel() ? modelLabel(choiceModel()!) : p.value.modelName || t("选择模型", "Choose a model")} <ChevronDown size={13} /></span></span>
            <span class="runtime-select-row"><span>{t("推理强度", "Reasoning effort")}</span>
              <span>{p.value.reasoningEffort ? reasoningLabel(p.value.reasoningEffort) : t("按模型设置", "Model default")}</span></span>
          </Show>
        }>
          <RuntimeIcon kind={choiceRuntime()?.kind} size={18} />
          <span class="runtime-capsule-label">
            <strong>{reasoningLabel(p.value.reasoningEffort || choiceModel()?.defaultReasoningEffort || "") ||
              (choiceRuntime() ? runnerName(choiceRuntime()!) : t("选择运行时", "Choose a runtime"))}</strong>
            <span><span>{choiceModel() ? modelLabel(choiceModel()!) : p.value.modelName || t("选择模型", "Choose a model")}</span>
              <ChevronDown size={11} aria-hidden="true" /></span>
          </span>
        </Show>
      </button>
      <Show when={open()}>
        <div class="runtime-picker-panel" id={panelId}>
          <div class="runtime-picker-tabs" role="group" aria-label={t("运行时", "Runtime")}>
            <For each={runtimes()}>
              {(item) => (
                <button type="button" class="runtime-picker-tab" aria-pressed={runtime()?.id === item.id}
                  disabled={p.disabled} onClick={() => { setTab(item.id); setQuery(""); }}>
                  <RuntimeIcon kind={item.kind} size={19} />
                  <span>{runnerName(item)}</span>
                </button>
              )}
            </For>
            <Show when={p.manage}>
              <button type="button" class="runtime-picker-tab add-runtime" aria-label={t("添加运行时", "Add runtime")}
                disabled={p.disabled} onClick={() => p.manage!()}>
                <Plus size={17} /><span>{t("添加", "Add")}</span>
              </button>
            </Show>
          </div>
          <Show when={runtime()} fallback={<p class="runtime-picker-empty">
            {t("请在所选主机上添加运行时。", "Add a runtime on the selected host.")}
          </p>}>
            {(current) => (
              <div class="runtime-picker-main">
                <div class="runtime-picker-info">
                  <div>
                    <strong>{runnerName(current())}</strong>
                    <span>{[current().version, current().command].filter(Boolean).join(" · ")}</span>
                  </div>
                  <span class="runtime-picker-status">{runnerStatus(current().status)}</span>
                </div>
                <Show when={current().status === "ready"} fallback={
                  <Show when={p.manage} fallback={<p class="runtime-picker-empty">
                    {t("请在所选主机上配置此运行时。", "Set up this runtime on the selected host.")}
                  </p>}>
                    <button type="button" class="runtime-configure" onClick={() => p.manage!(current().id)}>
                      {t("前往运行时配置", "Set up runtime")}
                    </button>
                  </Show>
                }>
                  <label class="search-box runtime-model-search"><Search size={15} />
                    <input type="search" aria-label={t("搜索模型", "Search models")} placeholder={t("搜索模型", "Search models")}
                      value={query()} onInput={(event) => setQuery(event.currentTarget.value)} />
                  </label>
                  <Switch>
                    <Match when={!catalog()?.models && !catalog()?.failed}>
                      <p class="runtime-picker-empty" role="status">{t("正在读取模型…", "Loading models…")}</p>
                    </Match>
                    <Match when={catalog()?.models && !visible().length}>
                      <p class="runtime-picker-empty">{query().trim() ? t("没有匹配的模型", "No matching models") : t("当前运行时没有提供可选模型", "No selectable models advertised")}</p>
                    </Match>
                    <Match when={visible().length}>
                      <div class="runtime-model-list" role="group" aria-label={t("模型", "Models")}>
                        <For each={visible()}>
                          {(model) => (
                            <button type="button" class="runtime-model-row" aria-pressed={selected()?.id === model.id}
                              disabled={p.disabled} onClick={() => pick(model)}>
                              <span class="runtime-model-indicator"><Show when={selected()?.id === model.id}><Check size={12} /></Show></span>
                              <span>{modelLabel(model)}</span>
                              <Show when={model.free}><span class="runtime-model-free">{t("免费", "Free")}</span></Show>
                            </button>
                          )}
                        </For>
                      </div>
                    </Match>
                  </Switch>
                  <Show when={catalog()?.failed}>
                    <div class="runtime-picker-empty runtime-catalog-error" role="status">
                      <span>{catalog()?.models ? t("模型列表更新失败。", "Could not refresh models.") : t("读取模型失败。", "Could not load models.")}</span>
                      <button type="button" disabled={p.disabled} onClick={() => void p.catalog.retry(current().id)}>{t("重试", "Retry")}</button>
                    </div>
                  </Show>
                  <div class="runtime-reasoning">
                    <span>{t("推理强度", "Reasoning effort")}</span>
                    <Show when={selected()?.reasoningEfforts?.length} fallback={
                      <span class="muted">{selected() ? t("无可调档位", "No adjustable levels") : t("选择模型后查看", "Choose a model")}</span>
                    }>
                      <Select label={t("推理强度", "Reasoning effort")} value={p.value.reasoningEffort}
                        options={selected()!.reasoningEfforts!.map((level) => ({ value: level, label: reasoningLabel(level) }))}
                        change={(reasoningEffort) => p.change({ ...p.value, reasoningEffort })} disabled={p.disabled} />
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
