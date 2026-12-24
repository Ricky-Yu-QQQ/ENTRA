import { For, Index, Show, createMemo, createSignal } from "solid-js";
import { cacheHitLabel } from "./cache-hit";
import { RunnerQuotas } from "./runner-quotas";
import { Select } from "./select";
import { Activity, ChevronRight, RefreshCw } from "./icons";
import { DailyTokenUsageSchema, parseWorkspaceItemId, type Conversation, type DailyTokenUsage, type Message } from "@entra/contracts";
import { api, apiAt, ApiError } from "./api";
import { language, t } from "./preferences";
import { Avatar, IconButton } from "./ui";
import { Empty, PageHeading, Read, path, type WorkbenchProps } from "./workbench";
import type { Workspace } from "./workspace";

type Period = 7 | 30 | 90;
type Group = "host" | "conversation" | "agent" | "provider";
type Totals = Pick<DailyTokenUsage, "inputTokens" | "cachedInputTokens" | "cacheHitUnavailable" | "outputTokens" | "replies">;
type Report = { from: string; until: string; usage: DailyTokenUsage[] };
const dayMs = 86400000;
const annualDays = 365;
const restrictedKey = "\0restricted";
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function count(value: number) {
  for (const [unit, suffix] of [[1e9, "b"], [1e6, "m"], [1e3, "k"]] as const) {
    if (value >= unit) return (value / unit).toLocaleString(language(), { maximumFractionDigits: 2 }) + suffix;
  }
  return value.toLocaleString(language());
}
const shortDate = (value: string) =>
  new Date(value + "T00:00:00Z").toLocaleDateString(language(), {
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
const empty = (): Totals => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, replies: 0 });
function add(total: Totals, v: Totals) {
  // Unmetered replies still count as replies, but contribute no cache denominator.
  const idle = v.inputTokens === 0 && v.outputTokens === 0 && (v.cachedInputTokens ?? 0) === 0;
  if (!idle && (v.cacheHitUnavailable || v.cachedInputTokens == null || v.inputTokens == null ||
    v.inputTokens < 0 || v.cachedInputTokens < 0 || v.cachedInputTokens > v.inputTokens)) {
    total.cacheHitUnavailable = true;
  }
  total.inputTokens += v.inputTokens;
  total.cachedInputTokens += v.cachedInputTokens ?? 0;
  total.outputTokens += v.outputTokens;
  total.replies += v.replies;
}
const total = (v: Totals) => v.inputTokens + v.outputTokens;
function tokenColumn(label: () => string, amount: (v: Totals) => number, summary?: () => string) {
  return {
    label, summary, format: (v: Totals) => count(amount(v)),
    hint: (v: Totals) => amount(v) >= 1000 ? amount(v).toLocaleString(language()) : undefined,
    className: undefined,
  };
}
const usageColumns = [
  tokenColumn(() => t("输入", "Input"), v => v.inputTokens),
  tokenColumn(() => t("缓存输入", "Cached input"), v => v.cachedInputTokens),
  tokenColumn(() => t("输出", "Output"), v => v.outputTokens),
  tokenColumn(() => t("合计", "Total"), total, () => t("总 Token", "Total tokens")),
  { label: () => t("缓存命中", "Cache hit"), format: cacheHitLabel, className: "usage-cache-hit", hint: undefined, summary: undefined },
];

async function localReport(): Promise<Report> {
  let recent: Report | undefined;
  try {
    return await api<Report>("usage?days=" + annualDays);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    if (e.status === 400 && e.message.startsWith("days ")) recent = await api<Report>("usage?days=90");
    else if (e.status !== 404) throw e;
  }
  // Preserve metered runtime attribution where older daemons support it.
  const end = new Date();
  end.setUTCHours(24, 0, 0, 0);
  const until = recent?.until ?? ymd(end.valueOf());
  const from = ymd(Date.parse(until) - annualDays * dayMs);
  const before = recent?.from ?? until;
  const usage = [...(recent?.usage ?? [])];
  const { conversations: chats } = await api<{ conversations: Pick<Conversation, "id" | "agentId">[] }>(
    "conversations",
  );
  for (let i = 0; i < chats.length; i += 4) {
    await Promise.all(
      chats.slice(i, i + 4).map(async (c) => {
        const { messages } = await api<{ messages: Message[] }>(
          "conversations/" + encodeURIComponent(c.id) + "/messages?compact=1",
        );
        const byDay = new Map<string, DailyTokenUsage>();
        for (const m of messages) {
          if (m.role !== "assistant" || !m.traceMetrics) continue;
          const day = ymd(Date.parse(m.createdAt));
          if (day < from || day >= before) continue;
          const row = byDay.get(day) ?? {
            day,
            conversationId: c.id,
            agentId: c.agentId,
            providerId: null,
            ...empty(),
          };
          add(row, { ...m.traceMetrics, replies: 1 });
          byDay.set(day, row);
        }
        usage.push(...byDay.values());
      }),
    );
  }
  return { from, until, usage };
}

