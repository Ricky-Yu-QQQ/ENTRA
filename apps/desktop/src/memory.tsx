import { For, Show, createSignal } from "solid-js";
import { Select } from "./select";
import {
  BookOpen,
  ChevronRight,
  Database,
  FileText,
  Link2,
  Moon,
  Play,
  Plus,
  Quote,
  RefreshCw,
} from "./icons";
import {
  DreamRunDiagnosticSchema,
  type Agent,
  type DreamProposal,
  type DreamRun,
  type IsolatedRunErrorCategory,
  type IsolatedRunTerminationCause,
  type MemoryItem,
  type MemoryScope,
  type MemoryType,
} from "@entra/contracts";
import { api, ApiError } from "./api";
import { t } from "./preferences";
import { IconButton, Modal, options, textField } from "./ui";
import {
  Collection,
  Facts,
  PanelRecord,
  Read,
  agentName,
  date,
  path,
  type AgentSectionProps,
} from "./workbench";
import type { Workspace } from "./workspace";

function memoryScopes(a: Agent) {
  return (["agent.private", "project.shared", "user.public"] as const).filter(
    (scope) => a.memoryScopes.includes(scope) && (scope !== "project.shared" || a.projectId),
  );
}
export const scopeName = (scope: MemoryScope | "user.global") =>
  ({
    "user.public": t("用户公共", "User memory"),
    "user.global": t("用户全局", "Global"),
    "project.shared": t("项目共享", "Project"),
    "agent.private": t("助手私有", "Private"),
  })[scope];
const types = ["note", "profile", "log", "outcome_ref"] as const;
const typeName = (type: MemoryType) =>
  ({
    note: t("笔记", "Note"),
    profile: t("偏好与资料", "Profile"),
    log: t("日志", "Log"),
    outcome_ref: t("目标记录", "Outcome reference"),
  })[type];
const editorName = (v: MemoryItem["editedBy"]) =>
  ({ user: t("用户", "User"), agent: t("助手", "Agent"), dream: t("记忆整理", "Consolidation") })[v];
function ownerName(w: Workspace, m: Pick<MemoryItem, "scope" | "ownerId">) {
  if (m.scope === "agent.private") return agentName(w, m.ownerId);
  if (m.scope !== "project.shared") return scopeName(m.scope);
  if (!/^workspace-[0-9a-f]{64}$/u.test(m.ownerId)) return m.ownerId;
  const agent = w.agents().find((a) => a.projectId === m.ownerId);
  if (!agent) return scopeName(m.scope);
  const directory = agent.workspacePath.split(/[\\/]/u).filter(Boolean).at(-1);
  return directory && directory !== agent.id
    ? directory
    : t(agent.name + "的工作区", agent.name + "'s workspace");
}

