import { Show, createEffect, createSignal, createUniqueId, onCleanup, type Accessor, type JSX } from "solid-js";

type OpenMode = "hover" | "click";

export function WorkspacePopover(p: {
  label: string;
  description?: string;
  placement: "top" | "bottom";
  trigger: JSX.Element;
  class?: string;
  hover?: boolean;
  children(close: (restoreFocus?: boolean) => void, mode: Accessor<OpenMode | undefined>, trigger: HTMLButtonElement): JSX.Element;
}) {
  const [mode, setMode] = createSignal<OpenMode>();
  const id = createUniqueId();
  let root!: HTMLDivElement, button!: HTMLButtonElement, popup: HTMLDivElement | undefined;
  function close(restoreFocus = false) {
    setMode(undefined);
    if (restoreFocus) button.focus({ preventScroll: true });
  }
  createEffect(() => {
    if (!mode()) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        close(mode() === "click" || root.contains(document.activeElement));
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    });
  });
  const trigger = <button type="button" class="workspace-popover-trigger" ref={button} aria-label={p.label}
    title={p.description ? p.label + " · " + p.description : p.label}
    aria-description={p.description} aria-expanded={!!mode()} aria-controls={mode() ? id : undefined}
    onClick={() => mode() === "click" ? close() : setMode("click")} onKeyDown={(event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      setMode("click");
      queueMicrotask(() => (popup?.querySelector<HTMLButtonElement>("[data-popover-initial-focus], [aria-selected=true]") ??
        popup?.querySelector<HTMLButtonElement>("button:enabled"))?.focus());
    }}>{p.trigger}</button>;
  return <div class={p.class ? `workspace-popover ${p.class}` : "workspace-popover"}
    data-placement={p.placement} ref={root}
    onPointerEnter={(event) => {
      if (p.hover && event.pointerType === "mouse" && matchMedia("(hover: hover)").matches && !mode()) setMode("hover");
    }}
    onPointerLeave={() => {
      if (mode() === "hover" && !popup?.contains(document.activeElement)) close();
    }}
    onFocusOut={(event) => {
      if (p.hover && event.relatedTarget instanceof Node && !root.contains(event.relatedTarget)) close();
    }}>
    {trigger}
    <Show when={mode()}><div id={id} class="workspace-popover-panel" ref={popup}>
      {p.children(close, mode, button)}
    </div></Show>
  </div>;
}