async function loadReport(w: Workspace) {
  const directory = w.directory();
  const peers = directory?.hosts.filter(host => host.id !== directory.hostId) ?? [];
  // Each host returns only its own counters. apiAt qualifies chat and Bot IDs.
  const [local, remote] = await Promise.all([
    localReport(),
    Promise.allSettled(peers.map(async host => {
      if (!host.online) return;
      const report = await apiAt<Report>(host.id, "usage?days=" + annualDays);
      const rows = DailyTokenUsageSchema.array().parse(report.usage);
      if (rows.some(row => parseWorkspaceItemId(row.agentId)?.hostId !== host.id ||
          parseWorkspaceItemId(row.conversationId)?.hostId !== host.id)) throw new Error("Invalid usage host");
      return rows;
    })),
  ]);
  const included = [w.hostFor("")?.name ?? t("本机", "This host")];
  const unavailable: string[] = [];
  for (const [index, result] of remote.entries()) {
    const host = peers[index];
    if (result.status === "fulfilled" && result.value) {
      included.push(host.name);
      for (const row of result.value) if (row.day >= local.from && row.day < local.until) local.usage.push(row);
    } else unavailable.push(host.name);
  }
  return { ...local, included, unavailable };
}

// WebKitGTK can start a native drag on the second press over selected text.
function preventSelectionDrag(event: DragEvent) {
  if (!window.getSelection()?.isCollapsed && !(event.target instanceof Element && event.target.closest("a"))) {
    event.preventDefault();
  }
}

