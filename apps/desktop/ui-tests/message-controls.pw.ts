import { expect, test } from "./fixtures.js";

test("supports keyboard transcript actions and preserves a file draft across a failed send", async ({ page, request, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const created = await request.post("/api/agents", { data: {
    name: "交接测试助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "en",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  const greeting = "Hi! What can I help you with?";
  await page.goto(`/#chat/${conversation.id}`);
  const row = page.getByRole("article").filter({ hasText: greeting });
  const trigger = row.getByRole("button", { name: "消息操作" });
  const menu = page.getByRole("menu", { name: "消息操作" });
  await expect(row).toBeVisible();
  await trigger.focus();
  await trigger.press("ArrowDown");
  const items = menu.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await items.first().press("End");
  await expect(items.last()).toBeFocused();
  await items.last().press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await items.first().press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await items.last().press("Home");
  await expect(items.first()).toBeFocused();
  await items.first().press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();

  const bubble = row.getByText(greeting, { exact: true });
  await bubble.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    getSelection()?.addRange(range);
  });
  await bubble.click({ button: "right" });
  await expect(menu).toBeHidden();
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await bubble.click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.setViewportSize({ width: 960, height: 850 });
  await expect(menu).toBeHidden();
  await bubble.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "复制消息" }).click();
  await expect(row.getByRole("status")).toHaveText("已复制");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(greeting);

  await page.evaluate(async () => {
    await navigator.clipboard.writeText("prior fixture clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execute = document.execCommand.bind(document);
    let denied = false;
    document.execCommand = (command, showUI, value) => {
      if (command === "copy" && !denied) { denied = true; return false; }
      return execute(command, showUI, value);
    };
  });
  await bubble.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "复制消息" }).click();
  await expect(page.getByRole("alert")).toHaveText("无法访问剪贴板");
  await page.getByRole("button", { name: "关闭提示" }).click();
  await bubble.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "复制消息" }).click();
  expect(await page.evaluate(() => {
    Reflect.deleteProperty(navigator, "clipboard");
    return navigator.clipboard.readText();
  })).toBe(greeting);

  await bubble.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "置顶消息" })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "标为未读" }).click();
  await expect(page.getByText("从这里未读")).toBeVisible();
  await page.getByRole("button", { name: "标为已读" }).click();
  await expect(page.getByText("从这里未读")).toBeHidden();

  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const attach = page.getByRole("button", { name: "附加文件" });
  await editor.fill("请核对交接记录。");
  async function pick(name: string, data: Buffer) {
    const chooser = page.waitForEvent("filechooser");
    await attach.click();
    await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: data });
  }
  await pick("large.txt", Buffer.alloc(256 * 1024 + 1, "a"));
  await expect(page.getByRole("alert")).toContainText("请选择 256 KB 以内的文本文件");
  await expect(editor).toHaveValue("请核对交接记录。");
  await pick("binary.txt", Buffer.from([0, 1, 2]));
  await expect(page.getByRole("alert")).toContainText("只支持图片和文本文件");
  await pick("交接记录.txt", Buffer.from("完成常规检查。"));
  const draft = "请核对交接记录。\n\n交接记录.txt\n\n完成常规检查。";
  await expect(editor).toHaveValue(draft);
  await expect(editor).toBeFocused();
  await page.route(`**/api/conversations/${conversation.id}/prompt`, (route) => route.fulfill({
    status: 503, json: { message: "发送暂时失败" },
  }), { times: 1 });
  await editor.press("Enter");
  await expect(page.getByRole("alert")).toContainText("发送暂时失败");
  await expect(editor).toHaveValue(draft);
  await page.screenshot({ path: info.outputPath("file-draft-on-send-error.png") });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("article").filter({ hasText: "请核对交接记录。" })).toContainText("完成常规检查。");
  await expect(editor).toBeEmpty();
});

