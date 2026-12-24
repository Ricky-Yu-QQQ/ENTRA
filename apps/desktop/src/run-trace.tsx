import { Index, Show, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import type { TraceMetrics, TraceStep } from "@entra/contracts";
import { cacheHitLabel } from "./cache-hit";
import { api } from "./api";
import { Dynamic } from "solid-js/web";
import {
  Activity, BookOpen, Blocks, ChevronRight, CircleAlert, Clock3, Cpu, Database, FoldVertical,
  GitBranch, Image, ListChecks, LoaderCircle, Mail, Monitor, Network, Pencil, RefreshCw,
  Search, ShieldCheck, Terminal, Waypoints, Wrench,
} from "./icons";
import { t } from "./preferences";
import { Markdown } from "./markdown";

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

const operationIcons = {
  compact: FoldVertical, image: Image, read: BookOpen, command: Terminal, edit: Pencil,
  search: Search, git: GitBranch, test: ListChecks, build: Blocks, network: Network,
  approval: ShieldCheck, memory: Database, mail: Mail, browser: Monitor, retry: RefreshCw,
  thinking: Cpu, tool: Wrench, parallel: Waypoints, inspect: Activity,
};

function operation(step: TraceStep): keyof typeof operationIcons {
  const name = (step.actions?.[0]?.kind ?? step.label).toLowerCase().replace(/[_ .-]/gu, "");
  if (/contextcompaction|compactcontext|contextcompact|^compact$|上下文压缩|压缩上下文/u.test(name)) return "compact";
  if (/imageview|viewimage|imagegeneration|openimage|查看图片|图片查看|查看图像/u.test(name)) return "image";
  if (step.kind === "approval") return "approval";
  if (step.kind === "memory") return "memory";
  if (step.kind === "thinking") return "thinking";
  if (/^git|github|gitlab|inspectgit/iu.test(name)) return "git";
  if (/gmail|邮件/u.test(name)) return "mail";
  if (/retry|重试|重新拉取/u.test(name)) return "retry";
  if (/search|grep|搜索|查找/u.test(name)) return "search";
  if (/^read|^listfiles|读取|阅读/u.test(name)) return "read";
  if (/filechange|applypatch|writefile|editfile|修改文件/u.test(name)) return "edit";
  if (/browser|浏览器|桌面端/u.test(name)) return "browser";
  if (/build|构建/u.test(name)) return "build";
  if (/runtests|测试/u.test(name)) return "test";
  if (/fetch|拉取|服务端/u.test(name)) return "network";
  if (/核对|对比|检查/u.test(name)) return "inspect";
  if (step.kind === "command" || /command|shell|^bash$|^exec$|执行|运行/u.test(name)) return "command";
  return "tool";
}

function OperationIcon(p: { step: Step; parallel?: boolean }) {
  const kind = createMemo(() => p.parallel ? "parallel" : operation(p.step));
  return <span class="process-icon" data-operation={kind()} aria-hidden="true">
    <Dynamic component={operationIcons[kind()]} size={15} />
  </span>;
}

function statusLabel(status: TraceStep["status"]) {
  switch (status) {
    case "completed": return t("已完成", "Completed");
    case "failed": return t("失败", "Failed");
    case "running": return t("运行中", "Running");
    case "waiting": return t("等待中", "Waiting");
  }
}

function TraceMetricsList(p: { metrics: TraceMetrics }) {
  return <dl class="trace-metrics">
    <div><dt>{t("首字延迟", "First token")}</dt><dd>{elapsedLabel(p.metrics.ttftMs)}</dd></div>
    <div><dt>{t("输出速度", "Output rate")}</dt><dd>{p.metrics.outputTokensPerSec.toFixed(1)} tok/s</dd></div>
    <div><dt>{t("缓存命中", "Cache hit")}</dt><dd>{cacheHitLabel(p.metrics)}</dd></div>
  </dl>;
}

type Step = TraceStep & { hasDetail?: boolean; revision?: number };
export type ReplyTrace = {
  resource?: string; start?: number; steps: Step[]; count?: number; durationMs?: number; metrics?: TraceMetrics | null;
};
type Page = { steps: Step[]; total: number };
// Owned by a single chat and run. Only explicit reading choices survive handoff.
export class TraceReading {
  constructor(readonly runId: string) {}
  key(step: Step) { return JSON.stringify([this.runId, step.id]); }
  steps: Step[] = [];
  groups = new Set<string>();
  outputs = new Map<string, string>();
  setGroup(items: Step[], open: boolean) {
    for (const item of items) {
      if (open) this.groups.add(item.id);
      else {
        this.groups.delete(item.id);
        this.outputs.delete(item.id);
      }
    }
  }
}
type Chunk = { detail: string; next: number | null };


function toolLabel(step: Step) {
  if (!step.actions?.length) return actionLabel(step.label, step.kind);
  const labels = step.actions.map(({ kind, target }) =>
    actionLabel(kind, step.kind) + (target ? " " + target : ""));
  return [...new Set(labels)].join(t("、", ", "));
}

function actionLabel(label: string, kind: Step["kind"]) {
  switch (label) {
    case "listFiles": return t("列出目录", "List directory");
    case "githubIssues": case "github_read_issues": return t("查询 GitHub Issue", "Look up GitHub issues");
    case "githubPullRequests": case "github_read_pull_requests": return t("查询 GitHub PR", "Look up GitHub pull requests");
    case "gmailSearch": case "gmail_search": return t("搜索 Gmail 邮件", "Search Gmail");
    case "gmailRead": case "gmail_read": return t("读取 Gmail 邮件", "Read Gmail");
    case "gmailSend": case "gmail_send": return t("发送 Gmail 邮件", "Send Gmail message");
    case "commandExecution": case "exec_command": case "shell": return t("运行命令", "Run command");
    case "contextCompaction": case "compact_context": case "context_compaction": return t("压缩上下文", "Compact context");
    case "imageView": case "view_image": case "viewImage": return t("查看图片", "View image");
    case "imageGeneration": return t("生成图片", "Generate image");
    case "fileChange": case "apply_patch": return t("修改文件", "Edit files");
    case "runTests": return t("运行测试", "Run tests");
    case "checkBuild": return t("检查构建", "Check build");
    case "inspectGit": return t("检查 Git 记录和改动", "Inspect Git changes");
    case "searchFiles": return t("搜索文件", "Search files");
    case "readFiles": case "read_file": case "readFile": return t("读取文件", "Read files");
    case "webSearch": return t("搜索网页", "Search the web");
    default: return kind === "command" || /[\n;|]|^\$ /u.test(label)
      ? t("运行命令", "Run command") : label;
  }
}

// Unmounting a disclosure cancels browser reads and invalidates late native responses.
function lazyRead<T>(source: () => string | undefined, load: (url: string, signal: AbortSignal) => Promise<T>) {
  let controller: AbortController | undefined;
  onCleanup(() => controller?.abort());
  return createResource(source, async url => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    try {
      return { data: await load(url, request.signal) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
}

function Retry(p: { error: string; retry(): void }) {
  return <div class="trace-error"><span role="alert">{p.error}</span>
    <button type="button" onClick={() => p.retry()}>{t("重试", "Retry")}</button></div>;
}

function Output(p: { reading?: TraceReading; step: Step; url?: string }) {
  const [offsets, setOffsets] = createSignal([0]);
  const offset = () => offsets().at(-1)!;
  const [revision, refresh] = createSignal(p.step.revision);
  // Coalesce bursts while an output is open. A closed row has no timer or subscription.
  let timer: number | undefined;
  createEffect(() => {
    const next = p.step.revision;
    if (next === revision() || timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      refresh(p.step.revision);
    }, 250);
  });
  onCleanup(() => clearTimeout(timer));
  const [chunk, { refetch }] = lazyRead(
    () => p.url && p.url + "&offset=" + offset() + (revision() === undefined ? "" : "&revision=" + revision()),
    async (url, signal) => {
      const result = await api<Chunk & { traceSteps?: Step[] }>(url, "GET", undefined, false, signal);
      if (result.traceSteps) {
        const detail = result.traceSteps.find(step => step.id === p.step.id)?.detail ?? "";
        return { detail, next: null };
      }
      return result;
    },
  );
  const previous = p.reading?.outputs.get(p.step.id);
  const data = () => p.url ? chunk()?.data ?? (chunk.loading && previous !== undefined && !offset()
    ? { detail: previous, next: null } : undefined) : { detail: p.step.detail, next: null };
  createEffect(() => {
    const detail = data()?.detail;
    if (detail != null && !offset()) p.reading?.outputs.set(p.step.id, detail);
  });
  return <div class="trace-step-detail">
    <Show when={chunk()?.error}>{error => <Retry error={error()} retry={() => void refetch()} />}</Show>
    <Show when={data()} fallback={<Show when={chunk.loading}>{t("正在加载…", "Loading…")}</Show>}>{value => <>
      <pre>{value().detail}</pre>
      <Show when={offset() || value().next}>
        <div class="trace-pages">
          <button type="button" disabled={!offset() || chunk.loading} onClick={() => setOffsets(a => a.slice(0,-1))}>{t("上一段", "Previous")}</button>
          <span>{offsets().length}</span>
          <button type="button" disabled={!value().next || chunk.loading} onClick={() => setOffsets(a => [...a, value().next!])}>{t("下一段", "Next")}</button>
        </div>
      </Show>
    </>}</Show>
  </div>;
}

type Group = { start: number; items: Step[] };
function groups(steps: Step[]) {
  const result: Group[] = [];
  const standalone = (step: Step) => step.kind === "commentary" || operation(step) === "compact";
  steps.forEach((step, start) => {
    const last = result.at(-1);
    if (last && !standalone(step) && !standalone(last.items[0])) last.items.push(step);
    else result.push({ start, items: [step] });
  });
  return result;
}

function groupOverview(items: Step[], action: string) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = toolLabel(item);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = [...counts].map(([name, n]) => n > 1 ? name + " × " + n : name);
  return names.length > 4 ? names[0] + " … " + action : names.join(t("、", ", "));
}

function groupLabel(items: Step[], rolling: boolean) {
  const running = items.filter(step => step.status === "running");
  const failed = items.filter(step => step.status === "failed").length;
  const waiting = items.filter(step => step.status === "waiting").length;
  const last = running.at(-1) ?? items.at(-1)!;
  const action = toolLabel(last);
  const label = running.length > 1 ? t(`并行执行 ${running.length} 项 · ${action}`, `${running.length} in parallel · ${action}`)
    : running.length ? t(`执行中 · ${action}`, `Running · ${action}`)
    : rolling ? action : groupOverview(items, action);
  return label + (failed ? t(` · ${failed} 项失败`, ` · ${failed} failed`) : "") +
    (waiting ? t(` · ${waiting} 项等待中`, ` · ${waiting} waiting`) : "");
}

// A wrapped live label may grow, but should not pull the transcript back down
// when the next tool has a shorter name. Release the space at the next stage.
function keepLiveHeight(button: HTMLButtonElement, rolling: () => boolean) {
  const active = createMemo(rolling);
  createEffect(() => {
    if (!active()) return;
    const parent = button.parentElement!;
    let width = 0;
    let height = 0;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === parent) {
          if (width && width !== entry.contentRect.width) {
            height = 0;
            button.style.minHeight = "";
          }
          width = entry.contentRect.width;
        } else {
          const size = entry.borderBoxSize[0]?.blockSize;
          if (size > height) {
            height = size;
            button.style.minHeight = size + "px";
          }
        }
      }
    });
    observer.observe(parent);
    observer.observe(button, {box:"border-box"});
    onCleanup(() => {
      observer.disconnect();
      button.style.minHeight = "";
    });
  });
}

