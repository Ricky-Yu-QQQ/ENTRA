import { Show, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { AgentAvatarDesignSchema, AgentAvatarSchema, type AgentAvatar } from "@entra/contracts";
import { api } from "./api";
import { Monitor } from "./icons";
import { read, save, t } from "./preferences";
import { RuntimeModelPicker, type RuntimeSelection } from "./runtime-model-picker";
import { Modal } from "./ui";
import { defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { CreateAvatarPicker } from "./avatar-picker";
import type { AgentCreation, Workspace } from "./workspace";

type Draft = { name: string; color: AgentAvatar; design: StudioDesign; runtime: RuntimeSelection };

function loadDraft(key: string): Draft {
  let saved: Partial<Draft> = {};
  try { saved = JSON.parse(read(key) ?? "{}") ?? {}; } catch { /* Ignore malformed preferences. */ }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  return {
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
  const localHost = () => p.w.directory()?.hosts.find(({ id }) => id === p.w.directory()?.hostId);
  function close() {
    if (busy()) return;
    save(key, null);
    p.close();
  }
  function update(changes: Partial<Draft>) {
    setDraft(changes);
    save(key, JSON.stringify(draft));
    setError("");
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy()) return;
    const name = draft.name.trim();
    const { providerId, modelName, reasoningEffort } = draft.runtime;
    if (!name || !providerId || !modelName) {
      setError(t("请填写名称并选择一个模型。", "Enter a name and choose a model."));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<AgentCreation>("agents", "POST", {
        name, providerId, modelName, avatarId: draft.color, avatarDesign: draft.design,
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
    <Modal class="agent-create-modal" title={t("创建新 Bot", "Create a Bot")} close={close} open={p.visible}>
      <form class="agent-create-form" onSubmit={(event) => void submit(event)}>
        <CreateAvatarPicker design={draft.design} color={draft.color} disabled={busy()}
          changeDesign={(design) => update({ design })} changeColor={(color) => update({ color })}
          name={<input class="agent-create-name" aria-label={t("助手名称", "Agent name")} value={draft.name}
            placeholder={t("Bot 名称", "Bot name")} required maxLength={100} disabled={busy()}
            onInput={(e) => update({ name: e.currentTarget.value })} />} />
        <div class="agent-create-runtime">
          <RuntimeModelPicker runtimes={p.w.providers()} catalog={p.w.runtimeCatalog} value={draft.runtime} change={(runtime) => update({ runtime })}
            manage={p.manage} disabled={busy()} compact />
          <div class="agent-create-host"><span>{t("所在主机", "Host")}</span>
            <span><Monitor size={14} aria-hidden="true" />{localHost()?.name ?? t("此电脑", "This computer")}</span>
          </div>
        </div>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <div class="agent-create-actions">
          <button type="button" class="agent-create-cancel" disabled={busy()} onClick={close}>{t("取消", "Cancel")}</button>
          <button type="submit" class="primary" aria-label={t("创建助手", "Create agent")} disabled={busy()}>
            {busy() ? t("正在创建…", "Creating…") : t("创建", "Create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
