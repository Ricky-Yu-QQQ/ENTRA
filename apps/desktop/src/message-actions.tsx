import { For, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { Dynamic, Portal } from "solid-js/web";
import { Check, Messages, Pin, Reply, X } from "./icons";
import { messageExcerpt, type MessagePin } from "./message-marks";
import { stamp, t } from "./preferences";
import { IconButton, copyText } from "./ui";

export function MessageActions(p: {
  content: string;
  requestId?: string | null;
  runId?: string | null;
  createdAt: string;
  pinned?: boolean;
  unread?: boolean;
  togglePin?(): void;
  toggleUnread?(): void;
  reply?(): void;
  edit?(): void;
  jumpToReply?(): void;
  trace?(): void;
  branch?(): void;
  openThread?(): void;
  report(error: unknown): void;
}) {
  const [open, setOpen] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [position, setPosition] = createSignal({ left: 0, top: 0 });
  const label = () => t("消息操作", "Message actions");
  let trigger!: HTMLButtonElement, popup: HTMLDivElement | undefined;
  let copiedTimer: number | undefined;
  let selectedBeforeContextClick: boolean | undefined;
  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  function show(at?: { x: number; y: number }) {
    const anchor = trigger.getBoundingClientRect();
    setOpen(true);
    queueMicrotask(() => {
      if (!open() || !popup?.isConnected) return;
      const { width, height } = popup.getBoundingClientRect();
      const x = at?.x ?? anchor.right - width;
      const y = at?.y ?? anchor.bottom + 5;
      setPosition({
        left: Math.max(8, Math.min(innerWidth - width - 8, x)),
        top: Math.max(8, y + height <= innerHeight - 8 ? y : (at?.y ?? anchor.top) - height - 5),
      });
      popup.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    });
  }
  function onContextMenu(e: MouseEvent) {
    const selection = window.getSelection();
    const selected = selectedBeforeContextClick ?? Boolean(selection?.toString());
    selectedBeforeContextClick = undefined;
    if (selected) return;
    e.preventDefault();
    selection?.removeAllRanges();
    show({ x: e.clientX, y: e.clientY });
  }
  onMount(() => {
    const row = trigger.closest<HTMLElement>("[data-message-id]");
    if (!row) return;
    const focusMessage = (event: MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest("a, button, input, textarea, select, summary, [contenteditable]")
          && !window.getSelection()?.toString()) row.focus({ preventScroll: true });
    };
    const rememberSelection = (event: PointerEvent) => {
      // WebKit can select a word as part of the context click itself.
      selectedBeforeContextClick = event.button === 2 || (event.button === 0 && event.ctrlKey)
        ? Boolean(window.getSelection()?.toString()) : undefined;
    };
    row.addEventListener("click", focusMessage);
    row.addEventListener("pointerdown", rememberSelection);
    row.addEventListener("contextmenu", onContextMenu);
    onCleanup(() => {
      row.removeEventListener("click", focusMessage);
      row.removeEventListener("pointerdown", rememberSelection);
      row.removeEventListener("contextmenu", onContextMenu);
    });
  });
  createEffect(() => {
    if (!open()) return;
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !trigger.contains(e.target) && !popup?.contains(e.target)) close();
    }
    function viewportChange(e: Event) {
      if (!(e.target instanceof Node && popup?.contains(e.target))) close();
    }
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", viewportChange);
    window.addEventListener("scroll", viewportChange, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", viewportChange);
      window.removeEventListener("scroll", viewportChange, true);
    });
  });
  onCleanup(() => window.clearTimeout(copiedTimer));
  async function copy(value: string) {
    try {
      await copyText(value, trigger);
      setCopied(true);
      window.clearTimeout(copiedTimer);
      copiedTimer = window.setTimeout(() => setCopied(false), 1800);
    } catch (error) {
      p.report(error);
    }
  }
  const actions: { label(): string; enabled?(): boolean; run(): void }[] = [
    { label: () => t("编辑并重新处理", "Edit and reprocess"), enabled: () => !!p.edit, run: () => p.edit?.() },
    { label: () => t("回复", "Reply"), enabled: () => !!p.reply, run: () => p.reply?.() },
    { label: () => t("查看引用消息", "Show quoted message"), enabled: () => !!p.jumpToReply, run: () => p.jumpToReply?.() },
    { label: () => t("查看 Trace", "View trace"), enabled: () => !!p.trace, run: () => p.trace?.() },
    { label: () => t("查看关联消息", "View linked message"), enabled: () => !!p.openThread, run: () => p.openThread?.() },
    { label: () => p.pinned ? t("取消置顶", "Unpin message") : t("置顶消息", "Pin message"), enabled: () => !!p.togglePin,
      run: () => p.togglePin?.() },
    { label: () => p.unread ? t("标为已读", "Mark as read") : t("标为未读", "Mark as unread"), enabled: () => !!p.toggleUnread,
      run: () => p.toggleUnread?.() },
    { label: () => t("从这条消息创建工作区", "Fork workspace from message"), enabled: () => !!p.branch, run: () => p.branch?.() },
    { label: () => t("复制消息", "Copy message"), enabled: () => !!p.content, run: () => void copy(p.content) },
    { label: () => p.requestId ? t("复制请求 ID", "Copy request ID") : t("复制运行 ID", "Copy run ID"),
      enabled: () => !!(p.requestId || p.runId), run: () => void copy((p.requestId || p.runId)!) },
  ];
  const keys: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (e) => {
    if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };
  return (
    <>
      <div class="message-actions">
        <button type="button" ref={trigger} class="icon-button message-menu-trigger" aria-haspopup="menu"
          classList={{ copied: copied() }}
          aria-expanded={open()} aria-label={label()} title={label()}
          onClick={() => open() ? close(true) : show()} onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); show(); }
          }}>
          <Show when={copied()}><Check size={16} aria-hidden={true} /></Show>
        </button>
        <time dateTime={p.createdAt}>{stamp(p.createdAt)}</time>
      </div>
      <Show when={copied()}><span class="message-status-announcement" role="status">{t("已复制", "Copied")}</span></Show>
      <Show when={open()}>
        <Portal>
          <div ref={popup} class="message-menu"
            style={{ left: `${position().left}px`, top: `${position().top}px` }} onKeyDown={keys}>
            <div role="menu" aria-label={label()}>
              <For each={actions}>{(action) => <Show when={action.enabled?.() ?? true}>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(true); action.run(); }}>
                  {action.label()}
                </button>
              </Show>}</For>
            </div>
          </div>
        </Portal>
      </Show>
    </>
  );
}

