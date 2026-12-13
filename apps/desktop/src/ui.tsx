import { For, Show, createEffect, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { Select } from "./select";
import { Dynamic } from "solid-js/web";
import { X, type Glyph } from "./icons";
import { t } from "./preferences";

export type { Glyph } from "./icons";

export function IconButton(p: {
  label: string;
  icon: Glyph;
  onClick?: () => void;
  active?: boolean;
  current?: boolean;
  disabled?: boolean;
  class?: string;
}) {
  return (
    <button
      type="button"
      class={`icon-button ${p.class || ""}`}
      classList={{ active: p.active || p.current }}
      data-hint={p.label}
      aria-label={p.label}
      aria-current={p.current ? "page" : undefined}
      disabled={p.disabled}
      onClick={p.onClick}
    >
      <Dynamic component={p.icon} size={17} strokeWidth={1.65} aria-hidden={true} />
    </button>
  );
}
export { Avatar } from "./avatar";

export function UpdateNotice(p: {
  icon: JSX.Element;
  title: string;
  detail: string;
  action: string;
  open(): void;
  dismissLabel: string;
  dismiss(): void;
}) {
  return (
    <div class="toast update-notice" role="status">
      {p.icon}
      <span class="update-copy"><strong>{p.title}</strong>{" "}<span>{p.detail}</span></span>
      <button type="button" class="notice-action" onClick={p.open}>{p.action}</button>
      <IconButton icon={X} label={p.dismissLabel} onClick={p.dismiss} />
    </div>
  );
}

export function DownloadProgress(p: { percent?: number }) {
  const label = () => t("更新下载进度", "Update download progress");
  return (
    <span class="download-progress">
      <Show when={p.percent !== undefined} fallback={<progress max={100} aria-label={label()} />}>
        <progress max={100} aria-label={label()} value={p.percent} />
        <span aria-hidden="true">{p.percent}%</span>
      </Show>
    </span>
  );
}

export async function copyText(value: string, restoreFocus = document.activeElement) {
  if (navigator.clipboard) return navigator.clipboard.writeText(value);
  const input = document.createElement("textarea");
  input.value = value;
  input.className = "clipboard-buffer";
  document.body.append(input);
  try {
    input.select();
    if (!document.execCommand("copy")) throw new Error(t("无法访问剪贴板", "Clipboard unavailable"));
  } finally {
    input.remove();
    if (restoreFocus instanceof HTMLElement) restoreFocus.focus({ preventScroll: true });
  }
}

export function fitChatEditor(editor: HTMLTextAreaElement, draft: () => string) {
  let caretFrame = 0;
  function fit() {
    if (!editor.offsetWidth) return;
    const offset = editor.scrollTop;
    editor.style.height = "auto";
    editor.style.height = `${editor.scrollHeight}px`;
    editor.scrollTop = offset;
    cancelAnimationFrame(caretFrame);
    caretFrame = requestAnimationFrame(() => {
      if (document.activeElement === editor && editor.scrollHeight > editor.clientHeight) revealEditorCaret(editor);
    });
  }

  createEffect(on(draft, fit));
  let width = 0;
  const observer = new ResizeObserver(() => {
    // A narrower chat column can wrap the draft without any input event.
    const nextWidth = editor.offsetWidth;
    if (width === nextWidth) return;
    width = nextWidth;
    fit();
  });
  observer.observe(editor);
  onCleanup(() => {
    cancelAnimationFrame(caretFrame);
    observer.disconnect();
  });
}

function revealEditorCaret(editor: HTMLTextAreaElement) {
  const offset = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
  if (offset === editor.value.length) {
    editor.scrollTop = editor.scrollHeight;
    return;
  }
  const caret = editorCaretRect(editor, offset);
  const top = caret.top - editor.getBoundingClientRect().top - editor.clientTop + editor.scrollTop;
  const bottom = top + caret.height;
  if (top < editor.scrollTop) editor.scrollTop = top;
  else if (bottom > editor.scrollTop + editor.clientHeight) editor.scrollTop = bottom - editor.clientHeight;
}

export function editorCaretRect(editor: HTMLTextAreaElement, offset = editor.selectionEnd) {
  const style = getComputedStyle(editor);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", left: "0", top: "0", width: `${editor.clientWidth}px`,
    boxSizing: "border-box", font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    padding: style.padding, tabSize: style.tabSize, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak, direction: style.direction, textAlign: style.textAlign,
  });
  const text = document.createTextNode(editor.value + "\u200b");
  mirror.append(text);
  document.body.append(mirror);
  const range = document.createRange();
  range.setStart(text, offset);
  range.collapse(true);
  const caret = range.getBoundingClientRect();
  const origin = mirror.getBoundingClientRect();
  const field = editor.getBoundingClientRect();
  mirror.remove();
  return new DOMRect(field.left + editor.clientLeft + caret.left - origin.left - editor.scrollLeft,
    field.top + editor.clientTop + caret.top - origin.top - editor.scrollTop, caret.width, caret.height);
}

