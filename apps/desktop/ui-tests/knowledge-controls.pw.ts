import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { Agent, Conversation, MemoryItem, Skill } from "@entra/contracts";
import { expect, openChatPicker, test } from "./fixtures.js";

async function createAgent(request: APIRequestContext, name: string, memoryScopes?: Agent["memoryScopes"]) {
  const response = await request.post("/api/agents", { data: {
    name, providerId: "codex-app-server", modelName: "codex-fast", memoryScopes,
  } });
  await expect(response).toBeOK();
  const { agent } = await response.json() as { agent: Agent };
  return agent;
}

async function openSection(page: Page, request: APIRequestContext, name: string, section: "记忆" | "技能") {
  const agent = await createAgent(request, name);
  await page.goto(`/#agents/${agent.id}`);
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  await panel.getByRole("button", { name: section === "记忆" ? "记忆与整理" : "技能与指令", exact: true }).click();
  return { agent, panel, record: panel.locator(".context-record") };
}

async function choose(page: Page, scope: Locator, name: string, option: string) {
  await scope.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("listbox", { name, exact: true }).getByRole("option", { name: option, exact: true }).click();
}

test("saves scoped memories, rejects stale edits and confirms deletion", async ({ page, request }, info) => {
  const { agent, panel, record } = await openSection(page, request, "记忆校验助手", "记忆");
  await panel.getByRole("button", { name: "新建记忆", exact: true }).click();
  const create = page.getByRole("dialog", { name: /^新建记忆/u });
  await choose(page, create, "保存范围", "用户公共");
  await choose(page, create, "类型", "偏好与资料");
  await create.getByRole("textbox", { name: "标题", exact: true }).fill("  公共验收偏好  ");
  await create.getByRole("textbox", { name: "内容", exact: true }).fill("  先对比发版清单。  ");
  await create.getByRole("button", { name: "保存", exact: true }).click();
  await expect(record.getByRole("heading", { name: "公共验收偏好", exact: true })).toBeVisible();
  await expect(record).toContainText("用户公共");
  await expect(record).toContainText("用户 · v1");
  const resp = await request.get(`/api/memories?agentId=${agent.id}`);
  await expect(resp).toBeOK();
  const { memories } = await resp.json() as { memories: MemoryItem[] };
  const memory = memories.find((item) => item.title === "公共验收偏好")!;
  expect(memory.content).toBe("先对比发版清单。");

  await record.getByRole("button", { name: "编辑记忆", exact: true }).click();
  const edit = page.getByRole("dialog", { name: /^编辑记忆/u });
  await edit.getByRole("textbox", { name: "内容", exact: true }).fill("迟到的编辑内容。");
  const changed = await request.patch(`/api/memories/${memory.id}`, { data: {
    agentId: agent.id, expectedVersion: memory.version, content: "先保留最新的复核结果。",
  } });
  await expect(changed).toBeOK();
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(edit.getByRole("alert")).toHaveText("这条记忆已有新版本。关闭编辑框后可以查看最新内容。");
  await edit.getByRole("button", { name: "取消", exact: true }).click();
  await expect(record).toContainText("先保留最新的复核结果。");
  await expect(record).toContainText("用户 · v2");
  await record.getByRole("button", { name: "编辑记忆", exact: true }).click();
  await choose(page, edit, "类型", "日志");
  await edit.getByRole("textbox", { name: "内容", exact: true }).fill("备份复核已完成。");
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(record).toContainText("用户 · v3");
  await expect(record).toContainText("日志");

  await record.getByRole("button", { name: "删除记忆", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: /^删除记忆/u });
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();
  await expect(record).toContainText("备份复核已完成。");
  await record.getByRole("button", { name: "删除记忆", exact: true }).click();
  await confirmation.getByRole("button", { name: "删除", exact: true }).click();
  await expect(record).toHaveCount(0);
  await panel.getByRole("button", { name: /用户公共/u }).click();
  await panel.getByRole("searchbox", { name: "搜索记忆", exact: true }).fill(memory.title);
  await expect(panel.getByText("没有匹配的记录", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "清除筛选", exact: true }).click();
  await panel.getByRole("button", { name: "刷新记忆", exact: true }).click();
  await expect(panel.getByRole("button", { name: /公共验收偏好/u })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("memory-deletion-confirmed.png"), animations: "disabled" });
});

