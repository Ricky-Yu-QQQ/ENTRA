import { access } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DreamRunSchema, type Agent, type Conversation, type DreamProposal, type DreamRun } from "@entra/contracts";
import { localUserId } from "@entra/core";
import { expect, test } from "./fixtures.js";

const auditSchema = DreamRunSchema.extend({ failureReason: DreamRunSchema.shape.id.optional() });
type Audit = DreamRun & { failureReason?: string };

test("retries the missing Dream endpoint and reviews persisted failed and rejected audits", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const create = await request.post("/api/agents", { data: {
    name: "整理审计助手", providerId: "codex-app-server", modelName: "codex-fast", memoryScopes: [],
  } });
  await expect(create).toBeOK();
  const { agent } = await create.json() as { agent: Agent };
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "审计的来源对话" } });
  await expect(chat).toBeOK();
  const { conversation } = await chat.json() as { conversation: Conversation };
  const endpoint = `/api/agents/${agent.id}/dream/runs`;
  const data = dirname(dirname(agent.workspacePath));
  expect(basename(dirname(data))).toMatch(/^entra-desktop-ui-/u);
  const databasePath = join(data, "entra.sqlite");
  await access(databasePath);
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA busy_timeout = 2000");
    const upsert = database.prepare(`
      INSERT INTO cognition_dream_runs (id, user_id, agent_id, project_id, started_at, record)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET record = excluded.record
    `);
    const persist = (input: Audit) => {
      const { id, startedAt } = auditSchema.parse(input);
      upsert.run(id, localUserId, agent.id, agent.projectId ?? null, startedAt, JSON.stringify(input));
    };
    const running: Audit = {
      id: "audit-current-run", agentId: agent.id, trigger: "manual", status: "running", transcriptCount: 0,
      proposals: [], appliedCount: 0, rejectedCount: 0, startedAt: "2026-12-08T15:41:00.000Z",
    };
    const rejected: DreamProposal = {
      id: "audit-rejected-quote", action: "create", scope: "agent.private", ownerId: agent.id,
      type: "note", title: "本次发布说明", content: "只为这次发布准备临时说明。",
      evidenceTranscriptId: conversation.id, evidenceQuote: "这次发布先整理一份说明。",
      verified: true, rejectionReason: "temporary_request", applied: false,
    };
    const deleted: DreamProposal = {
      id: "audit-applied-removal", action: "delete", targetMemoryId: "audit-retired-memory",
      scope: "user.public", ownerId: localUserId, type: "note", title: "已归档的发布说明",
      content: "已归档的发布说明", evidenceTranscriptId: "audit-old-conversation", evidenceQuote: "",
      verified: true, applied: true,
    };
    const afterRestart: Audit = {
      ...running, id: "audit-interrupted-run", trigger: "schedule", status: "failed", scope: "project.shared",
      startedAt: "2026-12-08T14:00:00.000Z", finishedAt: "2026-12-08T14:02:00.000Z", failureReason: "daemon_restarted",
    };
    const completed: Audit = {
      ...running, id: "audit-finished-run", trigger: "event", status: "completed", scope: "user.public",
      startedAt: "2026-12-07T14:00:00.000Z", finishedAt: "2026-12-07T14:02:00.000Z", transcriptCount: 1,
      proposals: [deleted], appliedCount: 1,
    };

    // The journal can refresh the view while it opens. Keep the endpoint unavailable until retry.
    let olderDaemon = true;
    await page.route(`**${endpoint}`, (route) => olderDaemon ? route.fulfill({ status: 404 }) : route.continue());
    await page.goto(`/#agents/${agent.id}`);
    const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
    await panel.getByRole("button", { name: "记忆与整理", exact: true }).click();
    await panel.getByRole("button", { name: "记忆整理", exact: true }).click();
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("当前守护进程还不支持按助手查看整理记录。更新后可重试。");
    olderDaemon = false;
    await alert.getByRole("button", { name: "重试", exact: true }).click();
    await expect(panel.getByText("还没有整理记录", { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "开始整理", exact: true })).toBeDisabled();
    await expect(alert).toHaveCount(0);

    persist(running);
    persist(afterRestart);
    persist(completed);
    await panel.getByRole("button", { name: "刷新整理记录", exact: true }).click();
    const runs = panel.locator(".run-list");
    const row = (name: RegExp) => runs.getByRole("button", { name });
    const record = panel.locator(".context-record");
    await expect(row(/手动整理/u)).toContainText("整理中");
    await row(/手动整理/u).click();
    await expect(record.getByText("正在核对来源对话…", { exact: true })).toBeVisible();
    await expect(record.getByText("当时可用的范围", { exact: true })).toBeVisible();
    persist({ ...running, status: "failed", failureReason: "run_failed", transcriptCount: 1,
      finishedAt: "2026-12-08T15:42:00.000Z", proposals: [rejected], rejectedCount: 1 });
    await expect(record.getByText("本次整理执行失败", { exact: true })).toBeVisible();
    const proposal = record.locator(".proposal");
    await expect(proposal.getByText("本次发布说明", { exact: true })).toBeVisible();
    await expect(proposal.getByText("新建 · 未采纳", { exact: true })).toBeVisible();
    await expect(proposal.getByText("来源是一次性要求", { exact: true })).toBeVisible();
    await expect(proposal.getByText(rejected.evidenceQuote, { exact: true })).toBeVisible();
    await expect(proposal.getByRole("link", { name: "来源对话", exact: true })).toHaveAttribute("href", `#chat/${conversation.id}`);
    await expect(proposal.getByRole("button", { name: "查看记忆", exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("dream-audit-rejection.png") });

    const filters = panel.getByRole("group", { name: "筛选", exact: true });
    const back = panel.getByRole("button", { name: "返回列表", exact: true });
    await back.click();
    await filters.getByRole("button", { name: /^失败\s+2$/u }).click();
    await expect(runs.getByRole("button")).toHaveCount(2);
    await row(/定时整理/u).click();
    await expect(record.getByText("daemon_restarted", { exact: true })).toBeVisible();
    await expect(record.getByText("本次没有记忆变更", { exact: true })).toBeVisible();
    await back.click();
    await filters.getByRole("button", { name: /^有未采纳项\s+1$/u }).click();
    await expect(runs.getByRole("button")).toHaveCount(1);
    await expect(row(/手动整理/u)).toBeVisible();
    const search = panel.getByRole("searchbox", { name: "搜索整理记录" });
    await search.fill("不匹配任何审计记录");
    await expect(panel.getByText("没有匹配的记录", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(runs.getByRole("button")).toHaveCount(3);
    await filters.getByRole("button", { name: /^有变更\s+1$/u }).click();
    await expect(runs.getByRole("button")).toHaveCount(1);
    await row(/对话后整理/u).click();
    await expect(proposal.getByText("删除 · 已应用", { exact: true })).toBeVisible();
    await expect(proposal.getByRole("link", { name: "来源对话", exact: true })).toHaveCount(0);
    await expect(proposal.getByRole("button", { name: "查看记忆", exact: true })).toHaveCount(0);
    const saved = await request.get(endpoint);
    await expect(saved).toBeOK();
    const { runs: audits }: { runs: Audit[] } = await saved.json();
    expect(audits.map(({ id, status }) => [id, status])).toEqual([
      [running.id, "failed"], [afterRestart.id, "failed"], [completed.id, "completed"],
    ]);
  } finally {
    database.close();
  }
});