test("opens an archived thread from the conversation menu and restores its draft", async ({ page, request }, info) => {
  const name = "线程测试助手";
  const response = await request.post("/api/agents", { data: {
    name, providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(response).toBeOK();
  const { conversation } = await response.json();
  await page.goto(`/#chat/${conversation.id}`);
  const tabs = page.getByRole("tablist", { name: `${name}的会话` });
  const main = tabs.getByRole("tab", { name, exact: true });
  const picker = page.getByRole("button", { name: "会话列表", exact: true });
  await picker.press("ArrowDown");
  await expect(main).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+n");
  const create = page.getByRole("dialog", { name: "新建工作区" });
  await create.getByRole("textbox", { name: "名称" }).fill("等待评审的线程");
  await create.getByRole("button", { name: "创建工作区" }).click();
  const side = tabs.getByRole("tab", { name: "等待评审的线程" });
  await expect(create).toBeHidden();
  const firstMessage = page.getByRole("textbox", { name: "消息", exact: true });
  await firstMessage.fill("开始评审");
  await firstMessage.press("Enter");
  await expect(page.locator(".transcript .assistant").last()).toBeVisible();
  await picker.press("ArrowDown");
  await expect(side).toHaveAttribute("aria-selected", "true");
  await expect(side).toContainText("用户发起");
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await page.keyboard.press("Escape");
  await editor.fill("留给下次评审的草稿。");
  await picker.press("ArrowDown");
  await side.press("Home");
  await expect(main).toBeFocused();
  await main.press("Enter");
  await expect(page).toHaveURL(new RegExp(conversation.id + "$"));
  await picker.press("ArrowDown");
  await main.press("End");
  await expect(side).toBeFocused();
  await side.press("ArrowUp");
  await expect(main).toBeFocused();
  await main.press("ArrowUp");
  await expect(side).toBeFocused();
  await side.press("Enter");
  await expect(editor).toHaveValue("留给下次评审的草稿。");

  const menu = page.getByRole("menu", { name: "会话操作" });
  await picker.press("ArrowDown");
  await side.press("Shift+F10");
  await expect(menu.getByRole("menuitem", { name: "归档工作区" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(side).toBeFocused();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "归档工作区", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(conversation.id + "$"));
  await picker.press("ArrowDown");
  await expect(main).toHaveAttribute("aria-selected", "true");
  const archives = page.getByRole("dialog", { name: "工作区与归档管理" });
  await archives.getByRole("button", { name: /^已归档 \d/u }).click();
  await archives.getByRole("tab", { name: "等待评审的线程" }).click();
  await expect(archives).toBeHidden();
  await picker.press("ArrowDown");
  await expect(side).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("恢复工作区后可以继续发消息。")).toBeVisible();
  await expect(editor).toBeHidden();
  await side.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "恢复工作区" }).click();
  await expect(editor).toHaveValue("留给下次评审的草稿。");
  await page.screenshot({ path: info.outputPath("reopened-thread-draft.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".chat-compact-workspace-title")).toHaveText("等待评审的线程");
  await expect(page.locator(".chat-compact-workspace-title")).toBeVisible();
  await expect(page.getByRole("button", { name: "归档工作区", exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("reopened-workspace-narrow.png") });
});

test("abandons empty workspaces and retries a lost creation response without duplicating the thread", async ({ page, request }) => {
  const response = await request.post("/api/agents", { data: {
    name: "工作区草稿助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation } = await response.json();
  const url = `/#chat/${conversation.id}`;
  await page.goto(url);
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const create = async () => {
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+n");
    const dialog = page.getByRole("dialog", { name: "新建工作区" });
    await dialog.getByRole("textbox", { name: "名称" }).fill("未发送工作区");
    await dialog.getByRole("button", { name: "创建工作区" }).click();
    await expect(editor).toHaveAttribute("placeholder", "在「未发送工作区」中发消息");
  };
  const saved: string[] = [];
  await page.route("**/side-threads**", async route => {
    const result = await route.fetch();
    saved.push((await result.json()).conversation.id);
    if (saved.length === 1) return route.fulfill({ status: 503, json: { message: "确认超时" } });
    await route.fulfill({ response: result });
  });
  await create();
  await editor.fill("   ");
  await editor.press("Enter");
  await page.goto(url);
  await expect(editor).toHaveValue("");
  expect(saved).toEqual([]);
  await create();
  await editor.fill("第一次发送");
  await editor.press("Enter");
  await expect(page.getByRole("alert")).toContainText("确认超时");
  await expect(editor).toHaveValue("第一次发送");
  await editor.press("Enter");
  await expect(editor).toHaveValue("");
  expect(saved).toHaveLength(2);
  expect(saved[1]).toBe(saved[0]);
});

test("stores separate traces on replies from one turn", async ({ page, request }, info) => {
  const response = await request.post("/api/agents", { data: { name: "轨迹回放", providerId: "codex-app-server", greetingLanguage: "zh-CN" } });
  await expect(response).toBeOK();
  const { conversation } = await response.json();
  const endpoint = "/api/conversations/" + conversation.id;
  await expect(await request.post(endpoint + "/prompt", { data: { content: "Fixture independent traces" } })).toBeOK();
  const history = async () => (await (await request.get(endpoint + "/messages")).json()).messages
    .filter((row: { role: string; runId?: string }) => row.role === "assistant" && row.runId);
  await expect.poll(async () => (await history()).length).toBe(4);
  const messages = await history();
  const labels = ["检查提交", "查看构建", "合入主线"];
  expect(new Set(messages.map((row: { runId: string }) => row.runId)).size).toBe(1);
  expect(messages.map((row: { traceSteps: { label: string }[] }) => row.traceSteps.map(step => step.label)))
    .toEqual([[], ...labels.map(label => [label])]);
  expect(messages[1].traceSteps[0].status).toBe("completed");
  expect(messages.filter((m: { traceMetrics?: unknown }) => m.traceMetrics)).toHaveLength(1);
  expect(messages.at(-1).traceMetrics.outputTokens).toBe(10);
  const aggregate = await (await request.get("/api/runs/" + messages[0].runId + "/trace")).json();
  expect(aggregate.traceSteps).toEqual(messages.flatMap((m: { traceSteps: unknown[] }) => m.traceSteps));
  await page.goto(`/#chat/${conversation.id}`);
  const rows = page.locator(".transcript article.assistant").filter({ hasText: /准备检查|检查提交|查看构建|已合入/u });
  const summaries = page.locator(".transcript .run-process");
  await expect(rows).toHaveCount(4);
  await expect(summaries).toHaveCount(0);
  await page.reload();
  const dialog = page.getByRole("dialog", { name: "运行轨迹" });
  for (const [i, row] of messages.entries()) {
    await rows.nth(i).getByRole("button", { name: "消息操作" }).click();
    await expect(page.getByRole("menuitem", { name: "置顶消息" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "查看 Trace" }).click();
    await expect(dialog).not.toContainText(/第 \d+ \/ \d+ 条回复/u);
    await expect(dialog.locator(".run-step-count")).toHaveText(`共 ${row.traceSteps?.length ?? 0} 步`);
    if (!i) await expect(dialog).toContainText("本条回复没有记录步骤");
    else await expect(dialog.locator(".trace-step-label")).toHaveText([labels[i - 1]]);
    if (i === 2) await page.screenshot({ path: info.outputPath("reply-trace.png") });
    await expect(dialog.getByRole("button", { name: "查看完整运行" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "关闭" }).click();
    await expect(rows.nth(i)).toContainText(row.content);
  }
});
