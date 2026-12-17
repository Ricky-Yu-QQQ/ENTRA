import { For, Show, createResource, createSignal } from "solid-js";
import type { TaskRun, TraceMetrics, TraceStep } from "@entra/contracts";
import { cacheHitLabel } from "./cache-hit";
import { api } from "./api";
import { Check, ChevronRight, Circle, CircleAlert, LoaderCircle } from "./icons";
import { t } from "./preferences";
import { Modal } from "./ui";

export function elapsedBetween(start?: string | null, end?: string | null): number | undefined {
  if (!start || !end) return;
  const ms = Date.parse(end) - Date.parse(start);
  if (Number.isFinite(ms)) return Math.max(0, ms);
}

export function elapsedLabel(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}${t(" 秒", " s")}`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return t(`${minutes} 分 ${rest} 秒`, `${minutes}m ${rest}s`);
}

function StepStatus(p: { status: TraceStep["status"] }) {
  const style = { size: 15, "aria-hidden": true as const };
  if (p.status === "completed") return <Check {...style} />;
  if (p.status === "failed") return <CircleAlert {...style} />;
  if (p.status === "running") return <LoaderCircle {...style} />;
  return <Circle {...style} />;
}

function statusLabel(status: TraceStep["status"]) {
  switch (status) {
    case "completed": return t("已完成", "Completed");
    case "failed": return t("失败", "Failed");
    case "running": return t("运行中", "Running");
    case "waiting": return t("等待中", "Waiting");
  }
}

function TraceSteps(p: { steps: TraceStep[] }) {
  // Hidden <details> still allocates the entire text and accessibility tree in WebKit.
  const pageSize = 50;
  const [requested, setRequested] = createSignal(0);
  const last = () => Math.max(0, Math.ceil(p.steps.length / pageSize) - 1);
  const page = () => Math.min(requested(), last());
  let list!: HTMLOListElement;
  function go(index: number) {
    setRequested(index);
    list.scrollTop = 0;
  }
  return <>
    <Show when={last() > 0}>
      <nav class="trace-pages" aria-label={t("轨迹分页", "Trace pages")}>
        <button type="button" disabled={!page()} onClick={() => go(0)}>{t("首页", "First")}</button>
        <button type="button" disabled={!page()} onClick={() => go(page() - 1)}>{t("上一页", "Previous")}</button>
        <span>{page() + 1} / {last() + 1}</span>
        <button type="button" disabled={page() === last()} onClick={() => go(page() + 1)}>{t("下一页", "Next")}</button>
        <button type="button" disabled={page() === last()} onClick={() => go(last())}>{t("最后一页", "Last")}</button>
      </nav>
    </Show>
    <ol ref={list} class="trace-timeline" start={page() * pageSize + 1}>
      <For each={p.steps.slice(page() * pageSize, (page() + 1) * pageSize)}>{(step) => {
        const [expanded, setExpanded] = createSignal(false);
        const line = () => <>
          <span class="trace-step-state" title={statusLabel(step.status)}><StepStatus status={step.status} /></span>
          <span class="trace-step-label">{step.kind === "commentary" ? t("过程说明","Commentary") : step.label}</span>
          <span class="trace-step-time">{step.status === "running" || step.status === "waiting"
            ? statusLabel(step.status) : elapsedLabel(step.durationMs)}</span>
        </>;
        return (
          <li data-status={step.status}>
            <Show when={step.detail} fallback={<div class="trace-step">{line()}</div>}>
              {(detail) => <details class="trace-step-detail" onToggle={event => setExpanded(event.currentTarget.open)}>
                <summary class="trace-step">{line()}<ChevronRight class="trace-chevron" size={14} aria-hidden={true} /></summary>
                <Show when={expanded()}><pre>{detail()}</pre></Show>
              </details>}
            </Show>
          </li>
        );
      }}</For>
    </ol>
  </>;
}

function TraceMetricsList(p: { metrics: TraceMetrics }) {
  return <dl class="trace-metrics">
    <div><dt>{t("首字延迟", "First token")}</dt><dd>{elapsedLabel(p.metrics.ttftMs)}</dd></div>
    <div><dt>{t("输出速度", "Output rate")}</dt><dd>{p.metrics.outputTokensPerSec.toFixed(1)} tok/s</dd></div>
    <div><dt>{t("缓存命中", "Cache hit")}</dt><dd>{cacheHitLabel(p.metrics)}</dd></div>
  </dl>;
}

export function TraceElapsed(p: { ms: number; detailed?: boolean }) {
  return <Show when={p.detailed || p.ms >= 1000}>
    <span class="run-elapsed" aria-label={t(`耗时 ${elapsedLabel(p.ms)}`, `Elapsed ${elapsedLabel(p.ms)}`)}>{elapsedLabel(p.ms)}</span>
  </Show>;
}

export function runningStepLabel(steps: TraceStep[]) {
  return steps.findLast(({ status }) => status === "running")?.label.trim();
}

export type ReplyTrace = { resource?: string; steps: TraceStep[]; durationMs?: number; metrics?: TraceMetrics | null };

export function TraceDialog(p: { runId: string; reply?: ReplyTrace; close(): void; revision?: number }) {
  const [trace, { refetch }] = createResource(
    () => p.reply ? p.reply.resource :
      { resource: `runs/${encodeURIComponent(p.runId)}/trace`, revision: p.revision },
    async source => {
      const resource = typeof source === "string" ? source : source.resource;
      try {
        if (typeof source === "string") return { data: await api<{ traceSteps: TraceStep[]; run?: never; traceMetrics?: never }>(resource) };
        return { data: await api<{ run: TaskRun; traceSteps: TraceStep[]; traceMetrics: TraceMetrics | null }>(
          resource,
        ) };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );
  const inline = () => p.reply && !p.reply.resource;
  const steps = () => inline() ? p.reply!.steps : trace()?.data?.traceSteps ?? [];
  const elapsed = () => {
    if (p.reply) return p.reply.durationMs;
    const data = trace()?.data;
    return elapsedBetween(data?.run?.startedAt, data?.run?.finishedAt) ?? data?.traceMetrics?.durationMs;
  };
  return (
    <Modal class="trace-dialog" title={t("运行轨迹", "Run trace")} close={p.close}>
      <Show when={inline() || trace()} fallback={<p class="muted" role="status">{t("正在加载轨迹…", "Loading trace…")}</p>}>
        <Show when={inline() || trace()?.data} fallback={
          <div class="trace-error"><p class="error" role="alert">{trace()?.error}</p>
            <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button></div>
        }>
          <div class="trace-dialog-meta">
            <span class="run-step-count">{t(`共 ${steps().length} 步`, `${steps().length} ${steps().length === 1 ? "step" : "steps"} total`)}</span>
            <Show when={!p.reply}><code title={p.runId}>{p.runId}</code></Show>
            <Show when={elapsed() !== undefined}><TraceElapsed ms={elapsed()!} detailed /></Show>
          </div>
          <Show when={steps().length > 0} fallback={<p class="muted">
            {p.reply ? t("本条回复没有记录步骤。", "No steps were recorded for this reply.") : t("此运行没有记录步骤。", "No steps were recorded for this run.")}
          </p>}>
            <TraceSteps steps={steps()} />
          </Show>
          <Show when={p.reply ? p.reply.metrics : trace()?.data?.traceMetrics}>{(metrics) => <TraceMetricsList metrics={metrics()} />}</Show>
        </Show>
      </Show>
    </Modal>
  );
}
