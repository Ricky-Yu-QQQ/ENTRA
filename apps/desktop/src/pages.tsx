import { For, Show, Switch, Match, createResource, createSignal, type JSX } from "solid-js";
import {
  Activity,
  Bot,
  Boxes,
  CalendarClock,
  Cpu,
  Database,
  Flag,
  ListChecks,
  MonitorSmartphone,
  Moon,
  Palette,
  Plus,
  Sparkles,
} from "lucide-solid";
import type {
  Device,
  DreamRun,
  MemoryItem,
  Message,
  Outcome,
  PairingPayload,
  Routine,
  Skill,
  Task,
  TaskEvent,
} from "@entra/contracts";
import { api } from "./api";
import { language, reduceMotion, setLanguage, setReduceMotion, setTheme, theme, t } from "./preferences";
import { EditDialog, Modal, type ActionForm, type Field } from "./ui";
import type { Workspace } from "./workspace";

export const pages = {
  chat: [Bot, "对话", "Chats"],
  tasks: [ListChecks, "任务", "Tasks"],
  outcomes: [Flag, "目标", "Outcomes"],
  routines: [CalendarClock, "例程", "Routines"],
  memory: [Database, "记忆", "Memory"],
  dream: [Moon, "记忆整理", "Dream"],
  skills: [Sparkles, "技能", "Skills"],
  usage: [Activity, "用量", "Usage"],
  agents: [Boxes, "助手", "Agents"],
  providers: [Cpu, "运行器", "Runners"],
  devices: [MonitorSmartphone, "设备与配对", "Devices"],
  settings: [Palette, "外观", "Appearance"],
} as const;
export type Page = keyof typeof pages;
export const pageLabel = (page: Page) => t(pages[page][1], pages[page][2]);
export function Settings() {
  return (
    <>
      <h1>{pageLabel("settings")}</h1>
      <h3>{t("颜色与动态效果", "Color and motion")}</h3>
      <div class="settings-group">
        <label class="setting">
          <div>
            <strong>{t("主题", "Theme")}</strong>
            <small>{t("选择工作台的配色", "Choose the workspace color scheme")}</small>
          </div>
          <select value={theme()} onChange={(e) => setTheme(e.currentTarget.value)}>
            <option value="dark">{t("深色", "Dark")}</option>
            <option value="light">{t("浅色", "Light")}</option>
            <option value="system">{t("跟随系统", "System")}</option>
          </select>
        </label>
        <label class="setting">
          <div>
            <strong>{t("减少动态效果", "Reduce motion")}</strong>
            <small>{t("减少窗口内的过渡与动画", "Limit transitions and animations")}</small>
          </div>
          <input
            type="checkbox"
            role="switch"
            checked={reduceMotion()}
            onChange={(e) => setReduceMotion(e.currentTarget.checked)}
          />
        </label>
      </div>
      <h3>{t("语言与文本", "Language and text")}</h3>
      <div class="settings-group">
        <label class="setting">
          <div>
            <strong>{t("界面语言", "Language")}</strong>
            <small>{t("用于菜单、按钮和消息提示", "Used for menus, buttons and notices")}</small>
          </div>
          <select value={language()} onChange={(e) => setLanguage(e.currentTarget.value)}>
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </label>
      </div>
    </>
  );
}
function Rows<T>(p: {
  w: Workspace;
  load: () => Promise<T[]>;
  render: (value: T) => JSX.Element;
  match?: (value: T) => boolean;
  empty: string;
}) {
  const [data, { refetch }] = createResource(p.w.revision, async () => {
    try {
      return { rows: await p.load(), error: "" };
    } catch (e) {
      return { rows: [] as T[], error: String(e) };
    }
  });
  return (
    <Show when={data()} fallback={<p class="muted">{t("正在读取…", "Loading…")}</p>}>
      {(result) => (
        <Show
          when={!result().error}
          fallback={
            <p role="alert" class="error">
              {result().error} <button onClick={() => void refetch()}>{t("重试", "Retry")}</button>
            </p>
          }
        >
          <div class="rows">
            <For
              each={result().rows.filter(p.match || (() => true))}
              fallback={<p class="empty-line">{p.empty}</p>}
            >
              {p.render}
            </For>
          </div>
        </Show>
      )}
    </Show>
  );
}
const textField = (key: string, label: string, initial = "", area = false): Field => ({
  key,
  label,
  initial,
  type: area ? "area" : "text",
});
const options = (key: string, label: string, choices: string[], initial?: string): Field => ({
  key,
  label,
  type: "select",
  choices: choices.map((value) => ({ value, label: value })),
  initial,
});
const enc = encodeURIComponent;
export function PageView(p: { page: Page; w: Workspace; openChat(id: string): void }) {
  const w = p.w,
    [form, setForm] = createSignal<ActionForm>(),
    [query, setQuery] = createSignal("");
  const [detail, setDetail] = createSignal<{ title: string; text?: string; qr?: string }>();
  const [busy, setBusy] = createSignal(false);
  const show = (value: ActionForm) => setForm(() => value);
  const agentField = (): Field => ({
    key: "agentId",
    label: t("助手", "Agent"),
    type: "select",
    choices: w.agents().map((a) => ({ value: a.id, label: a.name })),
    initial: w.agent()?.id,
  });
  async function write(resource: string, body?: unknown, method = "POST") {
    await api(resource, method, body);
    w.changed();
  }
  async function act(job: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    try {
      await job();
    } catch (e) {
      w.report(e);
    } finally {
      setBusy(false);
    }
  }
  const action = (name: string, job: () => Promise<void>) => (
    <button disabled={busy()} onClick={() => void act(job)}>
      {name}
    </button>
  );
  const confirm = (title: string, submit: () => Promise<void>) =>
    show({ title, fields: [], confirm: t("确认", "Confirm"), submit });
  const filtered = (value: string) => value.toLocaleLowerCase().includes(query().trim().toLocaleLowerCase());
  const header = (add?: () => void, label?: string) => (
    <div class="page-heading">
      <h1>{pageLabel(p.page)}</h1>
      <Show when={add}>
        <button class="primary compact" onClick={add}>
          <Plus size={15} />
          {label || t("新建", "New")}
        </button>
      </Show>
    </div>
  );
  const search = () => (
    <input
      class="page-search"
      type="search"
      placeholder={t("筛选列表…", "Filter list…")}
      aria-label={t("筛选列表", "Filter list")}
      value={query()}
      onInput={(e) => setQuery(e.currentTarget.value)}
    />
  );
  const row = (title: string, subtitle: string, content?: JSX.Element) => (
    <details class="record">
      <summary>
        <span>
          <strong>{title}</strong>
          <small>{subtitle}</small>
        </span>
      </summary>
      <div class="record-body">{content}</div>
    </details>
  );
  function editMemory(m?: MemoryItem) {
    const a = w.agent();
    const scopes = [
      { value: "user.public", label: t("用户公共记忆", "User memory") },
      ...(a ? [{ value: "agent.private", label: a.name }] : []),
      ...(a?.projectId ? [{ value: "project.shared", label: t("项目共享记忆", "Project memory") }] : []),
    ];
    show({
      title: m ? t("编辑记忆", "Edit memory") : t("新建记忆", "New memory"),
      fields: [
        ...(m ? [] : [{ key: "scope", label: t("范围", "Scope"), type: "select" as const, choices: scopes }]),
        textField("title", t("标题", "Title"), m?.title),
        textField("content", t("内容", "Content"), m?.content, true),
      ],
      submit: (v) =>
        m
          ? write(
              `memories/${enc(m.id)}`,
              { title: v.title, content: v.content, expectedVersion: m.version },
              "PATCH",
            )
          : write("memories", {
              ...v,
              type: "note",
              agentId: a?.id,
              ownerId: v.scope === "user.public" ? "user" : v.scope === "project.shared" ? a?.projectId : a?.id,
            }),
    });
  }
  function editSkill() {
    show({
      title: t("新建技能", "New skill"),
      fields: [
        textField("name", t("名称", "Name")),
        textField("slug", t("短名称", "Slug")),
        textField("description", t("用途", "Description")),
        textField("markdownContent", "SKILL.md", "", true),
      ],
      submit: (v) => write("skills", { ...v, scope: "user.global", ownerId: "user" }),
    });
  }
  function editTask() {
    show({
      title: t("新建任务", "New task"),
      fields: [
        agentField(),
        textField("title", t("标题", "Title")),
        textField("description", t("任务说明", "Instructions"), "", true),
        options("priority", t("优先级", "Priority"), ["low", "medium", "high", "urgent"], "medium"),
      ],
      submit: (v) => write("tasks", v),
    });
  }
  function editOutcome(o?: Outcome) {
    show({
      title: o ? t("编辑目标", "Edit outcome") : t("新建目标", "New outcome"),
      fields: [
        textField("title", t("名称", "Name"), o?.title),
        textField("aim", t("目标说明", "Aim"), o?.aim, true),
        ...(o
          ? [options("status", t("状态", "Status"), ["active", "blocked", "completed", "paused"], o.status)]
          : []),
      ],
      submit: (v) => write(o ? `outcomes/${enc(o.id)}` : "outcomes", v, o ? "PATCH" : "POST"),
    });
  }
  async function editRoutine(r?: Routine) {
    const { outcomes } = await api<{ outcomes: Outcome[] }>("outcomes");
    show({
      title: r ? t("编辑例程", "Edit routine") : t("新建例程", "New routine"),
      fields: [
        ...(r
          ? []
          : [
              agentField(),
              {
                key: "outcomeId",
                label: t("目标", "Outcome"),
                type: "select" as const,
                optional: true,
                choices: [
                  { value: "", label: t("无", "None") },
                  ...outcomes.map((o) => ({ value: o.id, label: o.title })),
                ],
              },
            ]),
        textField("title", t("名称", "Name"), r?.title),
        textField("prompt", t("执行指令", "Instructions"), r?.prompt, true),
        {
          key: "intervalMinutes",
          label: t("间隔（分钟）", "Interval (minutes)"),
          type: "number",
          initial: String(r?.intervalMinutes || 60),
        },
      ],
      submit: (v) =>
        write(
          r ? `routines/${enc(r.id)}` : "routines",
          { ...v, ...(r ? {} : { outcomeId: v.outcomeId || null }), intervalMinutes: Number(v.intervalMinutes) },
          r ? "PATCH" : "POST",
        ),
    });
  }
  const taskButtons = (task: Task) => {
    const path = `tasks/${enc(task.id)}`;
    const canTry = task.attemptCount < task.maxAttempts;
    return (
      <div class="actions">
        {task.status === "CREATED" && action(t("开始", "Start"), () => write(`${path}/start`))}
        {canTry &&
          ["FAILED", "CANCELLED", "WAITING_EXTERNAL"].includes(task.status) &&
          action(t("重试", "Retry"), () => write(`${path}/retry`))}
        {(task.status.startsWith("WAITING_") || (canTry && ["QUEUED", "RETRYING"].includes(task.status))) &&
          action(t("恢复", "Resume"), () => write(`${path}/resume`))}
        {!["COMPLETED", "FAILED", "CANCELLED"].includes(task.status) &&
          action(t("取消任务", "Cancel task"), () => write(`${path}/cancel`))}
        {action(t("时间线", "Timeline"), async () => {
          const { events } = await api<{ events: TaskEvent[] }>(`${path}/events`);
          setDetail({
            title: task.title,
            text: events.map((e) => `${e.createdAt}  ${e.type}`).join("\n") || t("暂无事件", "No events"),
          });
        })}
        {task.conversationId && (
          <button onClick={() => p.openChat(task.conversationId!)}>{t("打开对话", "Open chat")}</button>
        )}
      </div>
    );
  };
  async function pair() {
    const { pairing } = await api<{ pairing: PairingPayload }>("pairing/sessions", "POST", {});
    const QR = await import("qrcode");
    const qr = await QR.toDataURL(JSON.stringify(pairing), { width: 240, margin: 3 });
    setDetail({
      title: t("用 Android 客户端扫码配对", "Scan with the Android client"),
      qr,
      text: `${pairing.tailnetEndpoint} · ${new Date(pairing.expiresAt).toLocaleTimeString()}`,
    });
  }
  return (
    <div class="page-content">
      <Switch>
        <Match when={p.page === "settings"}>
          <Settings />
        </Match>
        <Match when={p.page === "tasks"}>
          {header(editTask)}
          {search()}
          <Rows<Task>
            w={w}
            load={async () => (await api<{ tasks: Task[] }>("tasks")).tasks}
            match={(x) => filtered(x.title + x.status)}
            empty={t("暂无任务", "No tasks yet")}
            render={(x) =>
              row(
                x.title,
                `${x.status} · ${x.priority}`,
                <>
                  <p>{x.description}</p>
                  {x.errorMessage && <p class="error">{x.errorMessage}</p>}
                  {taskButtons(x)}
                </>,
              )
            }
          />
        </Match>
        <Match when={p.page === "outcomes"}>
          {header(() => editOutcome())}
          {search()}
          <Rows<Outcome>
            w={w}
            load={async () => (await api<{ outcomes: Outcome[] }>("outcomes")).outcomes}
            match={(x) => filtered(x.title)}
            empty={t("暂无目标", "No outcomes yet")}
            render={(x) =>
              row(
                x.title,
                x.status,
                <>
                  <p>{x.aim}</p>
                  <p>{x.results.join(" · ")}</p>
                  <button onClick={() => editOutcome(x)}>{t("编辑", "Edit")}</button>
                </>,
              )
            }
          />
        </Match>
        <Match when={p.page === "routines"}>
          {header(() => void act(() => editRoutine()))}
          {search()}
          <Rows<Routine>
            w={w}
            load={async () => (await api<{ routines: Routine[] }>("routines")).routines}
            match={(x) => filtered(x.title)}
            empty={t("暂无例程", "No routines yet")}
            render={(x) =>
              row(
                x.title,
                `${x.intervalMinutes} min · ${x.enabled ? t("已启用", "Enabled") : t("已暂停", "Paused")}`,
                <>
                  <p>{x.prompt}</p>
                  <div class="actions">
                    {action(t("编辑", "Edit"), () => editRoutine(x))}
                    {action(x.enabled ? t("暂停", "Pause") : t("启用", "Enable"), () =>
                      write(`routines/${enc(x.id)}`, { enabled: !x.enabled }, "PATCH"),
                    )}
                    {action(t("立即运行", "Run now"), () => write(`routines/${enc(x.id)}/trigger`))}
                  </div>
                </>,
              )
            }
          />
        </Match>
        <Match when={p.page === "memory"}>
          {header(() => editMemory())}
          {search()}
          <Rows<MemoryItem>
            w={w}
            load={async () => (await api<{ memories: MemoryItem[] }>("memories")).memories}
            match={(x) => filtered(x.title + x.content)}
            empty={t("暂无记忆", "No memories yet")}
            render={(x) =>
              row(
                x.title,
                `${x.scope} · v${x.version}`,
                <>
                  <p>{x.content}</p>
                  <For each={x.sources}>{(s) => <blockquote>{s.quote}</blockquote>}</For>
                  <div class="actions">
                    <button onClick={() => editMemory(x)}>{t("编辑", "Edit")}</button>
                    <button
                      onClick={() =>
                        confirm(`${t("删除记忆", "Delete memory")} · ${x.title}`, () =>
                          write(`memories/${enc(x.id)}?expectedVersion=${x.version}`, undefined, "DELETE"),
                        )
                      }
                    >
                      {t("删除", "Delete")}
                    </button>
                  </div>
                </>,
              )
            }
          />
        </Match>
        <Match when={p.page === "dream"}>
          {header(
            () => void act(() => write("dream/trigger", { agentId: w.agent()?.id, background: false })),
            t("开始整理", "Run now"),
          )}
          <Rows<DreamRun>
            w={w}
            load={async () => (await api<{ runs: DreamRun[] }>("dream/runs")).runs}
            empty={t("暂无整理记录", "No dream runs yet")}
            render={(x) =>
              row(
                new Date(x.startedAt).toLocaleString(),
                `${x.status} · ${x.appliedCount} ${t("项已应用", "applied")}`,
                <For each={x.proposals} fallback={<p>{t("没有记忆变更", "No changes")}</p>}>
                  {(s) => (
                    <p>
                      {s.title} · {s.action}
                      <br />
                      {s.content}
                    </p>
                  )}
                </For>,
              )
            }
          />
        </Match>
        <Match when={p.page === "skills"}>
          {header(editSkill)}
          {search()}
          <Rows<Skill>
            w={w}
            load={async () => (await api<{ skills: Skill[] }>("skills")).skills}
            match={(x) => filtered(x.name + x.slug)}
            empty={t("暂无技能", "No skills yet")}
            render={(x) =>
              row(
                x.name,
                `${x.validationStatus} · v${x.currentVersion}`,
                <>
                  <p>{x.description}</p>
                  <pre>{x.markdownContent}</pre>
                  <div class="actions">
                    {action(t("验证", "Validate"), () => write(`skills/${enc(x.id)}/validate`, {}))}
                    <button
                      onClick={() =>
                        show({
                          title: t("安装到助手", "Install for agent"),
                          fields: [agentField()],
                          submit: (v) => write(`skills/${enc(x.id)}/install`, v),
                        })
                      }
                    >
                      {t("安装", "Install")}
                    </button>
                    {action(t("版本历史", "Versions"), async () => {
                      const { versions } = await api<{ versions: { version: number; markdownContent: string }[] }>(
                        `skills/${enc(x.id)}/versions`,
                      );
                      setDetail({
                        title: x.name,
                        text: versions.map((v) => `v${v.version}\n${v.markdownContent}`).join("\n\n"),
                      });
                    })}
                  </div>
                </>,
              )
            }
          />
        </Match>
        <Match when={p.page === "agents"}>
          {header(() =>
            show({
              title: t("新建助手", "New agent"),
              fields: [
                textField("name", t("名称", "Name")),
                {
                  key: "providerId",
                  label: t("运行器", "Runner"),
                  type: "select",
                  choices: w.providers().map((x) => ({ value: x.id, label: x.name })),
                },
                { ...textField("role", t("角色", "Role")), optional: true },
                {
                  ...textField("workspacePath", t("工作目录（可选）", "Workspace path (optional)")),
                  optional: true,
                },
              ],
              submit: async (v) => {
                await write("agents", {
                  name: v.name,
                  providerId: v.providerId,
                  role: v.role || undefined,
                  workspacePath: v.workspacePath || undefined,
                });
                await w.refresh();
              },
            }),
          )}
          <div class="rows">
            <For each={w.agents()}>
              {(a) =>
                row(
                  a.name,
                  `${a.role} · ${a.providerId}`,
                  <>
                    <p>{a.description || a.workspacePath}</p>
                    <button
                      onClick={() => {
                        w.select("", a.id);
                        p.openChat("");
                      }}
                    >
                      {t("开始对话", "Start chat")}
                    </button>
                  </>,
                )
              }
            </For>
          </div>
        </Match>
        <Match when={p.page === "providers"}>
          {header()}
          <div class="rows">
            <For each={w.providers()}>
              {(r) =>
                row(
                  r.name,
                  r.status,
                  <>
                    <p>
                      {r.kind} · {r.isolationMode}
                    </p>
                    <p>{r.version}</p>
                    <code>
                      {r.command} {r.args.join(" ")}
                    </code>
                  </>,
                )
              }
            </For>
          </div>
        </Match>
        <Match when={p.page === "devices"}>
          {header(() => void act(pair), t("配对设备", "Pair device"))}
          <Rows<Device>
            w={w}
            load={async () => (await api<{ devices: Device[] }>("devices")).devices}
            empty={t("暂无配对设备", "No paired devices")}
            render={(x) =>
              row(
                x.name,
                `${x.platform} · ${x.revoked ? t("已撤销", "Revoked") : t("已授权", "Authorized")}`,
                <>
                  <p>{new Date(x.lastSeenAt).toLocaleString()}</p>
                  {!x.revoked && (
                    <button
                      onClick={() =>
                        confirm(`${t("撤销设备授权", "Revoke device")} · ${x.name}`, () =>
                          write(`devices/${enc(x.id)}`, undefined, "DELETE"),
                        )
                      }
                    >
                      {t("撤销授权", "Revoke access")}
                    </button>
                  )}
                </>,
              )
            }
          />
          <h3>Tailscale</h3>
          <Rows<{ tailnetIp?: string; magicDns?: string; serveTcpActive?: boolean }>
            w={w}
            load={async () => [await api("network/tailscale")]}
            empty=""
            render={(x) => (
              <div class="setting">
                <div>
                  <strong>{x.magicDns || x.tailnetIp || "Tailscale TCP Serve"}</strong>
                  <small>{x.serveTcpActive ? t("已启用", "Enabled") : t("未启用", "Inactive")}</small>
                </div>
                {!x.serveTcpActive && (
                  <button
                    onClick={() =>
                      confirm(t("启用 Tailscale TCP Serve", "Enable Tailscale TCP Serve"), () =>
                        write("network/tailscale/serve"),
                      )
                    }
                  >
                    {t("启用", "Enable")}
                  </button>
                )}
              </div>
            )}
          />
        </Match>
        <Match when={p.page === "usage"}>
          {header()}
          <Rows
            w={w}
            load={async () => {
              const records = [];
              const chats = w.chats();
              for (let i = 0; i < chats.length; i += 6) {
                const group = await Promise.all(
                  chats
                    .slice(i, i + 6)
                    .map(async (c) => ({
                      c,
                      ms: (await api<{ messages: Message[] }>(`conversations/${enc(c.id)}/messages`)).messages,
                    })),
                );
                for (const { c, ms } of group) {
                  const metrics = ms.flatMap((m) => (m.traceMetrics ? [m.traceMetrics] : []));
                  if (metrics.length)
                    records.push({
                      title: c.title,
                      inputs: metrics.reduce((a, m) => a + m.inputTokens, 0),
                      outputs: metrics.reduce((a, m) => a + m.outputTokens, 0),
                      cached: metrics.reduce((a, m) => a + m.cachedInputTokens, 0),
                    });
                }
              }
              return records;
            }}
            empty={t("暂无已计量的对话", "No metered conversations yet")}
            render={(x) => (
              <div class="setting">
                <strong>{x.title}</strong>
                <small>
                  {t("输入", "Input")} {x.inputs} · {t("输出", "Output")} {x.outputs} · {t("已缓存", "Cached")}{" "}
                  {x.cached}
                </small>
              </div>
            )}
          />
        </Match>
      </Switch>
      <Show when={form()} keyed>
        {(f) => <EditDialog form={f} close={() => setForm(undefined)} />}
      </Show>
      <Show when={detail()}>
        {(d) => (
          <Modal title={d().title} close={() => setDetail(undefined)}>
            {d().qr && <img class="qr" alt={t("设备配对码", "Device pairing code")} src={d().qr} />}
            <pre class="preview">{d().text}</pre>
          </Modal>
        )}
      </Show>
    </div>
  );
}
