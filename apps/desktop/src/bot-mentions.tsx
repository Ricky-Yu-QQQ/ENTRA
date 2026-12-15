import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import type { Agent } from "@entra/contracts";
import { Avatar, avatarSwatch, resolveAvatarColor } from "./avatar";
import { t } from "./preferences";
import { editorCaretRect } from "./ui";

export function BotMentionText(p: { text: string; agents: readonly Agent[]; draft?: boolean }) {
  const parts = createMemo(() => {
    const text = p.text;
    const mentions = [...text.matchAll(/(^|[\s(（])@/gu)];
    if (!mentions.length) return [{ text }];
    const ordered = [...p.agents].sort((first, second) => second.name.length - first.name.length);
    const result: { text: string; agent?: Agent }[] = [];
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
      result.push({ text: text.slice(start, position) }, { text: text.slice(position, end), agent });
      start = end;
    }
    result.push({ text: text.slice(start) });
    return result;
  });
  return <For each={parts()}>{(part) => <Show when={part.agent} fallback={p.draft ? null : part.text}>{(agent) =>
    <span class="message-bot-mention" style={{ "--mention-color": avatarSwatch(resolveAvatarColor(agent().avatarId, agent().id)) }}>
      <Avatar agent={agent()} size="tiny" />{p.draft ? "@" + agent().name : part.text}
    </span>
  }</Show>}</For>;
}

export function createBotMentions(agents: () => Agent[], write: (value: string) => void, hostName: (id: string) => string | undefined) {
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
    return current ? agents().filter(({ name }) => name.toLocaleLowerCase().includes(current.term)) : [];
  });
  const isOpen = () => choices().length > 0;
  const dismiss = () => setQuery(undefined);

  function reposition() {
    if (!isOpen()) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!editor || !list || !isOpen()) return;
      const caret = editorCaretRect(editor);
      const field = editor.getBoundingClientRect();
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
      resize.observe(field);
      editor = field;
    }
    const { selectionStart, selectionEnd, value } = field;
    const match = selectionStart === selectionEnd && /(?:^|[\s(（])@([^@\r\n]{0,80})$/u.exec(value.slice(0, selectionStart));
    if (!match) return dismiss();
    if (query()?.value === value && query()?.end === selectionStart) return reposition();
    setActive(0);
    setQuery({ start: selectionStart - match[1].length - 1, end: selectionStart, term: match[1].toLocaleLowerCase(), value });
    reposition();
  }

  function insert(agent: Agent) {
    const current = query();
    if (!editor || !current || editor.value !== current.value) return dismiss();
    const repeated = agents().some(({ id, name }) => id !== agent.id && name.toLocaleLowerCase() === agent.name.toLocaleLowerCase());
    const mention = repeated ? `@${agent.name} (Bot ID ${agent.id}) ` : `@${agent.name} `;
    editor.setRangeText(mention, current.start, current.end, "end");
    write(editor.value);
    editor.focus({ preventScroll: true });
    dismiss();
  }

  function keydown(event: KeyboardEvent): boolean {
    if (!isOpen()) return false;
    const { key } = event;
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
