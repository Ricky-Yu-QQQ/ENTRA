import { For, Index, Show, createMemo, createSignal } from "solid-js";
import { RunnerQuotas } from "./runner-quotas";
import { Select } from "./select";
import { Activity, ChevronRight, RefreshCw } from "./icons";
import type { Conversation, DailyTokenUsage, Message } from "@entra/contracts";
import { api, ApiError } from "./api";
import { language, t } from "./preferences";
import { Avatar, IconButton } from "./ui";
import { Empty, PageHeading, Read, path, type WorkbenchProps } from "./workbench";
import type { Workspace } from "./workspace";

type Period = 7 | 30 | 90;
type Group = "conversation" | "agent" | "provider";
type Totals = Pick<DailyTokenUsage, "inputTokens" | "cachedInputTokens" | "outputTokens" | "replies">;
type Report = { from: string; until: string; usage: DailyTokenUsage[] };
const dayMs = 86400000;
const annualDays = 365;
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const count = (v: number) => v.toLocaleString(language());
const shortDate = (value: string) =>
  new Date(value + "T00:00:00Z").toLocaleDateString(language(), {
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
const empty = (): Totals => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, replies: 0 });
function add(total: Totals, v: Totals) {
  total.inputTokens += v.inputTokens;
  total.cachedInputTokens += v.cachedInputTokens;
  total.outputTokens += v.outputTokens;
  total.replies += v.replies;
}
const total = (v: Totals) => v.inputTokens + v.outputTokens;
const cacheHit = (v: Totals) => v.inputTokens
  ? (v.cachedInputTokens * 100 / v.inputTokens).toLocaleString(language(), { maximumFractionDigits: 1 }) + "%"
  : "—";
const usageColumns = [
  { label: () => t("输入", "Input"), format: (v: Totals) => count(v.inputTokens) },
  { label: () => t("缓存输入", "Cached input"), format: (v: Totals) => count(v.cachedInputTokens) },
  { label: () => t("输出", "Output"), format: (v: Totals) => count(v.outputTokens) },
  { label: () => t("合计", "Total"), summary: () => t("总 Token", "Total tokens"), format: (v: Totals) => count(total(v)) },
  { label: () => t("缓存命中", "Cache hit"), format: cacheHit, className: "usage-cache-hit" },
];

async function loadReport(): Promise<Report> {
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
          "conversations/" + encodeURIComponent(c.id) + "/messages",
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
function UsageReport(p: { w: Workspace; report: Report; days: Period }) {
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
    const grouped = new Map<string | null, Totals>();
    for (const r of periodUsage()) {
      const id = group() === "agent" ? r.agentId : group() === "provider" ? r.providerId : r.conversationId;
      const value = grouped.get(id) ?? empty();
      add(value, r);
      grouped.set(id, value);
    }
    return [...grouped]
      .map(([id, value]) => {
        const record =
          group() === "conversation"
            ? p.w.chats().find((c) => c.id === id)
            : group() === "provider"
              ? p.w.providers().find((r) => r.id === id)
              : p.w.agents().find((a) => a.id === id);
        const title = record
          ? "title" in record
            ? p.w.chatTitle(record)
            : record.name
          : (id ?? t("未记录运行时", "Runtime not recorded"));
        const href =
          record && id
            ? path(group() === "conversation" ? "chat" : group() === "agent" ? "agents" : "providers", id)
            : undefined;
        const owner = group() === "agent" ? id : group() === "conversation" && record && "agentId" in record ? record.agentId : null;
        return { id, title, value, href, agent: p.w.agents().find((agent) => agent.id === owner) };
      })
      .sort((a, b) => total(b.value) - total(a.value) || a.title.localeCompare(b.title));
  });
  return (
    <>
      <div class="usage-totals">
        <For each={usageColumns}>{(column) => (
          <div>
            <span>{column.summary?.() ?? column.label()}</span>
            <strong class={column.className}>{column.format(totals())}</strong>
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
            <For each={["agent", "conversation", "provider"] as const}>
              {(v) => (
                <button aria-pressed={v === group()} onClick={() => setGroup(v)}>
                  {
                    {
                      conversation: t("按助手会话", "By chat"),
                      agent: t("按助手", "By agent"),
                      provider: t("按运行时", "By runtime"),
                    }[v]
                  }
                </button>
              )}
            </For>
          </div>
        </div>
        <div class="usage-table-wrap">
          <table class="usage-table">
            <thead>
              <tr>
                <th>
                  {
                    {
                      conversation: t("对话", "Conversation"),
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
                      <Show when={r().href} fallback={<span class="usage-row-title" title={r().title}>{r().title}</span>}>
                        {(url) => (
                          <a href={url()} title={r().title}>
                            <Show when={r().agent}>{(agent) => <Avatar agent={agent()} size="tiny" />}</Show>
                            <span class="usage-row-title">{r().title}</span>
                            <ChevronRight size={13} />
                          </a>
                        )}
                      </Show>
                    </th>
                    <For each={usageColumns}>{(column) => (
                      <td class={column.className} data-label={column.label()}>{column.format(r().value)}</td>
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
  const hostName = () => p.w.hostFor("")?.name;
  return (
    <>
      <PageHeading title={t("用量", "Usage")}>
        <IconButton icon={RefreshCw} label={t("刷新用量", "Refresh usage")} onClick={() => quota() ? refreshQuota((n) => n + 1) : p.w.changed()} />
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
        <p class="usage-scope">{t("统计范围 · 当前主机", "Usage scope · Connected host")}
          <Show when={hostName()}>{(name) => <> · {name()}</>}</Show>
        </p>
        <Read retainOnError source={p.w.revision} load={loadReport}>
          {(report) => (
            <UsageReport w={p.w} report={report()} days={days()} />
          )}
        </Read>
      </Show>
    </>
  );
}