test("verifies, installs and reviews versions of shared skills and rejects duplicate slugs", async ({ page, request }, info) => {
  const { agent, panel, record } = await openSection(page, request, "技能校验助手", "技能");
  const slug = "release-check-ledger";
  const name = "Release 验收技能";
  const versionOne = "# Release ledger\n\n## Instructions\n\n1. Verify the signature before publishing.";
  const versionTwo = "# Release ledger\n\n## Instructions\n\n1. Verify the signature and record the distribution URL.";

  async function fillNewSkill() {
    await panel.getByRole("button", { name: "新建技能", exact: true }).click();
    const form = page.getByRole("dialog", { name: /^新建技能/u });
    await form.getByRole("textbox", { name: "名称", exact: true }).fill(name);
    await form.getByRole("textbox", { name: /^短名称/u }).fill(slug);
    await choose(page, form, "保存范围", "用户全局");
    await form.getByRole("textbox", { name: "用途", exact: true }).fill("Release package review");
    await form.getByRole("textbox", { name: "SKILL.md", exact: true }).fill(versionOne);
    await form.getByRole("button", { name: "保存", exact: true }).click();
    return form;
  }

  const create = await fillNewSkill();
  await expect(create).toHaveCount(0);
  await expect(record.getByRole("heading", { name, exact: true }).first()).toBeVisible();
  await expect(record.locator(".detail-meta")).toContainText("待验证");
  await expect(record).toContainText("用户全局");
  const response = await request.get(`/api/agents/${agent.id}/skills`);
  await expect(response).toBeOK();
  const { skills } = await response.json() as { skills: Skill[] };
  const skill = skills.find((item) => item.slug === slug)!;
  expect(skill.scope).toBe("user.global");

  async function validate(keyword: string) {
    await record.getByRole("button", { name: "验证技能", exact: true }).click();
    const form = page.getByRole("dialog", { name: "验证技能", exact: true });
    await form.getByRole("textbox", { name: /^测试指令/u }).fill("Release ledger");
    await form.getByRole("textbox", { name: /^预期关键词/u }).fill(keyword);
    await form.getByRole("button", { name: "开始验证", exact: true }).click();
    await expect(form).toHaveCount(0);
  }
  await validate("unavailable-approval");
  await expect(record.locator(".detail-meta")).toContainText("未通过");
  await expect(record.getByRole("status")).toContainText("The expected keyword did not match the instructions");
  await validate("signature");
  await expect(record.locator(".detail-meta")).toContainText("已验证");
  await expect(record.getByRole("status")).toContainText("技能结构和测试条件已通过");
  await record.getByRole("button", { name: "安装到此助手", exact: true }).click();
  await expect(record.getByRole("button", { name: "从此助手移除", exact: true })).toBeVisible();

  await record.getByRole("button", { name: "编辑共享技能", exact: true }).click();
  const edit = page.getByRole("dialog", { name: /^编辑技能/u });
  await edit.getByRole("textbox", { name: "SKILL.md", exact: true }).fill(versionTwo);
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(record.locator(".detail-meta")).toContainText("v2");
  await expect(record.locator(".validation-result")).toHaveCount(0);
  await record.getByRole("button", { name: "版本历史", exact: true }).click();
  const history = record.locator(".version-history");
  await history.locator("summary").filter({ hasText: "v2" }).click();
  await history.locator("summary").filter({ hasText: "v1" }).click();
  await expect(history.getByText(versionOne, { exact: true })).toBeVisible();
  await expect(history.getByText(versionTwo, { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("shared-skill-versions.png"), animations: "disabled" });
  await record.getByRole("button", { name: "SKILL.md", exact: true }).click();
  await expect(record.locator(".skill-document")).toContainText("distribution URL");
  await record.getByRole("button", { name: "编辑共享技能", exact: true }).click();
  await edit.getByRole("textbox", { name: "用途", exact: true }).fill("Outdated draft revision");
  const concurrentSave = await request.post(`/api/agents/${agent.id}/skills?expectedVersion=2`, { data: {
    slug, scope: skill.scope, ownerId: skill.ownerId, name, description: "Concurrently reviewed release package",
    markdownContent: versionTwo,
  } });
  await expect(concurrentSave).toBeOK();
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(edit.getByRole("alert")).toContainText("技能已有新版本。关闭编辑框后重新查看。");
  await expect(edit.getByRole("textbox", { name: "用途", exact: true })).toHaveValue("Outdated draft revision");
  await edit.getByRole("button", { name: "取消", exact: true }).click();
  await expect(record.locator(".detail-meta")).toContainText("v3");
  await panel.getByRole("button", { name: "返回列表", exact: true }).click();
  await panel.getByRole("button", { name: /^已安装\s+\d+$/u }).click();
  await expect(panel.getByRole("button", { name: new RegExp(name, "u") })).toBeVisible();
  await choose(page, panel, "验证状态", "未通过");
  await expect(panel.getByRole("button", { name: new RegExp(name, "u") })).toHaveCount(0);
  await choose(page, panel, "验证状态", "全部状态");
  await panel.getByRole("button", { name: /^共享技能\s+\d+$/u }).click();
  await expect(panel.getByRole("button", { name: new RegExp(name, "u") })).toBeVisible();
  const duplicate = await fillNewSkill();
  await expect(duplicate.getByRole("alert")).toContainText("此范围已使用这个短名称");
  await duplicate.getByRole("button", { name: "取消", exact: true }).click();
  await panel.getByRole("button", { name: "刷新技能", exact: true }).click();
  await panel.getByRole("button", { name: new RegExp(name, "u") }).click();
  await record.getByRole("button", { name: "从此助手移除", exact: true }).click();
  await expect(record.getByRole("button", { name: "安装到此助手", exact: true })).toBeVisible();
});

test("retries a consolidation request and follows the citation to the selected conversation", async ({ page, request }, info) => {
  const agent = await createAgent(request, "整理复核助手", ["agent.private", "user.public"]);
  const sourceText = "I prefer release notes with installation instructions.";
  const otherText = "I prefer using a checklist for packaging.";
  async function finishedChat(title: string, content: string) {
    const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title } });
    await expect(chat).toBeOK();
    const { conversation } = await chat.json() as { conversation: Conversation };
    const run = await request.post(`/api/conversations/${conversation.id}/prompt`, { data: { content } });
    await expect(run).toBeOK();
    const { runId } = await run.json() as { runId: string };
    await expect.poll(async () => {
      const trace = await request.get(`/api/runs/${runId}/trace`);
      return (await trace.json()).run.status;
    }).toBe("COMPLETED");
    return conversation;
  }
  const source = await finishedChat("只整理这条对话", sourceText);
  const other = await finishedChat("保留其他草稿", otherText);
  await page.goto(`/#chat/${other.id}`);
  const draft = page.locator(".composer textarea");
  await draft.fill("这条未发送的草稿需要保留。");
  await page.getByRole("button", { name: `查看助手资料：${agent.name}`, exact: true }).click();
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  const record = panel.locator(".context-record");
  await panel.getByRole("button", { name: "记忆与整理", exact: true }).click();
  await panel.getByRole("button", { name: "记忆整理", exact: true }).click();
  const endpoint = `**/api/agents/${agent.id}/dream/runs`;
  const submitStarted = Promise.withResolvers<void>();
  const deny = Promise.withResolvers<void>();
  const submissions: unknown[] = [];
  await page.route(endpoint, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    if (submissions.length > 1) return route.continue();
    submitStarted.resolve();
    await deny.promise;
    await route.fulfill({ status: 409, json: { message: "已有整理任务正在运行" } });
  });
  await panel.getByRole("button", { name: "开始整理", exact: true }).click();
  const form = page.getByRole("dialog", { name: /^开始整理/u });
  await choose(page, form, "写入范围", "用户公共");
  await choose(page, form, "来源对话", agent.name);
  const start = form.getByRole("button", { name: "开始整理", exact: true });
  await start.click();
  await submitStarted.promise;
  await expect(start).toBeDisabled();
  await expect(form.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(form).toBeVisible();
  deny.resolve();
  await expect(form.getByRole("alert")).toHaveText("已有整理任务正在运行");
  await start.click();
  await expect(form).toHaveCount(0);
  await expect(record).toContainText("已完成");
  const saved = record.locator(".proposal").filter({ hasText: sourceText });
  await expect(saved).toContainText("用户公共");
  await expect(record).not.toContainText(otherText);
  expect(submissions).toEqual(Array(2).fill({ scope: "user.public", conversationId: source.id, background: true }));
  await page.screenshot({ path: info.outputPath("consolidation-source-audit.png"), animations: "disabled" });
  await saved.getByRole("link", { name: "来源对话", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#chat/${source.id}$`, "u"));
  await expect(page.locator(".transcript")).toContainText(sourceText);
  await expect(draft).toHaveValue("");
  await openChatPicker(page);
  await page.getByRole("tab", { name: other.title, exact: true }).click();
  await expect(draft).toHaveValue("这条未发送的草稿需要保留。");
  await page.unrouteAll({ behavior: "wait" });
});
