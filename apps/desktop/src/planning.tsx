import { Markdown } from "./markdown";
import { For, Show, createMemo, createSignal } from "solid-js";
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
  Plus,
  Repeat2,
} from "./icons";
import type { Outcome, Routine, RoutineRun, Task, TaskResult, TaskStatus } from "@entra/contracts";
import { parseWorkspaceItemId } from "@entra/contracts";
import { ApiError, RemoteHostConnectionError, api, apiAt } from "./api";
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
const priority = {
  low: ["低", "Low"],
  medium: ["普通", "Normal"],
  high: ["高", "High"],
  urgent: ["紧急", "Urgent"],
} as const;
export const priorityText = (id: Task["priority"]) => t(priority[id][0], priority[id][1]);
export const stateText = (id: TaskStatus) => t(status[id][0], status[id][1]);
const taskGroup = (id: TaskStatus) =>
  ["COMPLETED", "FAILED", "CANCELLED"].includes(id)
    ? "closed"
    : ["RUNNING", "QUEUED", "RETRYING"].includes(id)
      ? "running"
      : "todo";
const hostResource = <T,>(resource: string, agentId?: string): Promise<T> => {
  const address = agentId && parseWorkspaceItemId(agentId);
  return address ? apiAt<T>(address.hostId, resource) : api<T>(resource);
};
const planningRevision = (w: Workspace) =>
  `${w.revision()}/${w.directory()?.hosts.filter(({ online }) => online).map(({ id }) => id).join(",") ?? ""}`;

async function workspaceRecords<Row>(w: Workspace, resource: "tasks" | "outcomes" | "routines"): Promise<Row[]> {
  const directory = w.directory();
  const peers = directory?.hosts.filter(({ id, online }) => online && id !== directory.hostId) ?? [];
  const rows = await Promise.all([
    api<Record<typeof resource, Row[]>>(resource).then((data) => data[resource]),
    ...peers.map(async ({ id }) => {
      try {
        return (await apiAt<Record<typeof resource, Row[]>>(id, resource))[resource];
      } catch (error) {
        if (error instanceof RemoteHostConnectionError) return [];
        throw error;
      }
    }),
  ]);
  return rows.flat();
}
export const outcomeText = (id: Outcome["status"]) =>
  ({
    active: t("进行中", "Active"),
    blocked: t("受阻", "Blocked"),
    paused: t("已暂停", "Paused"),
    completed: t("已完成", "Completed"),
  })[id];
function State(p: { id: TaskStatus }) {
  return (
    <span class={"task-state " + status[p.id][3]}>
      <Dynamic component={status[p.id][2]} size={15} />
      {stateText(p.id)}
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
            <strong>{row.title}</strong>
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
  task: Task; input?: TaskMessage; workspaceTitle?: string; waitingForWorkspaceInput?: boolean;
  progress?: string[]; reports?: TaskUpdate[]; updates: TaskUpdate[]; results: TaskResult[];
};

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
          title: t("任务结果", "Task results"), label: t("Bot 输出", "Bot output"),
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
      {heading(t("任务输入", "Task input"), p.detail?.input, { input: true, timestamp: p.task.createdAt, label: t("发起", "Started") })}
      <p>{p.task.description || p.task.title}</p>
    </section>
    <For each={activity()}>{entry =>
      <section>
        <div class="task-entry">
          {heading(entry.title, entry.target, { timestamp: entry.at, label: entry.label })}
          <Show when={entry.text}><Markdown text={entry.text!} report={p.report} /></Show>
          <For each={entry.artifacts}>{file => <small>{file.name}</small>}</For>
        </div>
      </section>}
    </For>
    <Show when={p.detail?.progress?.length}>
      <ul class="outcome-notes"><For each={p.detail?.progress}>{step => <li>{step}</li>}</For></ul>
    </Show>
    <Show when={!p.detail?.results.length}>
      <section>
        {heading(t("任务结果", "Task results"), p.task.conversationId && p.task.status !== "WAITING_APPROVAL"
          ? { conversationId: p.task.conversationId } : undefined)}
        <p class="task-empty">{taskGroup(p.task.status) === "closed" ? t("没有可显示的结果", "No result available") : t("暂无结果", "No results yet")}</p>
      </section>
    </Show>
  </div>;
}

