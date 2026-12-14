import { For, Show, createSignal } from "solid-js";
import { Select } from "./select";
import { Blocks, BookOpen, Check, ChevronRight, Download, History, Plus, RefreshCw, X } from "./icons";
import type { Skill } from "@entra/contracts";
import { api, ApiError } from "./api";
import { Markdown } from "./markdown";
import { scopeName } from "./memory";
import { t } from "./preferences";
import { IconButton, textField } from "./ui";
import {
  Collection,
  Facts,
  PanelRecord,
  Read,
  date,
  type AgentSectionProps,
} from "./workbench";

type Version = Pick<Skill, "markdownContent" | "validationStatus"> & { version: number; createdAt: string };
const validity = (v: Skill["validationStatus"]) =>
  ({
    candidate: t("待验证", "Candidate"),
    verified: t("已验证", "Verified"),
    rejected: t("未通过", "Failed validation"),
  })[v];
function Status(p: { value: Skill["validationStatus"] }) {
  return (
    <span class={"semantic " + { candidate: "warn", verified: "good", rejected: "bad" }[p.value]}>
      {validity(p.value)}
    </span>
  );
}
function SkillDetails(p: AgentSectionProps & { skill: Skill; edit(s: Skill): void }) {
  const [tab, setTab] = createSignal("guide");
  const [validation, setValidation] = createSignal<{ version: number; passed: boolean; details: string }>();
  const base = "agents/" + encodeURIComponent(p.agent.id) + "/skills/" + encodeURIComponent(p.skill.id);
  const installed = () => p.skill.installedAgentIds.includes(p.agent.id);
  function validate() {
    const version = p.skill.currentVersion;
    p.show({
      title: t("验证技能", "Validate skill"),
      fields: [
        { ...textField("samplePrompt", t("测试指令（可选）", "Sample prompt (optional)")), optional: true },
        {
          ...textField("expectedKeyword", t("预期关键词（可选）", "Expected keyword (optional)")),
          optional: true,
        },
      ],
      confirm: t("开始验证", "Run validation"),
      submit: async (v) => {
        const result = await api<{ skill: Skill; passed: boolean; details: string }>(
          base + "/validate",
          "POST",
          {
            samplePrompt: v.samplePrompt.trim() || undefined,
            expectedKeyword: v.expectedKeyword.trim() || undefined,
          },
        );
        setValidation({
          version: result.skill?.currentVersion ?? version,
          passed: result.passed,
          details: result.details,
        });
        p.w.changed();
      },
    });
  }
  async function assign() {
    await api(base + "/installation", installed() ? "DELETE" : "POST");
    p.w.changed();
  }
  return (
    <>
      <p class="record-prose">{p.skill.description}</p>
      <div class="detail-meta">
        <Status value={p.skill.validationStatus} />
        <span>{scopeName(p.skill.scope)}</span>
        <span>v{p.skill.currentVersion}</span>
      </div>
      <div class="detail-actions">
        <button class="primary" disabled={p.busy} onClick={() => p.act(assign)}>
          {installed() ? <X size={14} /> : <Download size={14} />}
          {installed()
            ? t("从此助手移除", "Remove from this agent")
            : t("安装到此助手", "Install for this agent")}
        </button>
        <button onClick={() => p.edit(p.skill)}>
          {p.skill.scope === "agent.private"
            ? t("编辑技能", "Edit skill")
            : t("编辑共享技能", "Edit shared skill")}
        </button>
        <button onClick={validate}>{t("验证技能", "Validate skill")}</button>
        <Show when={p.skill.sourceTaskId}>
          {(id) => (
            <button type="button" onClick={() => p.open("tasks", id())}>
              {t("来源任务", "Source task")}
              <ChevronRight size={13} />
            </button>
          )}
        </Show>
      </div>
      <Show when={validation()?.version === p.skill.currentVersion && validation()}>
        {(result) => (
          <p class={"validation-result " + (result().passed ? "good" : "bad")} role="status">
            {result().passed
              ? t("技能结构和测试条件已通过", "Structure and sample checks passed")
              : result().details}
          </p>
        )}
      </Show>
      <div class="view-tabs" role="group" aria-label={t("技能详情", "Skill details")}>
        <button aria-pressed={tab() === "guide"} onClick={() => setTab("guide")}>
          <BookOpen size={14} />
          SKILL.md
        </button>
        <button aria-pressed={tab() === "versions"} onClick={() => setTab("versions")}>
          <History size={14} />
          {t("版本历史", "Versions")}
        </button>
      </div>
      <Show when={tab() === "guide"}>
        <div class="skill-document">
          <Markdown text={p.skill.markdownContent} report={p.w.report} />
        </div>
        <Facts
          entries={[
            [t("已检索", "Retrieved"), p.skill.metrics.retrievedCount],
            [t("已加载", "Loaded"), p.skill.metrics.loadedCount],
            [t("已使用", "Used"), p.skill.metrics.usedCount],
            [t("执行成功", "Succeeded"), p.skill.metrics.succeededCount],
          ]}
        />
      </Show>
      <Show when={tab() === "versions"}>
        <Read
          cache={p.w.remoteRecords.entry(p.skill.id, "versions")}
          source={() => p.skill.id + "/" + p.skill.currentVersion + "/" + p.w.revision()}
          load={async () =>
            (await api<{ versions: Version[] }>(base + "/versions")).versions.sort(
              (a, b) => b.version - a.version,
            )
          }
        >
          {(versions) => (
            <div class="version-history">
              <For each={versions()}>
                {(v) => (
                  <details>
                    <summary>
                      <History size={14} />
                      <strong>v{v.version}</strong>
                      <Status value={v.validationStatus} />
                      <time>{date(v.createdAt)}</time>
                    </summary>
                    <pre>{v.markdownContent}</pre>
                  </details>
                )}
              </For>
            </div>
          )}
        </Read>
      </Show>
    </>
  );
}
export function AgentSkills(p: AgentSectionProps) {
  const agentId = p.agent.id,
    base = "agents/" + encodeURIComponent(agentId) + "/skills";
  const scopes = () =>
    (["agent.private", "project.shared", "user.global"] as const).filter(
      (s) => p.agent.skillScopes.includes(s) && (s !== "project.shared" || p.agent.projectId),
    );
  const [status, setStatus] = createSignal("");
  function edit(s?: Skill) {
    const agent = p.agent;
    p.show({
      title:
        (s ? t("编辑技能", "Edit skill") : t("新建技能", "New skill")) +
        " · " +
        (s && s.scope !== "agent.private" ? scopeName(s.scope) : agent.name),
      fields: [
        textField("name", t("名称", "Name"), s?.name),
        ...(s
          ? []
          : [
              textField(
                "slug",
                t("短名称（小写英文、数字和连字符）", "Slug (lowercase letters, digits and hyphens)"),
              ),
              {
                key: "place",
                type: "select" as const,
                label: t("保存范围", "Save to"),
                initial: scopes()[0],
                choices: scopes().map((scope) => ({ value: scope, label: scopeName(scope) })),
              },
            ]),
        textField("description", t("用途", "Description"), s?.description),
        textField("markdownContent", "SKILL.md", s?.markdownContent, true),
      ],
      submit: async (v) => {
        const scope = s?.scope ?? v.place;
        const ownerId =
          s?.ownerId ??
          (scope === "agent.private" ? agentId : scope === "project.shared" ? agent.projectId : "user");
        let result;
        try {
          result = await api<{ skill: Skill }>(
            base + "?expectedVersion=" + (s?.currentVersion ?? 0),
            "POST",
            {
              slug: s?.slug ?? v.slug.trim(),
              scope,
              ownerId,
              name: v.name.trim(),
              description: v.description.trim(),
              markdownContent: v.markdownContent,
            },
          );
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) {
            p.w.changed();
            throw Error(
              s
                ? t(
                    "技能已有新版本。关闭编辑框后重新查看。",
                    "A newer version is available. Reopen the editor to review it.",
                  )
                : t(
                    "此范围已使用这个短名称。请选择另一个短名称。",
                    "This slug already exists in this scope.",
                  ),
            );
          }
          throw e;
        }
        p.w.changed();
        if (p.isViewing(s?.id)) p.open("skills", result.skill.id);
      },
    });
  }
  return (
    <>
      <Show when={!p.recordId}>
        <div class="context-section-actions">
          <Select label={t("验证状态", "Validation status")} value={status()} change={setStatus}
            options={[{ value: "", label: t("全部状态", "All statuses") },
              ...(["candidate", "verified", "rejected"] as const).map((value) => ({ value, label: validity(value) }))]} />
          <IconButton icon={RefreshCw} label={t("刷新技能", "Refresh skills")} onClick={p.w.changed} />
          <button type="button" class="primary compact" disabled={!scopes().length} onClick={() => edit()}>
            <Plus size={15} />
            {t("新建技能", "New skill")}
          </button>
        </div>
      </Show>
      <Read
        cache={p.w.remoteRecords.entry(p.agent.id, "skills")}
        source={p.w.revision}
        load={async () => (await api<{ skills: Skill[] }>(base)).skills}
        missingEndpoint={t(
          "当前守护进程还不支持按助手管理技能。更新后可重试。",
          "Update the daemon to manage this agent’s skills.",
        )}
      >
        {(rows, loading) => (
          <>
            <div hidden={!!p.recordId}>
              <Collection
                rows={rows().filter((s) => !status() || s.validationStatus === status())}
                defaultGroup="mine"
                groups={[
                  {
                    id: "mine",
                    label: t("此助手的技能", "Agent skills"),
                    include: (s) => s.scope === "agent.private" || s.installedAgentIds.includes(agentId),
                  },
                  {
                    id: "installed",
                    label: t("已安装", "Installed"),
                    include: (s) => s.installedAgentIds.includes(agentId),
                  },
                  {
                    id: "shared",
                    label: t("共享技能", "Shared skills"),
                    include: (s) => s.scope !== "agent.private",
                  },
                ]}
                text={(s) => [s.name, s.slug, s.description, validity(s.validationStatus)].join(" ")}
                searchLabel={t("搜索技能", "Search skills")}
                empty={
                  status()
                    ? t("此状态下没有技能", "No skills with this status")
                    : t("此助手还没有技能", "This agent has no skills yet")
                }
                icon={Blocks}
              >
                {(visible) => (
                  <div class="skill-grid">
                    <For each={visible()}>
                      {(s) => (
                        <button type="button" class="skill-tile" onClick={() => p.open("skills", s.id)}>
                          <span class="subhead">
                            <span class="record-icon">
                              <Blocks size={19} />
                            </span>
                            <Status value={s.validationStatus} />
                          </span>
                          <strong>{s.name}</strong>
                          <span class="skill-tile-description">{s.description}</span>
                          <span class="skill-tile-footer">
                            <span>
                              {scopeName(s.scope)} · v{s.currentVersion}
                            </span>
                            <span>
                              <Show
                                when={s.installedAgentIds.includes(agentId)}
                                fallback={t("未安装", "Not installed")}
                              >
                                <Check size={13} />
                                {t("已安装", "Installed")}
                              </Show>
                            </span>
                          </span>
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </Collection>
            </div>
            <PanelRecord id={p.recordId} rows={rows()} loading={loading()} title={(s) => s.name}>
              {(s) => (
                <Show when={s().id} keyed>
                  {(_id) => <SkillDetails {...p} skill={s()} edit={edit} />}
                </Show>
              )}
            </PanelRecord>
          </>
        )}
      </Read>
    </>
  );
}