function Stage(p: { reading?: TraceReading; group: Group; start?: number; rolling: boolean; resource?: string; report(error: unknown): void }) {
  const [open, setOpen] = createSignal(p.group.items.some(s => p.reading?.groups.has(s.id)));
  createEffect(() => {
    if (open() && p.rolling) p.reading?.setGroup(p.group.items, true);
  });
  const items = () => p.group.items;
  const first = () => items()[0];
  const compact = () => operation(first()) === "compact";
  const available = () => !compact() || !!first().detail || !!first().hasDetail;
  const detailUrl = (step: Step, i: number) => p.resource && !step.detail
    ? p.resource + "&step=" + ((p.start ?? 0) + p.group.start + i) : undefined;
  const status = () => items().find(s => s.status === "failed")?.status ??
    items().find(s => s.status !== "completed")?.status ?? "completed";
  return <Show when={items()[0].kind !== "commentary"} fallback={
    <div class="process-comment"><Markdown text={items()[0].detail ?? ""} report={p.report} /></div>
  }>
    <button ref={button => keepLiveHeight(button, () => p.rolling)} type="button" class="process-toggle" classList={{ "process-compact": compact(), "process-group": !compact() }}
      disabled={!available()} aria-expanded={available() ? open() : undefined} data-status={status()} onClick={() => { p.reading?.setGroup(items(), !open()); setOpen(!open()); }}>
      <OperationIcon step={items().find(step => step.status === "running") ?? (p.rolling ? items().at(-1)! : first())}
        parallel={items().filter(step => step.status === "running").length > 1} />
      <span>{groupLabel(items(), p.rolling)}</span>
      <Show when={status() === "running"}><LoaderCircle class="run-spinner" size={13} aria-hidden="true" /></Show>
      <Show when={status() === "failed"}><CircleAlert size={13} aria-hidden="true" /></Show>
      <Show when={available()}><ChevronRight class="trace-chevron" size={14} /></Show>
    </button>
    <Show when={open() && available() && compact()}>
      <Output reading={p.reading} step={first()} url={detailUrl(first(), 0)} />
    </Show>
    <Show when={open() && !compact()}>
      <ol class="trace-timeline">
        <Index each={items()}>{(step, i) => {
          const [expanded, setExpanded] = createSignal(!!p.reading?.outputs.has(step().id));
          const available = () => !!step().detail || !!step().hasDetail;
          return <li data-status={step().status}>
            <button type="button" class="trace-step" data-reading-step={p.reading?.key(step())} disabled={!available()} aria-expanded={expanded()} onClick={() => {
              if (expanded()) p.reading?.outputs.delete(step().id);
              else p.reading?.outputs.set(step().id, "");
              setExpanded(!expanded());
            }}>
              <OperationIcon step={step()} />
              <span class="trace-step-label">{toolLabel(step())}</span>
              <span class="trace-step-time" title={statusLabel(step().status)}>{step().status === "completed" ? elapsedLabel(step().durationMs) : statusLabel(step().status)}</span>
              <Show when={available()}><ChevronRight class="trace-chevron" size={14} /></Show>
            </button>
            <Show when={expanded() && available()}>
              <Output reading={p.reading} step={step()} url={detailUrl(step(), i)} />
            </Show>
          </li>;
        }}</Index>
      </ol>
    </Show>
  </Show>;
}

