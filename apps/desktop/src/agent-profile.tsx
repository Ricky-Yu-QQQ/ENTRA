import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { parseWorkspaceItemId, type Agent } from "@entra/contracts";
import { api } from "./api";
import { AvatarPicker } from "./avatar-picker";
import { defaultAvatarDesign, resolveAvatarColor, studioDesign, type StudioDesign } from "./avatar";
import { X } from "./icons";
import { IconButton } from "./ui";
import { t } from "./preferences";
import type { Workspace } from "./workspace";

export function AgentProfileText(p: {
  agent: Agent;
  field: "name" | "description";
  save: Workspace["updateAgentProfile"];
  report(error: unknown): void;
}) {
  const agentId = p.agent.id;
  const remote = Boolean(parseWorkspaceItemId(agentId));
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
  let edit = 0;
  let enteredAt = 0;
  let focusFrame: number | undefined;
  let field!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  let input!: HTMLInputElement | HTMLTextAreaElement;
  const bindInput = (element: HTMLInputElement | HTMLTextAreaElement) => { input = element; };
  onCleanup(() => {
    disposed = true;
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
    if (editing()) diagnose("unmounted");
  });

  function diagnose(phase: "focused" | "focus_retried" | "focus_failed" | "unmounted") {
    if (!remote) return;
    void api("workspace/diagnostics/profile-editor", "POST", {
      phase, field: p.field, focused: document.activeElement === input,
      durationMs: Math.min(3_600_000, Math.round(performance.now() - enteredAt)),
    }).catch(() => undefined);
  }

  function begin() {
    enteredAt = performance.now();
    original = value();
    setError("");
    setDraft(original);
    // Keep both nodes mounted so a click can focus the editor before the activation ends.
    input.focus({ preventScroll: true });
    if (document.activeElement === input) {
      diagnose("focused");
      return;
    }
    const attempt = edit;
    focusFrame = requestAnimationFrame(() => {
      focusFrame = undefined;
      if (disposed || attempt !== edit) return;
      const active = document.activeElement;
      if (active === trigger || active === document.body || active === null) input.focus({ preventScroll: true });
      if (document.activeElement === input) diagnose("focus_retried");
      else {
        diagnose("focus_failed");
        finish(true);
        setError(t("未能聚焦输入框，请重新打开编辑。", "The input could not be focused. Open the editor again."));
      }
    });
  }
  function finish(restoreFocus: boolean) {
    const focusTrigger = restoreFocus && (document.activeElement === input || document.activeElement === document.body);
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
    focusFrame = undefined;
    edit += 1;
    composing = false;
    setDraft(undefined);
    if (focusTrigger) trigger?.focus({ preventScroll: true });
  }
  async function save(restoreFocus = false) {
    const current = draft();
    if (current === undefined || busy()) return;
    const text = input.value;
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
    const savingEdit = edit;
    try {
      await p.save(agentId, { [p.field]: next });
      if (!disposed && savingEdit === edit) finish(restoreFocus);
    } catch (err) {
      if (disposed || savingEdit !== edit) p.report(err);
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
      if (!outside(event)) return;
      const clickedEdit = edit;
      // An edit can move neighbouring controls when it closes or shows its saving state.
      setTimeout(() => { if (clickedEdit === edit) void save(); });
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
  const button = (hideWhileEditing = false) => (
    <button type="button" ref={trigger} class={name ? "context-name-trigger" : "context-description-trigger"}
      classList={{ muted: !value() }} hidden={hideWhileEditing && editing()}
      title={editLabel()} aria-label={editLabel()} onClick={begin}>
      {value() || t("添加描述", "Add description")}
    </button>
  );

  return (
    <div ref={field} class={name ? "context-name-field" : "context-description-field"}>
      <Show when={!name}><span class="context-description-label">{label()}</span></Show>
      {name ? <h3 hidden={editing()} aria-label={value()}>{button()}</h3> : button(true)}
      <Show when={!editing() && error()}><p class="error" role="alert">{error()}</p></Show>
      <div class="context-editor context-profile-editor" hidden={!editing()} aria-busy={busy()}
        onFocusOut={(event) => {
          if (!pointerOutside && !(event.relatedTarget instanceof Node && field.contains(event.relatedTarget))) void save();
        }}
        onCompositionStart={() => { composing = true; }} onCompositionEnd={() => { composing = false; }}
        onKeyDown={(event) => {
          if (event.isComposing || composing) {
            if (event.key === "Escape") event.stopPropagation();
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          } else if (name && event.key === "Enter") {
            event.preventDefault();
            void save(true);
          }
        }}>
        {name
          ? <input ref={bindInput} aria-label={label()} required maxLength={100} value={draft() ?? ""} readOnly={busy()}
              onInput={(event) => setDraft(event.currentTarget.value)} />
          : <textarea ref={bindInput} aria-label={label()} rows={3} maxLength={2000} value={draft() ?? ""} readOnly={busy()}
              onInput={(event) => setDraft(event.currentTarget.value)} />}
        <Show when={busy()}><small role="status">{t("正在保存…", "Saving…")}</small></Show>
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      </div>
    </div>
  );
}

export function EditAgentAvatar(p: {
  agent: Agent; trigger: HTMLButtonElement; save: Workspace["updateAgentProfile"]; report(error: unknown): void; close(): void;
}) {
  const agentId = p.agent.id;
  const remote = Boolean(parseWorkspaceItemId(agentId));
  const openedAt = performance.now();
  const initialColor = resolveAvatarColor(p.agent.avatarId, agentId);
  const initialDesign = studioDesign(p.agent.avatarDesign ?? defaultAvatarDesign);
  const designFields = Object.keys(initialDesign) as (keyof StudioDesign)[];
  const [color, setColor] = createSignal(initialColor);
  const [design, setDesign] = createSignal(initialDesign);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let disposed = false;
  let panel!: HTMLElement;
  let heading!: HTMLHeadingElement;
  let saveButton!: HTMLButtonElement;
  let frame: number | undefined;
  function diagnose(phase: "opened" | "closed", focused: boolean, visible: boolean) {
    void api("workspace/diagnostics/profile-editor", "POST", {
      field: "avatar", phase, focused, visible,
      durationMs: Math.min(3_600_000, Math.round(performance.now() - openedAt)),
    }).catch(() => undefined);
  }
  onMount(() => {
    heading.focus();
    if (!remote) return;
    frame = requestAnimationFrame(() => {
      const bounds = heading.getBoundingClientRect();
      const hit = bounds.width > 0 && bounds.height > 0 &&
        document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      diagnose("opened", panel.contains(document.activeElement), !!hit && heading.contains(hit));
    });
  });
  onCleanup(() => {
    disposed = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (remote) queueMicrotask(() => diagnose("closed", document.activeElement === p.trigger, false));
  });
  function close() {
    const restoreFocus = panel.contains(document.activeElement);
    p.close();
    if (restoreFocus && p.trigger.isConnected) p.trigger.focus();
  }
  const changedDesign = () => designFields.some((field) => design()[field] !== initialDesign[field]);
  const changed = () => changedDesign() || color() !== initialColor;
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!changed() || busy()) return;
    saveButton.focus({ preventScroll: true });
    setBusy(true);
    setError("");
    try {
      await p.save(agentId, {
        ...(color() !== initialColor ? { avatarId: color() } : {}),
        ...(changedDesign() ? { avatarDesign: design() } : {}),
      });
      if (!disposed) close();
    } catch (err) {
      if (disposed) p.report(err);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const title = () => t("编辑助手形象", "Edit avatar");
  return (
    <section ref={panel} class="context-avatar-editor" aria-label={title()} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
      <div class="modal-head">
        <h3 ref={heading} tabIndex={-1}>{title()}</h3>
        <IconButton icon={X} label={t("关闭头像编辑", "Close avatar editor")} onClick={close} />
      </div>
      <form onSubmit={(event) => void submit(event)}>
        <AvatarPicker design={design()} color={color()} disabled={busy()} showLegend={false}
          changeDesign={setDesign} changeColor={setColor} />
        <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
        <div class="form-footer">
          <button type="button" onClick={close}>
            {busy() ? t("关闭编辑器", "Close editor") : t("取消", "Cancel")}
          </button>
          <button type="submit" ref={saveButton} class="primary" aria-disabled={busy() || !changed()}>
            {busy() ? t("正在保存…", "Saving…") : t("保存", "Save")}
          </button>
        </div>
      </form>
    </section>
  );
}
