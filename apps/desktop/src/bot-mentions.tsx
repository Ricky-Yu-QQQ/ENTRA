import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import { Portal, render } from "solid-js/web";
import type { Agent } from "@entra/contracts";
import { Avatar, avatarSwatch, resolveAvatarColor } from "./avatar";
import { t } from "./preferences";
import { editorCaretRect } from "./ui";

function mentionParts(text: string, agents: readonly Agent[]): { start: number; end: number; text: string; agent?: Agent }[] {
  const mentions = [...text.matchAll(/(^|[\s(（])@/gu)];
  if (!mentions.length) return [{ start: 0, end: text.length, text }];
  const ordered = [...agents].sort((first, second) => second.name.length - first.name.length);
  const result: { start: number; end: number; text: string; agent?: Agent }[] = [];
  let start = 0;
  for (const mention of mentions) {
    const position = mention.index + mention[1].length;
    if (position < start) continue;
    const suffix = text.slice(position + 1);
    const matches = ordered.filter(({ name }) => suffix.startsWith(name) &&
      (suffix.length === name.length || /[\s\p{P}]/u.test(suffix[name.length])));
    const name = matches[0]?.name;
    const named = matches.filter((agent) => agent.name === name);
    const explicitId = /^ \(Bot ID ([^)]+)\)/u.exec(suffix.slice(name?.length));
    const agent = explicitId ? named.find(({ id }) => id === explicitId[1]) : named.length === 1 ? named[0] : undefined;
    if (!agent) continue;
    const end = position + 1 + agent.name.length + (explicitId?.[0].length ?? 0);
    result.push({ start, end: position, text: text.slice(start, position) }, { start: position, end, text: text.slice(position, end), agent });
    start = end;
  }
  result.push({ start, end: text.length, text: text.slice(start) });
  return result;
}

function Mention(p: { agent: Agent; source: string }) {
  return <span class="message-bot-mention" contenteditable="false" data-source={p.source}
    style={{ "--mention-color": avatarSwatch(resolveAvatarColor(p.agent.avatarId, p.agent.id)) }}>
    <Avatar agent={p.agent} size="tiny" />@{p.agent.name}
  </span>;
}

export function BotMentionText(p: { text: string; agents: readonly Agent[] }) {
  const parts = createMemo(() => mentionParts(p.text, p.agents));
  return <For each={parts()}>{(part) => part.agent ? <Mention agent={part.agent} source={part.text} /> : part.text}</For>;
}

function source(node: Node): string {
  if (node instanceof HTMLBRElement) return node.nextSibling ? "\n" : "";
  if (node instanceof HTMLElement && node.dataset.source) return node.dataset.source;
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  return Array.from(node.childNodes, child =>
    (child instanceof HTMLDivElement && child.previousSibling ? "\n" : "") + source(child)).join("");
}

// Keep the canonical draft (including duplicate-name IDs) and selection in the textarea.
// Only switch editing surfaces for drafts containing atomic mentions.
export function inlineDraft(field: HTMLTextAreaElement, view: HTMLDivElement, draft: () => string, agents: () => Agent[],
  channel?: (text: string) => {text: string; chip?: () => HTMLElement}[]) {
  let dispose: (() => void) | undefined;
  onCleanup(() => dispose?.());
  function sync() {
    if (view.hidden) return;
    field.value = source(view);
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!view.contains(range.commonAncestorContainer)) return;
    const prefix = range.cloneRange();
    prefix.setStart(view, 0);
    const end = source(prefix.cloneContents()).length;
    field.setSelectionRange(end - source(range.cloneContents()).length, end);
  }
  function restore(offset: number) {
    const selection = window.getSelection();
    for (const node of view.childNodes) {
      const size = source(node).length;
      if (node.nodeType === Node.TEXT_NODE && offset >= 0 && offset <= size) {
        selection?.collapse(node, offset);
        return;
      }
      offset -= size;
    }
    selection?.collapse(view, view.childNodes.length);
  }
  createEffect(() => {
    const text = draft();
    const parts = channel ? channel(text) : mentionParts(text, agents()).map(({text, agent}) => ({
      text, chip: agent ? () => <Mention agent={agent} source={text} /> as HTMLElement : undefined
    }));
    const rich = parts.some(part => part.chip);
    if (!rich && view.hidden) return;
    const chips = view.querySelectorAll<HTMLElement>(".message-bot-mention");
    const tokens = parts.filter(part => part.chip);
    if (rich && !view.hidden && source(view) === text && tokens.length === chips.length &&
        tokens.every((part, i) => chips[i].dataset.source === part.text)) return;
    const focused = document.activeElement === field || document.activeElement === view;
    const offset = field.selectionEnd;
    dispose?.();
    dispose = undefined;
    view.replaceChildren();
    view.hidden = !rich;
    field.hidden = rich;
    if (rich) {
      dispose = render(() => parts.map(part => part.chip ? part.chip() : document.createTextNode(part.text)), view);
    }
    if (!focused) return;
    (rich ? view : field).focus({ preventScroll: true });
    if (rich) {
      restore(offset);
      const selection = window.getSelection();
      if (offset >= text.length) view.scrollTop = view.scrollHeight;
      // A collapsed range at an isolated leading newline can have no layout box.
      else if (offset === 0 || (offset === 1 && text.startsWith("\n"))) view.scrollTop = 0;
      else if (selection?.rangeCount) {
        const rect = selection.getRangeAt(0).getBoundingClientRect();
        const box = view.getBoundingClientRect();
        if (rect.bottom > box.bottom) view.scrollTop += rect.bottom - box.bottom;
        else if (rect.top < box.top) view.scrollTop += rect.top - box.top;
      }
    }
    else field.setSelectionRange(offset, offset);
  });
  return sync;
}

