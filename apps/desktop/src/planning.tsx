import { Markdown } from "./markdown";
import { For, Index, Show, createMemo, createSignal } from "solid-js";
import { Dynamic } from "solid-js/web";
import {
  CalendarClock,
  Check,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CirclePlay,
  Clock3,
  Flag,
  ChevronDown,
  Pause,
  Pencil,
  Play,
  Repeat2,
} from "./icons";
import type { Outcome, Routine, RoutineRun, Task, TaskResult, TaskStatus } from "@entra/contracts";
import { parseWorkspaceItemId } from "@entra/contracts";
import { ApiError, api } from "./api";
import { language, t } from "./preferences";
import { Modal, options, textField, type Glyph } from "./ui";
import type { Workspace } from "./workspace";
import { Read, Empty, Filters, Missing, Collection, PageHeading, PanelRecord, RecordDetail, path, find, date, agentName, agentPath, type AgentSectionProps, type ManagementProps, type WorkbenchProps } from "./workbench";

const status = {
  CREATED: ["待开始", "Created", Circle, "pending"],
  QUEUED: ["排队中", "Queued", Clock3, "running"],
  RUNNING: ["运行中", "Running", CirclePlay, "running"],
  RETRYING: ["重试中", "Retrying", Repeat2, "running"],
  WAITING_USER: ["等待回复", "Waiting for input", CirclePause, "waiting"],
  WAITING_APPROVAL: ["等待审批", "Waiting for approval", CirclePause, "waiting"],
  WAITING_EXTERNAL: ["等待外部结果", "Waiting for result", Clock3, "waiting"],
  COMPLETED: ["已完成", "Completed", CircleCheck, "done"],
  FAILED: ["失败", "Failed", CircleAlert, "failed"],
  CANCELLED: ["已取消", "Cancelled", CirclePause, "pending"],
} as const satisfies Record<TaskStatus, readonly [string, string, Glyph, string]>;
export const stateText = (id: TaskStatus) => t(status[id][0], status[id][1]);
const taskGroup = (id: TaskStatus, reviewPending?: boolean) => reviewPending ? "todo" :
  ["COMPLETED", "FAILED", "CANCELLED"].includes(id)
    ? "closed"
    : ["RUNNING", "QUEUED", "RETRYING"].includes(id)
      ? "running"
      : "todo";
const planningRevision = (w: Workspace) =>
  `${w.revision()}/${w.directory()?.hosts.filter(({ online }) => online).map(({ id }) => id).join(",") ?? ""}`;

function workspaceRows(w: Workspace) {
  const directory = w.directory();
  return directory?.hosts.flatMap(({ id }) => w.remoteRecords.get(id) ?? []) ?? [];
}

function refreshPeers(w: Workspace, resources: ("tasks" | "routines" | "outcomes")[]) {
  const directory = w.directory();
  for (const { id, online } of directory?.hosts ?? []) {
    if (online && id !== directory?.hostId) for (const resource of resources) w.remoteRecords.warm(id, resource);
  }
}
export const outcomeText = (id: Outcome["status"]) =>
  ({
    active: t("进行中", "Active"),
    blocked: t("受阻", "Blocked"),
    paused: t("已暂停", "Paused"),
    completed: t("已完成", "Completed"),
  })[id];
function State(p: { id: TaskStatus; reviewPending?: boolean }) {
  return (
    <span class={"task-state " + (p.reviewPending ? "waiting" : status[p.id][3])}>
      <Dynamic component={p.reviewPending ? Clock3 : status[p.id][2]} size={15} />
      {p.reviewPending ? t("待验收","Awaiting review") : stateText(p.id)}
    </span>
  );
}

function PlanningList<T extends { id: string; title: string }>(p: {
  rows: T[];
  title: string;
  hint: string;
  selected?: string;
  restore?: { id: string; top: number; done?: boolean };
  label(row: T): string;
  detail?(row: T): string;
  preview?(row: T): string;
  tone(row: T): string;
  open(id: string, button: HTMLButtonElement): void;
}) {
  const summary = createMemo(() => {
    const counts = new Map<string, number>();
    for (const row of p.rows) {
      const label = p.label(row);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts, ([label, count]) => count + " " + label).join(" · ");
  });
  return <>
    <p class="muted">{p.hint}</p>
    <Show when={p.rows.length} fallback={<p class="muted">{t("还没有", "No ")}{p.title}</p>}>
      <p class="planning-summary">{p.title} ({p.rows.length}) · {summary()}</p>
      <section class="planning-list" aria-label={p.title}>
        <For each={p.rows}>{row =>
          <button aria-expanded={p.selected === row.id} aria-current={p.restore?.id === row.id ? "true" : undefined} ref={button => {
            const restore = p.restore;
            if (restore?.id === row.id && !restore.done) requestAnimationFrame(() => {
              const panel = button.closest(".context-scroll");
              if (!button.isConnected || !panel || restore.done) return;
              restore.done = true;
              panel.scrollTop = restore.top;
              button.focus({ preventScroll: true });
              button.scrollIntoView({ block: "nearest" });
            });
          }} onClick={e => p.open(row.id, e.currentTarget)}>
            <i class={"plan-dot " + p.tone(row)} />
            <strong>{row.title}<Show when={p.preview?.(row)}>{line =>
              <span class="task-preview">{line()}</span>}</Show></strong>
            <small>{p.detail?.(row) ?? p.label(row)}</small>
            <Dynamic component={p.selected === row.id ? ChevronDown : ChevronRight} size={15} />
          </button>}
        </For>
      </section>
    </Show>
    <Show when={p.selected}><small class="muted">{p.title}{t("详情", " details")}</small></Show>
  </>;
}

