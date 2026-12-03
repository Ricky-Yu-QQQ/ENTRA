import { For, Show, createMemo, createSignal, type JSX } from "solid-js";
import { Search } from "./icons";
import { t } from "./preferences";
import { Modal } from "./ui";
import { find } from "./workbench";

export type SearchItem = { id: string; label: string; keywords?: string; icon: JSX.Element; open(): void };
export type SearchSection = { label: string; items: SearchItem[] };

export function SearchPalette(p: { sections: SearchSection[]; close(): void }) {
  const [query, setQuery] = createSignal("");
  const [selected, select] = createSignal(0);
  let list!: HTMLDivElement;
  const sections = createMemo(() => p.sections.map((section) => ({
    ...section, items: section.items.filter((item) => find(query(), item.label, item.keywords ?? "")),
  })).filter((section) => section.items.length));
  const items = createMemo(() => sections().flatMap((section) => section.items));
  function activate(item?: SearchItem) {
    if (!item) return;
    p.close();
    item.open();
  }
  return <Modal class="workspace-search-dialog" title={t("快速查找", "Quick search")} close={p.close}>
    <div class="workspace-search-field">
      <Search size={19} aria-hidden="true" />
      <input type="search" autofocus aria-label={t("搜索 Bot、聊天和设置", "Search bots, chats and settings")}
        placeholder={t("搜索 Bot、聊天和设置…", "Search bots, chats and settings…")} value={query()}
        onInput={(event) => { setQuery(event.currentTarget.value); select(0); }} onKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) return;
          const rows = items();
          if (!rows.length) return;
          if (event.key === "Enter") {
            event.preventDefault();
            activate(rows[selected()] ?? rows[0]);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const index = (selected() + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
            select(index);
            list.querySelector(`[data-search-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
          }
        }} />
    </div>
    <div class="workspace-search-results" ref={list}>
      <Show when={sections().length} fallback={<p class="muted">{t("没有找到结果", "No matching results")}</p>}>
        <For each={sections()}>{(section) => <section>
          <h3>{section.label}</h3>
          <For each={section.items}>{(item) => {
            const index = () => items().findIndex(({ id }) => id === item.id);
            return <button type="button" class="nav-row" classList={{ chosen: selected() === index() }}
              data-search-index={index()} onPointerMove={() => select(index())} onClick={() => activate(item)}>
              {item.icon}<span>{item.label}</span>
            </button>;
          }}</For>
        </section>}</For>
      </Show>
    </div>
  </Modal>;
}
