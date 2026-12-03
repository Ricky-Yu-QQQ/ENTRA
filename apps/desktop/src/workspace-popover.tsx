import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";

export function WorkspacePopover(p: {
  label: string;
  placement: "top" | "bottom";
  trigger: JSX.Element;
  children(close: () => void): JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement, button!: HTMLButtonElement, popup: HTMLDivElement | undefined;
  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) button.focus({ preventScroll: true });
  }
  createEffect(() => {
    if (!open()) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    });
  });
  return <div class="workspace-popover" data-placement={p.placement} ref={root}>
    <button type="button" class="workspace-popover-trigger" ref={button} aria-label={p.label} title={p.label}
      aria-expanded={open()} onClick={() => setOpen(!open())} onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        setOpen(true);
        queueMicrotask(() => popup?.querySelector("button")?.focus());
      }}>{p.trigger}</button>
    <Show when={open()}><div class="workspace-popover-panel" ref={popup}>{p.children(() => close())}</div></Show>
  </div>;
}
