import { For, Show, createEffect, createResource, createSignal, onCleanup } from "solid-js";
import type { TaskRun, TraceMetrics, TraceStep } from "@entra/contracts";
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
  return (
    <ol class="trace-timeline">
      <For each={p.steps}>{(step) => {
        const line = () => <>
          <span class="trace-step-state" title={statusLabel(step.status)}><StepStatus status={step.status} /></span>
          <span class="trace-step-label">{step.label}</span>
          <span class="trace-step-time">{step.status === "running" || step.status === "waiting"
            ? statusLabel(step.status) : elapsedLabel(step.durationMs)}</span>
        </>;
        return (
          <li data-status={step.status}>
            <Show when={step.detail} fallback={<div class="trace-step">{line()}</div>}>
              {(detail) => <details class="trace-step-detail">
                <summary class="trace-step">{line()}<ChevronRight class="trace-chevron" size={14} aria-hidden={true} /></summary>
                <pre>{detail()}</pre>
              </details>}
            </Show>
          </li>
        );
      }}</For>
    </ol>
  );
}

function TraceMetricsList(p: { metrics: TraceMetrics }) {
  return <dl class="trace-metrics">
    <div><dt>{t("首字延迟", "First token")}</dt><dd>{elapsedLabel(p.metrics.ttftMs)}</dd></div>
    <div><dt>{t("输出速度", "Output rate")}</dt><dd>{p.metrics.outputTokensPerSec.toFixed(1)} tok/s</dd></div>
    <div><dt>{t("缓存命中", "Cache hit")}</dt><dd>{Math.round(p.metrics.cacheHitRate * 100)}%</dd></div>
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

export function RunProcess(p: {
  steps: TraceStep[];
  metrics?: TraceMetrics | null;
  durationMs?: number;
  startedAt?: string;
  active?: boolean;
  waitingApproval?: boolean;
}) {
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    if (!p.active || !p.startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });
  const duration = () => p.active && p.startedAt
    ? elapsedBetween(p.startedAt, new Date(now()).toISOString()) : p.durationMs ?? p.metrics?.durationMs;
  const title = () => p.waitingApproval ? t("等待批准", "Awaiting approval")
    : p.active ? runningStepLabel(p.steps) || t("正在运行", "Running") : t("运行过程", "Run activity");
  return (
    <Show when={p.steps.length > 0 || p.metrics || p.active}>
      <details class="run-process">
        <summary class="run-process-summary">
          <Show when={p.active}>
            <LoaderCircle size={14} aria-hidden={true} class="run-spinner" />
          </Show>
          <span class="run-process-label">{title()}</span>
          <Show when={p.steps.length > 0}><span class="run-step-count">
            {t(`${p.steps.length} 步`, `${p.steps.length} ${p.steps.length === 1 ? "step" : "steps"}`)}
          </span></Show>
          <Show when={duration() !== undefined}><TraceElapsed ms={duration()!} /></Show>
          <ChevronRight size={14} class="trace-chevron" aria-hidden={true} />
        </summary>
        <TraceSteps steps={p.steps} />
        <Show when={p.metrics}>{(metrics) => <TraceMetricsList metrics={metrics()} />}</Show>
      </details>
    </Show>
  );
}

export type ReplyTrace = { steps: TraceStep[]; durationMs?: number; metrics?: TraceMetrics | null };

export function TraceDialog(p: { runId: string; reply?: ReplyTrace; close(): void; revision?: number }) {
  const [trace, { refetch }] = createResource(
    () => !p.reply && ([p.runId, p.revision] as const),
    async ([runId]) => {
      try {
        return { data: await api<{ run: TaskRun; traceSteps: TraceStep[]; traceMetrics: TraceMetrics | null }>(
          `runs/${encodeURIComponent(runId)}/trace`,
        ) };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );
  const steps = () => p.reply?.steps ?? trace()?.data?.traceSteps ?? [];
  const elapsed = () => {
    if (p.reply) return p.reply.durationMs;
    const data = trace()?.data;
    return elapsedBetween(data?.run.startedAt, data?.run.finishedAt) ?? data?.traceMetrics?.durationMs;
  };
  return (
    <Modal class="trace-dialog" title={t("运行轨迹", "Run trace")} close={p.close}>
      <Show when={p.reply || trace()} fallback={<p class="muted" role="status">{t("正在加载轨迹…", "Loading trace…")}</p>}>
        <Show when={p.reply || trace()?.data} fallback={
          <div class="trace-error"><p class="error" role="alert">{trace()?.error}</p>
            <button type="button" onClick={() => void refetch()}>{t("重试", "Retry")}</button></div>
        }>
          <div class="trace-dialog-meta">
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
