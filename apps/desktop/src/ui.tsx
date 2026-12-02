import { For, Show, createSignal, onMount, type Component, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { X, type LucideProps } from "lucide-solid";
import { t } from "./preferences";

export type Glyph = Component<LucideProps>;
export function IconButton(p: {
  label: string;
  icon: Glyph;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
  class?: string;
}) {
  return (
    <button
      type="button"
      class={`icon-button ${p.class || ""}`}
      classList={{ active: p.active }}
      title={p.label}
      aria-label={p.label}
      disabled={p.disabled}
      onClick={p.onClick}
    >
      <Dynamic component={p.icon} size={17} strokeWidth={1.65} />
    </button>
  );
}
export function Avatar(p: { small?: boolean }) {
  return (
    <img
      class="avatar"
      classList={{ tiny: p.small }}
      src={new URL("../../client/assets/avatars/felt-iris.webp", import.meta.url).href}
      alt=""
      draggable={false}
    />
  );
}
export function Modal(p: { title: string; close(): void; children: JSX.Element }) {
  let dialog!: HTMLDialogElement;
  onMount(() => dialog.showModal());
  return (
    <dialog
      ref={dialog}
      aria-label={p.title}
      onCancel={(e) => {
        e.preventDefault();
        p.close();
      }}
      onClick={(e) => {
        if (e.target === dialog) {
          const b = dialog.getBoundingClientRect();
          if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) p.close();
        }
      }}
    >
      <div class="modal-head">
        <h2>{p.title}</h2>
        <IconButton icon={X} label={t("关闭", "Close")} onClick={p.close} />
      </div>
      {p.children}
    </dialog>
  );
}
export type Field = {
  key: string;
  label: string;
  type?: "select" | "area" | "number" | "text";
  choices?: { value: string; label: string }[];
  initial?: string;
  optional?: boolean;
};
export type ActionForm = {
  title: string;
  fields: Field[];
  submit: (values: Record<string, string>) => Promise<void>;
  confirm?: string;
};
export function EditDialog(p: { form: ActionForm; close(): void }) {
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("");
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy()) return;
    const data = Object.fromEntries(new FormData(e.currentTarget as HTMLFormElement)) as Record<string, string>;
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
          {(f) => (
            <label class="field">
              {f.label}
              {f.type === "select" ? (
                <select name={f.key} required={!f.optional}>
                  <For each={f.choices}>
                    {(c) => (
                      <option value={c.value} selected={c.value === f.initial}>
                        {c.label}
                      </option>
                    )}
                  </For>
                </select>
              ) : f.type === "area" ? (
                <textarea name={f.key} required={!f.optional} rows={4} value={f.initial || ""} />
              ) : (
                <input
                  name={f.key}
                  type={f.type || "text"}
                  required={!f.optional}
                  min={f.type === "number" ? 1 : undefined}
                  value={f.initial || ""}
                />
              )}
            </label>
          )}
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