function UsageReport(p: { w: Workspace; report: Awaited<ReturnType<typeof loadReport>>; days: Period }) {
  const [group, setGroup] = createSignal<Group>("conversation"),
    [selected, setSelected] = createSignal("");
  const periodUsage = createMemo(() => {
    const from = ymd(Date.parse(p.report.until) - p.days * dayMs);
    return p.report.usage.filter(({ day }) => day >= from);
  });
  const totals = createMemo(() => {
    const value = empty();
    for (const row of periodUsage()) add(value, row);
    return value;
  });
  const buckets = createMemo(() => {
    const from = Date.parse(p.report.from + "T00:00:00Z");
    const until = Date.parse(p.report.until + "T00:00:00Z");
    const byDay = new Map<string, Totals>();
    for (const row of p.report.usage) {
      const tally = byDay.get(row.day) ?? empty();
      add(tally, row);
      byDay.set(row.day, tally);
    }
    const cells: { day: string; value: Totals; row: number; week: number }[] = [];
    const offset = (new Date(from).getUTCDay() + 6) % 7;
    for (let date = from; date < until; date += dayMs) {
      const day = ymd(date);
      const index = offset + cells.length;
      cells.push({ day, value: byDay.get(day) ?? empty(), row: index % 7 + 2, week: Math.floor(index / 7) + 2 });
    }
    return cells;
  });
  const high = () => Math.max(1, ...buckets().map((cell) => total(cell.value)));
  const point = () => buckets().find((cell) => cell.day === selected()) ?? buckets().at(-1);
  const level = (tokens: number) => Math.ceil(tokens * 4 / high());
  const months = createMemo(() => {
    const cells = buckets();
    const starts = cells.filter(({ day }) => day.endsWith("-01"));
    return starts.length && starts[0].week - cells[0].week >= 3 ? [cells[0], ...starts] : starts;
  });
  const breakdown = createMemo(() => {
    const chats = new Map(p.w.chats().map((c) => [c.id, c]));
    const agents = new Map(p.w.agents().map((a) => [a.id, a]));
    const providers = new Map(p.w.providers().map((r) => [r.id, r]));
    const hosts = new Map((p.w.directory()?.hosts ?? []).map((h) => [h.id, h]));
    const isRestricted = (row: DailyTokenUsage) =>
      row.restricted === true || (row.conversationTitle === undefined && !chats.has(row.conversationId));
    const groupKey = {
      host: (row: DailyTokenUsage) => parseWorkspaceItemId(row.agentId)?.hostId ?? p.w.directory()?.hostId ?? null,
      agent: (row: DailyTokenUsage) => isRestricted(row) ? restrictedKey : row.agentId,
      provider: (row: DailyTokenUsage) => row.providerId,
      conversation: (row: DailyTokenUsage) => isRestricted(row) ? restrictedKey : row.conversationId,
    }[group()];
    const grouped = new Map<string | null, { value: Totals; meta: DailyTokenUsage }>();
    for (const r of periodUsage()) {
      const id = groupKey(r);
      const entry = grouped.get(id) ?? { value: empty(), meta: r };
      add(entry.value, r);
      grouped.set(id, entry);
    }
    return [...grouped]
      .map(([id, { value, meta }]) => {
        if (group() === "host") {
          return { id, title: (id && hosts.get(id)?.name) || t("本机", "This host"), value, href: undefined, agent: undefined, owner: undefined, restricted: false };
        }
        if (id === restrictedKey) {
          return { id, title: t("受限工作区", "Restricted workspace"), value, href: undefined, agent: undefined, owner: undefined, restricted: true };
        }
        if (group() === "provider") {
          const record = id ? providers.get(id) : undefined;
          return {
            id,
            title: record?.name ?? (id ?? t("未记录运行时", "Runtime not recorded")),
            value,
            href: record && id ? path("providers", id) : undefined,
            agent: undefined,
            owner: undefined,
            restricted: false,
          };
        }
        if (group() === "agent") {
          const record = id ? agents.get(id) : undefined;
          return {
            id,
            title: record?.name ?? meta.agentName ?? t("受限工作区", "Restricted workspace"),
            value,
            href: record && id ? path("agents", id) : undefined,
            agent: record,
            owner: undefined,
            restricted: false,
          };
        }
        const chat = id ? chats.get(id) : undefined;
        const ownerAgent = agents.get(chat?.agentId ?? meta.agentId);
        const kind = (id ? p.w.threadFor(id)?.kind : undefined) ?? meta.conversationKind;
        const ownerName = ownerAgent?.name ?? meta.agentName;
        const title = chat
          ? p.w.chatTitle(chat)
          : (kind === "main" ? ownerName : undefined) ?? meta.conversationTitle ?? t("受限工作区", "Restricted workspace");
        return {
          id,
          title,
          value,
          href: chat && id ? path("chat", id) : undefined,
          agent: ownerAgent,
          owner: kind !== "main" ? ownerName : undefined,
          restricted: false,
        };
      })
      .sort((a, b) => total(b.value) - total(a.value) || a.title.localeCompare(b.title));
  });
  return (
    <>
      <p class="usage-scope" role="status">
        {t("统计范围", "Usage scope")} · {p.report.included.join(t("、", ", "))}
        <Show when={p.report.unavailable.length}>
          <br />{t("未计入（离线或读取失败）", "Excluded (offline or unavailable)")} · {p.report.unavailable.join(t("、", ", "))}
        </Show>
      </p>
      <div class="usage-totals" onDragStart={preventSelectionDrag}>
        <For each={usageColumns}>{(column) => (
          <div>
            <span>{column.summary?.() ?? column.label()}</span>
            <strong class={column.className} data-hint={column.hint?.(totals())}>{column.format(totals())}</strong>
          </div>
        )}</For>
      </div>
      <section class="usage-chart">
        <div class="subhead">
          <h2>{t("过去一年用量", "Usage over the past year")}</h2>
          <div class="usage-heatmap-legend" aria-label={t("由少到多", "Less to more")}>
            <span>{t("少", "Less")}</span>
            <For each={[0, 1, 2, 3, 4]}>{(fill) => <i data-level={fill} aria-hidden="true" />}</For>
            <span>{t("多", "More")}</span>
          </div>
        </div>
        <div class="chart-columns" role="group" aria-label={t("按 UTC 日期查看用量", "Usage by UTC date")}
          style={{ "--usage-weeks": String((buckets().at(-1)?.week ?? 2) - 1) }}>
          <For each={months()}>{(month) => (
            <time class="usage-heatmap-month" dateTime={month.day} style={{ "grid-column": String(month.week) }}>
              {new Date(month.day + "T00:00:00Z").toLocaleDateString(language(), { month: "short", timeZone: "UTC" })}
            </time>
          )}</For>
          <For each={[{ row: 2, label: t("一", "Mon") }, { row: 4, label: t("三", "Wed") }, { row: 6, label: t("五", "Fri") }]}>{(day) => (
            <span class="usage-heatmap-day" style={{ "grid-row": String(day.row) }}>{day.label}</span>
          )}</For>
          <For each={buckets()}>{(cell) => {
            const title = () => [shortDate(cell.day), t("输入", "Input") + " " + count(cell.value.inputTokens),
              t("输出", "Output") + " " + count(cell.value.outputTokens)].join(" · ");
            return <button type="button" class="chart-column" data-level={level(total(cell.value))}
              style={{ "grid-column": String(cell.week), "grid-row": String(cell.row) }}
              aria-pressed={point()?.day === cell.day} aria-label={title()} title={title()}
              onClick={() => setSelected(cell.day)} onFocus={() => setSelected(cell.day)}
              onPointerEnter={(event) => { if (event.pointerType === "mouse") setSelected(cell.day); }} />;
          }}</For>
        </div>
        <Show when={point()}>{(cell) => <p class="chart-readout">
          {shortDate(cell().day)} UTC · {t("输入", "Input")} {count(cell().value.inputTokens)} ·{" "}
          {t("输出", "Output")} {count(cell().value.outputTokens)}
        </p>}</Show>
      </section>
      <Show when={periodUsage().length} fallback={
        <Empty icon={Activity} label={t("这段时间还没有计量记录", "No metered replies in this period")}
          filtered={false} reset={() => {}} />
      }>
        <div class="subhead usage-breakdown">
          <h2>{t("用量明细", "Breakdown")}</h2>
          <div class="view-tabs" role="group" aria-label={t("用量分组", "Group usage")}>
            <For each={["agent", "conversation", "provider", "host"] as const}>
              {(v) => (
                <button aria-pressed={v === group()} onClick={() => setGroup(v)}>
                  {
                    {
                      conversation: t("按助手会话", "By chat"),
                      host: t("按主机", "By host"),
                      agent: t("按助手", "By agent"),
                      provider: t("按运行时", "By runtime"),
                    }[v]
                  }
                </button>
              )}
            </For>
          </div>
        </div>
        <div class="usage-table-wrap" onDragStart={preventSelectionDrag}>
          <table class="usage-table">
            <thead>
              <tr>
                <th>
                  {
                    {
                      conversation: t("对话", "Conversation"),
                      host: t("主机", "Host"),
                      agent: t("助手", "Agent"),
                      provider: t("运行时", "Runtime"),
                    }[group()]
                  }
                </th>
                <For each={usageColumns}>{(column) => <th scope="col">{column.label()}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <Index each={breakdown()}>
                {(r) => (
                  <tr>
                    <th scope="row">
                      <Show when={r().href} fallback={
                        <span class="usage-row-label" classList={{ "usage-row-restricted": r().restricted }} title={r().title}>
                          <Show when={r().agent}>{(agent) => <Avatar agent={agent()} size="tiny" />}</Show>
                          <span class="usage-row-title">{r().title}</span>
                        </span>
                      }>
                        {(url) => (
                          <a href={url()} title={r().title}>
                            <Show when={r().agent}>{(agent) => <Avatar agent={agent()} size="tiny" />}</Show>
                            <span class="usage-row-title">{r().title}</span>
                            <ChevronRight size={13} />
                          </a>
                        )}
                      </Show>
                      <Show when={r().owner}>{(owner) => <span class="usage-row-owner" title={owner()}>{owner()}</span>}</Show>
                    </th>
                    <For each={usageColumns}>{(column) => (
                      <td class={column.className} data-hint={column.hint?.(r().value)} data-label={column.label()}>{column.format(r().value)}</td>
                    )}</For>
                  </tr>
                )}
              </Index>
            </tbody>
          </table>
        </div>
      </Show>
    </>
  );
}
export function UsagePage(p: WorkbenchProps) {
  const [days, setDays] = createSignal<Period>(30);
  const [quota, setQuota] = createSignal(false);
  const [revision, refreshQuota] = createSignal(0);
  const source = () => JSON.stringify([p.w.revision(), p.w.directory()?.hosts.map(({ id, online, name }) => [id, online, name])]);
  return (
    <>
      <PageHeading title={t("用量", "Usage")}>
        <IconButton class="usage-refresh" icon={RefreshCw} label={t("刷新用量", "Refresh usage")} onClick={() => quota() ? refreshQuota((n) => n + 1) : p.w.changed()} />
        <Show when={!quota()}>
          <Select class="period-select" label={t("统计周期", "Reporting period")} value={String(days())}
            options={[7, 30, 90].map((n) => ({ value: String(n), label: t(`近 ${n} 天`, `Last ${n} days`) }))}
            change={(value) => setDays(Number(value) as Period)} />
        </Show>
      </PageHeading>
      <div class="view-tabs" role="group" aria-label={t("用量视图", "Usage view")}>
        <button aria-pressed={!quota()} onClick={() => setQuota(false)}>{t("Token 用量", "Token usage")}</button>
        <button aria-pressed={quota()} onClick={() => setQuota(true)}>{t("账号额度", "Account limits")}</button>
      </div>
      <Show when={!quota()} fallback={<RunnerQuotas w={p.w} revision={revision()} />}>
        <Read cache={p.w.remoteRecords.entry("", "usage")} retainOnError source={source} load={() => loadReport(p.w)}>
          {(report) => (
            <UsageReport w={p.w} report={report()} days={days()} />
          )}
        </Read>
      </Show>
    </>
  );
}