function ProcessBody(p: { reading?: TraceReading; reply: ReplyTrace; live?: boolean; closed?: boolean; report(error: unknown): void }) {
  const [result, { refetch }] = lazyRead(
    () => !p.live ? p.reply.resource : undefined,
    async (url, signal) => {
      const rows: Step[] = [];
      for (let page = 0; ; page++) {
        const data = await api<Page & { traceSteps?: Step[] }>(url + "&page=" + page, "GET", undefined, false, signal);
        if (data.traceSteps) return data.traceSteps;
        rows.push(...data.steps);
        if (rows.length >= data.total) return rows;
        if (!data.steps.length) throw new Error(t("执行过程不完整", "Incomplete process history"));
      }
    },
  );
  const stages = createMemo(() => groups(p.live || !p.reply.resource ? p.reply.steps : result()?.data ?? p.reply.steps));
  return <>
    <Show when={result.loading && !stages().length}>{t("正在加载…", "Loading…")}</Show>
    <Show when={!result.loading || stages().length}>
      <Index each={stages()}>{(group, i) => <Stage reading={p.reading} start={p.reply.start} group={group()}
        rolling={!!p.live && !p.closed && i === stages().length - 1}
        resource={p.reply.resource} report={p.report} />}</Index>
    </Show>
    <Show when={result()?.error}>{error => <Retry error={error()} retry={() => void refetch()} />}</Show>
  </>;
}

