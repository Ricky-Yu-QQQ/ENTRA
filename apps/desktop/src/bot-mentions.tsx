import { For, Show, createEffect, createMemo, createSignal, createUniqueId } from "solid-js";
import type { Agent } from "@entra/contracts";
import { Avatar } from "./avatar";
import { t } from "./preferences";

export function createBotMentions(agents: () => Agent[], write: (value: string) => void, hostName: (id: string) => string | undefined) {
  const listId = createUniqueId();
  const [query, setQuery] = createSignal<{ start: number; end: number; term: string; value: string }>();
  const [active, setActive] = createSignal(0);
  let editor: HTMLTextAreaElement | undefined;
  let list: HTMLDivElement | undefined;
  const choices = createMemo(() => {
    const current = query();
    return current ? agents().filter(({ name }) => name.toLocaleLowerCase().includes(current.term)) : [];
  });
  const isOpen = () => choices().length > 0;
  const dismiss = () => setQuery(undefined);

  function update(field: HTMLTextAreaElement) {
    editor = field;
    const { selectionStart, selectionEnd, value } = field;
    const match = selectionStart === selectionEnd && /(?:^|[\s(（])@([^@\r\n]{0,80})$/u.exec(value.slice(0, selectionStart));
    if (!match) return dismiss();
    setActive(0);
    setQuery({ start: selectionStart - match[1].length - 1, end: selectionStart, term: match[1].toLocaleLowerCase(), value });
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
    if (isOpen()) list?.children[active()]?.scrollIntoView({ block: "nearest" });
  });

  return {
    update, dismiss, keydown,
    controls: () => isOpen() ? listId : undefined,
    activeOption: () => isOpen() ? `${listId}-${active()}` : undefined,
    Menu: () => <Show when={isOpen()}>
      <div class="bot-mentions" ref={list} role="listbox" id={listId} aria-label={t("提及 Bot", "Mention a Bot")}>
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
      </div>
    </Show>,
  };
}
