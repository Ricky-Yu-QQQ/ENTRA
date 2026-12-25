import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { restrictedUsageId, type Agent, type Conversation, type DailyTokenUsage, type Message, type Outcome, type Task } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

async function post<T>(request: APIRequestContext, resource: string, data: object): Promise<T> {
  const response = await request.post(`/api/${resource}`, { data });
  await expect(response).toBeOK();
  return response.json();
}

async function seedChat(request: APIRequestContext, name: string, title: string) {
  const { agent } = await post<{ agent: Agent }>(request, "agents", {
    name, providerId: "codex-app-server", modelName: "codex-fast",
  });
  const { conversation } = await post<{ conversation: Conversation }>(request, "conversations", { agentId: agent.id, title });
  return { agent, conversation };
}

async function choose(scope: Page | Locator, name: string, option: string) {
  await scope.getByRole("combobox", { name, exact: true }).click();
  await scope.getByRole("option", { name: option, exact: true }).click();
}

async function openWorkspacePage(page: Page, name: string) {
  await page.locator(".workspace-account").getByRole("button", { name, exact: true }).click();
}

async function openUsage(page: Page) {
  await page.locator(".workspace-account").getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "用量", exact: true }).click();
  return settings;
}

async function sendMeteredReply(request: APIRequestContext, chat: Conversation) {
  await post(request, `conversations/${chat.id}/prompt`, {
    content: `Fixture metered reply: ${JSON.stringify({
      reply: "用量核对完成", inputTokens: 240, cachedInputTokens: 60, outputTokens: 80,
    })}`,
  });
  const messages = async () => {
    const response = await request.get(`/api/conversations/${chat.id}/messages`);
    await expect(response).toBeOK();
    return (await response.json() as { messages: Message[] }).messages;
  };
  await expect.poll(async () => (await messages()).find((message) => message.content === "用量核对完成")?.traceMetrics)
    .toMatchObject({ inputTokens: 240, cachedInputTokens: 60, outputTokens: 80 });
}

