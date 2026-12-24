import { For, Show, createEffect, createSignal, createUniqueId, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Check, ChevronDown } from "./icons";
import { t } from "./preferences";

type Option = { value: string; label: string; disabled?: boolean; group?: string };

export function Select(p: {
  label: string;
  options: readonly Option[];
  value?: string;
  initial?: string;
  change?(value: string): void;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  class?: string;
}) {
  const id = createUniqueId();
  const [picked, setPicked] = createSignal<string>();
  const [open, setOpen] = createSignal(false);
  const [index, setIndex] = createSignal(-1);
  const [placement, setPlacement] = createSignal<JSX.CSSProperties>({});
  const [dialog, setDialog] = createSignal<HTMLElement>();
  let trigger!: HTMLButtonElement;
  let list: HTMLDivElement | undefined;
  const value = () => p.value ?? picked() ?? p.initial ?? p.options.find((option) => !option.disabled)?.value ?? "";
  const chosen = () => p.options.find((option) => option.value === value());
  const close = () => setOpen(false);
  function place() {
    const rect = trigger.getBoundingClientRect();
    const above = rect.top > innerHeight - rect.bottom && innerHeight - rect.bottom < 224;
    const width = Math.min(innerWidth - 16, Math.max(148, rect.width));
    setPlacement({
      left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + "px",
      width: width + "px",
      ...(above ? { bottom: innerHeight - rect.top + 5 + "px" } : { top: rect.bottom + 5 + "px" }),
      "max-height": Math.max(65, Math.min(264, (above ? rect.top : innerHeight - rect.bottom) - 14)) + "px",
    });
  }
  function expand() {
    if (p.disabled || !p.options.length) return;
    trigger.focus({ preventScroll: true });
    setDialog(trigger.closest("dialog") ?? undefined);
    place();
    const selected = p.options.findIndex((option) => option.value === value() && !option.disabled);
    setIndex(selected < 0 ? p.options.findIndex((option) => !option.disabled) : selected);
    setOpen(true);
  }
  function choose(option?: Option) {
    if (!option || option.disabled) return;
    setPicked(option.value);
    p.change?.(option.value);
    close();
    trigger.focus();
  }
  function moved(next: number, step: number) {
    const length = p.options.length;
    for (let i = 0; i < length; i++) {
      const at = (next + i * step + length) % length;
      if (!p.options[at].disabled) {
        setIndex(at);
        return;
      }
    }
  }
  function keys(event: KeyboardEvent) {
    const key = event.key;
    if (key === "Tab") return close();
    if (key === "Escape" && open()) {
      event.preventDefault();
      event.stopPropagation();
      return close();
    }
    if (!["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    event.preventDefault();
    if (!open()) return expand();
    if (key === "Enter" || key === " ") return choose(p.options[index()]);
    if (key === "Home") return moved(0, 1);
    if (key === "End") return moved(p.options.length - 1, -1);
    const step = key === "ArrowDown" ? 1 : -1;
    moved(index() + step, step);
  }
  createEffect(() => {
    if (!open()) return;
    function outside(event: PointerEvent) {
      const target = event.target as Node | null;
      if (target && !trigger.contains(target) && !list?.contains(target)) close();
    }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.addEventListener("hashchange", close);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("hashchange", close);
    });
  });
  createEffect(() => {
    if (open() && index() >= 0)
      list?.querySelector(`[id="${id}-${index()}"]`)?.scrollIntoView({ block: "nearest" });
  });
  return (
    <span class={`select-control ${p.class ?? ""}`}>
      <Show when={p.name}><input type="hidden" name={p.name} value={value()} disabled={p.disabled} /></Show>
      <button ref={trigger} type="button" class="select-trigger" role="combobox" aria-label={p.label}
        aria-expanded={open()} aria-haspopup="listbox" aria-controls={id}
        aria-required={p.required} aria-activedescendant={open() && index() >= 0 ? `${id}-${index()}` : undefined}
        disabled={p.disabled || !p.options.length} onKeyDown={keys} onClick={() => open() ? close() : expand()}>
        <span>{chosen()?.label ?? p.placeholder ?? t("请选择", "Select")}</span><ChevronDown size={14} />
      </button>
      <Show when={open()}>
        <Portal mount={dialog()}>
          <div ref={list} id={id} class="select-options" role="listbox" aria-label={p.label} style={placement()}>
            <For each={p.options}>
              {(option, i) => (<>
                <Show when={option.group && option.group !== p.options[i() - 1]?.group}>
                  <div class="select-group-label" role="presentation">{option.group}</div>
                </Show>
                <div id={`${id}-${i()}`} class="select-option" classList={{ highlighted: index() === i() }}
                  role="option" aria-selected={value() === option.value} aria-disabled={option.disabled}
                  onPointerMove={() => !option.disabled && setIndex(i())}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => choose(option)}>
                  <span>{option.label}</span>
                  <Show when={value() === option.value}><Check size={14} /></Show>
                </div>
              </>)}
            </For>
          </div>
        </Portal>
      </Show>
    </span>
  );
}
