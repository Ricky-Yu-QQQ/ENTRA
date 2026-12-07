import { Show, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { AgentAvatarDesignSchema, AgentAvatarSchema, type AgentAvatar } from "@entra/contracts";
import { api } from "./api";
import { X } from "./icons";
import { read, save, t } from "./preferences";
import { RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import { IconButton } from "./ui";
import { defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { AvatarPicker } from "./avatar-picker";
import type { AgentCreation, Workspace } from "./workspace";

type Draft = { name: string; responsibility: string; color: AgentAvatar; design: StudioDesign; runtime: RuntimeSelection };

function loadDraft(key: string): Draft {
  let saved: Partial<Draft> = {};
  try { saved = JSON.parse(read(key) ?? "{}") ?? {}; } catch { /* Ignore malformed preferences. */ }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  return {
    name: string(saved.name),
    responsibility: string(saved.responsibility),
    color: AgentAvatarSchema.safeParse(saved.color).data ?? "iris",
    design: studioDesign(AgentAvatarDesignSchema.safeParse(saved.design).data ?? defaultAvatarDesign),
    runtime: {
      providerId: string(saved.runtime?.providerId),
      modelName: string(saved.runtime?.modelName),
      reasoningEffort: string(saved.runtime?.reasoningEffort),
    },
  };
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
  function update(changes: Partial<Draft>) {
    setDraft(changes);
    save(key, JSON.stringify(draft));
    setError("");
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy()) return;
    const name = draft.name.trim();
    const description = draft.responsibility.trim();
    const { providerId, modelName, reasoningEffort } = draft.runtime;
    if (!name || !description || !providerId || !modelName) {
      setError(t("请填写名称和职责，并选择一个模型。", "Enter a name and responsibility, then choose a model."));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<AgentCreation>("agents", "POST", {
        name, description, providerId, modelName, avatarId: draft.color, avatarDesign: draft.design,
        reasoningEffort: reasoningEffort || undefined, greetingLanguage: t("zh-CN", "en"),
      });
      save(key, null);
      p.created(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main class="chat-main agent-create-pane" hidden={!p.visible}>
      <form class="agent-create-form" onSubmit={(event) => void submit(event)}>
        <header class="agent-create-header">
          <h1>{t("新建助手", "New agent")}</h1>
          <IconButton icon={X} label={t("取消新建助手", "Cancel new agent")} disabled={busy()}
            onClick={() => { save(key, null); p.close(); }} />
        </header>
        <AvatarPicker design={draft.design} color={draft.color} disabled={busy()}
          changeDesign={(design) => update({ design })} changeColor={(color) => update({ color })} />
        <label class="field">
          <span>{t("助手名称", "Agent name")} <span class="required-mark" aria-hidden="true">*</span></span>
          <input value={draft.name} placeholder={t("如：研究助手", "e.g. Research assistant")}
            required maxLength={100} disabled={busy()} onInput={(e) => update({ name: e.currentTarget.value })} />
        </label>
        <label class="field">
          <span>{t("助手职责", "Responsibility")} <span class="required-mark" aria-hidden="true">*</span></span>
          <textarea value={draft.responsibility} placeholder={t("这个助手要帮你做什么？", "What should this agent help with?")}
            required rows={3} maxLength={2000} disabled={busy()} onInput={(e) => update({ responsibility: e.currentTarget.value })} />
        </label>
        <RuntimeModelPicker runtimes={p.w.providers()} catalog={p.w.runtimeCatalog} value={draft.runtime} change={(runtime) => update({ runtime })}
          manage={p.manage} disabled={busy()} />
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <div class="agent-create-actions">
          <button type="submit" class="primary" disabled={busy()}>
            {busy() ? t("正在创建…", "Creating…") : t("创建助手", "Create agent")}
          </button>
        </div>
      </form>
    </main>
  );
}