export function PinnedMessages(p: { pins: MessagePin[]; jump(pin: MessagePin): void; unpin(pin: MessagePin): void }) {
  return (
    <Show when={p.pins.length}>
      <section class="message-pins" aria-label={t("置顶消息", "Pinned messages")}>
        <For each={p.pins}>{(pin) => <div class="message-pin">
          <button type="button" class="message-pin-link" onClick={() => p.jump(pin)}>
            <Pin size={15} aria-hidden={true} />
            <strong>{t("置顶", "Pinned")}</strong>
            <span>{pin.preview || t("查看消息", "View message")}</span>
          </button>
          <IconButton class="unpin" icon={X} label={t("取消置顶", "Unpin message")} onClick={() => p.unpin(pin)} />
        </div>}</For>
      </section>
    </Show>
  );
}

export function ReplyPreview(p: { author?: string; content: string; plain?: boolean; jump?(): void; cancel?(): void }) {
  const excerpt = () => messageExcerpt(p.content) || t("引用消息", "Quoted message");
  return (
    <div class="message-reply" classList={{ "message-reply-draft": !!p.cancel, "message-reply-plain": !!p.plain }}>
      <Dynamic component={p.jump ? "button" : "div"} type={p.jump ? "button" : undefined}
        class="message-reply-text" title={p.author ? p.author + " · " + excerpt() : excerpt()} onClick={p.jump}>
        <Show when={p.cancel}><Messages size={14} aria-hidden={true} /></Show>
        <span>{p.cancel ? "“" + excerpt() + "”" : excerpt()}</span>
      </Dynamic>
      <Show when={p.cancel}>
        <IconButton icon={X} label={t("取消回复", "Clear reply")} onClick={p.cancel} />
      </Show>
    </div>
  );
}

export function UnreadMarker(p: { clear(): void }) {
  return <div class="message-unread"><span>{t("从这里未读", "Unread from here")}</span>
    <button type="button" onClick={p.clear}>{t("标为已读", "Mark as read")}</button></div>;
}
