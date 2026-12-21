import { onCleanup } from "solid-js";

// A stream-to-saved swap can reposition WebKit even after layout has settled.
// Only reading input or an explicit jump may replace the current position.
export function createChatScroll(view: () => HTMLElement | undefined, active: () => boolean, nearStart?: () => void) {
  const state = { follow: true, lastOffset: 0, scrollInputUntil: 0 };
  let down = false, up = false;
  let wheelBottom = Infinity;
  let anchor: { collapsing?: boolean; tool?: boolean; id: string; top: number } | undefined;

  function remember() {
    const el = view();
    anchor = undefined;
    if (!el) return;
    state.lastOffset = el.scrollTop;
    if (state.follow) return;
    const top = el.getBoundingClientRect().top;
    for (const row of el.querySelectorAll<HTMLElement>("[data-message-id], [data-reading-step]")) {
      const y = row.getBoundingClientRect().top - top;
      if (y < 0) continue;
      if (y < el.clientHeight) anchor = { tool: !!row.dataset.readingStep, id: row.dataset.readingStep ?? row.dataset.messageId!, top: y };
      break;
    }
  }
  function toOffset(offset: number) {
    const el = view();
    if (!el) return;
    el.scrollTop = offset;
    remember();
  }
  function toEnd() {
    const el = view();
    if (!el || el.querySelector('.message-menu-trigger[aria-expanded="true"]')) return;
    toOffset(el.scrollHeight - el.clientHeight);
  }
  // Expanding a process row moves the next message, but not the clicked button.
  function holdOffset(button: HTMLElement) {
    state.follow = false;
    state.scrollInputUntil = 0;
    state.lastOffset = view()?.scrollTop ?? 0;
    const id = button.dataset.readingStep;
    const el = view();
    anchor = id && el ? {
      tool: true, id, collapsing: button.getAttribute("aria-expanded") === "true",
      top: button.getBoundingClientRect().top - el.getBoundingClientRect().top,
    } : undefined;
  }
  function restore() {
    const el = view();
    if (!el || !active()) return;
    // Resize can precede the scroll event for the same wheel tick.
    if (up && el.scrollTop !== state.lastOffset && performance.now() < state.scrollInputUntil) {
      if (el.scrollTop > state.lastOffset) el.scrollTop = state.lastOffset;
      return;
    }
    if (state.follow) return toEnd();
    const row = anchor && el.querySelector<HTMLElement>(`[data-${anchor.tool ? "reading-step" : "message-id"}="${CSS.escape(anchor.id)}"]`);
    if (row && anchor) {
      const current = row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (anchor.collapsing && row.getAttribute("aria-expanded") === "false") {
        // Closing output can shorten the feed past the previous offset. The
        // next layout must preserve the position reached after clamping.
        anchor.collapsing = false;
        if (state.lastOffset > el.scrollHeight - el.clientHeight) {
          anchor.top = current;
          state.lastOffset = el.scrollTop;
        }
      }
      const delta = current - anchor.top;
      if (Math.abs(delta) >= 0.5) {
        el.scrollTop += delta;
        state.lastOffset = el.scrollTop;
      }
    } else {
      el.scrollTop = state.lastOffset;
      state.lastOffset = el.scrollTop;
    }
  }
  function allow(scrollingDown = false, scrollingUp = false) {
    wheelBottom = Infinity;
    up = scrollingUp;
    down = scrollingDown;
    state.scrollInputUntil = performance.now() + 250;
  }
  function observe(el: HTMLElement, content: HTMLElement) {
    const observer = new ResizeObserver(restore);
    // A history commit can move a selected step before the next ResizeObserver
    // delivery, even when the total height does not change.
    const handoff = new MutationObserver(() => {
      if (anchor?.tool) restore();
    });
    handoff.observe(content, { childList: true });
    observer.observe(content);
    observer.observe(el);
    const controller = new AbortController();
    const options = { signal: controller.signal, passive: true };
    el.addEventListener("wheel", e => {
      if (!e.deltaY || e.ctrlKey) return;
      allow(e.deltaY > 0, e.deltaY < 0);
      if (down) wheelBottom = el.scrollHeight - el.clientHeight;
      if (up && el.scrollHeight > el.clientHeight) {
        // A passive wheel can arrive after the compositor moved, but before
        // layout and scroll. Capture the row now and consume pagination once.
        const moved = el.scrollTop < state.lastOffset;
        if (state.follow || moved) {
          state.follow = false;
          remember();
          if (moved && state.lastOffset < 96) nearStart?.();
        }
      }
    }, options);
    el.addEventListener("touchmove", () => allow(), options);
    el.addEventListener("pointerdown", e => { if (e.target === el) allow(); }, options);
    el.addEventListener("focusin", e => {
      if (e.target instanceof Element && e.target.matches(":focus-visible") && !e.target.closest(".chat-approval")) allow();
    }, options);
    el.addEventListener("keydown", e => {
      const control = e.target instanceof Element && e.target.closest(
        "button, input, select, textarea, summary, [contenteditable], [role=menuitem]",
      );
      if (!control && ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(e.key)) allow();
    }, options);
    el.addEventListener("scroll", () => {
      if (!active() || state.lastOffset === el.scrollTop) return;
      // WebKit can clamp the offset while replacing Markdown during a downward gesture.
      if (performance.now() >= state.scrollInputUntil || (down && el.scrollTop < state.lastOffset)) return restore();
      if (up && el.scrollTop > state.lastOffset) return restore();
      // A stream can grow between reaching the wheel's original limit and
      // delivery of its scroll event. Do not infer arrival from deltaY alone.
      const arrived = down && el.scrollTop > state.lastOffset && Math.abs(el.scrollTop - wheelBottom) < 1;
      state.follow = !up && (arrived || el.scrollHeight - el.clientHeight - el.scrollTop < 70);
      if (arrived) {
        wheelBottom = Infinity;
        return toEnd();
      }
      remember();
      if (state.lastOffset < 96 && !down) nearStart?.();
    }, options);
    onCleanup(() => {
      controller.abort();
      observer.disconnect();
      handoff.disconnect();
    });
  }
  function reset() {
    down = up = false;
    state.follow = true;
    state.lastOffset = state.scrollInputUntil = 0;
    anchor = undefined;
  }
  return { state, observe, remember, holdOffset, toEnd, toOffset, reset };
}