export function createBotMentions(agents: () => Agent[], write: (value: string) => void, hostName: (id: string) => string | undefined, surface: () => HTMLElement) {
  const listId = createUniqueId();
  const [query, setQuery] = createSignal<{ start: number; end: number; term: string; value: string }>();
  const [active, setActive] = createSignal(0);
  let editor: HTMLTextAreaElement | undefined;
  let list: HTMLDivElement | undefined;
  let frame = 0;
  const resize = new ResizeObserver(reposition);
  onMount(() => window.addEventListener("resize", reposition));
  onCleanup(() => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    window.removeEventListener("resize", reposition);
  });
  const choices = createMemo(() => {
    const current = query();
    return current
      ? agents().filter(({ status }) => status !== "paused").filter(({ name }) => name.toLocaleLowerCase().includes(current.term))
      : [];
  });
  const isOpen = () => choices().length > 0;
  const dismiss = () => setQuery(undefined);

  function reposition() {
    if (!isOpen()) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!editor || !list || !isOpen()) return;
      const visible = surface();
      const selection = window.getSelection();
      const caret = visible !== editor && selection?.rangeCount
        ? selection.getRangeAt(0).getBoundingClientRect() : editorCaretRect(editor);
      const field = visible.getBoundingClientRect();
      const edge = 8, gap = 5;
      const width = Math.min(320, window.innerWidth - 2 * edge);
      const top = Math.max(field.top, Math.min(caret.top, field.bottom));
      const bottom = Math.max(field.top, Math.min(caret.bottom, field.bottom));
      const above = top - edge - gap;
      const below = window.innerHeight - bottom - edge - gap;
      const maxHeight = Math.min(224, window.innerHeight * 0.36);
      const opensAbove = above >= Math.min(list.scrollHeight, maxHeight) || above >= below;
      Object.assign(list.style, {
        width: `${width}px`,
        left: `${Math.max(edge, Math.min(caret.left, window.innerWidth - width - edge))}px`,
        top: opensAbove ? "auto" : `${bottom + gap}px`,
        bottom: opensAbove ? `${window.innerHeight - top + gap}px` : "auto",
        maxHeight: `${Math.max(0, Math.min(maxHeight, opensAbove ? above : below))}px`,
        visibility: "visible",
      });
    });
  }

  function update(field: HTMLTextAreaElement) {
    if (field !== editor) {
      resize.disconnect();
      resize.observe(surface());
      editor = field;
    }
    const { selectionStart, selectionEnd, value } = field;
    const match = selectionStart === selectionEnd && /(?:^|[\s(（])@([^@\r\n]{0,80})$/u.exec(value.slice(0, selectionStart));
    if (!match) return dismiss();
    const start = selectionStart - match[1].length - 1;
    if (mentionParts(value, agents()).some((part) => part.agent && part.start <= start && start < part.end)) return dismiss();
    if (query()?.value === value && query()?.end === selectionStart) return reposition();
    setActive(0);
    setQuery({ start, end: selectionStart, term: match[1].toLocaleLowerCase(), value });
    reposition();
  }

  function insert(agent: Agent) {
    const current = query();
    if (!editor || !current || editor.value !== current.value) return dismiss();
    const repeated = agents().some(({ id, name }) => id !== agent.id && name.toLocaleLowerCase() === agent.name.toLocaleLowerCase());
    const mention = repeated ? `@${agent.name} (Bot ID ${agent.id}) ` : `@${agent.name} `;
    editor.setRangeText(mention, current.start, current.end, "end");
    write(editor.value);
    surface().focus({ preventScroll: true });
    dismiss();
  }

  function keydown(event: KeyboardEvent, field: HTMLTextAreaElement): boolean {
    const { key } = event;
    if ((key === "Backspace" || key === "Delete") && field.selectionStart === field.selectionEnd) {
      const cursor = field.selectionStart;
      const hit = mentionParts(field.value, agents()).find(
        (part) => part.agent && (key === "Backspace" ? part.end : part.start) === cursor,
      );
      if (hit) {
        event.preventDefault();
        field.setRangeText("", hit.start, hit.end, "end");
        write(field.value);
        dismiss();
        return true;
      }
    }
    if (!isOpen()) return false;
    if (key === "Escape" || key === "Tab") {
      dismiss();
      if (key === "Tab") return false;
      event.stopPropagation();
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const size = choices().length;
      setActive((index) => (index + (key === "ArrowDown" ? 1 : -1) + size) % size);
    } else if (key === "Enter" && !event.shiftKey && choices()[active()]) insert(choices()[active()]);
    else return false;
    event.preventDefault();
    return true;
  }

  createEffect(() => {
    if (!isOpen()) return;
    const option = list?.children[active()];
    if (!list || !(option instanceof HTMLElement)) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
    }
  });

  return {
    update, dismiss, keydown, reposition,
    controls: () => isOpen() ? listId : undefined,
    activeOption: () => isOpen() ? `${listId}-${active()}` : undefined,
    Menu: () => <Show when={isOpen()}>
      <Portal><div class="bot-mentions" ref={(element) => { list = element; reposition(); }}
        role="listbox" id={listId} aria-label={t("提及 Bot", "Mention a Bot")}>
        <For each={choices()}>{(agent, index) =>
          <div role="option" id={`${listId}-${index()}`} aria-selected={active() === index()}
            class="select-option" classList={{ highlighted: active() === index() }}
            onPointerMove={() => setActive(index())} onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insert(agent)}>
            <Avatar agent={agent} size="tiny" />
            <span>{agent.name}</span>
            <Show when={hostName(agent.id)}>{(host) => <small>{host()}</small>}</Show>
          </div>
        }</For>
      </div></Portal>
    </Show>,
  };
}
