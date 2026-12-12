import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { api } from "./api";
import { ExternalLink } from "./icons";
import { t } from "./preferences";

type Preview = { title?: string; description?: string; image?: string };
type Hint = { anchor: HTMLElement; text: string; link?: HTMLAnchorElement };

function Card(p: { hint: Hint; hide(): void }) {
  let card!: HTMLDivElement;
  const { anchor, text, link } = p.hint;
  const [preview, setPreview] = createSignal<Preview>();
  onMount(() => {
    function position() {
      if (!anchor.isConnected || !anchor.getClientRects().length) return p.hide();
      const bounds = anchor.getBoundingClientRect();
      const x = bounds.left + (bounds.width - card.offsetWidth) / 2;
      const above = bounds.top - card.offsetHeight - 8;
      const below = bounds.bottom + 8;
      const y = above >= 8 || below + card.offsetHeight > innerHeight - 8 && bounds.top > innerHeight - bounds.bottom
        ? above : below;
      card.style.left = Math.max(8, Math.min(x, innerWidth - card.offsetWidth - 8)) + "px";
      card.style.top = Math.max(8, Math.min(y, innerHeight - card.offsetHeight - 8)) + "px";
    }
    const observer = new ResizeObserver(position);
    observer.observe(card);
    observer.observe(anchor);
    position();
    onCleanup(() => observer.disconnect());
    const describedBy = anchor.getAttribute("aria-describedby");
    anchor.setAttribute("aria-describedby", [describedBy, card.id].filter(Boolean).join(" "));
    onCleanup(() => {
      if (describedBy) anchor.setAttribute("aria-describedby", describedBy);
      else anchor.removeAttribute("aria-describedby");
    });
    if (!link || link.username || link.password) return;
    const timer = setTimeout(() => {
      void api<Preview>("link-preview", "POST", { url: link.href.split("#")[0] }).then(result => {
        if (card.isConnected && (result.title || result.description || result.image)) setPreview(result);
      }).catch(() => { /* Offline and older daemons keep the URL hint. */ });
    }, 320);
    onCleanup(() => clearTimeout(timer));
  });
  return <div ref={card} id="entra-hover-preview" class="hover-preview" role="tooltip" classList={{ "hover-link": !!link }}>
    <Show when={preview()} fallback={<span class="hover-text">{text}</span>}>{data =>
      <button class="hover-link-card" type="button" tabindex={-1}
        aria-label={t("打开链接", "Open link")} onClick={() => link?.click()}>
        <Show when={data().image}>{src => <img src={src()} alt="" onError={e => { e.currentTarget.hidden = true; }} />}</Show>
        <strong>{data().title || link?.textContent}</strong>
        <Show when={data().description}><span>{data().description}</span></Show>
        <small><bdi dir="ltr">{text}</bdi><ExternalLink size={13} aria-hidden="true" /></small>
      </button>}
    </Show>
  </div>;
}

// Delegation also covers links created by Markdown and controls inside native dialogs.
export function HoverPreview() {
  const [hint, setHint] = createSignal<Hint>();
  onMount(() => {
    let active: HTMLElement | undefined;
    let showTimer: ReturnType<typeof setTimeout>, hideTimer: ReturnType<typeof setTimeout>;
    function hide() {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      active = undefined;
      setHint(undefined);
    }
    function enter(event: PointerEvent | FocusEvent) {
      if (event instanceof PointerEvent && event.pointerType !== "mouse") return;
      const target = event.target;
      if (!(target instanceof Element) || (event.type === "focusin" && !target.matches(":focus-visible"))) return;
      if (target.closest(".hover-preview")) { clearTimeout(hideTimer); return; }
      const anchor = target.closest<HTMLElement>("[data-hint], .markdown a[href]");
      if (!anchor) return;
      if (active === anchor) { clearTimeout(hideTimer); return; }
      hide();
      active = anchor;
      showTimer = setTimeout(() => {
        const link = anchor instanceof HTMLAnchorElement && /^https?:$/.test(anchor.protocol) ? anchor : undefined;
        const text = link && (link.username || link.password) ? link.origin : link?.href || anchor.dataset.hint;
        if (anchor.isConnected && text) setHint({ anchor, link, text });
      }, 260);
    }
    function leave(event: PointerEvent | FocusEvent) {
      if (!active || (event.relatedTarget instanceof Node && active.contains(event.relatedTarget))) return;
      if (event.relatedTarget instanceof Element && event.relatedTarget.closest(".hover-preview")) return;
      if (hint()?.link) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(hide, 160);
      } else hide();
    }
    function keys(event: KeyboardEvent) { if (event.key === "Escape") hide(); }
    function click(event: Event) {
      if (!(event.target instanceof Element && event.target.closest(".hover-preview"))) hide();
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener("pointerover", enter, options);
    document.addEventListener("focusin", enter, options);
    document.addEventListener("pointerout", leave, options);
    document.addEventListener("focusout", leave, options);
    document.addEventListener("keydown", keys, options);
    document.addEventListener("pointerdown", click, options);
    document.addEventListener("scroll", event => {
      if (active && event.target instanceof Node && event.target.contains(active)) hide();
    }, options);
    window.addEventListener("blur", hide, options);
    window.addEventListener("resize", hide, options);
    onCleanup(() => { controller.abort(); hide(); });
  });
  return <Show when={hint()} keyed>{item =>
    <Portal mount={item.anchor.closest("dialog") ?? document.body}>
      <Card hint={item} hide={() => setHint(undefined)} />
    </Portal>}
  </Show>;
}