export function AgentTasks(p: AgentSectionProps) {
  let restore: { id: string; top: number } | undefined;
  async function createTask() {
    const selectedId = p.recordId;
    const agentId = p.agent.id;
    const { outcomes } = await hostResource<{ outcomes: Outcome[] }>("outcomes", agentId);
    if (!p.isViewing(selectedId)) return;
    p.show({
      title: t("新建任务", "New task"),
      fields: [
        textField("title", t("标题", "Title")),
        textField("description", t("任务说明", "Instructions"), "", true),
        options<Task["priority"]>(
          "priority", t("优先级", "Priority"), ["low", "medium", "high", "urgent"], priorityText, "medium",
        ),
        {
          key: "outcomeId", label: t("关联目标", "Linked outcome"), type: "select", optional: true,
          choices: [
            { value: "", label: t("无", "None") },
            ...outcomes.filter((outcome) => !outcome.agentId || outcome.agentId === agentId)
              .map((outcome) => ({ value: outcome.id, label: outcome.title })),
          ],
        },
      ],
      submit: async (values) => {
        const { task } = await api<{ task: Task }>("tasks", "POST", { ...values, agentId, outcomeId: values.outcomeId || null });
        p.w.changed();
        if (p.isViewing(selectedId)) p.open("tasks", task.id);
      },
    });
  }
  const change = (task: Task, action: string) =>
    p.act(async () => {
      await api("tasks/" + encodeURIComponent(task.id) + "/" + action, "POST");
      p.w.changed();
    });
  return (
    <>
      <Show when={!p.recordId}><div class="context-section-actions">
          <button type="button" class="primary compact" disabled={p.busy} onClick={() => p.act(createTask)}>
            <Plus size={15} />
            {t("新建任务", "New task")}
          </button>
      </div></Show>
      <Read source={() => `${p.w.revision()}/${p.recordId ?? ""}`} load={async () => {
        const id = p.recordId;
        const [{ tasks }, record] = await Promise.all([
          id ? { tasks: [] as Task[] } : api<{ tasks: Task[] }>("tasks?agentId=" + encodeURIComponent(p.agent.id)),
          id ? api<TaskDetails>(`tasks/${encodeURIComponent(id)}`).catch((error) => {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
          }) : undefined,
        ]);
        return { tasks, record: record?.task.agentId === p.agent.id ? record : undefined };
      }}>
        {(data, loading) => {
          const current = () => data().record?.task.id === p.recordId ? data().record : undefined;
          return <>
            <Show when={!p.recordId && !data().record}><PlanningList restore={restore} rows={data().tasks} title={t("任务", "Tasks")} hint={t("跟踪独立派出的工作，补充要求与重试沿用同一项任务。", "Track assignments, follow-ups and retries together.")}
              selected={p.recordId} label={row => row.status === "CREATED" ? t("待处理", "Pending")
                : row.status === "RUNNING" ? t("进行中", "In progress") : stateText(row.status)}
              tone={row => status[row.status][3]} open={(id, button) => {
                restore = { id, top: button.closest(".context-scroll")?.scrollTop ?? 0 };
                p.open("tasks", id);
              }} /></Show>
            <PanelRecord id={p.recordId} rows={current() ? [current()!.task] : data().tasks} loading={loading()} title={(task) => task.title}>
              {(task) => (
                <>
                  <div class="detail-meta">
                    <State id={task().status} />
                  </div>
                  <Show when={task().errorMessage}>
                    <p class="error">{task().errorMessage}</p>
                  </Show>
                  <div class="detail-actions">
                    <Show when={task().status === "WAITING_APPROVAL" && task().conversationId}>
                      {(id) => <button onClick={() => p.openChat(id())}>{t("处理审批", "Review approval")}</button>}
                    </Show>
                    <Show when={task().status === "CREATED"}>
                      <button class="primary" disabled={p.busy} onClick={() => change(task(), "start")}>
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
                      <button disabled={p.busy} onClick={() => change(task(), "retry")}>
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
                      <button disabled={p.busy} onClick={() => change(task(), "resume")}>
                        {t("恢复", "Resume")}
                      </button>
                    </Show>
                    <Show when={taskGroup(task().status) !== "closed"}>
                      <button disabled={p.busy} onClick={() => change(task(), "cancel")}>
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

function OutcomeDetails(p: { outcome: Outcome; tasks: Task[]; routines: Routine[]; edit(): void; inline?: boolean }) {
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
          <span>{task.title}</span><State id={task.status} /><ChevronRight size={14} />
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
      <button onClick={p.edit}><Pencil size={14} />{t("编辑目标", "Edit outcome")}</button>
    </div>
  </>;
}

export function editOutcome(p: ManagementProps | AgentSectionProps, outcome?: Outcome) {
  const panel = "agent" in p ? p : undefined;
  const agentId = panel?.agent.id;
  const selectedId = panel?.recordId;
  const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
  p.show({
    title: outcome ? t("编辑目标", "Edit outcome") : t("新建目标", "New outcome"),
    fields: [
      textField("title", t("名称", "Name"), outcome?.title),
      textField("aim", t("目标说明", "Aim"), outcome?.aim, true),
      { ...textField("needs", t("达成条件（每行一项）", "Success criteria (one per line)"), outcome?.needs.join("\n"), true), optional: true },
      { ...textField("results", t("已记录成果（每行一项）", "Recorded results (one per line)"), outcome?.results.join("\n"), true), optional: true },
      ...(outcome ? [options<Outcome["status"]>("status", t("状态", "Status"),
        ["active", "blocked", "completed", "paused"], outcomeText, outcome.status)] : []),
    ],
    submit: async ({ needs, results, ...fields }) => {
      const { outcome: saved } = await api<{ outcome: Outcome }>(outcome ? `outcomes/${encodeURIComponent(outcome.id)}` : "outcomes",
        outcome ? "PATCH" : "POST", { ...fields, needs: lines(needs), results: lines(results), ...(!outcome && agentId && { agentId }) });
      p.w.changed();
      if (!outcome && panel?.isViewing(selectedId)) panel.open("outcomes", saved.id);
    },
  });
}

async function agentPlanningRecords(agentId: string) {
  const [{ outcomes }, { tasks }, { routines }] = await Promise.all([
    api<{ outcomes: Outcome[] }>(`outcomes?agentId=${encodeURIComponent(agentId)}`),
    hostResource<{ tasks: Task[] }>("tasks", agentId),
    hostResource<{ routines: Routine[] }>("routines", agentId),
  ]);
  return { outcomes, tasks, routines };
}

export function AgentOutcomes(p: AgentSectionProps) {
  return <>
    <div class="context-section-actions">
        <button class="primary compact" type="button" onClick={() => editOutcome(p)}><Plus size={15} />{t("新建目标", "New outcome")}</button>
    </div>
    <Read source={p.w.revision} load={() => agentPlanningRecords(p.agent.id)}>
      {(data, loading) => <>
        <PlanningList rows={data().outcomes} title={t("目标", "Outcomes")} hint={t("跟踪希望达成的成果，点击条目查看达成条件与关联工作。", "Select an outcome to see its criteria and linked work.")}
              selected={p.recordId} label={row => row.status === "completed" ? t("已达成", "Achieved") : outcomeText(row.status)}
              tone={row => row.status === "completed" ? "done" : row.status === "active" ? "running" : "pending"} open={id => p.open("outcomes", id === p.recordId ? undefined : id)} />
            <PanelRecord id={p.recordId} rows={data().outcomes} loading={loading()} title={(outcome) => outcome.title}>
          {(outcome) => <OutcomeDetails outcome={outcome()} inline edit={() => editOutcome(p, outcome())}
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
        const [outcomes, tasks, routines] = await Promise.all([
          workspaceRecords<Outcome>(p.w, "outcomes"),
          workspaceRecords<Task>(p.w, "tasks"),
          workspaceRecords<Routine>(p.w, "routines"),
        ]);
        return { outcomes, tasks, routines };
      }}
    >
      {(data) => {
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
                  const done = createMemo(() => tasks().filter((x) => x.status === "COMPLETED").length);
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
                    <OutcomeDetails outcome={o()} tasks={linked(o())} routines={schedules(o())} edit={() => p.edit(o())} />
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

async function editRoutine(p: ManagementProps | AgentSectionProps, routine?: Routine) {
  const panel = "agent" in p ? p : undefined;
  const agentId = panel?.agent.id;
  const selectedId = panel?.recordId;
  const outcomes = routine ? [] : agentId ? (await hostResource<{ outcomes: Outcome[] }>("outcomes", agentId)).outcomes
    : await workspaceRecords<Outcome>(p.w, "outcomes");
  if (panel && !panel.isViewing(selectedId)) return;
  const [scheduleKind, setScheduleKind] = createSignal(routine?.schedule?.kind ?? "interval");
  const [owner, setOwner] = createSignal(agentId ?? p.w.agent()?.id ?? p.w.agents()[0]?.id ?? "");
  const [goal, setGoal] = createSignal("");
  const eligibleOutcomes = () => {
    const host = parseWorkspaceItemId(owner())?.hostId;
    return outcomes.filter((outcome) => (outcome.agentId == null || outcome.agentId === owner()) &&
      parseWorkspaceItemId(outcome.id)?.hostId === host);
  };
  p.show({
    title: routine ? t("编辑自动化", "Edit automation") : t("新建自动化", "New automation"),
    fields: [
      ...(!routine && !agentId ? [{
        key: "agentId", label: t("助手", "Agent"), type: "select" as const,
        choices: p.w.agents().map((a) => ({ value: a.id, label: a.name })), initial: owner(),
        change: (id: string) => { setOwner(id); setGoal(""); },
      }] : []),
      ...(!routine ? [{
        key: "outcomeId", label: t("目标", "Outcome"), type: "select" as const, optional: true,
        get value() { return goal(); },
        get choices() { return [{ value: "", label: t("无", "None") }, ...eligibleOutcomes().map((o) => ({ value: o.id, label: o.title }))]; },
        change: setGoal,
      }] : []),
      textField("title", t("名称", "Name"), routine?.title),
      textField("prompt", t("执行指令", "Instructions"), routine?.prompt, true),
      { ...options("scheduleKind", t("触发方式", "Trigger"), ["interval", "weekly", "event"],
        (kind) => kind === "interval" ? t("按间隔", "Interval") : kind === "weekly" ? t("每周定时", "Weekly") : t("事件触发", "Event"), scheduleKind()),
        change: (value) => setScheduleKind(value as ReturnType<typeof scheduleKind>) },
      {
        key: "intervalMinutes", label: t("间隔（分钟）", "Interval (minutes)"), type: "number",
        initial: String(routine?.intervalMinutes ?? 60),
        visible: () => scheduleKind() === "interval",
      },
      { key: "weekday", label: t("星期", "Day of week"), type: "select", choices: weekdays(),
        initial: String(routine?.schedule?.kind === "weekly" ? routine.schedule.weekday : 5), visible: () => scheduleKind() === "weekly" },
      { key: "time", label: t("主机时间", "Host time"), type: "time",
        initial: routine?.schedule?.kind === "weekly" ? routine.schedule.time : "18:00", visible: () => scheduleKind() === "weekly" },
    ],
    submit: async ({ title, prompt, intervalMinutes, outcomeId, agentId: selectedAgent, weekday, time }) => {
      const kind = scheduleKind();
      const schedule = kind === "event" ? { kind } : kind === "weekly" ? { kind, weekday: Number(weekday), time } : null;
      const fields = { title, prompt, schedule, intervalMinutes: kind === "interval" ? Number(intervalMinutes) : routine?.intervalMinutes ?? 60 };
      const { routine: saved } = routine
        ? await api<{ routine: Routine }>(`routines/${encodeURIComponent(routine.id)}`, "PATCH", fields)
        : await api<{ routine: Routine }>("routines", "POST", { ...fields, agentId: agentId ?? selectedAgent, outcomeId: outcomeId || null });
      p.w.changed();
      if (!routine && panel?.isViewing(selectedId)) panel.open("automations", saved.id);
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
        <button type="button" class="primary" disabled={p.workbench.busy} onClick={() => runRoutine(p.workbench, p.routine)}>
          <Play size={14} />
          {t("立即运行", "Run now")}
        </button>
        <button type="button" disabled={p.workbench.busy} onClick={() => toggleRoutine(p.workbench, p.routine)}>
          {p.routine.enabled ? <Pause size={14} /> : <Check size={14} />}
          {p.routine.enabled ? t("暂停", "Pause") : t("启用", "Enable")}
        </button>
        <button type="button" disabled={p.workbench.busy} onClick={() => act(() => editRoutine(p.workbench, p.routine))}>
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
      <Read source={() => `${w.revision()}/${p.routine.id}`} load={async () => {
        try {
          return (await api<{ runs: RoutineRun[] }>(`routines/${encodeURIComponent(p.routine.id)}/runs`)).runs;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
          return [];
        }
      }}>
        {(runs) => <For each={runs()} fallback={<p class="muted">{t("尚未运行", "Never run")}</p>}>
          {({ task, result }) => <div class="work-result">
            <div class="detail-meta"><State id={task.status} /><time>{date(task.createdAt)}</time></div>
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
          <button type="button" class="primary compact" disabled={p.busy} onClick={() => p.act(() => editRoutine(p))}>
            <Plus size={15} />
            {t("新建自动化", "New automation")}
          </button>
      </div>
      <Read source={p.w.revision} load={async () => {
        const id = p.agent.id;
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
      <PageHeading title={t("自动化", "Automations")}>
        <Show when={p.w.agents().length}>
          <button class="primary compact" disabled={p.busy} onClick={() => p.act(() => editRoutine(p))}>
            <Plus size={15} />
            {t("新建自动化", "New automation")}
          </button>
        </Show>
      </PageHeading>
      <Read source={() => planningRevision(p.w)} load={async () => (await workspaceRecords<Routine>(p.w, "routines")).sort(bySchedule)}>
        {(rows) => (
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
                            <button type="button" disabled={p.busy}
                              onClick={() => runRoutine(p, r, () => { location.hash = path("routines", r.id); })}>
                              <Play size={13} />{t("立即运行", "Run now")}
                            </button>
                            <a href={path("routines", r.id)}>{t("运行历史", "Run history")}</a>
                          </div>
                        </div>
                        <span class="next-run">{t("下次运行", "Next run")} · {nextRun(r)}</span>
                        <button type="button" role="switch" aria-checked={r.enabled}
                          aria-label={t("调度", "Schedule") + " · " + r.title}
                          class="routine-switch" disabled={p.busy} onClick={() => toggleRoutine(p, r)}>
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
        )}
      </Read>
    </>
  );
}