test("shows metered replies by date and navigates usage grouped by chat, bot and runtime", async ({ page, request }, info) => {
  const { agent, conversation } = await seedChat(request, "用量复核助手", "用量复核对话");
  await sendMeteredReply(request, conversation);
  await page.goto(`/#chat/${conversation.id}`);

  // Keep this report's membership stable when the shared fixture contains other test conversations.
  // The totals for this conversation are calculated by the real daemon from the recorded run.
  await page.route((url) => url.pathname === "/api/usage", async (route) => {
    expect(new URL(route.request().url()).searchParams.get("days")).toBe("365");
    const response = await route.fetch();
    const report = await response.json() as { from: string; until: string; usage: DailyTokenUsage[] };
    const usage = report.usage.filter((row) => row.conversationId === conversation.id);
    const older = new Date(Date.parse(report.until) - 120 * 86400000).toISOString().slice(0, 10);
    usage.push({ ...usage[0], day: older, inputTokens: 800, outputTokens: 100 });
    await route.fulfill({ response, json: { ...report, usage } });
  });

  const usage = await openUsage(page);
  await expect(usage.getByRole("heading", { name: "用量明细", exact: true })).toBeVisible();
  await expect(usage.locator(".usage-totals")).toContainText("320");
  await expect(usage.locator(".usage-totals")).toContainText("25%");
  const chart = usage.getByRole("group", { name: "按 UTC 日期查看用量" });
  await expect(chart.getByRole("button")).toHaveCount(365);
  const olderDay = chart.getByRole("button", { name: /输入 800.*输出 100/u });
  await expect(olderDay).toBeInViewport();
  await expect(chart.getByRole("button").last()).toBeInViewport({ ratio: 0.98 });
  expect(await chart.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(chart.getByRole("button").last()).toBeInViewport({ ratio: 0.98 });
  expect(await chart.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(usage.getByRole("cell", { name: "25%" })).toBeInViewport({ ratio: 0.98 });
  await page.screenshot({ path: info.outputPath("usage-narrow.png") });
  await page.setViewportSize({ width: 990, height: 865 });
  const bar = chart.getByRole("button", { name: /输入 240.*输出 80/u });
  await bar.click();
  await expect(bar).toHaveAttribute("aria-pressed", "true");
  const firstDay = chart.getByRole("button").first();
  await firstDay.hover();
  await expect(usage.locator(".chart-readout")).toContainText("输入 0");
  await firstDay.focus();
  await bar.focus();
  await expect(usage.locator(".chart-readout")).toContainText("输入 240");

  const range = usage.getByRole("combobox", { name: "统计周期" });
  await choose(usage, "统计周期", "近 90 天");
  await expect(range).toHaveText("近 90 天");
  await expect(chart.getByRole("button")).toHaveCount(365);
  await expect(olderDay).toBeInViewport();
  await expect(usage.locator(".usage-totals")).toContainText("320");
  await expect(chart.getByRole("button", { name: /输入 240.*输出 80/u })).toBeVisible();
  await choose(usage, "统计周期", "近 7 天");
  await expect(chart.getByRole("button")).toHaveCount(365);

  await range.press("ArrowDown");
  const periods = usage.getByRole("listbox", { name: "统计周期", exact: true });
  await expect(periods).toBeVisible();
  await range.press("Home");
  await range.press("ArrowUp");
  await expect(range).toHaveAttribute("aria-activedescendant", (await periods.getByRole("option", { name: "近 90 天" }).getAttribute("id"))!);
  await range.press("ArrowDown");
  await expect(range).toHaveAttribute("aria-activedescendant", (await periods.getByRole("option", { name: "近 7 天" }).getAttribute("id"))!);
  await range.press("End");
  await range.press("Escape");
  await expect(periods).toBeHidden();
  await expect(range).toHaveText("近 7 天");
  await range.press(" ");
  await range.press("ArrowDown");
  await range.press("Enter");
  await expect(range).toHaveText("近 30 天");
  await expect(chart.getByRole("button")).toHaveCount(365);

  await usage.getByRole("button", { name: "按助手", exact: true }).click();
  await expect(usage.getByRole("row", { name: /用量复核助手/u })).toContainText("320");
  await expect(usage.getByRole("link", { name: agent.name, exact: true })).toHaveAttribute("href", `#agents/${agent.id}`);
  await usage.getByRole("button", { name: "按运行时", exact: true }).click();
  await expect(usage.getByRole("link", { name: /Codex/u })).toHaveAttribute("href", "#providers/codex-app-server");
  await usage.getByRole("button", { name: "按助手会话", exact: true }).click();
  await page.screenshot({ path: info.outputPath("metered-usage.png"), animations: "disabled" });
  await usage.getByRole("link", { name: agent.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`, "u"));
  await expect(page.getByRole("tabpanel", { name: agent.name })).toContainText("用量核对完成");
});

test("ignores idle cache counters but preserves active uncertainty", async ({ page, request }) => {
  const { conversation, agent } = await seedChat(request, "缓存测试", "合计");
  const row = { day: "2026-12-01", conversationId: conversation.id, agentId: agent.id, providerId: null, replies: 1 };
  const idle = { ...row, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cacheHitUnavailable: true };
  const valid = { ...row, inputTokens: 240, cachedInputTokens: 60, outputTokens: 80 };
  let usage: object[] = [idle, valid];
  await page.route("**/api/usage?*", route => route.fulfill({ json: { from: "2026-01-01", until: "2026-12-02", usage } }));
  for (const [rows, expected] of [
    [[idle, valid], "25%"], [[idle], "—"], [[valid, { ...valid, cachedInputTokens: undefined }], "—"],
    [[valid, { ...valid, cachedInputTokens: 241 }], "—"], [[valid, { ...valid, cacheHitUnavailable: true }], "—"],
    [[valid, { ...valid, inputTokens: 60, cachedInputTokens: 0 }], "20%"],
  ] as const) {
    usage = [...rows];
    await page.goto("/#chat/" + conversation.id);
    await page.reload();
    const panel = await openUsage(page);
    await expect(panel.locator(".usage-totals .usage-cache-hit")).toHaveText(expected);
  }
});

test("marks incompatible cache counters unavailable before mixing providers", async ({ page, request }) => {
  const { conversation, agent } = await seedChat(request, "混合计量", "缓存口径");
  await page.route("**/api/usage?*", route => {
    const row = { day:"2026-12-01", conversationId:conversation.id, agentId:agent.id, replies:1, outputTokens:1 };
    return route.fulfill({json:{from:"2026-01-01", until:"2026-12-02", usage:[
      { ...row, providerId:"antigravity-acp", inputTokens:41439, cachedInputTokens:156924 },
      { ...row, providerId:"codex-app-server", inputTokens:300000, cachedInputTokens:100000 },
      { ...row, providerId:"grok-acp", inputTokens:30, cachedInputTokens:0, cacheHitUnavailable:true },
      { ...row, providerId:null, inputTokens:0, cachedInputTokens:0 },
    ]}});
  });
  await page.goto("/#chat/" + conversation.id);
  const usage = await openUsage(page);
  await usage.getByRole("button", {name:"按助手", exact:true}).click();
  for (const days of [7,30,90]) {
    await choose(usage, "统计周期", "近 " + days + " 天");
    await expect(usage.locator(".usage-totals .usage-cache-hit")).toHaveText("—");
    await expect(usage.locator("td.usage-cache-hit")).toHaveText("—");
  }
  await usage.getByRole("button", {name:"按运行时", exact:true}).click();
  await expect(usage.locator("td.usage-cache-hit")).toHaveText(["33.3%", "—", "—", "—"]);
});

test("copies a usage selection without entering native drag and keeps responding after refresh", async ({ page, request }) => {
  const { conversation } = await seedChat(request, "拖选用量", "检查拖选");
  await sendMeteredReply(request, conversation);
  await page.route("**/api/usage?*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const row = data.usage.find((r: DailyTokenUsage) => r.conversationId === conversation.id);
    await route.fulfill({response, json:{...data, usage:Array.from({length:120}, (_, i) => ({...row, conversationId:String(i)}))}});
  });
  await page.goto("/#chat/" + conversation.id);
  const panel = await openUsage(page);
  const cell = panel.locator("td.usage-cache-hit").first();
  await expect(cell).toHaveText("25%");
  await cell.scrollIntoViewIfNeeded();
  const box = (await cell.boundingBox())!;
  const right = box.x + box.width - 6, y = box.y + box.height / 2;
  await page.mouse.move(right, y);
  await page.mouse.down();
  await page.mouse.move(right - 40, y, {steps:8});
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toContain("25%");
  await page.keyboard.press("Control+c");
  expect(await cell.evaluate(node => node.dispatchEvent(new DragEvent("dragstart", {bubbles:true,cancelable:true})))).toBe(false);
  await page.mouse.click(right - 14, y);
  await panel.getByRole("button", {name:"刷新用量"}).click();
  await panel.getByRole("button", {name:"按助手",exact:true}).click();
  await expect(panel.locator("td.usage-cache-hit")).toHaveText("25%");
});

test("keeps all usage columns readable beside long workspace titles", async ({ page, request }, info) => {
  const { conversation: main } = await seedChat(request, "按主机用量复核", "用量复核对话");
  const titles = ["跨设备用量".repeat(24), "Unbroken".repeat(15)];
  const chats = await Promise.all(titles.map(async (title) => {
    const { conversation } = await post<{ conversation: Conversation }>(request, `conversations/${main.id}/side-threads`, { title });
    await sendMeteredReply(request, conversation);
    return conversation;
  }));
  await page.route((url) => url.pathname === "/api/usage", async (route) => {
    const response = await route.fetch();
    const report = await response.json() as { usage: DailyTokenUsage[] };
    const usage = report.usage.filter((row) => chats.some(({ id }) => id === row.conversationId))
      .map((row) => ({ ...row, inputTokens: 2_400_000, cachedInputTokens: 600_000, outputTokens: 800_000 }));
    await route.fulfill({ response, json: { ...report, usage } });
  });
  await page.goto(`/#chat/${main.id}`);
  const usage = await openUsage(page);
  await expect(usage.locator(".usage-scope")).toHaveText("统计范围 · Desktop fixture");
  const report = usage.locator(".usage-table-wrap");
  await expect(report.locator("tbody tr")).toHaveCount(2);
  for (const width of [360, 390, 650, 1200]) {
    await page.setViewportSize({ width, height: 865 });
    expect(await report.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    for (const title of titles) {
      const link = report.getByRole("link", { name: title, exact: true });
      await expect(link).toHaveAttribute("title", title);
      const label = link.locator(".usage-row-title");
      expect(await label.evaluate((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth)).toBe(true);
      const row = link.locator("xpath=../..");
      await row.scrollIntoViewIfNeeded();
      const cells = row.getByRole("cell");
      await expect(cells).toHaveText(["2.4m", "600k", "800k", "3.2m", "25%"]);
      await expect(cells.last()).toBeInViewport({ ratio: 0.98 });
    }
    await page.screenshot({ path: info.outputPath(`long-usage-titles-${width}.png`) });
  }
  const first = await report.locator("tbody tr").first().elementHandle();
  await page.route("**/api/usage?days=365", route => route.fulfill({ status: 503, json: { message: "报表暂不可用" } }), { times: 1 });
  await usage.getByRole("button", { name: "刷新用量" }).click();
  const alert = usage.getByRole("alert").filter({ hasText: "报表暂不可用" });
  await expect(alert).toBeVisible();
  await expect(report.locator("tbody tr")).toHaveCount(2);
  await alert.getByRole("button", { name: "重试" }).click();
  await expect(alert).toBeHidden();
  expect(await first!.evaluate(row => row.isConnected)).toBe(true);
  await report.getByRole("link", { name: titles[0], exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: titles[0] })).toContainText("用量核对完成");
});

test("recovers a failed report and groups historical messages without a runtime on older daemons", async ({ page, request }) => {
  const { conversation } = await seedChat(request, "旧版用量助手", "旧版用量对话");
  await sendMeteredReply(request, conversation);
  await page.goto(`/#chat/${conversation.id}`);

  await page.route((url) => url.pathname === "/api/conversations" && !url.search,
    (route) => route.fulfill({ json: { conversations: [conversation] } }));
  let reads = 0;
  let recovered = false;
  let supportsRecent = false;
  await page.route((url) => url.pathname === "/api/usage", async (route) => {
    reads++;
    if (supportsRecent) {
      if (new URL(route.request().url()).searchParams.get("days") === "365") {
        return route.fulfill({ status: 400, json: { message: "days Invalid enum value" } });
      }
      const response = await route.fetch();
      const report = await response.json() as { usage: DailyTokenUsage[] };
      return route.fulfill({ response, json: { ...report, usage: report.usage.filter((row) => row.conversationId === conversation.id) } });
    }
    return route.fulfill(recovered
      ? { status: 404, json: { message: "旧版守护进程没有用量端点" } }
      : { status: 503, json: { message: "用量服务暂时不可用" } });
  });

  const usage = await openUsage(page);
  const alert = usage.getByRole("alert");
  await expect(alert).toContainText("用量服务暂时不可用");
  const retry = alert.getByRole("button", { name: "重试", exact: true });
  await expect(usage.getByRole("button", { name: "刷新用量" })).toBeHidden();
  await expect(retry).not.toHaveCSS("color", await alert.evaluate(el => getComputedStyle(el).color));
  recovered = true;
  await retry.click();
  await expect(usage.getByRole("button", { name: "刷新用量" })).toBeVisible();
  await expect(usage.getByRole("row", { name: /旧版用量助手/u })).toContainText("320");
  await expect(usage.getByRole("group", { name: "按 UTC 日期查看用量" }).getByRole("button")).toHaveCount(365);
  await usage.getByRole("button", { name: "按运行时", exact: true }).click();
  const historical = usage.getByRole("row", { name: /未记录运行时/u });
  await expect(historical).toContainText("320");
  await expect(historical.getByRole("link")).toHaveCount(0);
  const previous = reads;
  await usage.getByRole("button", { name: "刷新用量", exact: true }).click();
  await expect.poll(() => reads).toBeGreaterThan(previous);
  await expect(historical).toBeVisible();
  supportsRecent = true;
  await usage.getByRole("button", { name: "刷新用量", exact: true }).click();
  await expect(usage.getByRole("row", { name: /Codex/u })).toContainText("320");
  await expect(historical).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("attributes visible and archived workspaces with owner Bot and redacts restricted usage without losing totals", async ({ page, request }) => {
  const { agent, conversation: main } = await seedChat(request, "归档归属助手", "主聊归属");
  const { conversation: visibleSide } = await post<{ conversation: Conversation }>(request, `conversations/${main.id}/side-threads`, { title: "可见核对工作区" });
  await sendMeteredReply(request, visibleSide);
  const { conversation: internalSide } = await post<{ conversation: Conversation }>(request, `conversations/${main.id}/side-threads`, { title: "内部自动工作区" });
  await page.goto(`/#chat/${main.id}`);

  const day = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
  const from = new Date(Date.parse(until + "T00:00:00Z") - 365 * 86400000).toISOString().slice(0, 10);
  const secretId = "hidden-private-workspace-9981";
  const secretBotId = "hidden-bot-9981";
  const usageRows: DailyTokenUsage[] = [
    {
      day, conversationId: visibleSide.id, agentId: agent.id, providerId: "codex-app-server",
      conversationTitle: "可见核对工作区", conversationKind: "side", agentName: agent.name,
      replies: 1, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200,
    },
    {
      day, conversationId: restrictedUsageId, agentId: restrictedUsageId, providerId: "codex-app-server",
      restricted: true, replies: 2, inputTokens: 11_021_535, cachedInputTokens: 10_881_848, outputTokens: 32_723,
    },
    {
      // Older daemon omitting restricted/conversationTitle for a conversation missing from /api/conversations.
      day, conversationId: secretId, agentId: secretBotId, providerId: "codex-app-server",
      replies: 1, inputTokens: 500, cachedInputTokens: 400, outputTokens: 100,
    },
    {
      // Authorized non-linkable conversation (e.g. internal automation thread).
      day, conversationId: internalSide.id, agentId: "unlisted-authorized-agent", providerId: "codex-app-server",
      conversationTitle: "内部自动工作区", conversationKind: "task", agentName: "内部执行助手",
      replies: 1, inputTokens: 400, cachedInputTokens: 200, outputTokens: 50,
    },
    {
      // Authorized non-linkable main thread uses agentName as title without duplicate owner.
      day, conversationId: "authorized-main-not-listed", agentId: "unlisted-main-agent", providerId: "codex-app-server",
      conversationKind: "main", conversationTitle: "旧主聊标题", agentName: "已归档主助手",
      replies: 1, inputTokens: 300, cachedInputTokens: 150, outputTokens: 50,
    },
  ];
  await page.route("**/api/usage?*", (route) => route.fulfill({ json: { from, until, usage: usageRows } }));
  await page.route((url) => url.pathname === "/api/conversations" && url.search.includes("threads=1"), async (route) => {
    const response = await route.fetch();
    const index = await response.json() as { conversations: Conversation[]; threads?: { id: string }[] };
    await route.fulfill({
      response,
      json: {
        ...index,
        conversations: index.conversations.filter((c) => c.id !== internalSide.id),
        threads: index.threads?.filter((t) => t.id !== internalSide.id),
      },
    });
  });

  const assertView = async () => {
    const usage = await openUsage(page);
    // Exact aggregate across all rows: input 11,023,735; cached 10,883,098; output 33,123; total 11,056,858; hit 98.7%.
    await expect(usage.locator(".usage-totals strong")).toHaveText(["11.02m", "10.88m", "33.12k", "11.06m", "98.7%"]);

    const table = usage.locator(".usage-table");
    const visibleRow = table.locator("tbody tr").filter({ hasText: "可见核对工作区" });
    await expect(visibleRow.getByRole("link", { name: "可见核对工作区", exact: true })).toHaveAttribute("href", `#chat/${visibleSide.id}`);
    await expect(visibleRow.locator(".usage-row-owner")).toHaveText(agent.name);

    const restrictedRow = table.locator("tbody tr").filter({ hasText: "受限工作区" });
    await expect(restrictedRow).toHaveCount(1);
    await expect(restrictedRow.getByRole("link")).toHaveCount(0);
    await expect(restrictedRow.locator(".avatar")).toHaveCount(0);
    await expect(restrictedRow.locator(".usage-row-owner")).toHaveCount(0);
    await expect(restrictedRow).not.toContainText(secretId);
    await expect(restrictedRow).not.toContainText(secretBotId);
    await expect(restrictedRow).not.toContainText(agent.name);
    await expect(restrictedRow.getByRole("cell")).toHaveText(["11.02m", "10.88m", "32.82k", "11.05m", "98.7%"]);

    const internalRow = table.locator("tbody tr").filter({ hasText: "内部自动工作区" });
    await expect(internalRow.getByRole("link")).toHaveCount(0);
    await expect(internalRow.locator(".usage-row-owner")).toHaveText("内部执行助手");

    const mainFallbackRow = table.locator("tbody tr").filter({ hasText: "已归档主助手" });
    await expect(mainFallbackRow.getByRole("link")).toHaveCount(0);
    await expect(mainFallbackRow.locator(".usage-row-owner")).toHaveCount(0);

    await usage.getByRole("button", { name: "按助手", exact: true }).click();
    const agentRestricted = table.locator("tbody tr").filter({ hasText: "受限工作区" });
    await expect(agentRestricted).toHaveCount(1);
    await expect(agentRestricted.getByRole("link")).toHaveCount(0);
    await expect(agentRestricted).not.toContainText(secretBotId);
    await expect(table.locator("tbody tr").filter({ hasText: "内部执行助手" }).getByRole("link")).toHaveCount(0);
    await expect(table.getByRole("link", { name: agent.name, exact: true })).toHaveAttribute("href", `#agents/${agent.id}`);

    await usage.getByRole("button", { name: "按运行时", exact: true }).click();
    await expect(table.locator("tbody tr").filter({ hasText: /Codex/u }).getByRole("cell")).toHaveText(["11.02m", "10.88m", "33.12k", "11.06m", "98.7%"]);

    await usage.getByRole("button", { name: "按助手会话", exact: true }).click();
    return usage;
  };

  const before = await assertView();
  await before.getByRole("button", { name: "关闭", exact: true }).click();
  const archive = await request.patch(`/api/conversations/${visibleSide.id}/archive`, { data: { archived: true } });
  await expect(archive).toBeOK();
  await page.reload();
  const after = await assertView();
  await after.getByRole("link", { name: "可见核对工作区", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#chat/${visibleSide.id}$`, "u"));
  await expect(page.getByRole("tabpanel", { name: "可见核对工作区" })).toContainText("用量核对完成");
});

test("links outcomes and automations and keeps scheduled results in their run history", async ({ page, request }, info) => {
  const { agent, conversation } = await seedChat(request, "发布验收助手", "发布检查对话");
  await page.goto(`/#chat/${conversation.id}`);
  const seeded = await post<{ outcome: Outcome }>(request, "outcomes", { title: "发布验收目标", aim: "确认发行包可安装。" });
  await expect(await request.patch(`/api/outcomes/${seeded.outcome.id}`, { data: {
    needs: ["签名通过", "覆盖率通过"], results: ["首次安装正常"],
  } })).toBeOK();
  await openWorkspacePage(page, "目标");
  await expect(page.getByRole("button", { name: "新建目标" })).toHaveCount(0);
  const outcomeLink = page.getByRole("link", { name: /发布验收目标/u });
  await expect(outcomeLink).toBeVisible();
  const outcomes = await (await request.get("/api/outcomes")).json() as { outcomes: Outcome[] };
  const outcome = outcomes.outcomes.find((item) => item.title === "发布验收目标")!;
  expect(outcome.needs).toEqual(["签名通过", "覆盖率通过"]);

  await page.getByRole("searchbox", { name: "搜索目标" }).fill("不存在的验收目标");
  await expect(outcomeLink).toHaveCount(0);
  await page.getByRole("button", { name: "清除筛选", exact: true }).click();
  await outcomeLink.click();
  const outcomeDetails = page.getByRole("dialog", { name: "发布验收目标", exact: true });
  await expect(outcomeDetails).toContainText("暂无关联任务");
  await expect(outcomeDetails).toContainText("暂无关联自动化");
  await outcomeDetails.getByRole("button", { name: "编辑目标", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "编辑目标", exact: true });
  await choose(edit, "状态", "受阻");
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(outcomeDetails.locator(".detail-meta")).toContainText("受阻");
  await outcomeDetails.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: /受阻\s+1/u }).click();
  await expect(outcomeLink).toBeVisible();

  await post(request, "routines", { agentId: agent.id, outcomeId: outcome.id, title: "发布包校验例程",
    prompt: "Fixture reply: 校验完成", intervalMinutes: 1440 });
  await openWorkspacePage(page, "自动化");
  await expect(page.getByRole("button", { name: "新建自动化" })).toHaveCount(0);
  const routineLink = page.getByRole("link", { name: /发布包校验例程/u });
  await expect(routineLink).toContainText("每天");
  const schedule = page.getByRole("switch", { name: "调度 · 发布包校验例程" });
  await expect(schedule).toHaveAttribute("aria-checked", "true");
  await schedule.click();
  await expect(schedule).toHaveAttribute("aria-checked", "false");
  await page.getByRole("button", { name: /已暂停\s+1/u }).click();
  await routineLink.click();
  const routineDetails = page.getByRole("dialog", { name: "发布包校验例程", exact: true });
  await expect(routineDetails).toContainText("尚未运行");
  await expect(routineDetails.getByRole("link", { name: "查看目标" })).toHaveAttribute("href", `#outcomes/${outcome.id}`);
  await routineDetails.getByRole("button", { name: "编辑", exact: true }).click();
  const editRoutine = page.getByRole("dialog", { name: "编辑自动化", exact: true });
  await choose(editRoutine, "触发方式", "每周定时");
  await editRoutine.getByLabel("主机时间", { exact: true }).fill("16:30");
  await editRoutine.getByRole("button", { name: "保存", exact: true }).click();
  await expect(routineDetails).toContainText("每周五 16:30");
  await routineDetails.getByRole("button", { name: "启用", exact: true }).click();
  await expect(routineDetails.getByRole("button", { name: "暂停", exact: true })).toBeEnabled();
  await routineDetails.getByRole("button", { name: "立即运行", exact: true }).click();

  const run = routineDetails.locator(".work-result");
  await expect(run.locator(".task-state")).toHaveText("已完成");
  await expect(run).toContainText("校验完成");
  await expect(run.getByRole("link", { name: "查看结果", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("automation-run-history.png"), animations: "disabled" });
  await routineDetails.getByRole("link", { name: "查看目标", exact: true }).click();
  await expect(outcomeDetails).toContainText("暂无关联任务");
  const linked = outcomeDetails.getByRole("link", { name: "发布包校验例程", exact: true });
  await expect(linked).toBeVisible();
  await page.screenshot({ path: info.outputPath("linked-outcome-with-results.png"), animations: "disabled" });

  await linked.click();
  await routineDetails.getByRole("button", { name: "编辑", exact: true }).click();
  await editRoutine.getByRole("textbox", { name: "执行指令", exact: true }).fill("Fixture approval: 确认自动化交付");
  await editRoutine.getByRole("button", { name: "保存", exact: true }).click();
  await routineDetails.getByRole("button", { name: "立即运行", exact: true }).click();
  const pending = routineDetails.locator(".work-result").filter({ hasText: "等待审批" });
  await pending.getByRole("link", { name: "打开运行会话", exact: true }).click();
  const approval = page.locator(".chat-approval");
  await expect(approval).toContainText("确认自动化交付");
  await approval.getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.locator(".transcript")).toContainText("测试操作已批准。");
});

test("opens a Bot goal and runs its event automation from the Bot panel", async ({ page, request }) => {
  const { agent, conversation } = await seedChat(request, "入库检查助手", "入库检查对话");
  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: `查看助手资料：${agent.name}`, exact: true }).click();
  const panel = page.locator(".context");
  const panelWidth = await panel.evaluate(element => element.clientWidth);
  const goalTitle = "跟踪发布包入库";
  const automationTitle = "校验新入库的发布包";
  const { outcome } = await post<{ outcome: Outcome }>(request, "outcomes", {
    agentId: agent.id, title: goalTitle, aim: "记录每次新入库的发布包校验结果。",
  });
  await post(request, "routines", { agentId: agent.id, outcomeId: outcome.id, title: automationTitle,
    prompt: "Fixture reply: 入库发布包校验通过。", intervalMinutes: 60, schedule: { kind: "event" } });
  await panel.getByRole("button", { name: "目标", exact: true }).click();
  expect(await panel.evaluate(element => element.clientWidth)).toBe(panelWidth);
  await expect(panel.getByRole("button", { name: "新建目标" })).toHaveCount(0);
  await panel.getByRole("button", { name: new RegExp(goalTitle, "u") }).click();
  await expect(panel.getByRole("heading", { name: goalTitle, exact: true })).toBeVisible();
  const response = await request.get(`/api/outcomes?agentId=${agent.id}`);
  await expect(response).toBeOK();
  const { outcomes } = await response.json() as { outcomes: Outcome[] };
  expect(outcomes).toContainEqual(expect.objectContaining({ title: goalTitle, agentId: agent.id }));

  const backToOverview = async () => {
    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.getByRole("button", { name: "返回助手资料" }).click();
  };
  await backToOverview();
  await panel.getByRole("button", { name: "自动化", exact: true }).click();
  await expect(panel.getByRole("button", { name: "新建自动化" })).toHaveCount(0);
  await panel.getByRole("button", { name: new RegExp(automationTitle, "u") }).click();
  await expect(panel.getByRole("heading", { name: automationTitle, exact: true })).toBeVisible();
  await expect(panel.getByText("等待事件", { exact: true })).toBeVisible();

  await backToOverview();
  await panel.getByRole("button", { name: "目标", exact: true }).click();
  await panel.getByRole("button", { name: new RegExp(goalTitle, "u") }).click();
  await panel.getByRole("link", { name: automationTitle, exact: true }).click();
  await panel.getByRole("button", { name: "立即运行", exact: true }).click();
  const result = panel.locator(".work-result");
  await expect(result).toContainText("入库发布包校验通过。");
  await result.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(page.locator(".transcript")).toContainText("入库发布包校验通过。");
});

test("restores the task list position, follows a reordered task after cancellation and retries it", async ({ page, request }) => {
  const { agent, conversation } = await seedChat(request, "任务回归助手", "任务审批入口");
  const { task: seeded } = await post<{ task: Task }>(request, "tasks", {
    agentId: agent.id, title: "等待审批的验收", description: "Fixture approval: 确认发布条件", maxAttempts: 2,
  });
  for (let index = 0; index < 30; index++) {
    await post(request, "tasks", { agentId: agent.id, title: "其他任务" + index, description: "列表位置回归" });
  }
  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: `查看助手资料：${agent.name}`, exact: true }).click();
  const details = page.locator(".context");
  await details.getByRole("button", { name: "任务", exact: true }).click();
  const selected = details.locator(".planning-list").getByRole("button", { name: /等待审批的验收/u });
  await expect(selected.locator(".task-preview")).toHaveText("Fixture approval: 确认发布条件");
  await selected.scrollIntoViewIfNeeded();
  const scrollTop = () => details.locator(".context-scroll").evaluate(el => el.scrollTop);
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);
  await selected.click();
  const task = details.locator(".context-record");
  await expect(task.locator(".task-state")).toHaveText("待开始");
  await expect(details.locator(".planning-list")).toBeHidden();
  await details.getByRole("button", { name: "返回列表" }).click();
  await expect(selected).toBeFocused();
  await expect.poll(scrollTop).toBe(before);
  await selected.click();
  await task.getByRole("button", { name: "开始", exact: true }).click();
  await expect(task.locator(".task-state")).toHaveText("等待审批");
  await expect(task.getByRole("button", { name: "处理审批" })).toBeVisible();
  await expect(task.locator(".task-timeline")).toHaveCount(0);
  await expect(task.getByRole("button", { name: "恢复", exact: true })).toBeVisible();
  await task.getByRole("button", { name: "取消任务", exact: true }).click();
  await expect(task.locator(".task-state")).toHaveText("已取消");
  await expect(details.locator(".planning-list")).toBeHidden();
  await details.getByRole("button", { name: "返回列表" }).click();
  await expect(task).toBeHidden();
  await expect(details.locator(".planning-list button[aria-current=true]")).toBeFocused();
  await expect(details.locator(".planning-list button[aria-current=true]")).toBeInViewport();
  await details.locator(".planning-list").getByRole("button", { name: /等待审批的验收/u }).click();
  await task.getByRole("button", { name: "重试", exact: true }).click();
  await expect(task.locator(".task-state")).toHaveText("等待审批");
  await task.getByRole("button", { name: "取消任务", exact: true }).click();
  await expect(task.locator(".task-state")).toHaveText("已取消");
  await expect(task.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
  await expect.poll(async () => {
    const response = await request.get(`/api/tasks?agentId=${agent.id}`);
    const { tasks } = await response.json() as { tasks: Task[] };
    return tasks.find(({ id }) => id === seeded.id)?.attemptCount;
  }).toBe(2);
});

test.describe("Quota display", () => {
  test.use({ timezoneId: "Asia/Shanghai" });

  test("shows account limits by device with separate Google pools and missing windows", async ({ page }, info) => {
    const remote = "b".repeat(64);
    await page.route("**/api/workspace?cached=1", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.hosts.push({ id: remote, name: "Linux fixture", online: true, agents: [] },
        { id: "c".repeat(64), name: "Offline fixture", online: false, agents: [] });
      return route.fulfill({ response, json: data });
    });
    let refresh = false;
    function response(id: string, peer = false) {
      const row = (pool: string, minutes: number, remainingPercent: number, resetsAt: string) =>
        ({ pool, minutes, remainingPercent, resetsAt });
      if (id === "antigravity-acp") return { status: "ready", windows: [
        row("gemini", 300, 70, "2030-01-30T06:14:32Z"), row("gemini", 10080, 29, "2030-01-30T08:40:44Z"), row("claude_gpt", 300, 0, "2030-01-30T06:25:06Z"), row("claude_gpt", 10080, 100, "2030-02-05T16:05:06Z"),
      ] };
      if (id === "grok-acp") return refresh ? { status: "failed", windows: [] }
        : { status: "ready", account: "x•••@example.test", windows: [row("grok", 10080, 85, "2030-02-04T14:13:22Z")] };
      return { status: "ready", account: peer ? "b•••@example.test" : "a•••@example.test",
        windows: [row("codex", 300, peer ? 35 : 97, "2030-01-30T07:00:00Z"), row("codex", 10080, peer ? 12 : 81, "2030-02-05T19:35:18Z")] };
    }
    await page.route("**/api/providers/*/quota", (route) =>
      route.fulfill({ json: response(route.request().url().split("/").at(-2)!) }));
    await page.route("**/api/workspace/hosts/" + remote + "/relay", (route) => {
      const path = route.request().postDataJSON().resource;
      return route.fulfill({ json: path.endsWith("/quota") ? response(path.split("/")[1], true) : { conversations: [], threads: [] } });
    });
    await page.goto("/#chat");
    const settings = await openUsage(page);
    await settings.getByRole("button", { name: "账号额度" }).click();
    const local = settings.locator(".quota-device").first();
    const peer = settings.locator(".quota-device").nth(1);
    await expect(local).toContainText("a•••@example.test");
    await expect(peer).toContainText("b•••@example.test");
    await expect(peer).toContainText("35%");
    await expect(settings.getByText("设备离线", { exact: true })).toBeVisible();
    await expect(local.getByRole("group", { name: "Grok" })).toContainText("未提供");
    const agy = local.getByRole("group", { name: "Antigravity" });
    await expect(agy.getByText("Antigravity", { exact: true })).toHaveCount(1);
    const logo = agy.locator(".runtime-logo img:visible");
    await expect(logo).toHaveCount(1);
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(agy.locator(".quota-pool")).toHaveText(["Gemini", "Claude / GPT"]);
    await expect(settings.locator(".usage-scope")).toContainText("Asia/Shanghai");
    await expect(agy.locator("time")).toHaveText([
      "1/30 14:14 重置", "1/30 16:40 重置", "1/30 14:25 重置", "2/6 00:05 重置",
    ]);
    await expect(agy.locator(".quota-cell strong")).toHaveText(["70%", "29%", "0%", "100%"]);
    await expect(local.locator(".quota-cell strong")).toHaveText(["97%", "81%", "85%", "70%", "29%", "0%", "100%"]);
    await page.screenshot({ path: info.outputPath("account-limits.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await local.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expect(local.locator(".runtime-logo img:visible")).toHaveCount(3);
    await page.screenshot({ path: info.outputPath("account-limits-mobile.png") });
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await expect(agy.locator("img.runtime-logo-light")).toBeVisible();
    await page.screenshot({ path: info.outputPath("account-limits-light.png") });
    refresh = true;
    await settings.getByRole("button", { name: "刷新用量" }).click();
    await expect(local).toContainText("刷新失败 · 缓存");
    await page.setViewportSize({ width: 990, height: 865 });
    await page.goto("/#chat");
    await page.reload();
    await openUsage(page);
    await settings.getByRole("button", { name: "账号额度" }).click();
    await expect(local).toContainText("刷新失败 · 缓存");
    await expect(local).toContainText("85%");
    await expect(local).toContainText("70%");
    await settings.getByRole("button", { name: "Token 用量" }).click();
    await expect(settings.locator(".usage-totals")).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("keeps Bot planning records usable after missing or failed detail requests", { tag: "@fresh-daemon" }, async ({ page, request }) => {
  const { agent, conversation } = await seedChat(request, "巡检助手", "例行检查");
  const { task } = await post<{ task: Task }>(request, "tasks", { agentId: agent.id, title: "巡检任务", description: "核实发布进度" });
  for (const status of ["completed", "paused"]) {
    const { outcome } = await post<{ outcome: Outcome }>(request, "outcomes", { agentId: agent.id, title: status, aim: "验证发布计划" });
    await expect(await request.patch("/api/outcomes/" + outcome.id, { data: { status } })).toBeOK();
  }
  for (const intervalMinutes of [15, 2880, 10080]) {
    await post(request, "routines", { agentId: agent.id, intervalMinutes, title: "巡检 " + intervalMinutes, prompt: "核对项目" });
  }
  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "查看助手资料：" + agent.name }).click();
  const panel = page.locator("#bot-details");
  const action = (name: string | RegExp) => panel.getByRole("button", { name, exact: true });
  await action("目标").click();
  await expect(action(/completed/u)).toContainText("已达成");
  await expect(action(/paused/u)).toContainText("已暂停");
  await action("返回助手资料").click();
  await action("任务").click();
  const taskPath = "**/api/tasks/" + task.id;
  await page.route(taskPath, route => route.fulfill({ status: 404 }), { times: 1 });
  await action(/巡检任务/u).click();
  await expect(panel).toContainText("找不到这条记录");
  await action("返回列表").click();
  await page.route(taskPath, route => route.fulfill({ status: 503, json: { message: "任务暂不可用" } }), { times: 1 });
  await action(/巡检任务/u).click();
  await expect(panel.getByRole("alert")).toContainText("任务暂不可用");
  await page.route(taskPath,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),externalActions:[
      {actionId:"one",canCheck:true,kind:"gmail_send",phase:"unknown",version:1,canRetry:false,lastCheckedAt:null},
      {actionId:"two",kind:"github_write_issue",phase:"confirmed",version:2,canRetry:false,lastCheckedAt:null},
    ],peerUsage:{partial:false,inputTokens:25,outputTokens:6,coveredInput:25,cacheRate:0.8,
      runs:[{id:"other",host:"remote",providerId:"fixture",startedAt:new Date().toISOString(),attempt:1,input:25,output:6,cachedInput:20}]},
      usage:{partial:true,inputTokens:100,outputTokens:42,cacheRate:0.5,coveredInput:80,
      runs:[{id:"run",providerId:"fixture",startedAt:new Date().toISOString(),attempt:1,role:"execute",sources:[{taskId:"alpha"},{taskId:"beta"}],wakeInputs:2,catalogBytes:120,input:100,output:42,cachedInput:40}]}}});
  },{times:1});
  await action("重试").click();
  await expect(panel.locator(".context-record")).toContainText("核实发布进度");
  await expect(panel).toContainText("结果未知，待核实");
  await expect(panel).toContainText("github_write_issue · 已确认");
  await expect(action("批准")).toHaveCount(0);
  await panel.locator("summary").filter({hasText:"本机用量"}).click();
  await expect(panel).toContainText("缓存命中率 50.0%");
  await expect(panel).toContainText("100 / 40 / 42");
  await expect(panel).toContainText("alpha");
  await expect(panel).toContainText("beta");
  await expect(panel).toContainText("工具目录 120 B");
  await expect(panel).toContainText("唤醒输入 2");
  await page.screenshot({path:"build/task-ledger.png"});
  await panel.locator("summary").filter({hasText:"远端用量"}).click();
  await expect(panel).toContainText("25 / 20 / 6");
  const checks: unknown[]=[];
  await page.route(taskPath+"/check-action",route=>{
    checks.push(route.request().postDataJSON());
    return route.fulfill({json:{actionId:"one",kind:"gmail_send",phase:"confirmed",version:2,canRetry:false,lastCheckedAt:new Date().toISOString()}});
  });
  await expect(action("只读核实")).toHaveCount(1);
  await page.screenshot({path:"build/check-action.png"});
  await action("只读核实").click();
  await expect.poll(()=>checks).toEqual([{actionId:"one",version:1}]);
  await expect(action("只读核实")).toHaveCount(0);
  await action("返回列表").click();
  await action("返回助手资料").click();
  await action("自动化").click();
  await expect(action(/巡检 15/u)).toContainText("每 15 分钟");
  await expect(action(/巡检 2880/u)).toContainText("每 2 天");
  await expect(action(/巡检 10080/u)).toContainText("每周");
  const runs = "**/api/routines/*/runs";
  await page.route(runs, route => route.fulfill({ status: 404 }), { times: 1 });
  await action(/巡检 2880/u).click();
  await expect(panel.locator(".context-record p.muted")).toContainText("尚未运行");
  await action("返回列表").click();
  await page.route(runs, route => route.fulfill({ status: 503, json: { message: "读取历史失败" } }), { times: 1 });
  await action(/巡检 15/u).click();
  await expect(panel.getByRole("alert")).toContainText("读取历史失败");
  await action("重试").click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await action("编辑").click();
  const edit = page.getByRole("dialog", { name: "编辑自动化" });
  await choose(edit, "触发方式", "事件触发");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(panel.locator(".context-record")).toContainText("等待事件");
});

test("distinguishes unavailable, unsupported and signed-out quotas when refreshing usage", async ({ page }) => {
  let retry = false;
  await page.route("**/api/providers/*/quota", route => {
    const provider = route.request().url().split("/").at(-2);
    if (!retry) return route.fulfill({ status: provider === "codex-app-server" ? 404 : 503 });
    const status = provider === "codex-app-server" ? "ready" : provider === "grok-acp" ? "auth_required" : "unavailable";
    return route.fulfill({ json: { status, windows: [] } });
  });
  await page.goto("/#chat");
  const settings = await openUsage(page);
  await settings.getByRole("button", { name: "账号额度" }).click();
  const local = settings.locator(".quota-device").first();
  await expect(local).toContainText("当前版本或套餐未提供额度");
  await expect(local).toContainText("读取失败");
  retry = true;
  await settings.getByRole("button", { name: "刷新用量" }).click();
  for (const text of ["当前账号", "需要登录", "运行时不可用"]) await expect(local).toContainText(text);
  await page.route("**/api/usage?days=365", route => route.abort(), { times: 1 });
  await settings.getByRole("button", { name: "Token 用量" }).click();
  await settings.getByRole("alert").getByRole("button", { name: "重试" }).click();
  await expect(settings.locator(".usage-totals")).toBeVisible();
});

test("keeps pending review out of completed outcome totals", { tag: "@fresh-daemon" }, async ({page,request}) => {
  const {agent}=await seedChat(request,"发布检查助手","发布检查");
  const {outcome}=await post<{outcome:Outcome}>(request,"outcomes",{agentId:agent.id,title:"打包",aim:"校验交付结果"});
  const {task}=await post<{task:Task}>(request,"tasks",{agentId:agent.id,title:"核对",description:"检查签名"});
  await page.route(/\/api\/tasks(\?|$)/,route=>route.fulfill({json:{
    tasks:[{...task,outcomeId:outcome.id,status:"COMPLETED",reviewPending:true}],
  }}));
  await page.goto("/#outcomes");
  await expect(page.locator(".outcome-foot b")).toHaveText("0 / 1");
});
