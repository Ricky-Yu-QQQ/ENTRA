import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Agent } from "@entra/contracts";
import { ApiError, api } from "./api";
import { AvatarPicker } from "./avatar-picker";
import { defaultAvatarDesign, resolveAvatarColor, studioDesign, type StudioDesign } from "./avatar";
import { Modal } from "./ui";
import { t } from "./preferences";

type ProfileChanges = Partial<Pick<Agent, "name" | "description" | "avatarId" | "avatarDesign">>;

async function updateProfile(id: string, changes: ProfileChanges, refresh: () => Promise<unknown>) {
  try {
    await api(`agents/${encodeURIComponent(id)}`, "PATCH", changes);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new Error(t("请更新工作区守护进程后再编辑助手。", "Update the workspace daemon to edit this agent."));
    }
    throw error;
  }
  await refresh();
}

export function AgentProfileText(p: {
  agent: Agent;
  field: "name" | "description";
  refresh(): Promise<unknown>;
  report(error: unknown): void;
}) {
  const agentId = p.agent.id;
  const name = p.field === "name";
  const label = () => name ? t("助手名称", "Agent name") : t("描述", "Description");
  const editLabel = () => name ? t("修改助手名称", "Edit agent name") : t("修改描述", "Edit description");
  const value = () => p.agent[p.field];
  const [draft, setDraft] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const editing = createMemo(() => draft() !== undefined);
  let original = "";
  let composing = false;
  let pointerOutside = false;
  let disposed = false;
  let field!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  let input: HTMLInputElement | HTMLTextAreaElement | undefined;
  const bindInput = (element: HTMLInputElement | HTMLTextAreaElement) => { input = element; };
  onCleanup(() => { disposed = true; });

  function begin() {
    original = value();
    setError("");
    setDraft(original);
    queueMicrotask(() => input?.focus({ preventScroll: true }));
  }
  function finish(restoreFocus: boolean) {
    const focusTrigger = restoreFocus && document.activeElement === input;
    composing = false;
    setDraft(undefined);
    if (focusTrigger) trigger?.focus({ preventScroll: true });
  }
  async function save(restoreFocus = false) {
    const current = draft();
    if (current === undefined || busy()) return;
    const text = input?.value ?? current;
    const next = name ? text.trim() : text;
    if (!next && name) {
      if (restoreFocus) setError(t("助手名称不能为空。", "An agent name is required."));
      else finish(false);
      return;
    }
    if (next === original) {
      finish(restoreFocus);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await updateProfile(agentId, { [p.field]: next }, p.refresh);
      finish(restoreFocus);
    } catch (err) {
      if (disposed) p.report(err);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  createEffect(() => {
    if (!editing()) return;
    let releaseFrame: number | undefined;
    const outside = (event: Event) => event.target instanceof Node && !field.contains(event.target);
    const pointerDown = (event: PointerEvent) => { pointerOutside = event.button === 0 && outside(event); };
    const pointerEnd = () => {
      if (!pointerOutside) return;
      releaseFrame = requestAnimationFrame(() => {
        if (!pointerOutside) return;
        pointerOutside = false;
        if (input !== document.activeElement) void save();
      });
    };
    const click = (event: MouseEvent) => {
      pointerOutside = false;
      // Leave the editor in place through pointerdown so the user's click still reaches its target.
      if (outside(event)) void save();
    };
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerEnd, true);
    document.addEventListener("pointercancel", pointerEnd, true);
    document.addEventListener("click", click, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerEnd, true);
      document.removeEventListener("pointercancel", pointerEnd, true);
      document.removeEventListener("click", click, true);
      if (releaseFrame !== undefined) cancelAnimationFrame(releaseFrame);
      pointerOutside = false;
    });
  });
  const button = () => (
    <button type="button" ref={trigger} class={name ? "context-name-trigger" : "context-description-trigger"}
      classList={{ muted: !value() }} title={editLabel()} aria-label={editLabel()} onClick={begin}>
      {value() || t("添加描述", "Add description")}
    </button>
  );

  return (
    <div ref={field} class={name ? "context-name-field" : "context-description-field"}>
      <Show when={!name}><span class="context-description-label">{label()}</span></Show>
      <Show when={editing()} fallback={
        name ? <h3 aria-label={value()}>{button()}</h3> : button()
      }>
        <div class="context-editor context-profile-editor" aria-busy={busy()}
          onFocusOut={() => { if (!pointerOutside) void save(); }}
          onCompositionStart={() => { composing = true; }} onCompositionEnd={() => { composing = false; }}
          onKeyDown={(event) => {
            if (event.isComposing || composing) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              if (!busy()) finish(true);
            } else if (name && event.key === "Enter") {
              event.preventDefault();
              void save(true);
            }
          }}>
          {name
            ? <input ref={bindInput} aria-label={label()} required maxLength={100} value={draft()} readOnly={busy()}
                onInput={(event) => setDraft(event.currentTarget.value)} />
            : <textarea ref={bindInput} aria-label={label()} rows={3} maxLength={2000} value={draft()} readOnly={busy()}
                onInput={(event) => setDraft(event.currentTarget.value)} />}
          <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        </div>
      </Show>
    </div>
  );
}

export function EditAgentAvatar(p: { agent: Agent; refresh(): Promise<unknown>; close(): void }) {
  const agentId = p.agent.id;
  const initialColor = resolveAvatarColor(p.agent.avatarId, agentId);
  const initialDesign = studioDesign(p.agent.avatarDesign ?? defaultAvatarDesign);
  const designFields = Object.keys(initialDesign) as (keyof StudioDesign)[];
  const [color, setColor] = createSignal(initialColor);
  const [design, setDesign] = createSignal(initialDesign);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const changedDesign = () => designFields.some((field) => design()[field] !== initialDesign[field]);
  const changed = () => changedDesign() || color() !== initialColor;
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!changed() || busy()) return;
    setBusy(true);
    setError("");
    try {
      await updateProfile(agentId, {
        ...(color() !== initialColor ? { avatarId: color() } : {}),
        ...(changedDesign() ? { avatarDesign: design() } : {}),
      }, p.refresh);
      p.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal class="avatar-editor-dialog" title={t("编辑助手形象", "Edit avatar")} close={() => !busy() && p.close()}>
      <form onSubmit={(event) => void submit(event)}>
        <AvatarPicker design={design()} color={color()} disabled={busy()} showLegend={false}
          changeDesign={setDesign} changeColor={setColor} />
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <div class="form-footer">
          <button type="button" disabled={busy()} onClick={p.close}>{t("取消", "Cancel")}</button>
          <button type="submit" class="primary" disabled={busy() || !changed()}>
            {busy() ? t("正在保存…", "Saving…") : t("保存", "Save")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
