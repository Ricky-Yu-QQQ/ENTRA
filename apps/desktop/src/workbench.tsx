import {
  For,
  Index,
  Show,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  type Accessor,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import { CalendarClock, Database, FileText, ListCheck, MoonStar, Search, Sparkles, Target, WifiOff } from "./icons";
import { ApiError, RemoteHostConnectionError } from "./api";
import type { Agent } from "@entra/contracts";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { language, t } from "./preferences";
import { Modal, type ActionForm, type Glyph } from "./ui";
import type { Workspace } from "./workspace";

export type WorkbenchProps = {
  w: Workspace;
  recordId?: string;
  busy: boolean;
  act(job: () => Promise<void>): void;
};
type Tab = { id: string; label: string; count: number };
export const path = (page: string, id: string) => "#" + page + "/" + encodeURIComponent(id);
export const agentSections = {
  outcomes: Target,
  tasks: ListCheck,
  automations: CalendarClock,
  memory: Database,
  dream: MoonStar,
  skills: Sparkles,
  instructions: FileText,
} as const;
export type AgentSection = keyof typeof agentSections;
export const isAgentSection = (value?: string): value is AgentSection =>
  value !== undefined && Object.hasOwn(agentSections, value);
export const agentSectionOrder = navigation.assistant.map(({ id }) => id).filter(isAgentSection);
const sectionLabels = new Map(navigation.assistant.map((item) => [item.id, item]));
export function sectionLabel(section: AgentSection) {
  const { zh, en } = sectionLabels.get(section)!;
  return t(zh, en);
}
export function agentPath(id: string, section?: AgentSection, recordId?: string) {
  return (
    path("agents", id) +
    (section ? "/" + section : "") +
    (section && recordId ? "/" + encodeURIComponent(recordId) : "")
  );
}
export const find = (query: string, ...values: string[]) =>
  values.join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
export const date = (value: string) =>
  new Intl.DateTimeFormat(language(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
export const agentName = (w: Workspace, id: string) =>
  w.agents().find((agent) => agent.id === id)?.name || id;
export function Read<T>(p: {
  source: () => string | number;
  load(): Promise<T>;
  cache?: ReturnType<Workspace["remoteRecords"]["entry"]>;
  snapshot?: () => T | undefined;
  fallback?: () => T | undefined;
  retainOnError?: boolean;
  missingEndpoint?: string;
  pollWhile?(value: NonNullable<T>): boolean;
  children: (value: Accessor<NonNullable<T>>, loading: Accessor<boolean>, offline: Accessor<boolean>) => JSX.Element;
}) {
  const source = () => JSON.stringify([p.source(), p.cache?.name]);
  let request = 0;
  const [result, { refetch }] = createResource<{ value?: T; name?: string; error: string; offline: boolean }, string>(source, async (_, previous) => {
    const current = ++request;
    const cache = p.cache;
    const name = cache?.name;
    try {
      const value = await p.load();
      if (current === request) cache?.put(value);
      return { value, name, error: "", offline: false };
    } catch (err) {
      const offline = err instanceof RemoteHostConnectionError;
      if (!offline && current === request) cache?.put(undefined);
      return {
        name, offline,
        value: (p.retainOnError || offline) && previous.value?.name === name ? previous.value?.value : undefined,
        error:
          err instanceof ApiError && err.status === 404 && p.missingEndpoint
            ? p.missingEndpoint
            : err instanceof Error
              ? err.message
              : String(err),
      };
    }
  });
  const offline = () => result()?.name === p.cache?.name && !!result()?.offline;
  const displayed = createMemo(() => {
    const data = result();
    const same = data?.name === p.cache?.name;
    if (same && data?.error && !data.offline && !result.loading) return data.value;
    return p.snapshot?.() ?? (same ? data?.value : undefined) ?? (p.cache?.value as T | undefined) ?? p.fallback?.();
  });
  createEffect(() => {
    if (!result()?.offline || result.loading) return;
    const timer = setTimeout(() => void refetch(), 8000);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const value = result()?.value;
    if (value == null || result.loading || !p.pollWhile?.(value)) return;
    const timer = setTimeout(() => void refetch(), 1500);
    onCleanup(() => clearTimeout(timer));
  });
  const cachedOffline = () => offline() && displayed() != null;
  const retry = () => <button type="button" disabled={result.loading} onClick={() => void refetch()}>{t("重试", "Retry")}</button>;
  return (
    <>
      <Show when={cachedOffline()}>
        <div class="cached-offline" role="alert">
          <WifiOff size={15} aria-hidden="true" />
          <span>{t("主机断连，正在显示缓存", "Host offline · Showing saved data")}</span>
          {retry()}
        </div>
      </Show>
      <Show when={displayed()} fallback={!result()?.error && <p class="muted">{t("正在读取…", "Loading…")}</p>}>
        {(value) => p.children(value, () => result.loading, offline)}
      </Show>
      <Show when={!cachedOffline() && result()?.name === p.cache?.name && result()?.error}>
        <p class="load-error" role="alert">{result()?.error} {retry()}</p>
      </Show>
    </>
  );
}
export function Filters(p: {
  tabs: Tab[];
  selected: string;
  select(value: string): void;
  query: string;
  search(value: string): void;
  label: string;
}) {
  return (
    <div class="list-toolbar">
      <div class="filter-tabs" role="group" aria-label={t("筛选", "Filters")}>
        <For each={p.tabs}>
          {(tab) => (
            <button type="button" aria-pressed={p.selected === tab.id} onClick={() => p.select(tab.id)}>
              {tab.label} <span>{tab.count}</span>
            </button>
          )}
        </For>
      </div>
      <label class="list-search">
        <Search size={15} />
        <input
          type="search"
          aria-label={p.label}
          placeholder={p.label}
          value={p.query}
          onInput={(e) => p.search(e.currentTarget.value)}
        />
      </label>
    </div>
  );
}

export type ActivityFilter = "all" | "running" | "unread";

export function ActivityTabs(p: { value: ActivityFilter; change(value: ActivityFilter): void }) {
  const tabs = [
    ["all", "全部", "All"],
    ["running", "运行中", "Running"],
    ["unread", "未读", "Unread"],
  ] as const;
  return (
    <div class="activity-tabs" role="group" aria-label={t("状态筛选", "Filter by status")}>
      <For each={tabs}>
        {([id, zh, en]) => (
          <button type="button" classList={{ selected: p.value === id }} aria-pressed={p.value === id}
            onClick={() => p.change(id)}>{t(zh, en)}</button>
        )}
      </For>
    </div>
  );
}

export function Empty(p: { icon: Glyph; label: string; filtered: boolean; reset(): void }) {
  return (
    <div class="planning-empty">
      <Dynamic component={p.icon} size={26} strokeWidth={1.4} />
      <strong>{p.filtered ? t("没有匹配的记录", "No matching records") : p.label}</strong>
      <Show when={p.filtered}>
        <button onClick={p.reset}>{t("清除筛选", "Clear filters")}</button>
      </Show>
    </div>
  );
}
export function Missing(p: { page: string }) {
  return (
    <Modal
      title={t("找不到这条记录", "Record not found")}
      close={() => {
        location.hash = p.page;
      }}
    >
      <p>{t("该记录可能已被移除。", "This record may have been removed.")}</p>
    </Modal>
  );
}

export type ManagementProps = WorkbenchProps & { show(form: ActionForm): void };
export type AgentPageProps = ManagementProps & { agent: Agent };
export type AgentSectionProps = AgentPageProps & {
  open(section: AgentSection, recordId?: string): void;
  openChat(id: string, messageId?: string): void;
  isViewing(recordId?: string): boolean;
};

export function createRecordActions(w: Workspace) {
  const [form, setForm] = createSignal<ActionForm>();
  const [busy, setBusy] = createSignal(false);
  return {
    form,
    closeForm: () => setForm(undefined),
    show: (value: ActionForm) => setForm(value),
    get busy() { return busy(); },
    async act(job: () => Promise<void>) {
      if (busy()) return;
      setBusy(true);
      try {
        await job();
      } catch (error) {
        w.report(error instanceof RemoteHostConnectionError ? new Error(error.message) : error);
      } finally {
        setBusy(false);
      }
    },
  };
}

export function PageHeading(p: { title: string; subheading?: boolean; children?: JSX.Element }) {
  return (
    <div class="page-heading">
      {p.subheading ? <h2>{p.title}</h2> : <h1>{p.title}</h1>}
      <div class="page-tools">{p.children}</div>
    </div>
  );
}

export function Collection<T>(p: {
  rows: T[];
  searchLabel: string;
  empty: string;
  icon: Glyph;
  text(row: T): string;
  groups?: { id: string; label: string; include(row: T): boolean }[];
  defaultGroup?: string;
  children(rows: Accessor<T[]>): JSX.Element;
}) {
  const [group, setGroup] = createSignal(p.defaultGroup ?? "all"),
    [query, setQuery] = createSignal("");
  const visible = createMemo(() => {
    const test = p.groups?.find((g) => g.id === group())?.include;
    return p.rows.filter((row) => (!test || test(row)) && find(query(), p.text(row)));
  });
  return (
    <>
      <Filters
        tabs={[
          ...(p.defaultGroup ? [] : [{ id: "all", label: t("全部", "All"), count: p.rows.length }]),
          ...(p.groups || []).map((g) => ({
            id: g.id,
            label: g.label,
            count: p.rows.filter(g.include).length,
          })),
        ]}
        selected={group()}
        select={setGroup}
        query={query()}
        search={setQuery}
        label={p.searchLabel}
      />
      <Show
        when={visible().length}
        fallback={
          <Empty
            icon={p.icon}
            label={p.empty}
            filtered={Boolean(query().trim()) || group() !== (p.defaultGroup ?? "all")}
            reset={() => {
              setGroup(p.defaultGroup ?? "all");
              setQuery("");
            }}
          />
        }
      >
        {p.children(visible)}
      </Show>
    </>
  );
}

export function RecordDetail<T extends { id: string }>(p: {
  id?: string;
  page: string;
  rows: T[];
  title(row: T): string;
  children(record: Accessor<T>): JSX.Element;
}) {
  const selected = () => p.rows.find((row) => row.id === p.id);
  return (
    <Show when={p.id}>
      <Show when={selected()} fallback={<Missing page={p.page} />}>
        {(record) => (
          <Modal
            class={p.page === "providers" ? "runtime-detail" : undefined}
            title={p.title(record())}
            close={() => {
              location.hash = p.page;
            }}
          >
            {p.children(record)}
          </Modal>
        )}
      </Show>
    </Show>
  );
}

export function PanelRecord<T extends { id: string }>(p: {
  id?: string;
  rows: T[];
  loading: boolean;
  title(row: T): string;
  children(record: Accessor<T>): JSX.Element;
}) {
  const selected = () => p.rows.find((row) => row.id === p.id);
  return (
    <Show when={p.id}>
      <Show when={selected()} fallback={
        <p class="context-empty" role="status">
          {p.loading ? t("正在读取…", "Loading…") : t("找不到这条记录", "Record not found")}
        </p>
      }>
        {(record) => (
          <article class="context-record">
            <h3>{p.title(record())}</h3>
            {p.children(record)}
          </article>
        )}
      </Show>
    </Show>
  );
}

export function Facts(p: { entries: [string, JSX.Element][] }) {
  return (
    <dl class="record-facts">
      <Index each={p.entries}>
        {(entry) => (
          <div>
            <dt>{entry()[0]}</dt>
            <dd>{entry()[1]}</dd>
          </div>
        )}
      </Index>
    </dl>
  );
}