type TaskMessage = { conversationId?: string; messageId?: string };
type TaskUpdate = TaskMessage & {
  kind?: "supplement" | "change" | "progress"; description: string; status?: TaskStatus; createdAt: string;
};
type TaskDetails = {
  externalActions?: import("@entra/contracts").ExternalActionSummary[];
  peerUsage?: TaskDetails["usage"];
  usage?: { inputTokens: number; outputTokens: number; cacheRate: number | null; partial: boolean;
    coveredInput: number; reportedRuns?: number; coveredRuns?: number; uncachedInput?: number | null; runs: {id: string; startedAt: string; role: string; providerId: string; attempt: number;
      host?: string; agentId?: string; turnId?: string; status?:string;
      sources?: {taskId?:string;dispatchId?:string;causalChainId?:string;parentEventId?:string}[];
      catalogBytes?:number; wakeInputs?:number; waits?:{id:string;state:string}[]; preemption?:string; toolCalls?:number;
      input: number | null; output: number | null; cachedInput: number | null}[] };
  task: Task; input?: TaskMessage; dispatch?: TaskMessage; workspaceTitle?: string; waitingForWorkspaceInput?: boolean;
  progress?: string[]; reports?: TaskUpdate[]; updates: TaskUpdate[]; results: (TaskResult & { status?: TaskStatus })[];
};