export function Modal(p: { title: string; close(): void; children: JSX.Element; class?: string; style?: JSX.CSSProperties; showHeader?: boolean; open?: boolean }) {
  let dialog!: HTMLDialogElement;
  onMount(() => createEffect(() => {
    if (p.open === false) {
      if (dialog.open) dialog.close();
    } else if (!dialog.open) dialog.showModal();
  }));
  onCleanup(() => { if (dialog.open) dialog.close(); });
  return (
    <dialog
      ref={dialog}
      class={p.class}
      style={p.style}
      aria-label={p.title}
      onCancel={(e) => {
        e.preventDefault();
        p.close();
      }}
      onClick={(e) => {
        if (e.target === dialog) {
          const b = dialog.getBoundingClientRect();
          if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
            p.close();
        }
      }}
    >
      <Show when={p.showHeader !== false}>
        <div class="modal-head">
          <h2>{p.title}</h2>
          <IconButton icon={X} label={t("关闭", "Close")} onClick={p.close} />
        </div>
      </Show>
      {p.children}
    </dialog>
  );
}
export type Field = {
  key: string;
  label: string;
  type?: "select" | "area" | "number" | "text" | "time" | "password";
  choices?: { value: string; label: string }[];
  initial?: string;
  value?: string;
  optional?: boolean;
  visible?(): boolean;
  change?(value: string): void;
};
export type ActionForm = {
  title: string;
  fields: Field[];
  submit: (values: Record<string, string>) => Promise<void>;
  confirm?: string;
};
export function EditField(p: { field: Field }) {
  const field = () => p.field;
  return (
    <Show when={field().type === "select"} fallback={
      <label class="field">
        {field().label}
        {field().type === "area" ? (
          <textarea name={field().key} required={!field().optional} rows={4} value={field().initial || ""} />
        ) : (
          <input
            name={field().key}
            type={field().type || "text"}
            autocomplete={field().type === "password" ? "off" : undefined}
            required={!field().optional}
            min={field().type === "number" ? 1 : undefined}
            value={field().initial || ""}
          />
        )}
      </label>
    }>
      <div class="field">
        <span>{field().label}</span>
        <Select label={field().label} name={field().key} initial={field().initial} value={field().value}
          options={field().choices ?? []} required={!field().optional} change={field().change} />
      </div>
    </Show>
  );
}

export function EditDialog(p: { form: ActionForm; close(): void }) {
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("");
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy()) return;
    const data = Object.fromEntries(new FormData(e.currentTarget as HTMLFormElement)) as Record<
      string,
      string
    >;
    const missing = p.form.fields.find((field) => (field.visible?.() ?? true) && field.type === "select" && !field.optional && !data[field.key]);
    if (missing) {
      setError(t(`请选择${missing.label}`, `Select ${missing.label}`));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await p.form.submit(data);
      p.close();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={p.form.title}
      close={() => {
        if (!busy()) p.close();
      }}
    >
      <form onSubmit={submit}>
        <For each={p.form.fields}>
          {(f) => <Show when={f.visible?.() ?? true}><EditField field={f} /></Show>}
        </For>
        <Show when={error()}>
          <p class="error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="form-footer">
          <button type="button" onClick={p.close} disabled={busy()}>
            {t("取消", "Cancel")}
          </button>
          <button class="primary" disabled={busy()}>
            {p.form.confirm || t("保存", "Save")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export const textField = (key: string, label: string, initial = "", area = false): Field => ({
  key,
  label,
  initial,
  type: area ? "area" : "text",
});
export const options = <T extends string>(
  key: string,
  label: string,
  choices: T[],
  title: (value: T) => string,
  initial?: T,
): Field => ({
  key,
  label,
  type: "select",
  choices: choices.map((value) => ({ value, label: title(value) })),
  initial,
});