export function AgentMemory(p: AgentSectionProps) {
  function edit(m?: MemoryItem) {
    const agent = p.agent;
    const scopes = memoryScopes(agent);
    p.show({
      title:
        (m ? t("编辑记忆", "Edit memory") : t("新建记忆", "New memory")) +
        " · " +
        (m && m.scope !== "agent.private" ? scopeName(m.scope) : agent.name),
      fields: [
        ...(m
          ? []
          : [
              {
                key: "place",
                type: "select" as const,
                label: t("保存范围", "Save to"),
                initial: scopes[0],
                choices: scopes.map((scope) => ({ value: scope, label: scopeName(scope) })),
              },
            ]),
        options("type", t("类型", "Type"), [...types], typeName, m?.type ?? "note"),
        textField("title", t("标题", "Title"), m?.title),
        textField("content", t("内容", "Content"), m?.content, true),
      ],
      submit: async (v) => {
        const body = { type: v.type, title: v.title.trim(), content: v.content.trim() };
        try {
          if (m)
            await api("memories/" + encodeURIComponent(m.id), "PATCH", {
              ...body,
              agentId: agent.id,
              expectedVersion: m.version,
            });
          else {
            const scope = v.place;
            const ownerId =
              scope === "agent.private" ? agent.id : scope === "project.shared" ? agent.projectId : "user";
            const result = await api<{ memory: MemoryItem }>("memories", "POST", {
              ...body,
              scope,
              ownerId,
              agentId: agent.id,
            });
            if (p.isViewing()) p.open("memory", result.memory.id);
          }
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) {
            p.w.changed();
            throw Error(
              t(
                "这条记忆已有新版本。关闭编辑框后可以查看最新内容。",
                "A newer version is available. Close the editor to review it.",
              ),
            );
          }
          throw e;
        }
        p.w.changed();
      },
    });
  }
  function remove(m: MemoryItem) {
    const agentId = p.agent.id;
    p.show({
      title: t("删除记忆", "Delete memory") + " · " + m.title,
      fields: [],
      confirm: t("删除", "Delete"),
      submit: async () => {
        try {
          await api(
            "memories/" +
              encodeURIComponent(m.id) +
              "?expectedVersion=" +
              m.version +
              "&agentId=" +
              encodeURIComponent(agentId),
            "DELETE",
          );
        } catch (e) {
          p.w.changed();
          throw e;
        }
        if (p.isViewing(m.id)) p.open("memory");
        p.w.changed();
      },
    });
  }
  return (
    <>
      <Show when={!p.recordId}>
        <div class="context-section-actions">
          <IconButton icon={RefreshCw} label={t("刷新记忆", "Refresh memory")} onClick={p.w.changed} />
          <button type="button" class="primary compact" disabled={!memoryScopes(p.agent).length} onClick={() => edit()}>
            <Plus size={15} />
            {t("新建记忆", "New memory")}
          </button>
        </div>
      </Show>
      <Read
        cache={p.w.remoteRecords.entry(p.agent.id, "memories")}
        source={p.w.revision}
        load={async () =>
          (await api<{ memories: MemoryItem[] }>("memories?agentId=" + encodeURIComponent(p.agent.id)))
            .memories
        }
      >
        {(rows, loading) => (
          <>
            <div hidden={!!p.recordId}>
              <Collection
                rows={rows()}
                defaultGroup={memoryScopes(p.agent)[0] ?? "agent.private"}
                groups={memoryScopes(p.agent).map((id) => ({
                  id,
                  label: scopeName(id),
                  include: (m: MemoryItem) => m.scope === id,
                }))}
                text={(m) =>
                  [
                    m.title,
                    m.content,
                    ownerName(p.w, m),
                    typeName(m.type),
                    ...m.sources.map((s) => s.quote),
                  ].join(" ")
                }
                searchLabel={t("搜索记忆", "Search memory")}
                icon={Database}
                empty={t("还没有保存的记忆", "No saved memories yet")}
              >
                {(visible) => (
                  <div class="library-list">
                    <For each={visible()}>
                      {(m) => (
                        <button type="button" class="library-row" onClick={() => p.open("memory", m.id)}>
                          <span class="record-icon">
                            <BookOpen size={18} />
                          </span>
                          <span class="library-copy">
                            <strong>{m.title}</strong>
                            <Show when={m.content.trim() !== m.title.trim()}>
                              <span>{m.content}</span>
                            </Show>
                            <small>
                              {typeName(m.type)} · {scopeName(m.scope)}
                              {m.scope !== "user.public" && " · " + ownerName(p.w, m)}
                            </small>
                          </span>
                          <span class="row-tail">
                            <time>{date(m.updatedAt)}</time>
                            <small>v{m.version}</small>
                          </span>
                          <ChevronRight class="row-chevron" size={15} />
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </Collection>
            </div>
            <PanelRecord id={p.recordId} rows={rows()} loading={loading()} title={(m) => m.title}>
              {(m) => (
                <>
                  <Facts
                    entries={[
                      [t("范围", "Scope"), scopeName(m().scope)],
                      [t("归属", "Owner"), ownerName(p.w, m())],
                      [t("类型", "Type"), typeName(m().type)],
                      [t("最后编辑", "Last edit"), editorName(m().editedBy) + " · v" + m().version],
                    ]}
                  />
                  <p class="record-prose">{m().content}</p>
                  <Show when={m().sources.length}>
                    <h3>{t("来源证据", "Sources")}</h3>
                    <For each={m().sources}>
                      {(s) => (
                        <div class="evidence">
                          <Quote size={15} />
                          <div>
                            <blockquote>{s.quote}</blockquote>
                            <Show
                              when={p.w
                                .chats()
                                .find((c) => c.id === s.transcriptId && c.agentId === p.agent.id)}
                            >
                              {(c) => (
                                <a href={path("chat", c().id)} onClick={(event) => { event.preventDefault(); p.openChat(c().id); }}>
                                  <Link2 size={13} />
                                  {c().title}
                                </a>
                              )}
                            </Show>
                            <small>{date(s.recordedAt)}</small>
                          </div>
                        </div>
                      )}
                    </For>
                  </Show>
                  <div class="detail-actions">
                    <button class="primary" onClick={() => edit(m())}>
                      {t("编辑记忆", "Edit memory")}
                    </button>
                    <button class="danger-text" onClick={() => remove(m())}>
                      {t("删除记忆", "Delete memory")}
                    </button>
                  </div>
                </>
              )}
            </PanelRecord>
          </>
        )}
      </Read>
    </>
  );
}

type Proposal = DreamProposal & { createdMemoryId?: string };
type Run = Omit<DreamRun, "proposals"> & { proposals: Proposal[] };
const triggerName = (v: DreamRun["trigger"]) =>
  ({
    manual: t("手动整理", "Manual"),
    schedule: t("定时整理", "Scheduled"),
    event: t("对话后整理", "After conversation"),
  })[v];
const runState = (v: DreamRun["status"]) =>
  ({
    running: t("整理中", "Running"),
    completed: t("已完成", "Completed"),
    failed: t("失败", "Failed"),
    cancelled: t("已取消", "Cancelled"),
  })[v] ?? t("失败", "Failed");
const actionName = (v: Proposal["action"]) =>
  ({ create: t("新建", "Create"), update: t("更新", "Update"), delete: t("删除", "Delete") })[v];
const runTitle = (r: Run) => triggerName(r.trigger) + " · " + date(r.startedAt);
const auditReasons: Record<string, readonly [string, string]> = {
  invalid_proposal: ["变更内容不完整", "Incomplete proposal"],
  unverified_evidence: ["无法在来源对话中确认引文", "The cited text could not be verified"],
  temporary_request: ["来源是一次性要求", "The source was a one-time request"],
  unsupported_completion: ["来源尚未确认工作已完成", "The source does not confirm completion"],
  private_scope_promotion: ["来源记忆仅对原助手可见", "The source memory is private to its agent"],
  scope_mismatch: ["目标与来源的可见范围不同", "The source and destination scopes differ"],
  scope_not_authorized: ["助手无权写入这个范围", "The agent cannot write to this scope"],
  source_memory_not_authorized: ["助手无权读取引用的记忆", "The cited memory is outside this scope"],
  unexpected_target: ["新建建议引用了已有目标", "A creation proposal specified an existing target"],
  user_precedence: ["保留了用户已记录的同主题记忆", "An existing user-authored memory takes precedence"],
  target_memory_not_found: ["目标记忆已被移除", "The target memory no longer exists"],
  user_edited: ["保留了用户编辑的内容", "The user's edit was preserved"],
  version_conflict: ["目标记忆已有新版本", "The target memory has a newer version"],
  unsupported_mutation_evidence: ["来源不足以支持这项变更", "The source does not support this change"],
  shared_text_not_in_evidence: [
    "共享内容未出现在来源引文中",
    "The shared text does not appear in the cited evidence",
  ],
  run_failed: ["本次整理执行失败", "The consolidation run failed"],
  daemon_restarted: ["daemon_restarted", "daemon_restarted"],
  run_cancelled: ["本次整理已取消", "The consolidation run was cancelled"],
  isolated_non_zero_exit: ["隔离执行以非零状态退出", "Isolated run exited with non-zero status"],
  isolated_signal_terminated: ["隔离执行被信号终止", "Isolated run was terminated by a signal"],
  isolated_timeout: ["隔离执行超时", "Isolated run timed out"],
  isolated_cancelled: ["隔离执行已取消", "Isolated run was cancelled"],
  isolated_output_limit_exceeded: ["隔离执行输出超出限制", "Isolated run exceeded the output limit"],
  isolated_invalid_output: ["隔离执行返回无效结果", "Isolated run returned an invalid response"],
  isolated_unknown: ["隔离执行异常中断", "Isolated run ended with an unknown error"],
};
const auditReason = (key: string) =>
  Object.hasOwn(auditReasons, key)
    ? t(...auditReasons[key])
    : t("本次整理执行失败", "The consolidation run failed");

const categoryLabels: Record<IsolatedRunErrorCategory, readonly [string, string]> = {
  non_zero_exit: ["非零退出", "Non-zero exit"],
  signal_terminated: ["信号终止", "Terminated by signal"],
  timeout: ["超时", "Timeout"],
  cancelled: ["主动取消", "Cancelled"],
  output_limit_exceeded: ["输出超限", "Output limit exceeded"],
  invalid_output: ["输出无效", "Invalid output"],
  unknown: ["未知", "Unknown"],
};
const terminationCauseLabels: Record<IsolatedRunTerminationCause, readonly [string, string]> = {
  timeout: ["超时", "Timeout"],
  cancelled: ["主动取消", "Cancelled"],
  output_limit_exceeded: ["输出超限", "Output limit exceeded"],
};
function diagnosticEntries(raw: unknown): [string, string][] {
  const parsed = DreamRunDiagnosticSchema.safeParse(raw);
  if (!parsed.success) return [];
  const d = parsed.data;
  const entries: [string, string][] = [
    [t("错误分类", "Error category"), t(...categoryLabels[d.category])],
    [
      t("退出码", "Exit code"),
      d.exitCodeMissing || d.exitCode === null ? t("缺失", "Missing") : String(d.exitCode),
    ],
    [
      t("终止信号", "Signal"),
      d.signalUnknown
        ? t("未知信号", "Unknown signal")
        : d.signalMissing || d.signal === null
          ? t("缺失", "Missing")
          : d.signal,
    ],
  ];
  if (d.firstTerminationCause !== null) {
    entries.push([
      t("首个终止原因", "First termination cause"),
      t(...terminationCauseLabels[d.firstTerminationCause]),
    ]);
  }
  return entries;
}
function launchErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return t("无权发起这次记忆整理", "Not authorized to start consolidation");
    if (error.status === 404) return t("找不到目标助手或来源对话", "Target agent or conversation not found");
    if (error.status === 409) {
      if (error.message === "已有整理任务正在运行" || error.message === "A consolidation run is already active") {
        return t("已有整理任务正在运行", "A consolidation run is already active");
      }
      if (error.message === "Dot manages its own memory") {
        return t("该助手自行管理记忆", "This agent manages its own memory");
      }
      return t("当前配置暂不支持发起记忆整理", "Memory consolidation is unavailable for this configuration");
    }
  }
  return t("启动记忆整理失败，请稍后重试", "Failed to start consolidation. Please try again.");
}

function DreamLauncher(p: { w: Workspace; agent: Agent; close(): void; started(id: string): void }) {
  const destinations = () => memoryScopes(p.agent);
  const [scope, setScope] = createSignal<MemoryScope | undefined>(destinations()[0]),
    [chat, setChat] = createSignal("");
  const [pending, setPending] = createSignal(false),
    [error, setError] = createSignal("");
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending() || !scope()) return;
    setPending(true);
    setError("");
    try {
      const { run } = await api<{ run: Run }>(
        "agents/" + encodeURIComponent(p.agent.id) + "/dream/runs",
        "POST",
        {
          scope: scope(),
          conversationId: chat() || undefined,
          background: true,
        },
      );
      p.started(run.id);
    } catch (e) {
      setError(launchErrorMessage(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Modal
      title={t("开始整理", "Start consolidation") + " · " + p.agent.name}
      close={() => {
        if (!pending()) p.close();
      }}
    >
      <form onSubmit={submit}>
        <div class="field">
          {t("写入范围", "Save memories to")}
          <Select label={t("写入范围", "Save memories to")} value={scope()}
            options={destinations().map((value) => ({ value, label: scopeName(value) }))}
            change={(value) => setScope(destinations().find((scope) => scope === value))} />
        </div>
        <div class="field">
          {t("来源对话", "Source conversation")}
          <Select label={t("来源对话", "Source conversation")} value={chat()} change={setChat}
            options={[{ value: "", label: t("此助手的全部近期对话", "All recent conversations for this agent") },
              ...p.w.chats().filter((c) => c.agentId === p.agent.id &&
                (c.projectId ?? null) === (p.agent.projectId ?? null)).map((c) => ({ value: c.id, label: p.w.chatTitle(c) }))]} />
        </div>
        <Show when={error()}>
          <p class="error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="form-footer">
          <button type="button" onClick={p.close} disabled={pending()}>
            {t("取消", "Cancel")}
          </button>
          <button class="primary" disabled={pending() || !scope()}>
            {t("开始整理", "Start consolidation")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function AgentDream(p: AgentSectionProps) {
  const [launch, setLaunch] = createSignal(false);
  return (
    <>
      <Show when={!p.recordId}>
        <div class="context-section-actions">
          <IconButton icon={RefreshCw} label={t("刷新整理记录", "Refresh runs")} onClick={p.w.changed} />
          <button type="button" class="primary compact"
            disabled={!memoryScopes(p.agent).length} onClick={() => setLaunch(true)}>
            <Play size={14} />
            {t("开始整理", "Start consolidation")}
          </button>
        </div>
      </Show>
      <Read
        cache={p.w.remoteRecords.entry(p.agent.id, "dream")}
        source={p.w.revision}
        load={async () =>
          (await api<{ runs: Run[] }>("agents/" + encodeURIComponent(p.agent.id) + "/dream/runs")).runs
        }
        missingEndpoint={t(
          "当前守护进程还不支持按助手查看整理记录。更新后可重试。",
          "Update the daemon to view this agent’s consolidation history.",
        )}
        pollWhile={(rows) => rows.some((r) => r.status === "running")}
      >
        {(rows, loading) => (
          <>
            <div hidden={!!p.recordId}>
              <Collection
                rows={rows()}
                groups={[
                  {
                    id: "changed",
                    label: t("有变更", "With changes"),
                    include: (r: Run) => r.appliedCount > 0,
                  },
                  {
                    id: "review",
                    label: t("有未采纳项", "With rejections"),
                    include: (r: Run) => r.rejectedCount > 0,
                  },
                  { id: "failed", label: t("失败", "Failed"), include: (r: Run) => r.status === "failed" },
                  { id: "cancelled", label: t("已取消", "Cancelled"), include: (r: Run) => r.status === "cancelled" },
                ]}
                text={(r) =>
                  [
                    runTitle(r),
                    runState(r.status),
                    r.agentId ? agentName(p.w, r.agentId) : "",
                    ...r.proposals.map((s) => s.title),
                  ].join(" ")
                }
                icon={Moon}
                empty={t("还没有整理记录", "No consolidation runs yet")}
                searchLabel={t("搜索整理记录", "Search runs")}
              >
                {(visible) => (
                  <div class="run-list">
                    <For each={visible()}>
                      {(r) => (
                        <button type="button" class="library-row" onClick={() => p.open("dream", r.id)}>
                          <span class="run-marker">
                            <Moon size={17} />
                          </span>
                          <span class="library-copy">
                            <strong>{runTitle(r)}</strong>
                            <small>
                              {r.agentId && agentName(p.w, r.agentId) + " · "}
                              {t("来源对话", "Conversations")} {r.transcriptCount} · {t("已应用", "Applied")}{" "}
                              {r.appliedCount} · {t("未采纳", "Rejected")} {r.rejectedCount}
                            </small>
                          </span>
                          <span
                            class={
                              "semantic " +
                              (r.status === "completed"
                                ? "good"
                                : r.status === "failed"
                                  ? "bad"
                                  : r.status === "cancelled"
                                    ? "warn"
                                    : "accent")
                            }
                          >
                            {runState(r.status)}
                          </span>
                          <ChevronRight class="row-chevron" size={15} />
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </Collection>
            </div>
            <PanelRecord rows={rows()} loading={loading()} id={p.recordId} title={runTitle}>
              {(r) => (
                <>
                  <Facts
                    entries={[
                      [t("状态", "Status"), runState(r().status)],
                      [
                        t("写入范围", "Save memories to"),
                        r().scope ? scopeName(r().scope!) : t("当时可用的范围", "Authorized scopes"),
                      ],
                      [t("来源对话", "Conversations"), r().transcriptCount],
                      [t("已应用", "Applied"), r().appliedCount],
                      [t("未采纳", "Rejected"), r().rejectedCount],
                      ...diagnosticEntries(r().diagnostic),
                    ]}
                  />
                  <Show when={r().failureReason}>
                    <p class="error">{auditReason(r().failureReason!)}</p>
                  </Show>
                  <h3>{t("记忆变更", "Memory changes")}</h3>
                  <For
                    each={r().proposals}
                    fallback={
                      <p class="muted">
                        {r().status === "running"
                          ? t("正在核对来源对话…", "Reviewing source conversations…")
                          : t("本次没有记忆变更", "No memory changes in this run")}
                      </p>
                    }
                  >
                    {(s) => (
                      <section class="proposal">
                        <div class="subhead">
                          <strong>{s.title || actionName(s.action)}</strong>
                          <span class={"semantic " + (s.applied ? "good" : "warn")}>
                            {actionName(s.action)} ·{" "}
                            {s.applied ? t("已应用", "Applied") : t("未采纳", "Rejected")}
                          </span>
                        </div>
                        <small class="proposal-scope" title={s.ownerId}>
                          {scopeName(s.scope)}
                          {s.scope !== "user.public" && " · " + ownerName(p.w, s)}
                        </small>
                        <Show when={s.content && s.content.trim() !== s.title.trim()}>
                          <p class="record-prose">{s.content}</p>
                        </Show>
                        <Show when={s.evidenceQuote}>
                          <blockquote>{s.evidenceQuote}</blockquote>
                        </Show>
                        <Show when={s.rejectionReason}>
                          <p class="muted">{auditReason(s.rejectionReason!)}</p>
                        </Show>
                        <div class="detail-actions">
                          <Show
                            when={p.w
                              .chats()
                              .some((c) => c.id === s.evidenceTranscriptId && c.agentId === p.agent.id)}
                          >
                            <a href={path("chat", s.evidenceTranscriptId)}
                              onClick={(event) => { event.preventDefault(); p.openChat(s.evidenceTranscriptId); }}>
                              <Link2 size={14} />
                              {t("来源对话", "Source conversation")}
                            </a>
                          </Show>
                          <Show
                            when={
                              s.applied && s.action !== "delete" && (s.createdMemoryId || s.targetMemoryId)
                            }
                          >
                            {(id) => (
                              <button type="button" onClick={() => p.open("memory", id())}>
                                <FileText size={14} />
                                {t("查看记忆", "View memory")}
                              </button>
                            )}
                          </Show>
                        </div>
                      </section>
                    )}
                  </For>
                </>
              )}
            </PanelRecord>
          </>
        )}
      </Read>
      <Show when={launch()}>
        <DreamLauncher
          w={p.w}
          agent={p.agent}
          close={() => setLaunch(false)}
          started={(id) => {
            setLaunch(false);
            p.w.changed();
            if (p.isViewing()) p.open("dream", id);
          }}
        />
      </Show>
    </>
  );
}