// New briefs lead with a standalone sentence. Older records can be unstructured.
function taskSummary(value: string) {
  const text = value.trim().replace(/^#{1,6}\s+/u, "").replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replace(/[*`]+/gu, "");
  const first = text.split(/\n|(?<=[。！？])|(?<=[.!?])\s/u)[0].trim();
  const chars = Array.from(first || text);
  return chars.slice(0, 100).join("") + (chars.length > 100 ? "…" : "");
}

function TaskText(p: { text: string; report(error: unknown): void; linked?: boolean }) {
  const [expanded, setExpanded] = createSignal(false);
  const summary = () => taskSummary(p.text);
  return <>
    <Show when={p.linked || !expanded()} fallback={
      <Markdown text={p.text} report={p.report} />
    }>
      <p>{summary()}</p>
    </Show>
    <Show when={!p.linked && summary() !== p.text.trim()}>
      <button type="button" class="task-expand" aria-expanded={expanded()} onClick={() => setExpanded(v => !v)}>
        {expanded() ? t("收起详情", "Show less") : t("展开详情", "Show details")}
        <ChevronDown size={13} />
      </button>
    </Show>
  </>;
}

function TaskMessages(p: { report(error: unknown): void; task: Task; detail?: TaskDetails; open: AgentSectionProps["openChat"] }) {
  const activity = createMemo(() => {
    const updates = [...(p.detail?.updates ?? []), ...(p.detail?.reports ?? []).map(report =>
      ({ ...report, kind: "progress" as const }))];
    return [
      ...updates.map(update => ({
        target: update, at: update.createdAt, text: update.description, artifacts: [],
        title: t("任务更新", "Task updates"),
        label: (update.kind === "progress" ? t("Bot 进展", "Bot progress")
          : update.kind === "change" ? t("用户变更", "User change") : t("用户补充", "User addition"))
          + (update.status ? " · " + stateText(update.status) : ""),
      })),
      ...(p.detail?.results ?? []).filter(item => item.summary || item.artifacts.length || item.messageId)
        .map(result => ({
          target: result, at: result.finishedAt, text: result.summary, artifacts: result.artifacts,
          title: result.status === "FAILED" ? t("任务失败", "Task failed")
            : result.status === "CANCELLED" ? t("任务取消", "Task cancelled")
            : result.status === "COMPLETED" ? t("任务完成", "Task completed") : t("任务结果", "Task results"),
          label: p.task.title,
        })),
    ].sort((a, b) => a.at.localeCompare(b.at));
  });
  function heading(title: string, target?: TaskMessage, { timestamp, label, input }: {
    timestamp?: string; label?: string; input?: boolean;
  } = {}) {
    const hint = input ? t("在主聊天中查看消息", "Show message in main chat")
      : target?.messageId ? t("在工作台中查看消息", "Show message in workspace") : t("打开工作台", "Open workspace");
    return <div class="task-section-head">
      <Show when={title}><h4>{title}</h4></Show>
      <Show when={label}><span>{label}</span></Show>
      <Show when={timestamp}>{value => <time dateTime={value()}>{date(value())}</time>}</Show>
      <Show when={target?.conversationId}>{id =>
        <button type="button" class="task-jump" data-hint={hint} aria-label={hint} onClick={() => p.open(id(), target?.messageId)}>
          <ChevronRight size={15} aria-hidden="true" />
        </button>}
      </Show>
    </div>;
  }
  return <div class="task-messages">
    <section>
      {heading(t("任务创建", "Task created"), p.detail?.dispatch ?? p.detail?.input, { input: !p.detail?.dispatch, timestamp: p.task.createdAt, label: p.task.title })}
      <TaskText linked={!!(p.detail?.dispatch ?? p.detail?.input)?.messageId} text={p.task.description || p.task.title} report={p.report} />
    </section>
    <Index each={activity()}>{entry =>
      <section>
        <div class="task-entry">
          {heading(entry().title, entry().target, { timestamp: entry().at, label: entry().label })}
          <Show when={entry().text}><TaskText linked={!!entry().target.messageId} text={entry().text!} report={p.report} /></Show>
          <Show when={!entry().target.messageId}><For each={entry().artifacts}>{file => <small>{file.name}</small>}</For></Show>
        </div>
      </section>}
    </Index>
    <Show when={p.detail?.progress?.length}>
      <ul class="outcome-notes"><For each={p.detail?.progress}>{step => <li>{step}</li>}</For></ul>
    </Show>
    <Show when={p.detail && !p.detail.results.length}>
      <section>
        {heading(t("任务结果", "Task results"), p.task.conversationId && p.task.status !== "WAITING_APPROVAL"
          ? { conversationId: p.task.conversationId } : undefined)}
        <p class="task-empty">{taskGroup(p.task.status, p.task.reviewPending) === "closed" ? t("没有可显示的结果", "No result available") : t("暂无结果", "No results yet")}</p>
      </section>
    </Show>
  </div>;
}

export function AgentTasks(p: AgentSectionProps) {
  const host = () => parseWorkspaceItemId(p.agent.id)?.hostId;
  const snapshot = () => {
    const tasks = p.w.remoteRecords.get(host() ?? "")?.tasks;
    if (!tasks) return;
    return { tasks: tasks.filter(task => task.agentId === p.agent.id), record: undefined };
  };
  let restore: { id: string; top: number } | undefined;
  const change = (task: Task, action: string) =>
    p.act(async () => {
      await api("tasks/" + encodeURIComponent(task.id) + "/" + action, "POST");
      p.w.changed();
    });
  return (
    <>
      <Read source={() => `${planningRevision(p.w)}/${p.agent.id}/${p.recordId ?? ""}`}
        cache={p.w.remoteRecords.entry(p.agent.id, "tasks/" + (p.recordId ?? ""))}
        snapshot={() => p.recordId ? undefined : snapshot()} fallback={() => p.recordId ? snapshot() : undefined} load={async () => {
        const id = p.recordId;
        const peer = host();
        if (peer && !id) {
          const rows = await p.w.remoteRecords.load(peer, "tasks");
          return { tasks: rows.filter(row => row.agentId === p.agent.id), record: undefined };
        }
        const [{ tasks }, record] = await Promise.all([
          id ? { tasks: [] as Task[] } : api<{ tasks: Task[] }>("tasks?agentId=" + encodeURIComponent(p.agent.id)),
          id ? api<TaskDetails>(`tasks/${encodeURIComponent(id)}`).catch((error) => {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
          }) : undefined,
        ]);
        return { tasks, record: record?.task.agentId === p.agent.id ? record : undefined };
      }}>
        {(data, loading, offline) => {
          const disabled = () => p.busy || offline() || (!!host() && (loading() || !p.w.hostFor(p.agent.id)?.online));
          const current = () => data().record?.task.id === p.recordId ? data().record : undefined;
          return <>
            <Show when={!p.recordId && !data().record}><PlanningList restore={restore} rows={data().tasks} title={t("任务", "Tasks")} hint={t("跟踪独立派出的工作，补充要求与重试沿用同一项任务。", "Track assignments, follow-ups and retries together.")}
              preview={(row: Task & { preview?: string }) => taskSummary(row.preview || row.description)}
              selected={p.recordId} label={row => row.reviewPending ? t("待验收","Awaiting review") : row.status === "CREATED" ? t("待处理", "Pending")
                : row.status === "RUNNING" ? t("进行中", "In progress") : stateText(row.status)}
              tone={row => row.reviewPending ? "waiting" : status[row.status][3]} open={(id, button) => {
                restore = { id, top: button.closest(".context-scroll")?.scrollTop ?? 0 };
                p.open("tasks", id);
              }} /></Show>
            <PanelRecord id={p.recordId} rows={current() ? [current()!.task] : data().tasks} loading={loading()} title={(task) => task.title}>
              {(task) => (
                <>
                  <div class="detail-meta">
                    <State id={task().status} reviewPending={task().reviewPending} />
                  </div>
                  <For each={current()?.externalActions}>{action => (
                    <p class="detail-meta" title={action.actionId}>
                      {action.kind} · {action.phase === "rejected" ? t("服务方已拒绝", "Rejected by provider") : action.phase === "confirmed" ? t("已确认", "Confirmed") :
                        t("结果未知，待核实。请在服务端核对，勿重复操作。", "Unconfirmed. Check the provider before repeating the action.")}
                      <Show when={action.lastCheckedAt}>
                        {" · "}{t("核实时间", "Checked")} {new Date(action.lastCheckedAt!).toLocaleString()}
                      </Show>
                      <Show when={action.phase === "unknown" && action.canCheck}>
                        {" "}<button disabled={disabled()} onClick={() => p.act(async () => {
                          try {
                            await api("tasks/" + encodeURIComponent(task().id) + "/check-action", "POST",
                              {actionId: action.actionId, version: action.version});
                          } finally { p.w.changed(); }
                        })}>{t("只读核实", "Check status")}</button>
                      </Show>
                    </p>
                  )}</For>
                  <For each={["usage","peerUsage"] as const}>{key => (
                  <Show when={current()?.[key]}>{usage => (
                    <Show when={usage().runs.length || usage().partial}>
                      <details class="detail-meta">
                        <summary>{key==="peerUsage"?t("远端用量", "Remote usage"):t("本机用量", "Local usage")} · {usage().reportedRuns===0 ? "—" : usage().inputTokens.toLocaleString()} {t("输入", "in")} · {usage().reportedRuns===0 ? "—" : usage().outputTokens.toLocaleString()} {t("输出", "out")}
                          {usage().partial ? t("（部分数据）", " (partial)") : ""}</summary>
                        <p>{t("缓存命中率", "Cache hit rate")} {usage().cacheRate == null ? "—" : (usage().cacheRate! * 100).toFixed(1) + "%"} · {t("覆盖输入", "Covered input")} {usage().coveredInput.toLocaleString()}
                          <Show when={usage().coveredRuns != null}> · {t("覆盖运行", "Covered runs")} {usage().coveredRuns}/{usage().runs.length} · {t("非缓存输入", "Uncached input")} {usage().uncachedInput ?? "—"}</Show>
                        </p>
                        <For each={usage().runs}>{run => <p>
                          {new Date(run.startedAt).toLocaleString()} · {run.providerId} · {run.role} #{run.attempt} {run.status}
                          <br />{[run.host,run.agentId,run.turnId,run.id].filter(Boolean).join(" · ")}
                          <For each={run.sources}>{source => <><br />{t("来源","Source")} {[source.taskId,source.causalChainId,source.parentEventId,source.dispatchId].filter(Boolean).join(" → ")}</>}</For>
                          <For each={run.waits}>{wait => <><br />{t("等待","Wait")} {wait.id} · {wait.state}</>}</For>
                          <Show when={run.wakeInputs}><br />{t("唤醒输入","Wake inputs")} {run.wakeInputs}</Show>
                          <Show when={run.preemption}><br />{t("抢占","Preemption")} {run.preemption}</Show>
                          <Show when={run.catalogBytes != null}><br />{t("工具目录","Tool catalog")} {run.catalogBytes} B</Show>
                          <Show when={run.toolCalls}><br />{t("工具调用","Tool calls")} {run.toolCalls}</Show>
                          <br />{t("输入 / 缓存 / 输出", "Input / cached / output")} {run.input ?? "—"} / {run.cachedInput ?? "—"} / {run.output ?? "—"}
                        </p>}</For>
                      </details>
                    </Show>
                  )}</Show>
                  )}</For>
                  <Show when={task().errorMessage}>
                    <p class="error">{task().errorMessage}</p>
                  </Show>
                  <div class="detail-actions">
                    <Show when={task().conversationId && p.w.temporaryWorkspace(task().conversationId!)}>
                      <button disabled={disabled()} onClick={() => p.act(() => p.w.keepWorkspace(task().conversationId!))}>
                        {t("保留工作区", "Keep workspace open")}
                      </button>
                    </Show>
                    <Show when={task().status === "WAITING_APPROVAL" && task().conversationId}>
                      {(id) => <button onClick={() => p.openChat(id())}>{t("处理审批", "Review approval")}</button>}
                    </Show>
                    <Show when={task().status === "CREATED"}>
                      <button class="primary" disabled={disabled()} onClick={() => change(task(), "start")}>
                        <Play size={14} />
                        {t("开始", "Start")}
                      </button>
                    </Show>
                    <Show
                      when={
                        task().attemptCount < task().maxAttempts &&
                        ["FAILED", "CANCELLED", "WAITING_EXTERNAL"].includes(task().status)
                      }
                    >
                      <button disabled={disabled()} onClick={() => change(task(), "retry")}>
                        {t("重试", "Retry")}
                      </button>
                    </Show>
                    <Show
                      when={
                        (task().status.startsWith("WAITING_") && !current()?.waitingForWorkspaceInput) ||
                        (task().attemptCount < task().maxAttempts &&
                          ["QUEUED", "RETRYING"].includes(task().status))
                      }
                    >
                      <button disabled={disabled()} onClick={() => change(task(), "resume")}>
                        {t("恢复", "Resume")}
                      </button>
                    </Show>
                    <Show when={taskGroup(task().status, task().reviewPending) !== "closed"}>
                      <button disabled={disabled()} onClick={() => change(task(), "cancel")}>
                        {t("取消任务", "Cancel task")}
                      </button>
                    </Show>
                    <Show when={task().outcomeId}>
                      {(id) => (
                        <a href={path("outcomes", id())}>
                          {t("查看目标", "View outcome")}
                          <ChevronRight size={13} />
                        </a>
                      )}
                    </Show>
                  </div>
                  <TaskMessages report={p.w.report} task={task()} detail={current()} open={p.openChat} />
                </>
              )}
            </PanelRecord>
          </>;
        }}
      </Read>
    </>
  );
}

function OutcomeDetails(p: { w: Workspace; outcome: Outcome; tasks: Task[]; routines: Routine[]; edit(): void; inline?: boolean }) {
  return <>
    <div class="detail-meta">
      <Flag size={15} />{outcomeText(p.outcome.status)}<time>{date(p.outcome.updatedAt)}</time>
    </div>
    <p class="detail-copy">{p.outcome.aim}</p>
    <For each={[[t("达成条件", "Success criteria"), p.outcome.needs], [t("已记录成果", "Recorded results"), p.outcome.results]] as const}>
      {([label, items]) => <Show when={items.length}>
        <h3>{label}</h3>
        <ul class="outcome-notes"><For each={items}>{(item) => <li>{item}</li>}</For></ul>
      </Show>}
    </For>
    <h3>{p.inline ? t("关联工作", "Linked work") : t("关联任务", "Linked tasks")}</h3>
    <div class="linked-records">
      <For each={p.tasks} fallback={!p.inline && <small>{t("暂无关联任务", "No linked tasks")}</small>}>
        {(task) => <a href={agentPath(task.agentId, "tasks", task.id)}>
          <span>{task.title}</span><State id={task.status} reviewPending={task.reviewPending} /><ChevronRight size={14} />
        </a>}
      </For>
    </div>
    <Show when={!p.inline}><h3>{t("关联自动化", "Linked automations")}</h3></Show>
    <div class="linked-records">
      <For each={p.routines} fallback={!p.inline && <small>{t("暂无关联自动化", "No linked automations")}</small>}>
        {(routine) => <a href={p.inline ? agentPath(routine.agentId, "automations", routine.id) : path("routines", routine.id)}>
          <span>{routine.title}</span><Show when={p.inline}><small aria-hidden="true">{scheduleText(routine)}</small></Show><ChevronRight size={14} />
        </a>}
      </For>
    </div>
    <div class="detail-actions">
      <button disabled={p.w.remoteRecords.offline(p.outcome.id, "outcomes")} onClick={p.edit}><Pencil size={14} />{t("编辑目标", "Edit outcome")}</button>
    </div>
  </>;
}

export function editOutcome(p: ManagementProps | AgentSectionProps, outcome: Outcome) {
  const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
  p.show({
    title: t("编辑目标", "Edit outcome"),
    fields: [
      textField("title", t("名称", "Name"), outcome.title),
      textField("aim", t("目标说明", "Aim"), outcome.aim, true),
      { ...textField("needs", t("达成条件（每行一项）", "Success criteria (one per line)"), outcome.needs.join("\n"), true), optional: true },
      { ...textField("results", t("已记录成果（每行一项）", "Recorded results (one per line)"), outcome.results.join("\n"), true), optional: true },
      options<Outcome["status"]>("status", t("状态", "Status"),
        ["active", "blocked", "completed", "paused"], outcomeText, outcome.status),
    ],
    submit: async ({ needs, results, ...fields }) => {
      await api(`outcomes/${encodeURIComponent(outcome.id)}`, "PATCH", { ...fields, needs: lines(needs), results: lines(results) });
      p.w.changed();
    },
  });
}

async function localPlanning(agentId?: string) {
  const [{ outcomes }, { tasks }, { routines }] = await Promise.all([
    api<{ outcomes: Outcome[] }>("outcomes" + (agentId ? "?agentId=" + encodeURIComponent(agentId) : "")),
    api<{ tasks: Task[] }>("tasks"),
    api<{ routines: Routine[] }>("routines"),
  ]);
  return { outcomes, tasks, routines };
}

export function AgentOutcomes(p: AgentSectionProps) {
  const host = () => parseWorkspaceItemId(p.agent.id)?.hostId;
  const snapshot = createMemo(() => {
    const rows = p.w.remoteRecords.get(host() ?? "");
    if (!rows?.outcomes || !rows.tasks || !rows.routines) return;
    const { tasks, routines } = rows;
    const outcomes = rows.outcomes.filter(o => o.agentId != null ? o.agentId === p.agent.id :
      tasks.some(task => task.agentId === p.agent.id && o.taskIds.includes(task.id)) ||
      routines.some(rule => rule.agentId === p.agent.id && o.routineIds.includes(rule.id)));
    return { tasks, routines, outcomes };
  });
  return <>
    <Read source={() => planningRevision(p.w)} snapshot={snapshot} load={async () => {
      const peer = host();
      if (!peer) return localPlanning(p.agent.id);
      await Promise.all((["outcomes", "tasks", "routines"] as const).map(key => p.w.remoteRecords.load(peer, key)));
      return snapshot()!;
    }}>
      {(data, loading) => <>
        <PlanningList rows={data().outcomes} title={t("目标", "Outcomes")} hint={t("跟踪希望达成的成果，点击条目查看达成条件与关联工作。", "Select an outcome to see its criteria and linked work.")}
              selected={p.recordId} label={row => row.status === "completed" ? t("已达成", "Achieved") : outcomeText(row.status)}
              tone={row => row.status === "completed" ? "done" : row.status === "active" ? "running" : "pending"} open={id => p.open("outcomes", id === p.recordId ? undefined : id)} />
            <PanelRecord id={p.recordId} rows={data().outcomes} loading={loading()} title={(outcome) => outcome.title}>
          {(outcome) => <OutcomeDetails w={p.w} outcome={outcome()} inline edit={() => editOutcome(p, outcome())}
            tasks={data().tasks.filter((task) => task.outcomeId === outcome().id || outcome().taskIds.includes(task.id))}
            routines={data().routines.filter((routine) => routine.outcomeId === outcome().id || outcome().routineIds.includes(routine.id))} />}
        </PanelRecord>
      </>}
    </Read>
  </>;
}

export function OutcomesPage(p: WorkbenchProps & { edit(value: Outcome): void }) {
  const [group, setGroup] = createSignal("all"),
    [query, setQuery] = createSignal("");
  const reset = () => {
    setGroup("all");
    setQuery("");
  };
  return (
    <Read
      source={() => planningRevision(p.w)}
      load={async () => {
        refreshPeers(p.w, ["outcomes", "tasks", "routines"]);
        return localPlanning();
      }}
    >
      {(local) => {
        const data = createMemo(() => {
          const peers = workspaceRows(p.w);
          return {
            outcomes: local().outcomes.concat(peers.flatMap(h => h.outcomes ?? [])),
            tasks: local().tasks.concat(peers.flatMap(h => h.tasks ?? [])),
            routines: local().routines.concat(peers.flatMap(h => h.routines ?? [])),
          };
        });
        const linked = (o: Outcome) =>
          data().tasks.filter((x) => x.outcomeId === o.id || o.taskIds.includes(x.id));
        const schedules = (o: Outcome) =>
          data().routines.filter((x) => x.outcomeId === o.id || o.routineIds.includes(x.id));
        const selected = () => data().outcomes.find((x) => x.id === p.recordId);
        const visible = () =>
          data().outcomes.filter(
            (x) => (group() === "all" || x.status === group()) && find(query(), x.title, x.aim, ...x.results),
          );
        return (
          <>
            <Filters
              tabs={["all", "active", "paused", "blocked", "completed"]
                .filter(
                  (id) =>
                    id === group() ||
                    ["all", "active", "completed"].includes(id) ||
                    data().outcomes.some((o) => o.status === id),
                )
                .map((id) => ({
                  id,
                  label: id === "all" ? t("全部", "All") : outcomeText(id as Outcome["status"]),
                  count:
                    id === "all"
                      ? data().outcomes.length
                      : data().outcomes.filter((x) => x.status === id).length,
                }))}
              selected={group()}
              select={setGroup}
              query={query()}
              search={setQuery}
              label={t("搜索目标", "Search outcomes")}
            />
            <div class="outcome-grid">
              <For
                each={visible()}
                fallback={
                  <Empty
                    icon={Flag}
                    label={t("还没有目标", "No outcomes yet")}
                    filtered={!!query() || group() !== "all"}
                    reset={reset}
                  />
                }
              >
                {(o) => {
                  const tasks = createMemo(() => linked(o));
                  const done = createMemo(() => tasks().filter((x) => !x.reviewPending && x.status === "COMPLETED").length);
                  return (
                    <a class="outcome-card" href={path("outcomes", o.id)}>
                      <div class="outcome-top">
                        <Flag size={18} />
                        <span class={"outcome-state " + o.status}>{outcomeText(o.status)}</span>
                      </div>
                      <strong>{o.title}</strong>
                      <p>{o.aim}</p>
                      <div class="outcome-foot">
                        <span>{t("任务完成", "Tasks complete")}</span>
                        <b>
                          {done()} / {tasks().length}
                        </b>
                      </div>
                      <progress
                        aria-label={t("关联任务完成比例", "Linked task completion")}
                        max={Math.max(1, tasks().length)}
                        value={done()}
                      />
                      <small>
                        {schedules(o).length} {t("项关联自动化", "linked automations")}
                      </small>
                    </a>
                  );
                }}
              </For>
            </div>
            <Show when={p.recordId}>
              <Show when={selected()} fallback={<Missing page="outcomes" />}>
                {(o) => (
                  <Modal
                    title={o().title}
                    close={() => {
                      location.hash = "outcomes";
                    }}
                  >
                    <OutcomeDetails w={p.w} outcome={o()} tasks={linked(o())} routines={schedules(o())} edit={() => p.edit(o())} />
                  </Modal>
                )}
              </Show>
            </Show>
          </>
        );
      }}
    </Read>
  );
}

function interval(minutes: number) {
  if (minutes === 10080) return t("每周", "Weekly");
  if (minutes % 1440 === 0)
    return minutes === 1440
      ? t("每天", "Daily")
      : t("每 " + minutes / 1440 + " 天", "Every " + minutes / 1440 + " days");
  if (minutes % 60 === 0) return t("每 " + minutes / 60 + " 小时", "Every " + minutes / 60 + " h");
  return t("每 " + minutes + " 分钟", "Every " + minutes + " min");
}
const weekdays = () => Array.from({ length: 7 }, (_, day) => ({
  value: String(day), label: new Date(2026, 0, 4 + day).toLocaleDateString(language(), { weekday: "long" }),
}));

function scheduleText(routine: Routine) {
  if (routine.schedule?.kind === "event") return t("事件触发", "Event trigger");
  if (routine.schedule?.kind === "weekly") {
    const day = weekdays()[routine.schedule.weekday]?.label ?? "";
    return t(`每周${day.replace(/^星期|^周/u, "")} ${routine.schedule.time}`, `${day} at ${routine.schedule.time}`);
  }
  return interval(routine.intervalMinutes);
}
const routineGroups = () => [
  { id: "enabled", label: t("已启用", "Enabled"), include: (routine: Routine) => routine.enabled },
  { id: "paused", label: t("已暂停", "Paused"), include: (routine: Routine) => !routine.enabled },
];
const bySchedule = (a: Routine, b: Routine) => Number(b.enabled) - Number(a.enabled) ||
  (a.nextRunAt || "~").localeCompare(b.nextRunAt || "~") || a.title.localeCompare(b.title);
const nextRun = (routine: Routine) => routine.enabled
  ? routine.nextRunAt ? date(routine.nextRunAt) : routine.schedule?.kind === "event" ? t("等待事件", "Waiting for event") : t("待调度", "Pending")
  : t("已暂停", "Paused");

async function editRoutine(p: ManagementProps | AgentSectionProps, routine: Routine) {
  const [scheduleKind, setScheduleKind] = createSignal(routine.schedule?.kind ?? "interval");
  p.show({
    title: t("编辑自动化", "Edit automation"),
    fields: [
      textField("title", t("名称", "Name"), routine.title),
      textField("prompt", t("执行指令", "Instructions"), routine.prompt, true),
      { ...options("scheduleKind", t("触发方式", "Trigger"), ["interval", "weekly", "event"],
        (kind) => kind === "interval" ? t("按间隔", "Interval") : kind === "weekly" ? t("每周定时", "Weekly") : t("事件触发", "Event"), scheduleKind()),
        change: (value) => setScheduleKind(value as ReturnType<typeof scheduleKind>) },
      {
        key: "intervalMinutes", label: t("间隔（分钟）", "Interval (minutes)"), type: "number",
        initial: String(routine.intervalMinutes ?? 60),
        visible: () => scheduleKind() === "interval",
      },
      { key: "weekday", label: t("星期", "Day of week"), type: "select", choices: weekdays(),
        initial: String(routine.schedule?.kind === "weekly" ? routine.schedule.weekday : 5), visible: () => scheduleKind() === "weekly" },
      { key: "time", label: t("主机时间", "Host time"), type: "time",
        initial: routine.schedule?.kind === "weekly" ? routine.schedule.time : "18:00", visible: () => scheduleKind() === "weekly" },
    ],
    submit: async ({ title, prompt, intervalMinutes, weekday, time }) => {
      const kind = scheduleKind();
      const schedule = kind === "event" ? { kind } : kind === "weekly" ? { kind, weekday: Number(weekday), time } : null;
      const fields = { title, prompt, schedule, intervalMinutes: kind === "interval" ? Number(intervalMinutes) : routine.intervalMinutes ?? 60 };
      await api(`routines/${encodeURIComponent(routine.id)}`, "PATCH", fields);
      p.w.changed();
    },
  });
}

function toggleRoutine(p: WorkbenchProps, routine: Routine) {
  p.act(async () => {
    await api(`routines/${encodeURIComponent(routine.id)}`, "PATCH", { enabled: !routine.enabled });
    p.w.changed();
  });
}

function runRoutine(p: WorkbenchProps, routine: Routine, showHistory?: () => void) {
  p.act(async () => {
    await api(`routines/${encodeURIComponent(routine.id)}/trigger`, "POST");
    p.w.changed();
    showHistory?.();
  });
}

function RoutineDetails(p: { workbench: ManagementProps | AgentSectionProps; routine: Routine }) {
  const { w, act } = p.workbench;
  const disabled = () => p.workbench.busy || w.remoteRecords.offline(p.routine.id, "routines");
  const panel = "agent" in p.workbench ? p.workbench : undefined;
  return (
    <>
      <div class="detail-meta">
        <CalendarClock size={15} aria-hidden="true" />
        {scheduleText(p.routine)}
        <Show when={!panel}><span>{agentName(w, p.routine.agentId)}</span></Show>
      </div>
      <p class="detail-copy">{p.routine.prompt}</p>
      <Show when={p.routine.schedule?.kind === "event"}>
        <p class="detail-copy muted">{t("由主机的边缘中继事件映射触发。", "Triggered by the host's edge relay mapping.")}</p>
      </Show>
      <dl class="routine-times">
        <dt>{t("上次运行", "Last run")}</dt>
        <dd>{p.routine.lastRunAt ? date(p.routine.lastRunAt) : t("尚未运行", "Never run")}</dd>
        <dt>{t("下次运行", "Next run")}</dt>
        <dd>{nextRun(p.routine)}</dd>
      </dl>
      <div class="detail-actions">
        <button type="button" class="primary" disabled={disabled()} onClick={() => runRoutine(p.workbench, p.routine)}>
          <Play size={14} />
          {t("立即运行", "Run now")}
        </button>
        <button type="button" disabled={disabled()} onClick={() => toggleRoutine(p.workbench, p.routine)}>
          {p.routine.enabled ? <Pause size={14} /> : <Check size={14} />}
          {p.routine.enabled ? t("暂停", "Pause") : t("启用", "Enable")}
        </button>
        <button type="button" disabled={disabled()} onClick={() => act(() => editRoutine(p.workbench, p.routine))}>
          <Pencil size={14} />
          {t("编辑", "Edit")}
        </button>
        <Show when={!panel && p.routine.outcomeId}>
          {(id) => (
            <a href={path("outcomes", id())}>
              {t("查看目标", "View outcome")}
              <ChevronRight size={13} />
            </a>
          )}
        </Show>
      </div>
      <h3>{t("运行历史", "Run history")}</h3>
      <Read cache={w.remoteRecords.entry(p.routine.id, "runs")} source={() => `${planningRevision(w)}/${p.routine.id}`} load={async () => {
        try {
          return (await api<{ runs: RoutineRun[] }>(`routines/${encodeURIComponent(p.routine.id)}/runs`)).runs;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
          return [];
        }
      }}>
        {(runs) => <For each={runs()} fallback={<p class="muted">{t("尚未运行", "Never run")}</p>}>
          {({ task, result }) => <div class="work-result">
            <div class="detail-meta"><State id={task.status} reviewPending={task.reviewPending} /><time>{date(task.createdAt)}</time></div>
            <Show when={result?.summary || task.errorMessage}>{(copy) => <p class="detail-copy">{copy()}</p>}</Show>
            <Show when={result?.conversationId ?? task.conversationId}>{(conversation) => {
              const label = result ? t("查看结果", "View result") : t("打开运行会话", "Open run chat");
              return panel
                ? <button type="button" onClick={() => panel.openChat(conversation(), result?.messageId)}>{label}</button>
                : <a href={path("chat", conversation())}>{label}</a>;
            }}
            </Show>
          </div>}
        </For>}
      </Read>
    </>
  );
}

export function AgentRoutines(p: AgentSectionProps) {
  return (
    <>
      <div class="context-section-actions">
          <a href="#routines">{t("全部规则", "All rules")}</a>
      </div>
      <Read source={() => planningRevision(p.w)} snapshot={() => {
        const host = parseWorkspaceItemId(p.agent.id)?.hostId;
        return host ? p.w.remoteRecords.get(host)?.routines?.filter(row => row.agentId === p.agent.id).sort(bySchedule) : undefined;
      }} load={async () => {
        const id = p.agent.id;
        const peer = parseWorkspaceItemId(id)?.hostId;
        if (peer) return (await p.w.remoteRecords.load(peer, "routines")).filter(row => row.agentId === id).sort(bySchedule);
        const { routines } = await api<{ routines: Routine[] }>("routines?agentId=" + encodeURIComponent(id));
        return routines.filter((routine) => routine.agentId === id).sort(bySchedule);
      }}>
        {(rows, loading) => (
          <>
            <PlanningList rows={rows()} title={t("自动化", "Automations")} hint={t("管理当前助手的定时与触发规则，点击条目查看执行指令与运行结果。", "Select a rule to see instructions and run results.")}
              selected={p.recordId} label={row => row.enabled ? t("已启用", "Enabled") : t("已暂停", "Paused")}
              detail={row => row.enabled ? scheduleText(row) : t("已暂停", "Paused")} tone={row => row.enabled ? "enabled" : "pending"} open={id => p.open("automations", id === p.recordId ? undefined : id)} />
            <PanelRecord id={p.recordId} rows={rows()} loading={loading()} title={(routine) => routine.title}>
              {(routine) => <RoutineDetails workbench={p} routine={routine()} />}
            </PanelRecord>
          </>
        )}
      </Read>
    </>
  );
}

export function RoutinesPage(p: ManagementProps) {
  return (
    <>
      <PageHeading title={t("自动化", "Automations")} />
      <Read source={() => planningRevision(p.w)} load={async () => {
        refreshPeers(p.w, ["routines"]);
        return (await api<{ routines: Routine[] }>("routines")).routines;
      }}>
        {(local) => {
          const rows = createMemo(() => local().concat(workspaceRows(p.w).flatMap(h => h.routines ?? [])).sort(bySchedule));
          return (
          <>
            <Collection rows={rows()} groups={routineGroups()}
              text={(r) => [r.title, r.prompt, agentName(p.w, r.agentId)].join(" ")}
              searchLabel={t("搜索自动化", "Search automations")} empty={t("还没有自动化", "No automations yet")} icon={CalendarClock}>
              {(visible) => (
                <div class="schedule-list">
                  <For each={visible()}>
                    {(r) => (
                      <div class="schedule-row rule-card">
                        <div class="schedule-rule">
                          <a class="schedule-title" href={path("routines", r.id)}>

                            <span class="plan-identity">
                              <strong>{r.title}</strong>
                              <small>{scheduleText(r)} · {agentName(p.w, r.agentId)}</small>
                            </span>
                          </a>
                          <p title={r.prompt}>{r.prompt}</p>
                          <div class="detail-actions">
                            <button type="button" disabled={p.busy || p.w.remoteRecords.offline(r.id, "routines")}
                              onClick={() => runRoutine(p, r, () => { location.hash = path("routines", r.id); })}>
                              <Play size={13} />{t("立即运行", "Run now")}
                            </button>
                            <a href={path("routines", r.id)}>{t("运行历史", "Run history")}</a>
                          </div>
                        </div>
                        <span class="next-run">{t("下次运行", "Next run")} · {nextRun(r)}</span>
                        <button type="button" role="switch" aria-checked={r.enabled}
                          aria-label={t("调度", "Schedule") + " · " + r.title}
                          class="routine-switch" disabled={p.busy || p.w.remoteRecords.offline(r.id, "routines")} onClick={() => toggleRoutine(p, r)}>
                          <i />
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </Collection>
            <RecordDetail id={p.recordId} page="routines" rows={rows()} title={(r) => r.title}>
              {(r) => <RoutineDetails workbench={p} routine={r()} />}
            </RecordDetail>
          </>
          );
        }}
      </Read>
    </>
  );
}
