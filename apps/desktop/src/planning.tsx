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
  ListChecks,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat2,
} from "./icons";
import type { Outcome, Routine, Task, TaskEvent, TaskStatus } from "@entra/contracts";
import { api } from "./api";
import { t } from "./preferences";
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

const eventLabels: Record<string, readonly [string, string]> = {
  task_updated: ["任务状态更新", "Task updated"],
  run_started: ["开始运行", "Run started"],
  run_finished: ["运行完成", "Run finished"],
  run_failed: ["运行失败", "Run failed"],
  run_cancelled: ["运行已取消", "Run cancelled"],
  approval_requested: ["发起审批", "Approval requested"],
  approval_resolved: ["审批已有结果", "Approval resolved"],
  human_interrupt: ["等待人工处理", "Input needed"],
  tool_call: ["调用工具", "Tool called"],
  tool_update: ["工具状态更新", "Tool updated"],
  message_delta: ["回复片段", "Message chunk"],
  plan_updated: ["计划更新", "Plan updated"],
  mode_changed: ["运行模式切换", "Mode changed"],
  trace_metrics: ["用量已记录", "Usage recorded"],
  a2ui_surface: ["交互卡片更新", "Surface updated"],
};
function eventName(e: TaskEvent) {
  const state = (e.payload.task as Task | undefined)?.status;
  if (e.type === "task_updated" && state && Object.hasOwn(status, state)) return stateText(state);
  const label = eventLabels[e.type];
  return label ? t(...label) : e.type;
}
function TaskTimeline(p: { id: string; w: Workspace }) {
  const [all, setAll] = createSignal(false);
  return (
    <section class="task-timeline">
      <div class="detail-heading">
        <h3>{t("执行记录", "Activity")}</h3>
        <label>
          <input type="checkbox" checked={all()} onChange={(e) => setAll(e.currentTarget.checked)} />
          {t("全部事件", "All events")}
        </label>
      </div>
      <Read
        source={() => p.id + "/" + p.w.revision()}
        load={async () =>
          (await api<{ events: TaskEvent[] }>("tasks/" + encodeURIComponent(p.id) + "/events")).events
        }
      >
        {(events) => (
          <ol>
            <For
              each={events()
                .filter((e) => all() || !["message_delta", "trace_metrics", "tool_update"].includes(e.type))
                .slice()
                .reverse()}
              fallback={<li>{t("暂无事件", "No events yet")}</li>}
            >
              {(e) => (
                <li>
                  <span class="timeline-dot" />
                  <span>
                    {eventName(e)}
                    <Show when={all()}>
                      <small>{e.type}</small>
                    </Show>
                  </span>
                  <time>{date(e.createdAt)}</time>
                </li>
              )}
            </For>
          </ol>
        )}
      </Read>
    </section>
  );
}
export function AgentTasks(p: AgentSectionProps) {
  const groups = [
    ["todo", "待处理", "To do"],
    ["running", "执行中", "In progress"],
    ["closed", "已结束", "Closed"],
  ] as const;
  async function createTask() {
    const agentId = p.agent.id;
    const { outcomes } = await api<{ outcomes: Outcome[] }>("outcomes");
    if (!p.isViewing()) return;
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
            ...outcomes.map((outcome) => ({ value: outcome.id, label: outcome.title })),
          ],
        },
      ],
      submit: async (values) => {
        const { task } = await api<{ task: Task }>("tasks", "POST", { ...values, agentId, outcomeId: values.outcomeId || null });
        p.w.changed();
        if (p.isViewing()) p.open("tasks", task.id);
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
      <Show when={!p.recordId}>
        <div class="context-section-actions">
          <button type="button" class="primary compact" disabled={p.busy} onClick={() => p.act(createTask)}>
            <Plus size={15} />
            {t("新建任务", "New task")}
          </button>
        </div>
      </Show>
      <Read source={p.w.revision}
        load={async () => (await api<{ tasks: Task[] }>("tasks?agentId=" + encodeURIComponent(p.agent.id))).tasks}>
        {(rows, loading) => (
          <>
            <div hidden={!!p.recordId}>
              <Collection rows={rows()} groups={groups.map(([id, zh, en]) => ({
                id, label: t(zh, en), include: (task: Task) => taskGroup(task.status) === id,
              }))}
                text={(task) => [task.title, task.description, stateText(task.status), task.status].join(" ")}
                searchLabel={t("搜索任务", "Search tasks")} empty={t("还没有任务", "No tasks yet")} icon={ListChecks}>
                {(visible) => (
                  <div class="library-list">
                    <For each={visible()}>
                      {(task) => (
                        <button type="button" class="library-row context-task-row" onClick={() => p.open("tasks", task.id)}>
                          <span class="library-copy">
                            <strong>{task.title}</strong>
                            <small><time dateTime={task.updatedAt}>{date(task.updatedAt)}</time></small>
                          </span>
                          <State id={task.status} />
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </Collection>
            </div>
            <PanelRecord id={p.recordId} rows={rows()} loading={loading()} title={(task) => task.title}>
              {(task) => (
                <>
                  <div class="detail-meta">
                    <State id={task().status} />
                    <span>
                      {t("优先级", "Priority")} · {priorityText(task().priority)}
                    </span>
                  </div>
                  <p class="detail-copy">{task().description}</p>
                  <Show when={task().errorMessage}>
                    <p class="error">{task().errorMessage}</p>
                  </Show>
                  <div class="detail-actions">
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
                        task().status.startsWith("WAITING_") ||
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
                    <Show when={task().conversationId}>
                      {(id) => (
                        <button onClick={() => p.openChat(id())}>{t("打开对话", "Open chat")}</button>
                      )}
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
                  <TaskTimeline id={task().id} w={p.w} />
                </>
              )}
            </PanelRecord>
          </>
        )}
      </Read>
    </>
  );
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
      source={p.w.revision}
      load={async () => {
        const [{ outcomes }, { tasks }, { routines }] = await Promise.all([
          api<{ outcomes: Outcome[] }>("outcomes"),
          api<{ tasks: Task[] }>("tasks"),
          api<{ routines: Routine[] }>("routines"),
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
                        {schedules(o).length} {t("个关联例程", "linked routines")}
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
                    <div class="detail-meta">
                      <Flag size={15} />
                      {outcomeText(o().status)}
                      <time>{date(o().updatedAt)}</time>
                    </div>
                    <p class="detail-copy">{o().aim}</p>
                    <For
                      each={
                        [
                          [t("所需条件", "Needs"), o().needs],
                          [t("已记录结果", "Results"), o().results],
                        ] as const
                      }
                    >
                      {([label, items]) => (
                        <Show when={items.length}>
                          <h3>{label}</h3>
                          <ul class="outcome-notes">
                            <For each={items}>{(item) => <li>{item}</li>}</For>
                          </ul>
                        </Show>
                      )}
                    </For>
                    <h3>{t("关联任务", "Linked tasks")}</h3>
                    <div class="linked-records">
                      <For
                        each={linked(o())}
                        fallback={<small>{t("暂无关联任务", "No linked tasks")}</small>}
                      >
                        {(task) => (
                          <a href={agentPath(task.agentId, "tasks", task.id)}>
                            <span>{task.title}</span>
                            <State id={task.status} />
                            <ChevronRight size={14} />
                          </a>
                        )}
                      </For>
                    </div>
                    <h3>{t("关联例程", "Linked routines")}</h3>
                    <div class="linked-records">
                      <For
                        each={schedules(o())}
                        fallback={<small>{t("暂无关联例程", "No linked routines")}</small>}
                      >
                        {(routine) => (
                          <a href={path("routines", routine.id)}>
                            <span>{routine.title}</span>
                            <ChevronRight size={14} />
                          </a>
                        )}
                      </For>
                    </div>
                    <div class="detail-actions">
                      <button onClick={() => p.edit(o())}>
                        <Pencil size={14} />
                        {t("编辑目标", "Edit outcome")}
                      </button>
                    </div>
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
const routineGroups = () => [
  { id: "enabled", label: t("已启用", "Enabled"), include: (routine: Routine) => routine.enabled },
  { id: "paused", label: t("已暂停", "Paused"), include: (routine: Routine) => !routine.enabled },
];
const bySchedule = (a: Routine, b: Routine) => Number(b.enabled) - Number(a.enabled) ||
  (a.nextRunAt || "~").localeCompare(b.nextRunAt || "~") || a.title.localeCompare(b.title);
const nextRun = (routine: Routine) => routine.enabled
  ? routine.nextRunAt ? date(routine.nextRunAt) : t("待调度", "Pending")
  : t("已暂停", "Paused");

async function editRoutine(p: ManagementProps | AgentSectionProps, routine?: Routine) {
  const panel = "agent" in p ? p : undefined;
  const agentId = panel?.agent.id;
  const { outcomes } = routine ? { outcomes: [] } : await api<{ outcomes: Outcome[] }>("outcomes");
  if (panel && !panel.isViewing(routine?.id)) return;
  p.show({
    title: panel
      ? routine ? t("编辑自动化任务", "Edit automation") : t("新建自动化任务", "New automation")
      : routine ? t("编辑例程", "Edit routine") : t("新建例程", "New routine"),
    fields: [
      ...(!routine && !agentId ? [{
        key: "agentId", label: t("助手", "Agent"), type: "select" as const,
        choices: p.w.agents().map((a) => ({ value: a.id, label: a.name })), initial: p.w.agent()?.id,
      }] : []),
      ...(!routine ? [{
        key: "outcomeId", label: t("目标", "Outcome"), type: "select" as const, optional: true,
        choices: [{ value: "", label: t("无", "None") }, ...outcomes.map((o) => ({ value: o.id, label: o.title }))],
      }] : []),
      textField("title", t("名称", "Name"), routine?.title),
      textField("prompt", t("执行指令", "Instructions"), routine?.prompt, true),
      {
        key: "intervalMinutes", label: t("间隔（分钟）", "Interval (minutes)"), type: "number",
        initial: String(routine?.intervalMinutes ?? 60),
      },
    ],
    submit: async ({ title, prompt, intervalMinutes, outcomeId, agentId: selectedAgent }) => {
      const fields = { title, prompt, intervalMinutes: Number(intervalMinutes) };
      const { routine: saved } = routine
        ? await api<{ routine: Routine }>(`routines/${encodeURIComponent(routine.id)}`, "PATCH", fields)
        : await api<{ routine: Routine }>("routines", "POST", { ...fields, agentId: agentId ?? selectedAgent, outcomeId: outcomeId || null });
      p.w.changed();
      if (!routine && panel?.isViewing()) panel.open("automations", saved.id);
    },
  });
}

function toggleRoutine(p: WorkbenchProps, routine: Routine) {
  p.act(async () => {
    await api(`routines/${encodeURIComponent(routine.id)}`, "PATCH", { enabled: !routine.enabled });
    p.w.changed();
  });
}

function RoutineDetails(p: { workbench: ManagementProps | AgentSectionProps; routine: Routine }) {
  const { w, act } = p.workbench;
  const panel = "agent" in p.workbench ? p.workbench : undefined;
  function trigger() {
    const id = p.routine.id;
    act(async () => {
      const { task } = await api<{ task: Task }>(`routines/${encodeURIComponent(id)}/trigger`, "POST");
      w.changed();
      if (panel) {
        if (panel.isViewing(id)) panel.open("tasks", task.id);
      } else {
        location.hash = agentPath(task.agentId, "tasks", task.id);
      }
    });
  }
  return (
    <>
      <div class="detail-meta">
        <CalendarClock size={15} aria-hidden="true" />
        {interval(p.routine.intervalMinutes)}
        <Show when={!panel}><span>{agentName(w, p.routine.agentId)}</span></Show>
      </div>
      <p class="detail-copy">{p.routine.prompt}</p>
      <dl class="routine-times">
        <dt>{t("上次运行", "Last run")}</dt>
        <dd>{p.routine.lastRunAt ? date(p.routine.lastRunAt) : t("尚未运行", "Never run")}</dd>
        <dt>{t("下次运行", "Next run")}</dt>
        <dd>{nextRun(p.routine)}</dd>
      </dl>
      <div class="detail-actions">
        <button type="button" class="primary" disabled={p.workbench.busy} onClick={trigger}>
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
    </>
  );
}

export function AgentRoutines(p: AgentSectionProps) {
  return (
    <>
      <Show when={!p.recordId}>
        <div class="context-section-actions">
          <button type="button" class="primary compact" disabled={p.busy} onClick={() => p.act(() => editRoutine(p))}>
            <Plus size={15} />
            {t("新建自动化任务", "New automation")}
          </button>
        </div>
      </Show>
      <Read source={p.w.revision} load={async () => {
        const id = p.agent.id;
        const { routines } = await api<{ routines: Routine[] }>("routines?agentId=" + encodeURIComponent(id));
        return routines.filter((routine) => routine.agentId === id).sort(bySchedule);
      }}>
        {(rows, loading) => (
          <>
            <div hidden={!!p.recordId}>
              <Collection rows={rows()} groups={routineGroups()}
                text={(routine) => [routine.title, routine.prompt].join(" ")}
                searchLabel={t("搜索自动化任务", "Search automations")}
                empty={t("还没有自动化任务", "No automations yet")} icon={CalendarClock}>
                {(visible) => (
                  <div class="library-list">
                    <For each={visible()}>
                      {(routine) => (
                        <button type="button" class="library-row" onClick={() => p.open("automations", routine.id)}>
                          <span class="schedule-icon" aria-hidden="true"><Repeat2 size={16} /></span>
                          <span class="library-copy">
                            <strong>{routine.title}</strong>
                            <small>{interval(routine.intervalMinutes)} · {nextRun(routine)}</small>
                          </span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </Collection>
            </div>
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
      <PageHeading title={t("例程", "Routines")}>
        <Show when={p.w.agents().length}>
          <button class="primary compact" disabled={p.busy} onClick={() => p.act(() => editRoutine(p))}>
            <Plus size={15} />
            {t("新建例程", "New routine")}
          </button>
        </Show>
      </PageHeading>
      <Read source={p.w.revision} load={async () => (await api<{ routines: Routine[] }>("routines")).routines.sort(bySchedule)}>
        {(rows) => (
          <>
            <Collection rows={rows()} groups={routineGroups()}
              text={(r) => [r.title, r.prompt, agentName(p.w, r.agentId)].join(" ")}
              searchLabel={t("搜索例程", "Search routines")} empty={t("还没有例程", "No routines yet")} icon={CalendarClock}>
              {(visible) => (
                <div class="schedule-list">
                  <div class="schedule-columns list-columns">
                    <span>{t("例程", "Routine")}</span>
                    <span>{t("下次运行", "Next run")}</span>
                    <span>{t("调度", "Schedule")}</span>
                  </div>
                  <For each={visible()}>
                    {(r) => (
                      <div class="schedule-columns schedule-row">
                        <a class="schedule-title" href={path("routines", r.id)}>
                          <span class="schedule-icon"><Repeat2 size={18} /></span>
                          <span class="plan-identity">
                            <strong>{r.title}</strong>
                            <small>{interval(r.intervalMinutes)} · {agentName(p.w, r.agentId)}</small>
                          </span>
                        </a>
                        <span class="next-run">{nextRun(r)}</span>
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
