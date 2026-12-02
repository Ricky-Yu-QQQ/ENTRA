import { For, Show, createMemo, createSignal } from "solid-js";
import { Select } from "./select";
import { Activity, ChevronRight, RefreshCw } from "./icons";
import type { Conversation, DailyTokenUsage, Message } from "@entra/contracts";
import { api, ApiError } from "./api";
import { language, t } from "./preferences";
import { IconButton } from "./ui";
import { Empty, PageHeading, Read, path, type WorkbenchProps } from "./workbench";
import type { Workspace } from "./workspace";

type Period = 7 | 30 | 90;
type Group = "conversation" | "agent" | "provider";
type Totals = Pick<DailyTokenUsage, "inputTokens" | "cachedInputTokens" | "outputTokens" | "replies">;
type Report = { from: string; until: string; usage: DailyTokenUsage[] };
const dayMs = 86400000;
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

async function loadReport(days: Period): Promise<Report> {
  try {
    return await api<Report>("usage?days=" + days);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
  }
  // Earlier daemons expose metrics on messages and do not identify the historical runner there.
  const end = new Date();
  end.setUTCHours(24, 0, 0, 0);
  const from = ymd(end.valueOf() - days * dayMs),
    until = ymd(end.valueOf());
  const usage: DailyTokenUsage[] = [];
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
          if (day < from || day >= until) continue;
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
  const totals = createMemo(() => {
    const value = empty();
    for (const row of p.report.usage) add(value, row);
    return value;
  });
  const buckets = createMemo(() => {
    const from = Date.parse(p.report.from + "T00:00:00Z"),
      end = Date.parse(p.report.until + "T00:00:00Z"),
      step = p.days === 90 ? 7 : 1;
    const points: { day: string; last: string; value: Totals }[] = [];
    for (let d = from; d < end; d += step * dayMs)
      points.push({ day: ymd(d), last: ymd(Math.min(d + (step - 1) * dayMs, end - dayMs)), value: empty() });
    for (const row of p.report.usage) {
      const i = Math.floor((Date.parse(row.day + "T00:00:00Z") - from) / (dayMs * step));
      if (points[i]) add(points[i].value, row);
    }
    return points;
  });
  const high = () => Math.max(1, ...buckets().map((b) => total(b.value)));
  const point = () => buckets().find((b) => b.day === selected()) ?? buckets().at(-1);
  const label = (day: string, last: string) => shortDate(day) + (last === day ? "" : " – " + shortDate(last));
  const breakdown = createMemo(() => {
    const grouped = new Map<string | null, Totals>();
    for (const r of p.report.usage) {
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
            ? record.title
            : record.name
          : (id ?? t("未记录运行时", "Runtime not recorded"));
        const href =
          record && id
            ? path(group() === "conversation" ? "chat" : group() === "agent" ? "agents" : "providers", id)
            : undefined;
        return { id, title, value, href };
      })
      .sort((a, b) => total(b.value) - total(a.value) || a.title.localeCompare(b.title));
  });
  return (
    <>
      <div class="usage-totals">
        <div>
          <span>{t("总 Token", "Total tokens")}</span>
          <strong>{count(total(totals()))}</strong>
          <small>
            {count(totals().replies)} {t("条计量回复", "metered replies")}
          </small>
        </div>
        <div>
          <span>{t("输入", "Input")}</span>
          <strong>{count(totals().inputTokens)}</strong>
        </div>
        <div>
          <span>{t("输出", "Output")}</span>
          <strong>{count(totals().outputTokens)}</strong>
        </div>
        <div>
          <span>{t("缓存输入", "Cached input")}</span>
          <strong>{count(totals().cachedInputTokens)}</strong>
          <small>
            {t("占输入", "Share of input")}{" "}
            {totals().inputTokens
              ? Math.round((totals().cachedInputTokens * 100) / totals().inputTokens) + "%"
              : "—"}
          </small>
        </div>
      </div>
      <Show
        when={p.report.usage.length}
        fallback={
          <Empty
            icon={Activity}
            label={t("这段时间还没有计量记录", "No metered replies in this period")}
            filtered={false}
            reset={() => {}}
          />
        }
      >
        <section class="usage-chart">
          <div class="subhead">
            <h2>{t("Token 趋势", "Token trend")}</h2>
            <span class="legend">
              <i />
              {t("输入", "Input")}
              <i />
              {t("输出", "Output")}
            </span>
          </div>
          <div class="chart-columns" role="group" aria-label={t("按 UTC 日期查看用量", "Usage by UTC date")}>
            <For each={buckets()}>
              {(b) => (
                <button
                  class="chart-column"
                  aria-pressed={point()?.day === b.day}
                  aria-label={
                    label(b.day, b.last) +
                    " · " +
                    t("输入", "Input") +
                    " " +
                    count(b.value.inputTokens) +
                    " · " +
                    t("输出", "Output") +
                    " " +
                    count(b.value.outputTokens)
                  }
                  onClick={() => setSelected(b.day)}
                  onFocus={() => setSelected(b.day)}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") setSelected(b.day);
                  }}
                >
                  <span style={{ height: (b.value.outputTokens / high()) * 100 + "%" }} />
                  <span style={{ height: (b.value.inputTokens / high()) * 100 + "%" }} />
                </button>
              )}
            </For>
          </div>
          <div class="chart-axis">
            <span>{shortDate(p.report.from)}</span>
            <span>UTC</span>
            <span>{buckets().length && shortDate(buckets().at(-1)!.last)}</span>
          </div>
          <Show when={point()}>
            {(b) => (
              <p class="chart-readout">
                {label(b().day, b().last)} · {t("输入", "Input")} {count(b().value.inputTokens)} ·{" "}
                {t("输出", "Output")} {count(b().value.outputTokens)}
              </p>
            )}
          </Show>
        </section>
        <div class="subhead usage-breakdown">
          <h2>{t("用量明细", "Breakdown")}</h2>
          <div class="view-tabs" role="group" aria-label={t("用量分组", "Group usage")}>
            <For each={["conversation", "agent", "provider"] as const}>
              {(v) => (
                <button aria-pressed={v === group()} onClick={() => setGroup(v)}>
                  {
                    {
                      conversation: t("按对话", "By chat"),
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
                <th>{t("输入", "Input")}</th>
                <th>{t("输出", "Output")}</th>
                <th>{t("缓存输入", "Cached input")}</th>
                <th>{t("合计", "Total")}</th>
              </tr>
            </thead>
            <tbody>
              <For each={breakdown()}>
                {(r) => (
                  <tr>
                    <th scope="row">
                      <Show when={r.href} fallback={r.title}>
                        {(url) => (
                          <a href={url()}>
                            {r.title}
                            <ChevronRight size={13} />
                          </a>
                        )}
                      </Show>
                    </th>
                    <td>{count(r.value.inputTokens)}</td>
                    <td>{count(r.value.outputTokens)}</td>
                    <td>{count(r.value.cachedInputTokens)}</td>
                    <td>{count(total(r.value))}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
    </>
  );
}
export function UsagePage(p: WorkbenchProps) {
  const [days, setDays] = createSignal<Period>(30);
  return (
    <>
      <PageHeading title={t("用量", "Usage")}>
        <IconButton icon={RefreshCw} label={t("刷新用量", "Refresh usage")} onClick={p.w.changed} />
        <Select class="period-select" label={t("统计周期", "Reporting period")} value={String(days())}
          options={[7, 30, 90].map((n) => ({ value: String(n), label: t(`近 ${n} 天`, `Last ${n} days`) }))}
          change={(value) => setDays(Number(value) as Period)} />
      </PageHeading>
      <Read source={() => days() + "/" + p.w.revision()} load={() => loadReport(days())}>
        {(report) => (
          <UsageReport
            w={p.w}
            report={report()}
            days={Math.round((Date.parse(report().until) - Date.parse(report().from)) / dayMs) as Period}
          />
        )}
      </Read>
    </>
  );
}
