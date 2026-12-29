import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

const form = (page: Page) => page.locator(".agent-create-form");
const openCreate = async (page: Page) => {
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".workspace-popover-panel").getByRole("button", { name: "新建助手" }).click();
  await expect(page.getByRole("dialog", { name: "新建助手" })).toBeVisible();
};
const detailsButton = (page: Page) => page.getByRole("button", { name: /^查看助手资料：/u });

test("keeps all create-bot model options scrollable, supports workspace default and local memory runtime lifecycle @fresh-daemon", async ({ page, request }, info) => {
  test.setTimeout(60_000);
  let memoryModels = [
    { providerId: "codex-app-server", modelName: "codex-fast", name: "Codex Fast", reasoningEfforts: ["low"] },
    { providerId: "codex-app-server", modelName: "codex-deep", name: "Codex Deep", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
  ];
  let memoryReason: string | undefined;
  let memoryStatus = 200;
  let savedMemory: { providerId: string; modelName: string; reasoningEffort?: string | null } | null = null;
  let createdBody: Record<string, unknown> | undefined;
  let failSave = false;
  let failSaveStatus = 500;
  let failSaveMessage = "Fixture memory save error";

  await page.route("**/api/memory-runtimes", (route) => {
    if (memoryStatus !== 200) {
      return route.fulfill({ status: memoryStatus, json: { message: memoryStatus === 403 ? "Admin credentials required" : "Fixture memory read error" } });
    }
    return route.fulfill({ json: memoryReason ? { models: [], reason: memoryReason } : { models: memoryModels, unavailable: { "antigravity-acp": "isolation_unavailable" } } });
  });
  await page.route("**/api/agents/workspace-create", async (route) => {
    const body = route.request().postDataJSON();
    createdBody = body;
    savedMemory = body.memoryRuntime ?? null;
    const response = await route.fetch({ postData: JSON.stringify({ ...body, memoryRuntime: undefined }) });
    const data = await response.json();
    data.agent.memoryRuntime = savedMemory;
    return route.fulfill({ response, json: data });
  });
  await page.route("**/api/agents", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.agents = data.agents.map((agent: { name: string }) =>
      agent.name === "统一选择器验收" ? { ...agent, memoryRuntime: savedMemory } : agent);
    return route.fulfill({ response, json: data });
  });
  await page.route("**/api/agents/*/memory-runtime", async (route) => {
    if (failSave) {
      return route.fulfill({ status: failSaveStatus, json: { message: failSaveMessage } });
    }
    savedMemory = route.request().postDataJSON().runtime;
    const agents = (await (await request.get("/api/agents")).json()).agents;
    const target = agents.find((agent: { name: string }) => agent.name === "统一选择器验收");
    return route.fulfill({ json: { agent: { ...target, memoryRuntime: savedMemory, updatedAt: new Date().toISOString() } } });
  });

  // Short viewport checks scrolling and non-clipping of main picker slider, workspace default, memory picker, and submit button.
  await page.setViewportSize({ width: 1024, height: 620 });
  await page.goto("/#chat");
  await openCreate(page);
  const name = form(page).getByRole("textbox", { name: "助手名称" });
  await name.fill("统一选择器验收");

  const mainTrigger = form(page).getByRole("button", { name: "运行时和模型" });
  const wsTrigger = form(page).getByRole("button", { name: "新工作区默认模型" });
  const memTrigger = form(page).getByRole("button", { name: "记忆整理模型" });
  const createBtn = form(page).getByRole("button", { name: "创建助手", exact: true });

  await mainTrigger.click();
  const mainPanel = form(page).locator(".runtime-picker-panel");
  await mainPanel.getByRole("button", { name: "Codex", exact: true }).click();
  await mainPanel.getByRole("button", { name: "Codex Deep", exact: true }).click();
  const slider = mainPanel.getByRole("slider", { name: "推理强度" });
  await slider.scrollIntoViewIfNeeded();
  await expect(slider).toBeInViewport({ ratio: 1 });
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  await page.screenshot({ path: info.outputPath("create-bot-short-main-picker.png"), animations: "disabled" });

  // Workspace default picker: choose, reset to follow main model, then pick distinct model and effort.
  await wsTrigger.scrollIntoViewIfNeeded();
  await expect(wsTrigger).toBeInViewport({ ratio: 1 });
  await wsTrigger.click();
  await expect(mainPanel).toHaveCount(1);
  await mainPanel.getByRole("button", { name: "Codex Fast", exact: true }).click();
  await expect(wsTrigger).toContainText("Codex Fast");
  await mainPanel.locator(".runtime-picker-actions").getByRole("button", { name: "跟随主模型" }).click();
  await expect(wsTrigger).toContainText("跟随主模型");
  await mainPanel.getByRole("button", { name: "Grok", exact: true }).click();
  await mainPanel.getByRole("button", { name: "Grok Deep", exact: true }).click();
  const wsSlider = mainPanel.getByRole("slider", { name: "推理强度" });
  await wsSlider.scrollIntoViewIfNeeded();
  await expect(wsSlider).toBeInViewport({ ratio: 1 });
  await wsSlider.press("End");
  await expect(wsTrigger).toContainText(/Grok Deep.*高/);

  // Memory picker: unified search, model row, and single-level effort display.
  await memTrigger.scrollIntoViewIfNeeded();
  await expect(memTrigger).toBeInViewport({ ratio: 1 });
  await memTrigger.click();
  await expect(mainPanel.locator(".memory-runtime-notice")).toContainText("Antigravity");
  const memSearch = mainPanel.getByRole("searchbox", { name: "搜索模型" });
  await memSearch.fill("fast");
  await mainPanel.getByRole("button", { name: "Codex Fast", exact: true }).click();
  await expect(memTrigger).toContainText("Codex Fast");
  await expect(mainPanel.locator(".runtime-reasoning")).toContainText("低");
  await page.screenshot({ path: info.outputPath("create-bot-short-memory-picker.png"), animations: "disabled" });

  // Submit button remains anchored and reachable without clipping.
  await expect(createBtn).toBeInViewport({ ratio: 1 });
  await createBtn.click();
  await expect(page.getByRole("dialog", { name: "新建助手" })).toBeHidden();
  expect(createdBody).toMatchObject({
    providerId: "codex-app-server",
    modelName: "codex-deep",
    reasoningEffort: "high",
    workspaceRuntime: { providerId: "grok-acp", modelName: "grok-deep", reasoningEffort: "high" },
    memoryRuntime: { providerId: "codex-app-server", modelName: "codex-fast", reasoningEffort: null },
  });

  // Verify persisted values in backend & Agent Details (even when hostFor(agent.id) returns local host).
  await page.reload();
  await detailsButton(page).click();
  const details = page.getByRole("complementary", { name: "助手资料" });
  await expect(details.locator(".context-host")).toContainText("此电脑");
  await expect(details.getByRole("button", { name: "新工作区默认模型", exact: true })).toContainText("grok-deep");
  const memRow = details.getByRole("button", { name: "记忆整理模型", exact: true });
  await expect(memRow).toContainText("Codex Fast");

  // Edit A -> B via Agent Details popup, verifying save failure keeps original value first.
  await memRow.click();
  const popup = page.getByRole("dialog", { name: "记忆整理模型" });
  await expect(popup.locator(".memory-runtime-notice")).toContainText("所属主机");
  await popup.getByRole("button", { name: "Codex Deep", exact: true }).click();
  await popup.getByRole("slider", { name: "推理强度" }).press("End");
  failSave = true;
  failSaveStatus = 500;
  failSaveMessage = "Fixture memory save error";
  await popup.getByRole("button", { name: "应用", exact: true }).click();
  await expect(popup.getByRole("alert")).toContainText("Fixture memory save error");
  failSaveStatus = 403;
  failSaveMessage = "Admin credentials required";
  await popup.getByRole("button", { name: "应用", exact: true }).click();
  await expect(popup.getByRole("alert")).toContainText("当前凭证没有管理权限");
  failSaveMessage = "This operation is outside the workspace connection";
  await popup.getByRole("button", { name: "应用", exact: true }).click();
  await expect(popup.getByRole("alert")).toContainText("目标主机不支持远程修改记忆整理模型");
  await expect(memRow).toContainText("Codex Fast");
  failSave = false;
  await popup.getByRole("button", { name: "应用", exact: true }).click();
  await expect(popup).toBeHidden();
  await expect(memRow).toContainText(/Codex Deep.*高/);
  await page.reload();
  await expect(memRow).toContainText(/Codex Deep.*高/);

  // Saved memory runtime becomes unavailable while other candidates exist -> warning banner shown, still replaceable or closable.
  memoryModels = [{ providerId: "codex-app-server", modelName: "codex-fast", name: "Codex Fast", reasoningEfforts: ["low"] }];
  await page.reload();
  await expect(memRow).toContainText(/codex-deep.*高.*不可用/);
  await memRow.click();
  await expect(popup.locator(".memory-runtime-notice")).toContainText("已失效");
  // An event can refresh the roster without switching the selected Bot.
  const added = await request.post("/api/agents", {
    data: { name: "目录刷新验收", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  });
  expect(added.ok()).toBeTruthy();
  await expect(page.locator(".chat-list")).toContainText("目录刷新验收");
  await expect(popup.locator(".memory-runtime-notice")).toContainText("已失效");
  await popup.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(popup).toBeHidden();
  await expect(memRow).toContainText("关闭");
  await page.reload();
  await expect(memRow).toContainText("关闭");

  // Confirm main chat model and workspace default model stayed untouched after A -> B -> Off.
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents.find((agent: { name: string }) => agent.name === "统一选择器验收")).toMatchObject({
    providerId: "codex-app-server",
    modelName: "codex-deep",
    reasoningEffort: "high",
    workspaceRuntime: { providerId: "grok-acp", modelName: "grok-deep", reasoningEffort: "high" },
  });

  // Verify empty reasons, fetch error + retry, and disabling stale saved value when 0 candidates exist.
  memoryModels = [];
  for (const [reason, expected] of [
    ["unsupported_platform", "当前平台不支持"],
    ["auth_required", "需要登录"],
    ["runtime_unavailable", "运行时未就绪"],
    ["isolation_unavailable", "隔离能力不可用"],
    ["no_models", "无可选模型"],
    [undefined, process.platform === "win32" ? "当前平台不支持" : "无可选模型"],
  ] as const) {
    memoryReason = reason;
    await page.reload();
    await expect(memRow).toContainText(expected);
  }

  savedMemory = { providerId: "codex-app-server", modelName: "stale-model", reasoningEffort: "low" };
  memoryReason = "no_models";
  await page.reload();
  await expect(memRow).toContainText(/stale-model.*低.*不可用/);
  await memRow.click();
  await expect(popup.locator(".memory-runtime-saved")).toContainText("不可用");
  await popup.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(popup).toBeHidden();
  expect(savedMemory).toBeNull();

  // Fetch failure -> retry recovers.
  memoryReason = undefined;
  memoryModels = [{ providerId: "codex-app-server", modelName: "codex-fast", name: "Codex Fast", reasoningEfforts: ["low"] }];
  memoryStatus = 502;
  await page.reload();
  await expect(memRow).toContainText("读取失败");
  await memRow.click();
  await expect(popup.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  memoryStatus = 200;
  await popup.getByRole("button", { name: "重试", exact: true }).click();
  await expect(popup.getByRole("button", { name: "Codex Fast", exact: true })).toBeVisible();
  await popup.getByRole("button", { name: "取消", exact: true }).click();

  // Create Bot memory picker handles fetch failure + retry and invalid saved draft with/without candidates.
  memoryStatus = 502;
  await page.goto("/#chat");
  await openCreate(page);
  await expect(memTrigger).toContainText("读取失败");
  await memTrigger.click();
  memoryStatus = 200;
  await form(page).locator(".memory-runtime-status-panel").getByRole("button", { name: "重试", exact: true }).click();
  await expect(form(page).locator(".runtime-picker-panel").getByRole("button", { name: "Codex Fast", exact: true })).toBeVisible();
  await form(page).getByRole("button", { name: "取消", exact: true }).click();

  // Invalid draft memory runtime saved before reload shows unavailable warning in Create Bot and can be cleared (with and without candidates).
  await page.evaluate(() => {
    const scopeKey = Object.keys(localStorage).find((key) => key.endsWith(".draftAgent"));
    if (!scopeKey) throw new Error("Missing workspace draftAgent key");
    localStorage.setItem(scopeKey.replace(/\.draftAgent$/u, ".newAgentDraft"), JSON.stringify({
      name: "失效记忆草稿",
      memoryRuntime: { providerId: "codex-app-server", modelName: "removed-mem", reasoningEffort: "low" },
    }));
  });
  memoryModels = [];
  memoryReason = "no_models";
  await openCreate(page);
  await expect(memTrigger).toContainText(/removed-mem.*低.*不可用/);
  await memTrigger.click();
  await expect(form(page).locator(".memory-runtime-saved")).toContainText("不可用");
  await form(page).locator(".memory-runtime-status-actions").getByRole("button", { name: "关闭", exact: true }).click();
  await expect(memTrigger).toContainText("无可选模型");
  await form(page).getByRole("button", { name: "取消", exact: true }).click();

  await page.evaluate(() => {
    const scopeKey = Object.keys(localStorage).find((key) => key.endsWith(".draftAgent"));
    if (!scopeKey) throw new Error("Missing workspace draftAgent key");
    localStorage.setItem(scopeKey.replace(/\.draftAgent$/u, ".newAgentDraft"), JSON.stringify({
      name: "失效记忆草稿",
      memoryRuntime: { providerId: "codex-app-server", modelName: "removed-mem", reasoningEffort: "low" },
    }));
  });
  memoryModels = [{ providerId: "codex-app-server", modelName: "codex-fast", name: "Codex Fast", reasoningEfforts: ["low"] }];
  memoryReason = undefined;
  await openCreate(page);
  await expect(memTrigger).toContainText(/removed-mem.*低.*不可用/);
  await memTrigger.click();
  await expect(form(page).locator(".memory-runtime-notice")).toContainText("已选模型当前不可用");
  await form(page).locator(".runtime-picker-actions").getByRole("button", { name: "关闭", exact: true }).click();
  await expect(memTrigger).toContainText("关闭");
  await form(page).getByRole("button", { name: "取消", exact: true }).click();

  // Mobile narrow viewport still scrolls cleanly without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 660 });
  await page.goto("/#chat");
  await openCreate(page);
  await form(page).getByRole("button", { name: "运行时和模型" }).click();
  expect(await page.locator(".agent-create-modal").evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(390);
});