export function RunProcess(p: { reading?: TraceReading; reply: ReplyTrace; live?: boolean; closed?: boolean; report(error: unknown): void }) {
  // A transferred open group keeps its live layout. Only a deliberate
  // expansion of the saved process reveals the newly available metrics.
  const [expanded, setExpanded] = createSignal(!!p.live || p.reply.steps.some(s => p.reading?.groups.has(s.id)));
  const [openedHistory, setOpenedHistory] = createSignal(false);
  return <section class="run-process" aria-label={t("执行过程", "Execution process")}>
      <button type="button" class="process-toggle" aria-expanded={expanded()} onClick={() => {
        if (expanded()) p.reading?.setGroup(p.reply.steps, false);
        else if (!p.live) setOpenedHistory(true);
        setExpanded(!expanded());
      }}>
        <Clock3 size={14} aria-hidden="true" />
        <span>{p.reply.durationMs !== undefined ? t("用时 ", "Took ") + elapsedLabel(p.reply.durationMs) : t("执行过程", "Execution process")}</span>
        <ChevronRight class="trace-chevron" size={14} />
      </button>
    <Show when={expanded()}>
      <ProcessBody {...p} />
      <Show when={openedHistory() && p.reply.metrics}>{m => <TraceMetricsList metrics={m()} />}</Show>
    </Show>
  </section>;
}
