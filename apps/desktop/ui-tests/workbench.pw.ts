import type { APIRequestContext, Locator, Page, TestInfo, WebSocketRoute } from "@playwright/test";
import { chatPicker, expect, openChatPicker, test } from "./fixtures.js";

const nav = (page: Page) => page.getByRole("navigation", { name: "主导航" });
const form = (page: Page) => page.locator(".agent-create-form");
const composer = (page: Page) => page.locator(".composer");
const detailsButton = (page: Page) => page.getByRole("button", { name: /^查看助手资料：/u });
const screenshot = (page: Page, info: TestInfo, name: string) =>
  page.screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });
const settings = (page: Page) => page.getByRole("dialog", { name: "设置", exact: true });
const openSettings = (page: Page) => page.locator(".workspace-account").getByRole("button", { name: "设置", exact: true }).click();
const conversationTab = (page: Page, id: string) => page.locator(`[id="conversation-tab-${id}"]`);
const conversationList = (page: Page) => page.getByRole("group", { name: "会话列表", exact: true });

async function expectCentered(control: Locator) {
  await expect(control).toBeVisible();
  await expect.poll(() => control.evaluate((button) => {
    const transcript = button.closest<HTMLElement>(".transcript")!;
    const rect = button.getBoundingClientRect();
    const center = transcript.getBoundingClientRect().left + transcript.clientWidth / 2;
    return Math.abs(rect.left + rect.width / 2 - center);
  })).toBeLessThan(1);
}

async function chooseCreate(page: Page, name: string) {
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".workspace-popover-panel").getByRole("button", { name, exact: true }).click();
}

async function expectSelectedChat(page: Page, item: Locator) {
  await openChatPicker(page);
  await expect(item).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
}
async function chooseChatCreate(page: Page, name: string) {
  const picker = await openChatPicker(page);
  await picker.getByRole("button", { name, exact: true }).click();
}

async function chooseLook(page: Page, category: string, option: string, picker = form(page)) {
  const shapes = picker.getByRole("group", { name: "形状", exact: true });
  const direct = category === "形状" && await shapes.count() > 0;
  if (!direct) await picker.getByRole("tab", { name: category, exact: true }).click();
  const choice = (direct ? shapes : picker.getByRole("tabpanel", { name: category })).getByRole("button", { name: option, exact: true });
  await expect(choice.locator(".avatar")).toBeVisible();
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
}

async function select(page: Page, trigger: Locator, label: string) {
  await trigger.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

test("creates an agent in the modal and preserves drafts and chat state across navigation", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const modelReads: string[] = [];
  page.on("request", (request) => {
    const id = new URL(request.url()).pathname.match(/^\/api\/providers\/([^/]+)\/models$/u)?.[1];
    if (id) modelReads.push(id);
  });
  const codexCatalog = page.waitForResponse("**/api/providers/codex-app-server/models");
  const grokCatalog = page.waitForResponse("**/api/providers/grok-acp/models");
  const openCodeCatalog = page.waitForResponse("**/api/providers/opencode-acp/models");
  const { serverPubKey } = await (await request.get(`/api/pairing/identity?nonce=${crypto.randomUUID()}`)).json();
  await page.addInitScript((key) => {
    localStorage.setItem("entra.sidebar", "closed");
    if (!localStorage.getItem(key)) localStorage.setItem(key, "{");
  }, `entra.${serverPubKey}.newAgentDraft`);
  await page.goto("/#chat");
  expect((await codexCatalog).ok()).toBe(true);
  expect((await grokCatalog).ok()).toBe(true);
  expect((await openCodeCatalog).ok()).toBe(true);
  expect([...modelReads].sort()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);
  await expect(page.getByRole("heading", { name: "还没有助手" })).toBeVisible();
  await expect(nav(page)).toHaveCount(0);
  await expect(page.getByRole("group", { name: "状态筛选", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(前进|后退|展开侧栏)$/u })).toHaveCount(0);
  await expect(conversationList(page)).toHaveText("暂无助手");
  const account = page.locator(".workspace-account");
  for (const name of ["目标", "自动化", "连接器", "设置"]) await expect(account.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(account.locator(".workspace-popover-trigger")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await chooseCreate(page, "新建助手");
  await expect(page.getByRole("dialog", { name: "新建助手" })).toBeVisible();
  const name = form(page).getByRole("textbox", { name: "助手名称" });
  await expect(form(page).getByRole("button", { name: "创建助手", exact: true })).toBeDisabled();
  await name.fill("已取消草稿");
  await form(page).getByRole("button", { name: "取消", exact: true }).click();
  await chooseCreate(page, "新建助手");
  await expect(name).toHaveValue("");
  await expect(form(page).getByRole("tabpanel", { name: "材质" }).getByRole("button")).toHaveText(["短绒", "长绒", "纯色"]);
  await expect(form(page).locator(".avatar-preview")).toHaveCount(1);
  await screenshot(page, info, "create-materials");
  await expect(name).toHaveAttribute("required", "");
  await expect(form(page).getByRole("textbox", { name: "助手职责" })).toHaveCount(0);
  await name.fill("值班助手");
  await form(page).getByRole("button", { name: "创建助手", exact: true }).click();
  await expect(form(page).getByRole("alert")).toContainText("选择一个模型");
  await expect(form(page).locator(".create-avatar-preview .avatar-preview")).toHaveAttribute("data-tone", "ocean");
  const custom = form(page).getByRole("button", { name: "自定义颜色" });
  await custom.click();
  const color = page.getByRole("dialog", { name: "自定义颜色" });
  const tint = color.getByRole("textbox", { name: "六位色值" });
  await expect(tint).toHaveValue("1d8cff");
  await color.locator(".avatar-spectrum").click({ position: { x: 115, y: 48 } });
  await expect(tint).not.toHaveValue("1d8cff");
  await color.getByRole("slider", { name: "色相" }).press("ArrowLeft");
  await screenshot(page, info, "color-picker");
  await tint.fill("123");
  const apply = color.getByRole("button", { name: "确定" });
  await expect(apply).toBeDisabled();
  await tint.fill("#969696");
  await expect(color.getByRole("alert")).toContainText("灰色用于表示离线");
  await expect(apply).toBeDisabled();
  await tint.press("Escape");
  await expect(color).toBeHidden();
  await expect(custom).toBeFocused();
  await expect(custom).toHaveAttribute("aria-pressed", "false");
  await custom.click();
  await tint.fill("#fa76de");
  await tint.press("Enter");
  await expect(color).toBeHidden();
  await expect(custom).toBeFocused();
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  await expect(name).toHaveValue("值班助手");
  await form(page).getByRole("button", { name: "海蓝", exact: true }).click();
  await expect(form(page).getByRole("alert")).toHaveCount(0);
  await expect(form(page).getByRole("button", { name: "创建助手", exact: true })).toBeEnabled();
  const outline = (label: string) => form(page).getByRole("button", { name: label, exact: true })
    .locator("canvas[data-ready]").evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  expect(await outline("猫头")).not.toEqual(await outline("猫耳"));
  await chooseLook(page, "形状", "猫头");
  await expect(form(page).getByRole("group", { name: "眼睛" })).toHaveCount(0);
  await expect(form(page).getByRole("tab", { name: "眼睛" })).toHaveCount(0);
  await chooseLook(page, "眉毛", "皱眉");
  await chooseLook(page, "眼镜", "黑色圆框");
  await chooseLook(page, "配饰", "石墨耳机");
  await form(page).getByRole("button", { name: "青蓝" }).click();
  const portrait = form(page).locator(".create-avatar-preview .avatar-preview");
  await expect(portrait).toHaveAttribute("data-shape", "cat");
  await expect(portrait).toHaveAttribute("data-eyes", "glance");
  await expect(portrait).toHaveAttribute("data-glasses", "round");
  await expect(portrait).toHaveAttribute("data-accessory", "headphones");
  await chooseLook(page, "材质", "长绒");
  await expect(portrait.locator("canvas[data-ready]")).toBeVisible();
  await expect(portrait).toHaveAttribute("data-material", "plush");
  await chooseLook(page, "配饰", "石墨耳机");
  const accessories = form(page).getByRole("tabpanel", { name: "配饰" });
  await expect(accessories.getByRole("button")).toHaveText(["无配饰", "石墨耳机", "奶白耳机"]);
  await expect(accessories.getByRole("button", { name: "奶白耳机" }).locator(".avatar")).toHaveAttribute("data-shape", "cat");
  await expect(accessories.getByRole("button", { name: "石墨耳机", exact: true }).locator(".avatar")).toHaveAttribute("data-glasses", "round");
  await screenshot(page, info, "avatar-accessories-dark");
  const accessoryTab = form(page).getByRole("tab", { name: "配饰" });
  await accessoryTab.press("ArrowLeft");
  await screenshot(page, info, "avatar-builder-dark");
  await page.keyboard.press("Home");
  const textures = form(page).getByRole("tab", { name: "材质" });
  await expect(textures).toBeFocused();
  await expect(form(page).getByRole("tabpanel", { name: "材质" }).getByRole("button")).toHaveText(["短绒", "长绒", "纯色"]);
  await expect(textures).toHaveAttribute("aria-selected", "true");
  await chooseLook(page, "材质", "纯色");
  await expect(portrait.locator("canvas[data-ready]")).toBeVisible();
  await expect(portrait).toHaveAttribute("data-material", "flat");
  await screenshot(page, info, "avatar-textures-dark");

  const picker = form(page).locator(".runtime-picker").first();
  await picker.getByRole("button", { name: /运行时和模型/ }).click();
  const blossom = picker.getByRole("button", { name: "Codex", exact: true }).locator(".runtime-blossom img:visible");
  await expect(blossom).toHaveCount(1);
  await expect(blossom).toHaveAttribute("src", /fill=(?:%22|')white(?:%22|')/);
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(picker.getByText("默认模型", { exact: true })).toBeVisible();
  await expect(picker.getByText(/模拟运行时/)).toHaveCount(0);
  await picker.getByRole("button", { name: "Codex Fast", exact: true }).click();
  let rejected = false;
  await page.route("**/api/agents/workspace-create", (route) => {
    const request = route.request();
    if (request.method() !== "POST" || rejected) return route.continue();
    rejected = true;
    expect(request.postDataJSON()).toMatchObject({ name: "值班助手", modelName: "codex-fast" });
    expect(request.postDataJSON()).not.toHaveProperty("reasoningEffort");
    return route.fulfill({ status: 400, json: { message: "The selected model is unavailable in this runtime" } });
  });
  await form(page).getByRole("button", { name: "创建助手", exact: true }).click();
  await expect(form(page).getByRole("alert")).toContainText("The selected model is unavailable");
  await expect(name).toHaveValue("值班助手");
  await picker.getByRole("button", { name: "Grok", exact: true }).click();
  await expect(picker.getByRole("button", { name: "Grok Deep", exact: true })).toBeVisible();
  await picker.getByRole("button", { name: "添加运行时" }).click();
  await expect(page).toHaveURL(/#providers$/);
  const grok = page.locator(".provider-row").filter({ hasText: "Grok" });
  await expect(grok.getByRole("link")).toContainText("可用 · 宿主机环境");
  await expect(grok.getByRole("button", { name: /导入本机授权|连接 Grok/ })).toHaveCount(0);
  await screenshot(page, info, "runtime-settings");
  await page.getByRole("button", { name: "返回新建助手" }).click();
  await expect(name).toHaveValue("值班助手");
  await expect(portrait).toHaveAttribute("data-accessory", "headphones");
  await expect(portrait).toHaveAttribute("data-material", "flat");
  await expect(form(page).getByRole("tabpanel", { name: "材质" }).getByRole("button", { name: "纯色" })).toHaveAttribute("aria-pressed", "true");
  await expect(picker.getByRole("button", { name: "Grok", exact: true })).toHaveAttribute("title", /1.0.98 · grok/);
  const modelSearch = picker.getByRole("searchbox", { name: "搜索模型" });
  await modelSearch.click();
  await expect(modelSearch).toBeFocused();
  await modelSearch.pressSequentially("deep");
  await expect(modelSearch).toHaveValue("deep");
  await expect(picker.getByRole("button", { name: "Grok Fast" })).toHaveCount(0);
  await picker.getByRole("button", { name: "Grok Deep", exact: true }).click();

  const effort = picker.getByRole("slider", { name: "推理强度" });
  const effortRow = picker.locator(".runtime-effort-row");
  await expect(effortRow.locator("svg")).toBeVisible();
  await effortRow.click();
  await expect(effort).toBeHidden();
  await effortRow.click();
  await expect(effort).toBeInViewport({ ratio: 1 });
  await effort.press("End");
  await expect(effort).toHaveAttribute("aria-valuetext", "高");
  await picker.getByRole("button", { name: "Grok Deep", exact: true }).click();
  await expect(effort).toHaveAttribute("aria-valuetext", "高");
  await screenshot(page, info, "new-agent-model-picker");
  await modelSearch.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "快速查找" });
  await palette.getByRole("searchbox").fill("外观");
  await palette.getByRole("button", { name: "外观", exact: true }).click();
  await expect(settings(page).getByRole("navigation", { name: "设置分类" })).toBeVisible();
  await settings(page).getByRole("button", { name: "关闭", exact: true }).click();
  await expect(picker.getByRole("searchbox")).toHaveValue("deep");
  await expect(effort).toHaveAttribute("aria-valuetext", "高");
  expect(modelReads.toSorted()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);

  // Simulate losing the response after the local daemon committed the creation.
  let receipt = "";
  await page.route("**/api/agents/workspace-create", async route => {
    const id = route.request().postDataJSON().requestId;
    if (receipt) {
      expect(id).toBe(receipt);
      return route.continue();
    }
    receipt = id;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    await route.abort();
  });
  await form(page).getByRole("button", { name: "创建助手", exact: true }).click();
  await expect(form(page).getByText(/创建结果未确认/)).toBeVisible();
  modelReads.length = 0;
  await page.reload();
  await form(page).getByRole("button", { name: "重试创建", exact: true }).click();
  // Reload can expose the committed chat behind the modal before the retry returns.
  await expect(page.getByRole("dialog", { name: "新建助手" })).toBeHidden();
  const editor = composer(page).getByRole("textbox");
  await expect(editor).toBeVisible();
  await expect(composer(page)).toBeInViewport();
  await expect(composer(page)).toHaveCSS("border-top-left-radius", "24px");
  await expectSelectedChat(page, page.getByRole("tab", { name: "值班助手", exact: true }));
  const transcript = page.locator(".transcript");
  const greeting = transcript.locator(".message-turn.assistant .bubble").getByText("你好！有什么我可以帮你的吗？");
  await expect(greeting).toBeVisible();
  const mainChat = page.url();
  await screenshot(page, info, "new-agent-greeting");
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents).toHaveLength(1);
  expect(agents).toEqual(expect.arrayContaining([expect.objectContaining({
    name: "值班助手", providerId: "grok-acp", modelName: "grok-deep",
    reasoningEffort: "high", avatarId: "lagoon",
    avatarDesign: { shape: "cat", accessory: "headphones", brows: "focused", eyes: "glance", glasses: "round", material: "flat" },
  })]));
  await expect(page.locator(".sidebar-agent .avatar-studio")).toHaveAttribute("data-shape", "cat");
  await expect(detailsButton(page).locator(".avatar-studio")).toHaveAttribute("data-accessory", "headphones");
  const longLine = "这是一段用于检查滚动位置的本地测试文本。";
  await editor.fill(`验证真实桌面消息链路。${longLine.repeat(4)}\n${`${longLine}\n`.repeat(35)}`);
  await expect(editor).toHaveCSS("height", "120px");
  await expect(composer(page)).toHaveCSS("border-top-left-radius", "24px");
  await editor.press("Enter");
  await expect(transcript.getByText("grok-deep:high")).toBeVisible();
  await expect(page).toHaveURL(mainChat);
  await expect(greeting).toHaveCount(1);
  const { bubbleWidth, rowWidth, actionWidth } = await transcript.locator(".message-turn.user .bubble").evaluate((bubble) => ({
    bubbleWidth: bubble.getBoundingClientRect().width,
    rowWidth: bubble.closest(".message-turn")!.getBoundingClientRect().width,
    actionWidth: bubble.closest(".message-line")!.querySelector(".message-actions")!.getBoundingClientRect().width,
  }));
  expect(bubbleWidth).toBeCloseTo(Math.min(rowWidth * .9, rowWidth - actionWidth - 6), 0);
  await transcript.hover();
  const offset = await transcript.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, 45 - offset);
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(45);
  await editor.fill("尚未发送的草稿");
  await expect(composer(page)).toBeInViewport();
  await screenshot(page, info, "workspace-account-menu");
  await openSettings(page);
  await expect(settings(page).getByRole("navigation", { name: "设置分类" })).toBeVisible();
  await screenshot(page, info, "workspace-settings");
  await settings(page).getByRole("button", { name: "关闭", exact: true }).click();
  await expect(editor).toHaveValue("尚未发送的草稿");
  await expect(transcript.getByText("grok-deep:high")).toBeVisible();
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(45);
  const border = await composer(page).evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundImage, width: style.borderTopWidth };
  });
  expect(border).toEqual({ background: "none", width: "1px" });
  await screenshot(page, info, "chat-composer");
  await detailsButton(page).click();
  const details = page.getByRole("complementary", { name: "助手资料" });
  await expect(details.getByRole("heading", { name: "值班助手" })).toBeVisible();
  await expect(details.getByRole("button", { name: "助手设置" })).toHaveCount(0);
  await details.getByRole("button", { name: "切换运行时与模型", exact: true }).click();
  const switcher = page.getByRole("dialog", { name: "切换运行时" });
  await expect(switcher.getByRole("button", { name: "Grok Deep", exact: true })).toHaveAttribute("aria-pressed", "true");
  await switcher.getByRole("button", { name: "OpenCode" }).click();
  await expect(switcher.getByRole("button", { name: "Big Pickle 免费" })).toBeVisible();
  await switcher.getByRole("button", { name: "取消" }).click();
  expect(modelReads.toSorted()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);
  expect(pageErrors).toEqual([]);
});

test("keeps Stop enabled during sending and retries a failed send", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", {
    data: { name: "发送测试助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "en" },
  });
  await expect(created).toBeOK();
  const { conversation, thread } = await created.json();
  expect(thread).toMatchObject({ id: conversation.id, kind: "main" });
  const replies = page.locator(".transcript article.message-turn.assistant .bubble");
  const greeting = replies.getByText("Hi! What can I help you with?", { exact: true });
  await page.goto(`/#chat/${conversation.id}`);
  await expect(greeting).toBeVisible();
  await page.reload();
  await expect(greeting).toHaveCount(1);

  const editor = composer(page).getByRole("textbox");
  const send = composer(page).locator("button.send");
  const stop = composer(page).getByRole("button", { name: "停止生成", exact: true });
  const promptPath = `**/api/conversations/${conversation.id}/prompt`;
  const hold = Promise.withResolvers<void>();
  await page.route(promptPath, async (route) => {
    await hold.promise;
    await route.continue();
  }, { times: 1 });
  await editor.fill("Fixture approval: 验证连续点击发送");
  const box = (await send.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  try {
    await page.mouse.click(x, y);
    await expect(stop).toBeEnabled();
    await expect(send).toHaveCount(0);
    await screenshot(page, info, "send-pending");
  } finally { hold.resolve(); }
  await expect(stop).toBeEnabled();
  const stopBox = await stop.boundingBox();
  const fill = await stop.evaluate((button) => getComputedStyle(button).backgroundColor);
  await editor.fill("继续");
  await expect(stop).toHaveCount(0);
  await expect(send).toHaveAccessibleName("优先发送");
  expect(await send.boundingBox()).toEqual(stopBox);
  await expect(send).toHaveCSS("background-color", fill);
  await editor.fill("");
  await expect(stop).toBeEnabled();
  await expect(send).toHaveCount(0);
  await screenshot(page, info, "send-stop-square");
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await approve.click();
  await expect(replies.getByText("测试操作已批准。", { exact: true })).toBeVisible();
  await expect(send).toHaveAccessibleName("发送");

  await editor.fill("Fixture approval: 验证主动停止");
  const prompt = page.waitForResponse(promptPath);
  await send.click();
  const { runId } = await (await prompt).json();
  await expect(approve).toBeVisible();
  await expect(stop).toBeEnabled();
  const retry = "Fixture reply: 发送重试成功。";
  await editor.fill(retry);
  await page.route(promptPath, (route) => route.fulfill({
    status: 409, json: { message: "This conversation already has an active run" },
  }), { times: 1 });
  await send.click();
  await expect(page.getByRole("alert")).toContainText("此主机暂不支持运行中追加，草稿已保留");
  await expect(editor).toHaveValue(retry);
  await expect(stop).toHaveCount(0);
  await editor.fill("");
  await expect(stop).toBeEnabled();
  const cancelled = page.waitForResponse(`**/api/conversations/${conversation.id}/cancel`);
  await stop.click();
  expect(await (await cancelled).json()).toEqual({ cancelled: true });
  expect((await (await request.get(`/api/runs/${runId}/trace`)).json()).run.status).toBe("CANCELLED");
  await expect(send).toHaveAccessibleName("发送");

  await editor.fill(retry);
  await page.route(promptPath, (route) => route.fulfill({ status: 503, json: { message: "暂时无法发送消息" } }), { times: 1 });
  await send.click();
  await expect(page.getByText("暂时无法发送消息", { exact: true })).toBeVisible();
  await expect(editor).toHaveValue(retry);
  await send.click();
  await expect(replies.getByText("发送重试成功。", { exact: true })).toBeVisible();
  const { messages } = await (await request.get(`/api/conversations/${conversation.id}/messages`)).json();
  expect(messages.map(({ role }: { role: string }) => role)).toEqual([
    "assistant", "user", "assistant", "assistant", "user", "assistant", "user", "assistant",
  ]);
  expect([messages[2].content, messages[5].content]).toEqual(Array(2).fill("我会准备这项操作供你确认。"));
  expect(messages[3].content).toBe("测试操作已批准。");
});

test("lists bots in the sidebar and keeps their chats, drafts, and history in the chat picker", async ({ page, request }, info) => {
  async function post(path: string, data: Record<string, string>) {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const { agent: research } = await post("agents", { name: "资料研究员", avatarId: "jade", providerId: "codex-app-server", modelName: "codex-fast" });
  const { agent: writer } = await post("agents", { name: "写作搭档", avatarId: "iris", providerId: "codex-app-server", modelName: "codex-fast" });
  const { conversation: researchFirst } = await post("conversations", { agentId: research.id, title: "资料整理" });
  const { conversation: researchSecond } = await post("conversations", { agentId: research.id, title: "项目周报" });
  const { conversation: writerFirst } = await post("conversations", { agentId: writer.id, title: "文章提纲" });
  await page.goto(`/#chat/${researchFirst.id}`);

  const bots = conversationList(page);
  const researchBot = bots.getByRole("button", { name: "资料研究员", exact: true });
  const writerBot = bots.getByRole("button", { name: "写作搭档", exact: true });
  const tabs = page.getByRole("tablist", { name: "资料研究员的会话", exact: true });
  const first = conversationTab(page, researchFirst.id);
  const second = conversationTab(page, researchSecond.id);
  const editor = composer(page).getByRole("textbox");
  await expect(researchBot).toHaveAttribute("aria-current", "true");
  await expect(writerBot).toBeVisible();
  await expect(researchBot.locator(".sidebar-agent-preview")).toHaveText("暂无消息");
  await expect(bots.getByText("资料整理", { exact: true })).toHaveCount(0);
  await expect(tabs).toHaveCount(0);
  await detailsButton(page).hover();
  await expect(tabs).toHaveCount(0);
  await chatPicker(page).hover();
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(first).toHaveAccessibleName(research.name);
  await expect(tabs.getByRole("tab", { name: researchFirst.title, exact: true })).toHaveCount(0);
  await expect(first.locator(".avatar")).toBeVisible();
  await expect(second.locator(".side-thread-icon")).toBeHidden();
  await expect(second.locator(".avatar")).toHaveCount(0);
  await editor.fill("资料整理的草稿");
  await openChatPicker(page);
  await expect(second.locator(".side-thread-icon")).toBeVisible();
  await first.press("ArrowDown");
  await expect(second).toBeFocused();
  await second.press("Enter");
  await expect(chatPicker(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page).toHaveURL(new RegExp(`#chat/${researchSecond.id}$`));
  await editor.fill("项目周报的草稿");

  await writerBot.click();
  const writerTabs = page.getByRole("tablist", { name: "写作搭档的会话", exact: true });
  await expectSelectedChat(page, writerTabs.getByRole("tab", { name: writer.name, exact: true }));
  await expect(tabs).toHaveCount(0);
  await expect(editor).toHaveValue("");
  await editor.fill("写作搭档的草稿");
  await researchBot.click();
  await expectSelectedChat(page, second);
  await expect(editor).toHaveValue("项目周报的草稿");

  const menu = await openChatPicker(page);
  await expect(menu.getByRole("button", { name: "新建对话", exact: true })).toHaveCount(0);
  await menu.getByRole("button", { name: "新建工作区", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建工作区", exact: true });
  await dialog.getByRole("textbox", { name: "名称" }).fill("实验记录");
  const creation = page.waitForResponse(`**/api/conversations/${researchFirst.id}/side-threads**`);
  await dialog.getByRole("button", { name: "创建工作区" }).click();
  await expect(editor).toHaveAttribute("placeholder", "在「实验记录」中发消息");
  await openChatPicker(page);
  await expect(tabs.getByRole("tab", { name: "实验记录" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await editor.fill("初始化实验记录");
  await editor.press("Enter");
  const { conversation: saved, thread } = await (await creation).json();
  expect(saved).toMatchObject({ agentId: research.id, title: "实验记录" });
  expect(thread).toMatchObject({ kind: "side", parentThreadId: researchFirst.id, branchMessageId: null });
  const savedTab = conversationTab(page, saved.id);
  await openChatPicker(page);
  await expect(savedTab).toHaveAttribute("aria-selected", "true");
  await expect(savedTab.locator(".side-thread-icon")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(detailsButton(page)).toContainText("资料研究员");
  await expect(editor).toHaveAttribute("placeholder", "在「实验记录」中发消息");
  await expect(editor).toHaveValue("");
  await expect(page.locator(".transcript .assistant")).toContainText("codex-fast");
  await editor.fill("新会话的第一条消息");
  await openChatPicker(page);
  await first.click();
  await expect(editor).toHaveValue("资料整理的草稿");
  await page.goBack();
  await expect(editor).toHaveValue("新会话的第一条消息");
  await page.goForward();
  await expect(editor).toHaveValue("资料整理的草稿");
  await openChatPicker(page);
  await savedTab.click();
  await expect(editor).toHaveValue("新会话的第一条消息");
  await editor.press("Enter");
  await openChatPicker(page);
  await expect(savedTab).toHaveAttribute("aria-selected", "true");
  await expect(tabs.getByRole("tab", { name: research.name, exact: true })).toHaveCount(1);
  await page.keyboard.press("Escape");
  const workspaceReplies = page.locator(".transcript .assistant");
  await expect(workspaceReplies).toHaveCount(2);
  await expect(workspaceReplies.last()).toContainText("codex-fast");
  await expect(researchBot.locator(".sidebar-agent-preview")).toContainText("codex-fast");
  const myBubble = page.locator(".turn.user .bubble").last();
  const botBubble = page.locator(".turn.assistant .bubble:not(.streaming)").last();
  await expect(myBubble).toBeVisible();
  await expect(botBubble).toBeVisible();
  expect((await myBubble.boundingBox())!.x).toBeGreaterThan((await botBubble.boundingBox())!.x);
  const bubbleBackground = (bubble: Locator) => bubble.evaluate((element) => getComputedStyle(element).backgroundColor);
  const researchColor = await bubbleBackground(myBubble);
  await expect(botBubble).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(botBubble).toHaveCSS("color", "rgb(229, 229, 231)");
  await expect(botBubble).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  await expect(page).toHaveURL(new RegExp(`#chat/${saved.id}$`));

  await post(`conversations/${writerFirst.id}/prompt`, { content: "测试另一个助手的未读回复" });
  await expect(writerBot).toHaveAttribute("aria-description", /有未读会话/);
  await expect(writerBot.locator(".sidebar-agent-status .unread-dot")).toBeVisible();
  await expect(writerBot.locator(".sidebar-agent-preview")).toContainText("codex-fast");
  await expect(researchBot).toBeVisible();
  await writerBot.click();
  await expect(page.locator(".transcript")).toContainText("测试另一个助手的未读回复");
  await expect(editor).toHaveValue("写作搭档的草稿");
  await expect(writerBot).not.toHaveAttribute("aria-description", /有未读会话/);
  expect(await bubbleBackground(myBubble)).not.toBe(researchColor);
  await expect(botBubble).toHaveCSS("background-color", "rgb(30, 30, 32)");

  await page.getByRole("button", { name: "快速查找", exact: true }).click();
  const searchDialog = page.getByRole("dialog", { name: "快速查找", exact: true });
  const search = searchDialog.getByRole("searchbox", { name: "搜索 Bot、聊天和设置" });
  await expect(search).toBeFocused();
  const chosen = searchDialog.locator(".nav-row.chosen");
  await expect(chosen).toHaveAttribute("data-search-index", "0");
  await expect(searchDialog.locator(".avatar canvas[data-ready=true]").first()).toBeVisible();
  await screenshot(page, info, "workspace-search");
  await search.press("ArrowUp");
  await expect(chosen).not.toHaveAttribute("data-search-index", "0");
  await search.fill("项目周报");
  await expect(chosen).toHaveAccessibleName("项目周报");
  await expect(chosen).toHaveAccessibleDescription(research.name);
  await expect(chosen).toContainText(research.name);
  await expect(chosen).toBeInViewport();
  await expect(searchDialog.locator(".workspace-search-results")).toHaveJSProperty("scrollTop", 0);
  await expect(searchDialog.getByRole("button", { name: "写作搭档", exact: true })).toHaveCount(0);
  await search.press("Enter");
  await expect(searchDialog).toHaveCount(0);
  await expect(writerBot).toBeVisible();
  await expect(editor).toHaveValue("项目周报的草稿");
  const pinMenu = await openChatPicker(page);
  await expect(second).toHaveAttribute("aria-selected", "true");
  await pinMenu.getByRole("button", { name: "置顶当前对话", exact: true }).click();
  await expect(tabs.getByRole("tab").first()).toHaveAttribute("id", `conversation-tab-${researchSecond.id}`);
  await savedTab.click();
  await page.reload();
  await expectSelectedChat(page, savedTab);
  await screenshot(page, info, "bot-conversations-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(chatPicker(page)).toBeInViewport();
  await openChatPicker(page);
  await expect(savedTab).toBeInViewport();
  await chooseChatCreate(page, "新建工作区");
  await expect(dialog.getByRole("textbox", { name: "名称" })).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();
  const identity = page.locator(".bot-details-toggle");
  await expect(identity.getByText(research.name, { exact: true })).toBeVisible();
  await expect(identity.getByText("实验记录", { exact: true })).toBeVisible();
  await screenshot(page, info, "bot-conversations-narrow");
  await page.getByRole("button", { name: "返回对话列表", exact: true }).click();
  await expect(researchBot).toBeVisible();
});

test("scrolls the workspace picker and keeps the selected chat visible when pinning", async ({ page, request }) => {
  const bot = await request.post("/api/agents", { data: {
    name: "会话切换助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(bot).toBeOK();
  const { conversation } = await bot.json();
  const titles = Array.from({ length: 14 }, (_, index) => `安装包回归工作区 ${index + 1}`);
  const lastTitle = titles[0];
  for (const title of titles) {
    await expect(await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title } })).toBeOK();
  }

  await page.setViewportSize({ width: 780, height: 844 });
  await page.goto(`/#chat/${conversation.id}`);
  const trigger = chatPicker(page);
  const tabs = page.getByRole("tablist", { name: "会话切换助手的会话", exact: true });
  const main = tabs.getByRole("tab", { name: "会话切换助手", exact: true });
  const last = tabs.getByRole("tab", { name: lastTitle, exact: true });
  const scrollTop = () => tabs.evaluate((element) => element.scrollTop);
  await trigger.click();
  await expect(tabs.getByRole("tab")).toHaveCount(titles.length + 1);
  await expect(main).toHaveAttribute("aria-selected", "true");
  await tabs.hover({ position: { x: 24, y: 12 } });
  await page.mouse.wheel(0, 300);
  await expect.poll(scrollTop).toBeGreaterThan(150);
  await page.mouse.wheel(0, -300);
  await expect.poll(scrollTop).toBeLessThan(30);
  const search = page.getByRole("searchbox", { name: "搜索工作区", exact: true });
  await search.fill("没有这个工作区");
  await expect(tabs.getByText("没有匹配的工作区")).toBeVisible();
  await search.press("Enter");
  await expect(tabs).toBeVisible();
  await search.fill(titles[11]);
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await search.press("ArrowDown");
  await expect(tabs.getByRole("tab", { name: titles[11] })).toBeFocused();
  await search.fill("");

  await main.press("End");
  await expect(last).toBeFocused();
  await expect(main).toHaveAttribute("aria-selected", "true");
  await last.press("Home");
  await expect(main).toBeFocused();
  await main.press("ArrowLeft");
  await last.press("Enter");
  await expect(tabs).toBeHidden();
  await expect(page.getByRole("tabpanel", { name: lastTitle, exact: true })).toBeVisible();

  await trigger.click();
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await page.getByRole("button", { name: "置顶当前对话", exact: true }).click();
  await expect(tabs.getByRole("tab").first()).toHaveAccessibleName(lastTitle);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await page.getByRole("button", { name: "已置顶 1", exact: true }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await expect(last).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: `全部 ${titles.length + 1}`, exact: true }).click();
  await page.getByRole("button", { name: "取消置顶当前对话", exact: true }).click();
  await expect(tabs.getByRole("tab").first()).toHaveAccessibleName("会话切换助手");
  await expect(last).toBeInViewport({ ratio: 0.98 });

  await composer(page).getByRole("textbox").click();
  await expect(tabs).toBeHidden();
  await trigger.press("ArrowUp");
  await expect(last).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("switches Bot reply backgrounds and preserves the preference across reloads @fresh-daemon", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const bot = await request.post("/api/agents", { data: {
    name: "小蓝", providerId: "codex-app-server", avatarId: "ocean", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation } = await bot.json();
  await page.goto(`/#chat/${conversation.id}`);
  await expect(page.getByRole("button", { name: "分享会话" })).toHaveCount(0);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("Fixture reply: **验收通过。** 安装包和签名都已核对，测试记录也已整理好。");
  await editor.press("Enter");
  const reply = page.locator(".transcript .assistant .bubble").last();
  const user = page.locator(".transcript .user .bubble").last();
  await expect(reply).toContainText("验收通过。");
  await expect(page.locator(".sidebar-agent-preview").first()).not.toContainText("**");
  const userColor = await user.evaluate(row => getComputedStyle(row).backgroundColor);
  for (const background of [true, false]) {
    if (!background) {
      await openSettings(page);
      await settings(page).getByRole("switch", { name: "Bot 回复底色" }).uncheck();
      await page.keyboard.press("Escape");
      await page.reload();
    }
    if (background) await expect(reply).toHaveCSS("background-color", /^rgb\((30, 30, 32|242, 242, 244)\)$/u);
    else await expect(reply).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(user).toHaveCSS("background-color", userColor);
    const faces = page.locator(".avatar canvas:visible");
    await expect.poll(() => faces.evaluateAll(nodes => nodes.length >= 2 && nodes.every(node => {
      const canvas = node as HTMLCanvasElement;
      return canvas.dataset.ready === "true" && canvas.getContext("2d")!
        .getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3] > 0;
    }))).toBe(true);
    await screenshot(page, info, background ? "chat-bubbles" : "chat-plain");
  }
  await expect(reply).toHaveCSS("font-size", "15px");
  await openSettings(page);
  await settings(page).getByRole("combobox", { name: "系统通知" }).click();
  await page.getByRole("listbox", { name: "系统通知" }).getByRole("option", { name: "标准", exact: true }).click();
  await settings(page).getByRole("checkbox", {name:/夜间免打扰/}).check();
  await screenshot(page,info,"notification-settings");
  await settings(page).getByRole("combobox", { name: "聊天字号" }).click();
  await page.getByRole("listbox", { name: "聊天字号" }).getByRole("option", { name: "大", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(reply).toHaveCSS("font-size", "18px");
  await openSettings(page);
  await settings(page).getByRole("combobox", { name: "聊天字号" }).click();
  await page.getByRole("listbox", { name: "聊天字号" }).getByRole("option", { name: "标准", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(reply).toHaveCSS("font-size", "15px");
  const face = page.locator(".sidebar .avatar canvas[data-ready]").first();
  const pixels = () => face.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const original = await pixels();
  for (const theme of ["浅色", "深色"]) {
    await openSettings(page);
    await settings(page).getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("radio", { name: theme }).check();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await pixels()) === original).toBe(theme === "深色");
  }
});

test("keeps chatting while a Bot workspace runs and opens its result and archive", async ({ page, request }, info) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("entra.replyBackground", "1"));
  const agentName = "后台验收助手" + info.repeatEachIndex;
  const created = await request.post("/api/agents", { data: {
    name: agentName, providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  const main = conversationTab(page, conversation.id);
  const workspace = page.getByRole("tab", { name: "安装包验收", exact: true });
  const editor = composer(page).getByRole("textbox");
  const feed = page.locator(".transcript");
  await editor.fill("Fixture start a workspace");
  await editor.press("Enter");
  await expect(feed.getByText("我先验收安装包，结果出来告诉你。", { exact: true })).toBeVisible();
  await expect(feed.getByRole("button", { name: "派发任务 安装包验收", exact: true })).toBeVisible();
  await expect(feed.locator(".task-approval-notice")).toBeVisible();
  await expect(composer(page).getByRole("button", { name: "停止生成" })).toHaveCount(0);
  await openChatPicker(page);
  await expect(main).toHaveAttribute("aria-selected", "true");
  await expect(workspace).toHaveCount(0);
  await expect(main).toHaveAttribute("data-hint", agentName);
  await page.keyboard.press("Escape");

  await editor.fill("Fixture reply: 这是主聊天的新回复。");
  await editor.press("Enter");
  await expect(feed.getByText("这是主聊天的新回复。", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "后台任务", exact: true })).toHaveCount(0);
  await expect(chatPicker(page)).toContainText("1");
  await expect(page.locator(".chat-workspace-title")).toHaveCount(0);
  await screenshot(page, info, "main-chat-with-running-workspace");

  const started = feed.getByRole("button", { name: "派发任务 安装包验收", exact: true });
  const progress = feed.getByRole("button", { name: /收到任务进度.*安装包验收/ }).first();
  const task = page.locator(".context .context-record");
  const openWorkspace = async () => {
    await started.click();
  };
  await expectCentered(started);
  await expect(progress).toHaveCount(0);
  await expect(started.locator("../../*")).toHaveCount(1);
  const openAssignment = async () => {
    const details = page.locator(".context");
    if (!await details.isVisible()) await page.getByRole("button",{name:"查看助手资料："+agentName,exact:true}).click();
    if (await task.getByRole("heading", { name: "安装包验收", exact: true }).isVisible()) return;
    const list = details.getByRole("button", { name: "任务", exact: true });
    if (await list.isVisible()) await list.click();
    await details.getByRole("button",{name:/安装包验收/}).first().click();
  };
  await expect(started).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(feed.getByText("已核对安装包清单。", { exact: true })).toHaveCount(0);
  await expect(feed.getByRole("button", { name: "打开工作台消息", exact: true })).toHaveCount(0);
  const approval = feed.locator(".task-approval-notice");
  await expect(approval.getByRole("button", { name: "批准", exact: true })).toBeVisible();
  await expect(approval.locator(".chat-approval")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const approvalId = await approval.getAttribute("data-approval-id");
  expect(approvalId).toBeTruthy();
  await openAssignment();
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`));
  await expect(task.getByRole("heading", { name: "安装包验收", exact: true })).toBeVisible();
  await expect(task.locator(".task-state")).toHaveText("等待审批");
  await expect(task.getByRole("button", { name: "补充任务要求", exact: true })).toHaveCount(0);
  await screenshot(page, info, "task-detail-awaiting-approval");
  await page.keyboard.press("Escape");
  const history = async (id: string) => (await (await request.get(`/api/conversations/${id}/messages`)).json()).messages;
  const start = (await history(conversation.id)).find((message: { assistantInteraction?: { workspaceActivity?: string } }) =>
    message.assistantInteraction?.workspaceActivity === "started");
  const preview = async () => (await (await request.get("/api/tasks")).json()).tasks
    .find((task: { id: string }) => task.id === start.assistantInteraction.taskId)?.preview;
  expect(await preview()).not.toBe("已核对安装包清单。");
  const source = feed.getByRole("button", { name: "查看发起消息", exact: true });
  const pickerX = (await chatPicker(page).boundingBox())!.x;
  await started.click();
  await expect(feed.locator(`[data-message-id="${start.assistantInteraction.peerMessageId}"]`)).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: "安装包验收" })).toBeVisible();
  await expect(page.locator(".chat-workspace-title")).toHaveText("安装包验收");
  await expect(page.locator(".chat-workspace-title")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect((await chatPicker(page).boundingBox())!.x).toBe(pickerX);
  const assignment = feed.locator(".workspace-origin-message").filter({ hasText: "等待安装包验收确认。" });
  await expect(assignment.locator(".message-line")).toHaveCSS("flex-direction", "row-reverse");
  await expect(assignment.locator(".bubble")).toHaveCSS("background-color", /^rgb\((30, 30, 32|242, 242, 244)\)$/u);
  await expectCentered(source);
  await expect(source.locator(".avatar")).toHaveCount(0);
  await expect(feed.getByRole("button", { name: /消息来自.*后台验收助手/ })).toHaveCount(0);
  await screenshot(page, info, "workspace-message-origin");
  const outgoingUpdate = feed.getByRole("button", { name: "上报任务进度", exact: true });
  await expect(outgoingUpdate).toHaveCount(0);
  await source.click();
  await expect(feed.locator(`[data-message-id="${start.id}"]`)).toBeFocused();
  const observer = await page.context().newPage();
  await observer.goto(`/#chat/${conversation.id}`);
  const mirrored = observer.locator(`[data-approval-id="${approvalId}"]`);
  await expect(mirrored.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await openAssignment();
  await task.getByRole("button", { name: "处理审批", exact: true }).click();
  await page.keyboard.press("Escape");
  await feed.locator(`[data-approval-id="${approvalId}"]`).getByRole("button", { name: "批准", exact: true }).click();
  await expect(approval).toContainText("已批准");
  await expect(mirrored).toContainText("已批准");
  await expect(mirrored.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
  await observer.close();
  await expect(feed.getByText("测试操作已批准。", { exact: true })).toBeVisible();
  await openChatPicker(page);
  await main.click();
  const completed = feed.getByRole("button", { name: "已交付 安装包验收", exact: true }).first();
  await expectCentered(completed);
  await expect(completed.locator("../../*")).toHaveCount(1);
  await expect(feed.getByText("安装包验收结果已汇总。", { exact: true })).toHaveCount(1);
  await expect(feed.locator(".bubble").filter({ hasText: "安装包验收结果已汇总。" })).not.toContainText("验收记录已核对。");
  await expect(feed.getByText("验收记录已核对。", { exact: true })).toBeVisible();
  await expect(feed.getByText("测试操作已批准。", { exact: true })).toHaveCount(0);
  await expect(conversationList(page).getByRole("button", { name: agentName, exact: true }))
    .not.toContainText("测试操作已批准。");
  await expect(feed.getByRole("button", { name: /查看任务结果/ })).toHaveCount(0);
  await completed.hover();
  await expect(page.getByRole("tooltip")).toHaveText("安装包验收");
  // Open the server task record independently of any progress notices.
  await openAssignment();
  const section = (name: string) => task.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const jump = (name: string) => section(name).getByRole("button", {
    name: "在工作台中查看消息",
  }).first().click();
  await expect(section("任务创建")).toContainText("等待安装包验收确认。");
  await expect(task).not.toContainText("已核对安装包清单。");
  await expect(section("任务完成")).toContainText("测试操作已批准。");
  await expect(task.getByRole("button", { name: /执行工作台|查看结果/ })).toHaveCount(0);
  await expect(task.locator(".task-jump").first()).toHaveText("");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
    for (const label of ["任务创建", "任务完成"]) {
      const overlay = section(label).locator(".task-jump");
      await overlay.hover();
      await expect(overlay).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await overlay.focus();
      await expect(overlay).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
    await screenshot(page, info, "task-hover-" + theme);
  }
  expect(await preview()).toBe("测试操作已批准。");
  await screenshot(page, info, "task-sections");
  await jump("任务创建");
  await expect(feed.locator(`[data-message-id="${start.assistantInteraction.peerMessageId}"]`)).toBeFocused();
  await openChatPicker(page);
  await main.click();
  await openAssignment();
  await jump("任务完成");
  await expect(feed.locator(".message-turn:focus")).toContainText("测试操作已批准。");
  await page.keyboard.press("Escape");
  const restore = page.getByRole("button", { name: "恢复工作区", exact: true });
  await expect(restore).toBeVisible();
  await screenshot(page, info, "auto-archived-bot-workspace");
  const automatic = await openChatPicker(page);
  await expect(main).toBeVisible();
  await expect(workspace).toHaveCount(0);
  await expect(automatic.getByRole("button", { name: /^已归档 [1-9]/u })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await restore.click();
  await expect(editor).toBeVisible();
  await openChatPicker(page);
  await main.click();
  await editor.fill("Fixture update a workspace");
  await editor.press("Enter");
  const updated = feed.getByRole("button", { name: "补充任务要求 安装包验收", exact: true });
  await expectCentered(updated);
  await expect(feed.getByText("我把补充说明发过去了。", { exact: true })).toBeVisible();
  await expect(feed.getByText("复核校验和。", { exact: true })).toHaveCount(0);
  await expect(feed.getByText("补充的校验和检查已结束。", { exact: true })).toHaveCount(1);
  await screenshot(page, info, "main-chat-workspace-completed");
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  for (const row of [started, completed, updated]) {
    await expectCentered(row);
    await expect(row).not.toContainText(agentName);
    await expect(row.locator(".avatar")).toHaveCount(0);
  }
  await screenshot(page, info, "main-chat-workspace-completed-mobile");
  await updated.click();
  await expect(task.getByRole("heading", { name: "安装包验收", exact: true })).toBeVisible();
  await expect(task.getByRole("heading", { name: "任务完成" })).toHaveCount(2);
  await expect(section("任务更新").filter({ hasText: "复核校验和。" }).first()).toContainText("复核校验和。");
  await expect(task.locator(".task-timeline")).toHaveCount(0);
  const arrows = await task.locator(".task-jump").evaluateAll(buttons => buttons.map(btn => btn.getBoundingClientRect().right));
  expect(Math.max(...arrows) - Math.min(...arrows)).toBeLessThan(1);
  await screenshot(page, info, "workspace-task-detail-mobile");
  await section("任务更新").locator(".task-entry").filter({ hasText: "复核校验和。" }).getByRole("button").click();
  await expect(feed.locator(".workspace-origin-message:focus")).toContainText("复核校验和。");
  await openChatPicker(page);
  await main.click();
  await page.setViewportSize(size);
  await openWorkspace();
  await expect(feed.getByText("测试操作已批准。", { exact: true })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "安装包验收" })).toBeVisible();
  await expect(feed.getByRole("button", { name: /已回复主聊天|完成任务/ })).toHaveCount(0);
  await openAssignment();
  await task.getByRole("button", { name: "保留工作区", exact: true }).click();
  await expect(restore).toBeHidden();
  await page.keyboard.press("Escape");
  await page.reload();
  await editor.fill("Fixture reply: 这是工作区的后续回复。");
  await editor.press("Enter");
  await expect(feed.getByText("这是工作区的后续回复。", { exact: true })).toBeVisible();
  await openChatPicker(page);
  await main.click();
  await expect(feed.getByText("安装包验收已补充复核，检查通过。", { exact: true })).toHaveCount(1);
  await updated.click();
  await expect(section("任务完成")).toHaveCount(3);
  const chatUpdate = section("任务更新").filter({ hasText: "Fixture reply: 这是工作区的后续回复。" });
  await expect(chatUpdate).toContainText("用户补充 · 已完成");
  await screenshot(page, info, "workspace-composer-task-update");
  await chatUpdate.getByRole("button", { name: "在工作台中查看消息" }).click();
  await expect(feed.locator(".user:focus")).toContainText("Fixture reply: 这是工作区的后续回复。");


  await openChatPicker(page);
  await workspace.click({ button: "right" });
  await page.getByRole("menuitem", { name: "归档工作区", exact: true }).click();
  await expectSelectedChat(page, main);
  const archived = await openChatPicker(page);
  await archived.getByRole("button", { name: /^已归档 \d/u }).click();
  await archived.getByRole("tab", { name: "安装包验收" }).click();
  await expect(feed.getByText("这是工作区的后续回复。", { exact: true })).toBeVisible();
  await expect(editor).toBeHidden();
  await restore.click();
  await expect(editor).toBeVisible();
  await openChatPicker(page);
  await expect(workspace).toHaveAttribute("aria-selected", "true");
  await workspace.click({ button: "right" });
  await page.getByRole("menuitem", { name: "启用自动归档", exact: true }).click();
  await expect(workspace).toHaveCount(0);
  await expect(main).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("保留工作区", { exact: true })).toBeVisible();
});

test("preserves live workspace message order after saving and quotes the task bodies", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "交错流程验收助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  const main = conversationTab(page, conversation.id);
  const editor = composer(page).getByRole("textbox");
  const feed = page.locator(".transcript");
  const approvalFor = (summary: string) => feed.locator(".chat-approval").filter({ hasText: summary })
    .getByRole("button", { name: "批准", exact: true });
  const approveUpdate = approvalFor("发送工作区补充");
  const approveWork = approvalFor("继续交错验收");
  const workbench = () => page.getByRole("tab", { name: "交错验收", exact: true });
  const before = "主聊天先发出的片段。";
  const between = "主聊天下发后的片段。";
  const after = "主聊天补充后的片段。";
  const assigned = "派发任务";
  const updated = "补充任务要求";
  const task = "交错验收需要等待补充。";
  const update = "交错验收的补充正文。";
  const early = "工作区收到补充前的片段。";
  const late = "工作区收到补充后的片段。";
  const inOrder = (...texts: string[]) => expect(feed.locator(".message-turn, .message-activity")
    .filter({ hasText: new RegExp(texts.join("|"), "u") })).toHaveText(texts.map((text) => new RegExp(text, "u")));

  await page.goto(`/#chat/${conversation.id}`);
  await editor.fill("Fixture interleaved workspace");
  await editor.press("Enter");
  await expect(approveUpdate).toBeVisible();
  // The workspace approval scrolls the transcript and dismisses an open message menu.
  await expect(feed.locator(".task-approval-notice").filter({ hasText: "继续交错验收" })).toBeVisible();
  await inOrder(before, assigned, between);
  const streamed = feed.locator(".message-turn").filter({ has: page.locator(".streaming").getByText(between, { exact: true }) });
  await streamed.hover();
  const time = streamed.locator("time");
  await expect(time).toBeVisible();
  const streamedAt = (await time.getAttribute("datetime"))!;
  expect(Date.parse(streamedAt)).toBeGreaterThan(0);
  await streamed.getByRole("button", { name: "消息操作" }).click();
  const menu = page.getByRole("menu", { name: "消息操作" });
  await expect(menu.getByRole("menuitem")).toHaveText(["复制消息", "复制运行 ID"]);
  await screenshot(page, info, "streamed-reply-actions");
  await page.keyboard.press("Escape");
  await openChatPicker(page);
  await expect(main).toBeVisible();
  await expect(workbench()).toHaveCount(0);
  await page.keyboard.press("Escape");
  await feed.getByRole("button", { name: "派发任务 交错验收", exact: true }).click();
  await expect(approveWork).toBeVisible();
  await inOrder(task, early);
  const workspaceHash = new URL(page.url()).hash;
  const keep = page.getByRole("button", { name: "保留工作区", exact: true });
  await keep.click();
  await expect(keep).toBeHidden();
  await page.reload();
  await expect(approveWork).toBeVisible();

  await openChatPicker(page);
  await main.click();
  await approveUpdate.click();
  await inOrder(before, assigned, between, updated, after);
  await expect(feed.locator(".streaming")).toHaveCount(0);
  await page.reload();
  await inOrder(before, assigned, between, updated, after);
  await expect(feed.locator("article.assistant").filter({ hasText: between }).locator("time")).toHaveAttribute("datetime", streamedAt);

  await openChatPicker(page);
  await workbench().click();
  await inOrder(task, early, update);
  await expect(feed.locator(".streaming").getByText(early, { exact: true })).toBeVisible();
  await approveWork.click();
  await inOrder(task, early, update, late);
  await expect(feed.locator(".streaming")).toHaveCount(0);
  await page.reload();
  await inOrder(task, early, update, late);

  const replyDraft = page.locator(".composer-reply");
  const taskBody = (content: string) => feed.locator(".workspace-origin-message").filter({ hasText: content });
  for (const content of [task, update]) {
    const bubble = taskBody(content).locator(".bubble");
    await bubble.hover();
    if (content === task) {
      await taskBody(content).getByRole("button", { name: "消息操作" }).click();
    } else {
      await bubble.click({ button: "right" });
    }
    await menu.getByRole("menuitem", { name: "回复", exact: true }).click();
    await expect(replyDraft).toContainText(content);
    if (content === task) await replyDraft.getByRole("button", { name: "取消回复" }).click();
  }
  const updateId = await taskBody(update).getAttribute("data-message-id");
  expect(updateId).toBeTruthy();
  await expect(composer(page).getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await editor.fill("Fixture echo quote");
  const submitted = page.waitForRequest(`**/api/conversations/${workspaceHash.split("/").at(-1)}/prompt`);
  await editor.press("Enter");
  expect((await submitted).postDataJSON()).toMatchObject({ replyToMessageId: updateId });
  await expect(feed.getByText("收到的引用：", { exact: true })).toBeVisible();
  await feed.locator("article.user .message-reply").getByRole("button").click();
  await expect(taskBody(update)).toBeFocused();
  await screenshot(page, info, "quoted-workspace-update");
  await feed.getByRole("button", { name: "查看发起消息", exact: true }).last().click();
  await expect(feed.getByRole("button", { name: "补充任务要求 交错验收", exact: true }).locator("../..")).toBeFocused();
});

test("approves and rejects workbench requests from the main Bot chat and restores their decisions", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "主聊天审批助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  const side = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "签名复核" } });
  await expect(side).toBeOK();
  const { conversation: workspace } = await side.json();
  const worker = await page.context().newPage();
  await page.goto(`/#chat/${conversation.id}`);
  await worker.goto(`/#chat/${workspace.id}`);
  const notices = page.locator(".task-approval-notice");
  for (const [index, action, state] of [[0, "批准", "已批准"], [1, "拒绝", "已拒绝"]] as const) {
    const queued = await request.post(`/api/conversations/${workspace.id}/prompt`, { data: {
      content: "Fixture approval: 核对第 " + (index + 1) + " 次签名",
    } });
    expect(queued.status()).toBe(202);
    const mainCard = notices.nth(index);
    const button = mainCard.getByRole("button", { name: action, exact: true });
    await expect(button).toBeEnabled();
    const id = await mainCard.getAttribute("data-approval-id");
    expect(id).toBeTruthy();
    const workerCard = worker.locator(`[data-approval-id="${id}"]`);
    await expect(workerCard.getByRole("button", { name: action, exact: true })).toBeEnabled();
    await expect(chatPicker(page).locator(".waiting-dot")).toBeVisible();
    await expect(chatPicker(page).locator(".chat-running-ring")).toHaveCount(0);
    if (index === 0) await screenshot(page, info, "main-bot-approval");
    await button.click();
    await expect(mainCard).toContainText(state);
    await expect(chatPicker(page).locator(".waiting-dot")).toHaveCount(0);
    await expect(workerCard).toContainText(state);
    await expect(workerCard.getByRole("button")).toHaveCount(0);
    const { runId } = await queued.json();
    await expect.poll(async () => (await (await request.get(`/api/runs/${runId}/trace`)).json()).run.status).toBe("COMPLETED");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(notices).toHaveCount(2);
  await expect(notices.nth(0)).toContainText("已批准");
  await expect(notices.nth(1)).toContainText("已拒绝");
  await screenshot(page, info, "main-bot-approval-results-mobile");
  await worker.close();
});

test("asks for missing task information through the main Bot and continues the existing assignment", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "签名确认助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { agent, conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("Fixture start a task needing input");
  await editor.press("Enter");
  const feed = page.locator(".transcript");
  await expect(feed.getByText("这次验收用哪张签名证书？", { exact: true })).toBeVisible();
  await expect(feed.getByText("工作台内部记录：当前缺少签名证书名称。", { exact: true })).toHaveCount(0);
  await expect(feed.getByRole("button", { name: "已交付 核对签名证书", exact: true })).toHaveCount(0);
  const tasks = async () => (await (await request.get(`/api/tasks?agentId=${agent.id}`)).json()).tasks;
  await expect.poll(tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "核对签名证书", status: "WAITING_USER" }),
    expect.objectContaining({ title: "核对安装路径", status: "COMPLETED" }),
  ]));
  const original = (await tasks()).find(({ title }: { title: string }) => title === "核对签名证书");
  const threads = async () => (await (await request.get("/api/conversations?threads=1")).json()).threads;
  expect((await threads()).find(({ id }: { id: string }) => id === original.conversationId)?.archivedAt).toBeNull();
  await expect(chatPicker(page).locator(".waiting-dot")).toBeVisible();
  await page.reload();
  await expect(chatPicker(page).locator(".waiting-dot")).toBeVisible();
  await openChatPicker(page);
  await expect(conversationTab(page, conversation.id)).toBeVisible();
  for (const task of await tasks()) await expect(conversationTab(page, task.conversationId)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await screenshot(page, info, "main-bot-asks-for-task-input");
  await editor.fill("用发行签名证书。");
  await editor.press("Enter");
  await expect(feed.getByRole("button", { name: "已交付 核对签名证书", exact: true })).toBeVisible();
  await expect(feed.getByText("已按发行签名证书完成验收。", { exact: true })).toBeVisible();
  await expect(feed.getByText("采用发行签名证书继续核对。", { exact: true })).toHaveCount(0);
  expect(await tasks()).toEqual(expect.arrayContaining([expect.objectContaining({ id: original.id, status: "COMPLETED" })]));
  await expect(chatPicker(page).locator(".waiting-dot")).toHaveCount(0);
  expect(await tasks()).toHaveLength(2);
});

test("opens the named task from each dispatch card when two tasks share a workspace", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "桌面发布助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await expect(await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "桌面发布" } })).toBeOK();
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("Fixture assign two release tasks");
  await editor.press("Enter");
  const feed = page.locator(".transcript");
  const installer = feed.getByRole("button", { name: "派发任务 核对安装包签名", exact: true });
  const notes = feed.getByRole("button", { name: "派发任务 撰写发布说明", exact: true });
  await expect(notes).toBeVisible();
  await expect(feed.getByRole("button", { name: /派发任务.*桌面发布/u })).toHaveCount(0);
  await screenshot(page, info, "two-task-dispatch-cards");
  await installer.click();
  const focused = feed.locator("[data-message-id]:focus");
  await expect(focused).toContainText("核对 macOS 签名和公证记录。");
  const workspace = page.url();
  await page.goto(`/#chat/${conversation.id}`);
  await notes.click();
  await expect(focused).toContainText("汇总面向用户的版本变更。");
  expect(page.url()).toBe(workspace);
  await page.goto(`/#chat/${conversation.id}`);
  const target = workspace.split("/").at(-1);
  await page.route(`**/api/conversations/${target}/messages?*`, route => route.fulfill({ json: { messages: [] } }));
  await page.reload();
  await notes.click();
  await expect(page.locator(".workspace-alert")).toContainText("找不到关联消息");
});

test("shows bot details and saved attachments and turns avatars toward nearby mouse input", async ({ page, request }, info) => {
  async function post(path: string, data: Record<string, string>) {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const modelName = "openai/gpt-desktop-workspace-review-with-a-long-model-name";
  const { agent } = await post("agents", { name: "资料助手", description: "整理工作记录与审阅笔记。", providerId: "codex-app-server", modelName: "codex-fast", avatarId: "iris" });
  const { agent: other } = await post("agents", { name: "速记助手", providerId: "codex-app-server", modelName: "codex-fast", avatarId: "jade" });
  const { conversation: source } = await post("conversations", { agentId: agent.id, title: "项目资料整理" });
  const { conversation: active } = await post("conversations", { agentId: agent.id, title: "本周安排" });
  const sourceText = "我已核对本周的工作记录和后续事项，修订了审阅笔记里的说明，并把相关变更整理到了附件。";
  await post(`conversations/${source.id}/prompt`, { content: `Fixture reply: ${sourceText}` });
  const artifactBody = Buffer.from("diff --git a/notes.md b/notes.md\n+Review notes\n");
  let libraryReads = 0;
  await page.route(`**/api/agents/${agent.id}/artifacts`, (route) =>
    ++libraryReads === 1
      ? route.fulfill({ status: 503, json: { message: "附件暂时无法读取" } })
      : route.fulfill({ json: { artifacts: [{
        id: "fixture-note", name: "Workspace notes.diff", mimeType: "text/x-diff",
        sizeBytes: artifactBody.length, conversationTitle: source.title,
      }] } }),
  );
  await page.route("**/api/artifacts/fixture-note?encoding=base64", (route) =>
    route.fulfill({ json: { content: artifactBody.toString("base64") } }));
  await page.route("**/api/agents", async (route) => {
    const response = await route.fetch();
    const { agents } = await response.json();
    await route.fulfill({ response, json: { agents: agents.map((entry: { id: string }) =>
      entry.id === agent.id ? { ...entry, modelName } : entry) } });
  });
  await page.goto(`/#chat/${active.id}`);
  const bots = conversationList(page);
  const mainBot = bots.getByRole("button", { name: "资料助手", exact: true });
  const otherBot = bots.getByRole("button", { name: "速记助手", exact: true });
  const trigger = detailsButton(page);
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  const tabs = page.getByRole("tablist", { name: "资料助手的会话" });
  await expect(mainBot.locator(".sidebar-agent-preview")).toHaveText("暂无消息");
  await expect(mainBot).toHaveCSS("height", "56px");
  await expect(mainBot.locator(".avatar")).toHaveCSS("width", "40px");
  await expect(page.getByRole("button", { name: "快速查找", exact: true })).toHaveCSS("width", "36px");
  await expect(page.getByRole("button", { name: "新建", exact: true })).toHaveCSS("height", "36px");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toHaveText("资料助手", { useInnerText: true });
  const pill = trigger;
  await expect(pill).toHaveCSS("height", "40px");
  await expect(trigger.locator(".avatar")).toHaveCSS("width", "24px");
  await expect(page.locator(".canvas > .titlebar")).toHaveCount(0);
  const chatBox = (await page.locator("main.chat-main").boundingBox())!;
  const floatBox = (await pill.boundingBox())!;
  expect(Math.abs(floatBox.x + floatBox.width / 2 - (chatBox.x + chatBox.width / 2))).toBeLessThan(2);
  expect(floatBox.y - chatBox.y).toBe(16);
  await expect(tabs).toBeHidden();
  await page.mouse.move(chatBox.x + 86, chatBox.y + 12);
  await expect(tabs).toBeHidden();
  await trigger.hover();
  await expect(tabs).toBeHidden();
  await page.getByRole("button", { name: "切换运行时", exact: true }).hover();
  await expect(tabs).toBeHidden();
  const picker = chatPicker(page);
  await picker.hover();
  await expect(tabs.getByRole("tab", { name: "本周安排" })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "搜索工作区" })).toHaveCount(0);
  const switcher = page.locator(".conversation-switcher > .workspace-popover-panel");
  await expect(tabs).toHaveAttribute("aria-orientation", "vertical");
  const pickerBox = (await picker.boundingBox())!;
  const dialog = switcher.getByRole("dialog");
  const leading = (await page.locator(".chat-header-leading").boundingBox())!;
  await expect.poll(async () => Math.abs((await dialog.boundingBox())!.x - leading.x)).toBeLessThan(1);
  const menu = (await dialog.boundingBox())!;
  // Chromium's bounding boxes can differ from whole CSS pixels by a fraction.
  expect(Math.round(menu.width)).toBeLessThanOrEqual(288);
  expect(Math.round(menu.y - pickerBox.y - pickerBox.height)).toBeGreaterThanOrEqual(0);
  await page.mouse.move(pickerBox.x + 10, menu.y + 10, { steps: 8 });
  await expect(dialog).toBeVisible();
  await tabs.getByRole("tab", { name: "本周安排" }).hover();
  await expect(switcher).toBeVisible();
  await screenshot(page, info, "chat-header-switcher");
  await picker.click();
  await expect(page.getByRole("searchbox", { name: "搜索工作区" })).toBeVisible();
  await expect.poll(async () => {
    const expanded = (await dialog.boundingBox())!;
    return Math.max(Math.abs(expanded.x - menu.x), Math.abs(expanded.y - menu.y));
  }).toBeLessThan(1);
  await screenshot(page, info, "chat-header-expanded");
  await page.keyboard.press("Escape");
  await page.mouse.move(chatBox.x + 60, chatBox.y + chatBox.height - 120);
  await expect(switcher).toBeHidden();
  await trigger.click();
  await expect(panel.getByRole("heading", { name: "资料助手" })).toBeVisible();
  await expect(panel.getByText("整理工作记录与审阅笔记。")).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", { name: "收起助手资料" })).toBeFocused();
  const runtime = panel.getByRole("button", { name: "切换运行时与模型" }).locator(".context-runtime-text");
  await expect(runtime).toContainText(modelName);
  expect(await runtime.evaluate((node) => node.scrollWidth === node.clientWidth &&
    node.clientHeight > Number.parseFloat(getComputedStyle(node).lineHeight))).toBe(true);
  const sidebar = page.locator(".sidebar");
  await expect(sidebar).toHaveCSS("background-color", "rgb(11, 11, 12)");
  const chat = page.locator("main.chat-main");
  await expect(chat).toHaveCSS("background-color", "rgb(17, 17, 18)");
  await expect.poll(async () => {
    const left = (await sidebar.boundingBox())!;
    const middle = (await chat.boundingBox())!;
    const right = (await panel.boundingBox())!;
    return [left.y, middle.y, right.y, Math.round(right.x - middle.x - middle.width)];
  }).toEqual([0, 0, 0, 0]);
  await panel.getByRole("button", { name: "附件", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("附件暂时无法读取");
  await panel.getByRole("button", { name: "重试", exact: true }).click();
  const attachment = panel.getByRole("button", { name: /Workspace notes\.diff/ });
  await expect(attachment).toContainText("项目资料整理");
  await expect(page).toHaveURL(new RegExp(`#chat/${active.id}$`));
  await panel.getByRole("button", { name: "媒体", exact: true }).click();
  await expect(panel.getByText("没有此类附件")).toBeVisible();
  await panel.getByRole("button", { name: "文件", exact: true }).click();
  await attachment.click();
  const preview = page.getByRole("region", { name: "Workspace notes.diff" });
  await expect(preview.locator("pre")).toContainText("diff --git a/notes.md b/notes.md");
  const download = page.waitForEvent("download");
  await preview.getByRole("link", { name: "下载" }).click();
  expect((await download).suggestedFilename()).toBe("Workspace notes.diff");
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(panel).toBeVisible();
  await otherBot.click();
  await expect(panel.getByRole("heading", { name: "速记助手" })).toBeVisible();
  await expect(panel.getByText("暂无附件", { exact: true })).toBeVisible();
  await expect(attachment).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#chat/new/${other.id}$`));
  await mainBot.click();
  await expect(attachment).toBeVisible();
  await openChatPicker(page);
  await tabs.getByRole("tab", { name: agent.name, exact: true }).click();
  await expect(trigger.locator(".avatar")).toHaveCSS("width", "24px");
  const snippet = mainBot.locator(".sidebar-agent-preview");
  await expect(snippet).toContainText(sourceText);
  expect(await snippet.evaluate((node) => node.scrollWidth > node.clientWidth && getComputedStyle(node).whiteSpace === "nowrap")).toBe(true);
  await page.mouse.move(530, 300);
  await screenshot(page, info, "bot-attachments-dark");
  await panel.getByRole("button", { name: "信息", exact: true }).click();
  await screenshot(page, info, "bot-info-dark");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  const portrait = mainBot.locator(".avatar");
  const eye = portrait.locator("canvas[data-ready]");
  const yaw = async () => Number(await eye.getAttribute("data-yaw"));
  const box = (await portrait.boundingBox())!;
  const rest = 0.45;
  await page.mouse.move(530, 300);
  await expect.poll(yaw).toBeCloseTo(rest, 2);
  const pixels = () => eye.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const restingPortrait = await pixels();
  const row = (await mainBot.boundingBox())!;
  await page.mouse.move(row.x + row.width - 5, row.y + row.height / 2);
  await expect.poll(yaw).toBeLessThan(rest - 0.08);
  await page.mouse.move(box.x + box.width + 28, box.y + box.height / 2);
  await expect.poll(yaw).toBeLessThan(rest - 0.08);
  await expect.poll(yaw).toBeGreaterThan(0.1);
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await expect.poll(yaw).toBeLessThan(-0.05);
  await page.mouse.move(530, 300);
  await expect.poll(yaw).toBe(rest);
  expect(await pixels() === restingPortrait).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.move(box.x + box.width + 28, box.y + box.height / 2);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect.poll(yaw).toBe(rest);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("entra.theme", "light"));
  await page.reload();
  await trigger.click();
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(chatPicker(page)).toBeInViewport({ ratio: 1 });
  await panel.getByRole("button", { name: "附件", exact: true }).click();
  await expect(attachment).toBeVisible();
  await screenshot(page, info, "bot-attachments-narrow-light");
});

test("opens the selected bot's tasks, memory, consolidation and skills inside the same chat", async ({ page, request }, info) => {
  async function post(path: string, data: object) {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const runner = { providerId: "codex-app-server", modelName: "codex-fast" };
  const { agent: owner } = await post("agents", { name: "资料管家", ...runner });
  const { agent: other } = await post("agents", { name: "另一位助手", ...runner });
  const { conversation: chat } = await post("conversations", { agentId: owner.id, title: "每周简报" });
  const prompt = "I prefer weekly summaries.";
  await post(`conversations/${chat.id}/prompt`, { content: prompt });
  const history = async () => (await (await request.get(`/api/conversations/${chat.id}/messages`)).json()).messages;
  await expect.poll(async () => (await history()).length).toBe(2);
  const [message] = await history();
  const { task } = await post("tasks", {
    agentId: owner.id, title: "整理本周资料", description: "核对引用后保存工作记录。", conversationId: chat.id,
  });
  await post("tasks", {
    agentId: owner.id, title: "复核资料来源", description: "逐条核对来源。", conversationId: chat.id,
  });
  await post("tasks", { agentId: other.id, title: "其他 Bot 的任务", description: "其他 Bot 的工作记录。" });
  const { memory } = await post("memories", {
    agentId: owner.id, ownerId: owner.id, scope: "agent.private", type: "note",
    title: "简报习惯", content: "每份简报保留来源和发布日期。",
    sources: [{ transcriptId: chat.id, messageId: message.id, quote: prompt }],
  });
  await post(`agents/${owner.id}/skills?expectedVersion=0`, {
    ownerId: owner.id, scope: "agent.private", slug: "weekly-digest", name: "周报归档",
    description: "将每周摘要存入资料库。", sourceTaskId: task.id, markdownContent: "# 周报归档\n\n核对摘要后保存。",
  });

  await page.goto(`/#chat/${chat.id}`);
  const transcript = page.locator(".transcript");
  const editor = composer(page).getByRole("textbox");
  const panel = page.locator(".context");
  const panelButton = (name: string | RegExp) => panel.getByRole("button", { name, exact: typeof name === "string" });
  const record = panel.locator(".context-record");
  const hash = new RegExp(`#chat/${chat.id}$`);
  const draft = "留在当前对话里的草稿";
  const untouched = async () => {
    await expect(page).toHaveURL(hash);
    await expect(transcript).toContainText(prompt);
    await expect(page.locator(".composer textarea")).toHaveValue(draft);
    await expect(page.locator(".page-scroller")).toHaveCount(0);
  };
  await editor.fill(draft);
  await expect(page.locator(".workspace-account").getByRole("button", { name: /^(任务|记忆|记忆整理|技能)$/u })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const linkedTask = transcript.getByRole("button", { name: /关联任务.*整理本周资料/u });
  await expect(linkedTask).toBeHidden();
  await transcript.getByText("2 个关联任务", { exact: true }).click();
  await linkedTask.click();
  await expect(record.getByRole("heading", { name: "整理本周资料" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await untouched();
  await panelButton("取消任务").click();
  await expect(record.locator(".task-state")).toHaveText("已取消");
  await panelButton("返回列表").click();
  await expect(panelButton(/整理本周资料/u)).toBeVisible();
  await expect(panelButton(/其他 Bot 的任务/u)).toHaveCount(0);
  await expect(panelButton("新建任务")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await untouched();

  await expect(transcript).toBeVisible();
  await transcript.getByRole("button", { name: /记忆.*已保存/u }).click();
  await expect(record.getByRole("heading", { name: "简报习惯" })).toBeVisible();
  await panelButton("编辑记忆").click();
  const memoryForm = page.getByRole("dialog", { name: /编辑记忆/u });
  await memoryForm.getByRole("textbox", { name: "内容" }).fill("保留来源、发布日期和文件清单。");
  await memoryForm.getByRole("button", { name: "保存" }).click();
  await expect(record).toContainText("保留来源、发布日期和文件清单。");
  await panelButton("返回列表").click();
  await panelButton("返回助手资料").click();

  await panelButton("记忆整理").click();
  await panelButton("开始整理").click();
  await page.getByRole("dialog", { name: /开始整理/u }).getByRole("button", { name: "开始整理" }).click();
  await expect(record).toContainText("已完成");
  await record.getByRole("button", { name: "查看记忆" }).click();
  await expect(panel.getByRole("heading", { name: "记忆", exact: true })).toBeVisible();
  await expect(record).toContainText(prompt);
  await untouched();
  await panelButton("返回列表").click();
  await panelButton("返回助手资料").click();

  await panelButton("技能").click();
  await panelButton(/周报归档/u).click();
  await expect(record.getByRole("heading", { name: "周报归档", exact: true }).first()).toBeVisible();
  await panelButton("安装到此助手").click();
  await expect(panelButton("从此助手移除")).toBeVisible();
  await panelButton("从此助手移除").click();
  await expect(panelButton("安装到此助手")).toBeVisible();
  await panelButton("来源任务").click();
  await expect(record.getByRole("heading", { name: "整理本周资料" })).toBeVisible();
  await untouched();
  await screenshot(page, info, "inline-task-details-dark");

  await conversationList(page).getByRole("button", { name: other.name, exact: true }).click();
  await expect(panel.getByRole("heading", { name: other.name })).toBeVisible();
  await panelButton("任务").click();
  await expect(panelButton(/其他 Bot 的任务/u)).toBeVisible();
  await expect(panelButton(/整理本周资料/u)).toHaveCount(0);
  await page.evaluate((id) => { location.hash = `#memory/${id}`; }, memory.id);
  await expect(record.getByRole("heading", { name: "简报习惯" })).toBeVisible();
  await untouched();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("entra.theme", "light"));
  await page.reload();
  await panelButton("记忆").click();
  await panelButton(/简报习惯/u).click();
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(detailsButton(page)).toBeInViewport({ ratio: 1 });
  await expect(panel.locator(".context-scroll")).toHaveJSProperty("scrollLeft", 0);
  await expect.poll(() => panel.locator(".context-scroll").evaluate((body) => body.scrollWidth - body.clientWidth)).toBeLessThan(2);
  await screenshot(page, info, "inline-memory-narrow-light");
});

test("uses the shared dropdown in light and dark layouts and keeps the mobile picker in bounds", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const identity = await request.get(`/api/pairing/identity?nonce=${crypto.randomUUID()}`);
  const { serverPubKey } = await identity.json();
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ design: { shape: "round", accessory: "glasses", eyes: "calm", brows: "none" } }));
  }, `entra.${serverPubKey}.newAgentDraft`);
  await page.goto("/#usage");
  const period = page.getByRole("combobox", { name: "统计周期" });
  await period.focus();
  await period.press("Enter");
  await expect(page.getByRole("option", { name: "近 30 天" })).toBeVisible();
  await period.press("Escape");
  await expect(period).toHaveAttribute("aria-expanded", "false");
  await select(page, period, "近 30 天");
  await expect(period).toContainText("近 30 天");
  expect(await page.locator("select").count()).toBe(0);

  await settings(page).getByRole("button", { name: "外观", exact: true }).click();
  await page.getByRole("radio", { name: "浅色" }).check();
  const language = page.getByRole("combobox", { name: "界面语言" });
  await language.click();
  const listbox = page.getByRole("listbox", { name: "界面语言" });
  await expect(listbox).toBeVisible();
  expect(await listbox.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(242, 242, 244)");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await screenshot(page, info, "light-settings-select");
  await language.press("Escape");

  await settings(page).getByRole("button", { name: "关闭", exact: true }).click();
  await chooseCreate(page, "新建助手");
  await expect(form(page).locator(".create-avatar-preview .avatar-preview")).toHaveAttribute("data-glasses", "round");
  await expect(form(page).locator(".create-avatar-preview .avatar-preview")).toHaveAttribute("data-material", "flat");
  await chooseLook(page, "材质", "长绒");
  await chooseLook(page, "形状", "猫头");
  await form(page).getByRole("button", { name: "翡翠" }).click();
  await expect(form(page).locator(".create-avatar-preview [data-material=plush] canvas[data-ready]")).toBeVisible();
  await screenshot(page, info, "avatar-builder-light-narrow");
  await chooseLook(page, "配饰", "奶白耳机");
  await screenshot(page, info, "avatar-accessories-light-narrow");
  await chooseLook(page, "配饰", "无配饰");
  const picker = form(page).locator(".runtime-picker").first();
  await picker.getByRole("button", { name: /运行时和模型/ }).click();
  const blossom = picker.getByRole("button", { name: "Codex", exact: true }).locator(".runtime-blossom img:visible");
  await expect(blossom).toHaveAttribute("src", /fill=(?:%22|')black(?:%22|')/);
  await picker.getByRole("button", { name: "OpenCode" }).click();
  await expect(picker.getByRole("button", { name: "Big Pickle 免费" })).toBeVisible();
  await picker.getByRole("button", { name: "Big Pickle 免费" }).click();
  await expect(picker.locator(".runtime-effort-row")).toContainText("无可调档位");
  await expect(picker.locator(".runtime-reasoning")).toContainText("无可调档位");
  await expect(picker.getByRole("slider")).toHaveCount(0);
  await expect(picker.getByRole("button", { name: "OpenCode", exact: true }).locator("img.runtime-logo-light")).toBeVisible();
  const panel = await picker.locator(".runtime-picker-panel").boundingBox();
  expect(panel).toBeTruthy();
  expect(panel!.x + panel!.width).toBeLessThanOrEqual(390);
  expect(await page.locator(".agent-create-modal").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(390);
  await picker.scrollIntoViewIfNeeded();
  await screenshot(page, info, "light-mobile-model-picker");

  await page.goto("/a2ui.html");
  const a2ui = page.getByRole("combobox", { name: "图表样式" });
  await select(page, a2ui, "折线");
  expect(await page.locator("select").count()).toBe(0);
});

test("keeps portrait proportions consistent across all avatar materials", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#chat");
  await chooseCreate(page, "新建助手");
  await form(page).getByRole("button", { name: "翡翠", exact: true }).click();
  const stage = form(page).locator(".agent-look-stage");
  for (const [shape, shapeId] of [["圆球", "orb"], ["猫头", "cat"]]) {
    await chooseLook(page, "形状", shape);
    await chooseLook(page, "材质", "纯色");
    const flat = await measureJadePortrait(stage, "flat");
    if (shapeId === "orb") {
      const preview = (await stage.locator(".avatar-preview").boundingBox())!;
      expect(flat.width / preview.width).toBeCloseTo(0.71, 1);
      expect(flat.height / preview.height).toBeCloseTo(0.70, 1);
    }
    await stage.screenshot({ path: info.outputPath(`${shapeId}-flat.png`), animations: "disabled" });
    for (const [material, materialId] of [["长绒", "plush"], ["短绒", "short"]]) {
      await chooseLook(page, "材质", material);
      const size = await measureJadePortrait(stage, materialId);
      expect(Math.abs(size.width - flat.width), `${shape} ${material} width`).toBeLessThanOrEqual(5);
      expect(Math.abs(size.height - flat.height), `${shape} ${material} height`).toBeLessThanOrEqual(5);
      await stage.screenshot({ path: info.outputPath(`${shapeId}-${materialId}.png`), animations: "disabled" });
    }
  }
});

test("uses the same pink felt in the texture and glasses previews", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#chat");
  await chooseCreate(page, "新建助手");
  const picker = form(page);
  await picker.getByRole("button", { name: "丁香", exact: true }).click();
  await chooseLook(page, "形状", "猫头");
  const feltLayer = '[data-material="plush"] canvas[data-ready]';
  const stage = picker.locator(".agent-look-stage").locator(feltLayer);

  for (const [category, option, capture] of [
    ["材质", "长绒", "pink-felt-texture"],
    ["眼镜", "无眼镜", "pink-felt-glasses"],
    ["眼镜", "黑色圆框", "pink-felt-round-glasses"],
  ]) {
    await chooseLook(page, category, option);
    const sample = picker.getByRole("tabpanel", { name: category })
      .getByRole("button", { name: option, exact: true }).locator(feltLayer);
    await expect(sample).toBeVisible();
    await expect(stage).toBeVisible();
    const tint = (element: Locator) => element.evaluate((canvas: HTMLCanvasElement) => {
      const width = canvas.width;
      // Stay above the left rim in both the thumbnail and the larger preview.
      const data = canvas.getContext("2d")!.getImageData(width * 0.29, width * 0.32, width * 0.11, width * 0.05).data;
      const rgb = [0, 0, 0];
      for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) rgb[j] += data[i+j] * 4 / data.length;
      }
      return rgb;
    });
    const [main, thumb] = await Promise.all([tint(stage), tint(sample)]);
    for (let i = 0; i < 3; i++) expect(Math.abs(main[i] - thumb[i])).toBeLessThan(22);
    const tintDelta = [main[0] - main[2], main[2] - main[1]];
    await screenshot(page, info, capture);
    expect(tintDelta[0]).toBeGreaterThan(12);
    expect(tintDelta[1]).toBeGreaterThan(10);
  }
});

async function measureJadePortrait(stage: Locator, material: string) {
  await expect(stage.locator(`[data-material="${material}"] canvas[data-ready]`)).toBeVisible();
  const screenshot = (await stage.screenshot({ animations: "disabled" })).toString("base64");
  return stage.evaluate(async (_element, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let left = canvas.width, top = canvas.height, right = -1, bottom = -1;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const offset = 4 * (y * canvas.width + x);
        const red = data[offset], green = data[offset + 1];
        if (green < 70 || green - red < 20) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
    if (right < left) throw new Error("The jade avatar did not render");
    return { width: right - left + 1, height: bottom - top + 1 };
  }, screenshot);
}

test("edits a bot profile, instructions and schedules without leaving its chat", async ({ page, request }, info) => {
  async function write(path: string, data: object, method: "POST" | "PATCH" = "POST") {
    const response = await request.fetch(`/api/${path}`, { method, data });
    await expect(response).toBeOK();
    return response.json();
  }
  const runner = { providerId: "codex-app-server", modelName: "codex-fast" };
  const { agent } = await write("agents", {
    name: "项目管家", description: "整理工作区资料。", avatarId: "ocean", ...runner,
    avatarDesign: { shape: "square", accessory: "glasses", brows: "none", eyes: "classic" },
  });
  const { agent: other } = await write("agents", { name: "其他项目助理", ...runner });
  await write("routines", { agentId: other.id, title: "另一位助手的自动化", prompt: "核对其他项目", intervalMinutes: 60 });
  const { conversation } = await write("conversations", { agentId: agent.id, title: "工作区简报" });
  const { conversation: archive } = await write("conversations", { agentId: agent.id, title: "项目归档" });
  const archivePath = agent.workspacePath + "/weekly-project-archive-" + "x".repeat(44);
  await page.route((url) => url.pathname === "/api/conversations" && url.searchParams.get("previews") === "1", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.conversations = snapshot.conversations.map((row: { id: string }) =>
      row.id === archive.id ? { ...row, workspacePath: archivePath } : row);
    await route.fulfill({ response, json: snapshot });
  });
  const instructions = `agents/${agent.id}/instructions`;
  const panel = page.locator(".context");
  const action = (name: string | RegExp) => panel.getByRole("button", { name, exact: typeof name === "string" });
  const record = panel.locator(".context-record");
  const draft = composer(page).getByRole("textbox");
  const hash = new RegExp(`#chat/${conversation.id}$`);

  await page.goto(`/#chat/${conversation.id}`);
  await draft.fill("这条对话草稿要保留");
  await page.evaluate((id) => { location.hash = `#agents/${id}`; }, agent.id);
  await expect(panel.getByRole("heading", { name: agent.name })).toBeVisible();
  await expect(page).toHaveURL(hash);
  await expect(action("编辑资料")).toHaveCount(0);
  await action("修改助手名称").click();
  const name = panel.getByRole("textbox", { name: "助手名称" });
  await expect(name).toBeFocused();
  await name.fill("  项目资料管家  ");
  await name.dispatchEvent("compositionstart");
  await name.press("Escape");
  await name.press("Enter");
  await expect(name).toBeVisible();
  await name.dispatchEvent("compositionend");
  await expect(action(/^(保存|取消)$/u)).toHaveCount(0);
  await panel.getByText("空闲", { exact: true }).click();
  await expect(panel.getByRole("heading", { name: "项目资料管家", exact: true })).toBeVisible();
  await action("修改助手名称").click();
  await name.fill(" ");
  await name.press("Tab");
  await expect(panel.getByRole("heading", { name: "项目资料管家", exact: true })).toBeVisible();
  await expect(action("修改描述")).toHaveCount(0);
  await action("修改助手名称").click();
  await expect(name).toBeFocused();
  await name.fill("项目资料管家二号");
  await expect(action(/^(保存|取消)$/u)).toHaveCount(0);
  await page.route(`**/api/agents/${agent.id}`, (route) =>
    route.fulfill({ status: 503, json: { message: "资料暂时无法保存" } }), { times: 1 });
  await panel.getByText("空闲", { exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("资料暂时无法保存");
  await expect(name).toHaveValue("项目资料管家二号");
  await name.press("Escape");
  await action("附件").click();
  await expect(panel.getByText("暂无附件", { exact: true })).toBeVisible();
  await expect(page.locator(".chat-empty")).toContainText("从一条消息开始对话");
  await action("信息").click();
  await expect(panel).toContainText("项目资料管家");
  await expect(detailsButton(page)).toContainText("项目资料管家");
  const sidebarAgent = conversationList(page)
    .getByRole("button", { name: "项目资料管家", exact: true });
  await expect(sidebarAgent).toBeVisible();
  await expect(name).toBeHidden();

  const look = panel.getByRole("region", { name: "编辑助手形象" });
  const portrait = look.locator(".avatar-preview");
  await action("编辑助手形象").click();
  await expect(look.getByRole("button", { name: "海蓝", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(portrait).toHaveAttribute("data-shape", "squircle");
  await expect(portrait).toHaveAttribute("data-glasses", "round");
  await chooseLook(page, "形状", "猫头", look);
  await look.getByRole("button", { name: "取消" }).click();
  await expect(sidebarAgent.locator(".avatar")).toHaveAttribute("data-shape", "squircle");
  await action("编辑助手形象").click();
  await chooseLook(page, "形状", "猫头", look);
  await look.getByRole("button", { name: "翡翠", exact: true }).click();
  await chooseLook(page, "材质", "短绒", look);
  await chooseLook(page, "配饰", "奶白耳机", look);
  await screenshot(page, info, "edit-bot-avatar");
  await look.getByRole("button", { name: "保存" }).click();
  await expect(look).toHaveCount(0);
  const sidebarAvatar = sidebarAgent.locator(".avatar");
  const titleAvatar = detailsButton(page).locator(".avatar");
  const emptyAvatar = page.locator(".chat-empty .avatar");
  for (const element of [sidebarAvatar, titleAvatar, emptyAvatar]) {
    await expect(element).toHaveAttribute("data-shape", "cat");
    await expect(element).toHaveAttribute("data-material", "short");
    await expect(element).toHaveAttribute("data-accessory", "frost");
  }
  await expect(sidebarAvatar).toHaveCSS("width", "40px");
  await expect(titleAvatar).toHaveCSS("width", "24px");
  expect((await emptyAvatar.boundingBox())?.width).toBeGreaterThan(64);
  await expect(detailsButton(page).locator(".bot-details-hint")).toBeHidden();
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents.find((row: { id: string }) => row.id === agent.id)).toMatchObject({
    avatarId: "jade", avatarDesign: { shape: "cat", material: "short", accessory: "frost", glasses: "round" },
  });
  const directories = panel.locator(".context-directories");
  const toggleDirectories = directories.locator("summary");
  await expect(toggleDirectories).toHaveText("工作目录");
  await expect(directories.getByText(agent.workspacePath, { exact: true })).toBeHidden();
  await expect(directories.getByRole("button", { name: "复制路径" })).toHaveCount(0);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await toggleDirectories.click();
  await expect(directories.getByText("默认目录", { exact: true })).toBeVisible();
  await expect(directories.getByText(archivePath, { exact: true })).toBeVisible();
  await expect(directories.locator("li")).toHaveCount(2);
  for (const [label, path] of [["默认目录", agent.workspacePath], ["会话目录", archivePath]]) {
    const row = directories.getByRole("listitem").filter({ hasText: label });
    await row.getByRole("button", { name: "复制路径", exact: true }).click();
    await expect(row.getByRole("button", { name: "已复制路径", exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(path);
  }
  await screenshot(page, info, "bot-profile-and-directories");
  await toggleDirectories.click();
  await expect(directories.getByText(archivePath, { exact: true })).toBeHidden();
  for (const [label, route] of [["自动化", "routines"], ["目标", "outcomes"]]) {
    await page.locator(".workspace-account").getByRole("button", { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#${route}$`));
    await expect(page.locator(".page-content").getByRole("heading", { name: label, exact: true })).toBeVisible();
    await expect(page.locator(".sidebar")).toBeVisible();
  }
  await openSettings(page);
  await settings(page).getByRole("button", { name: "用量", exact: true }).click();
  await expect(settings(page).getByRole("heading", { name: "用量", exact: true })).toBeVisible();
  await expect(settings(page).getByRole("button", { name: "用量", exact: true })).toHaveAttribute("aria-current", "page");
  await screenshot(page, info, "usage-in-settings");
  await settings(page).getByRole("button", { name: "关闭", exact: true }).click();
  await sidebarAgent.click();
  await expect(page).toHaveURL(hash);
  await expect(draft).toHaveValue("这条对话草稿要保留");

  await action("切换运行时与模型").click();
  const picker = page.getByRole("dialog", { name: "切换运行时" });
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "Codex Deep", exact: true }).click();
  await page.route(`**/api/agents/${agent.id}/provider`, (route) => route.fulfill({
    status: 503, json: { message: "运行时暂时无法切换" },
  }), { times: 1 });
  const apply = picker.getByRole("button", { name: "应用", exact: true });
  await apply.click();
  await expect(picker.getByRole("alert")).toHaveText("运行时暂时无法切换");
  await expect(picker.getByRole("button", { name: "Codex Deep", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(hash);
  await expect(draft).toHaveValue("这条对话草稿要保留");
  await apply.click();
  await expect(picker).toHaveCount(0);
  const titleRunner = page.getByRole("button", { name: "切换运行时", exact: true });
  await expect(titleRunner).toContainText("codex-deep");
  await titleRunner.click();
  await expect(picker.getByRole("button", { name: "Codex Deep", exact: true })).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "取消", exact: true }).click();

  await action("指令").click();
  const source = panel.getByRole("textbox", { name: "AGENTS.md" });
  const rule = "# 周报指令\n\n保留项目资料的来源。\n";
  await expect(source).toHaveValue("");
  await source.fill(rule);
  await action("保存指令").click();
  await expect(panel.getByRole("status")).toHaveText("已保存");
  await expect(source).toHaveValue(rule);
  const snapshot = await (await request.get(`/api/${instructions}`)).json();
  expect(snapshot.content).toBe(rule);
  await write(instructions, { content: rule + "外部修改。\n", expectedVersion: snapshot.version }, "PATCH");
  await source.fill(rule + "未保存草稿。\n");
  await action("保存指令").click();
  await expect(panel.getByRole("alert")).toContainText("已修改");
  await expect(source).toHaveValue(rule + "未保存草稿。\n");
  await action("放弃修改并重新读取").click();
  await expect(source).toHaveValue(rule + "外部修改。\n");
  await screenshot(page, info, "bot-agents-md");
  await action("返回助手资料").click();

  await action("自动化").click();
  await expect(panel.getByText("还没有自动化")).toBeVisible();
  await expect(panel.getByText("另一位助手的自动化")).toHaveCount(0);
  await expect(action("新建自动化")).toHaveCount(0);
  await action("返回助手资料").click();
  await write("routines", { agentId: agent.id, title: "定时生成周报", prompt: "整理和核对项目周报。", intervalMinutes: 120 });
  await action("自动化").click();
  await panel.getByRole("button", { name: /定时生成周报/u }).click();
  await expect(record.getByRole("heading", { name: "定时生成周报" })).toBeVisible();
  await action("暂停").click();
  await expect(action("启用")).toBeVisible();
  await action("启用").click();
  await expect(action("暂停")).toBeVisible();
  await action("编辑").click();
  const edit = page.getByRole("dialog", { name: "编辑自动化" });
  await edit.getByRole("spinbutton", { name: "间隔（分钟）" }).fill("180");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(record).toContainText("每 3 小时");
  await screenshot(page, info, "bot-automation");
  await action("立即运行").click();
  await expect(panel.getByRole("heading", { name: "自动化", exact: true })).toBeVisible();
  await expect(record.getByRole("heading", { name: "定时生成周报" })).toBeVisible();
  await expect(record.locator(".task-state")).toHaveText("已完成");
  await action("返回列表").click();
  await action("返回助手资料").click();
  await expect(page).toHaveURL(hash);
  await expect(draft).toHaveValue("这条对话草稿要保留");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("entra.theme", "light"));
  await page.reload();
  await expect(panel.getByRole("heading", { name: "项目资料管家", exact: true })).toBeVisible();
  await expect(action("修改描述")).toHaveCount(0);
  await toggleDirectories.click();
  await expect(directories.getByText(archivePath, { exact: true })).toBeVisible();
  await expect.poll(() => panel.locator(".context-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
  await screenshot(page, info, "bot-directories-narrow-light");
  await action("编辑助手形象").click();
  await expect(look.getByRole("heading", { name: "编辑助手形象" })).toBeInViewport({ ratio: 1 });
  await expect(portrait).toHaveAttribute("data-shape", "cat");
  await expect(look.getByRole("button", { name: "翡翠", exact: true })).toHaveAttribute("aria-pressed", "true");
  await screenshot(page, info, "edit-bot-avatar-narrow-light");
  await look.getByRole("button", { name: "取消" }).click();
  await action("指令").click();
  await expect(source).toHaveValue(rule + "外部修改。\n");
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect.poll(() => panel.locator(".context-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
  await screenshot(page, info, "bot-agents-md-narrow-light");
});

test("anchors both runtime menus and keeps workbench overrides across reloads", async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: {
    name: "会话模型验收", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(added).toBeOK();
  const { conversation } = await added.json();
  const created = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "模型工作区" } });
  await expect(created).toBeOK();
  const { conversation: workspace } = await created.json();
  const chat = page.getByRole("button", { name: "切换运行时", exact: true });
  const details = page.getByRole("button", { name: "切换运行时与模型", exact: true });
  const picker = page.getByRole("dialog", { name: "切换运行时" });
  const choose = async (model: string) => {
    await picker.getByRole("button", { name: model, exact: true }).click();
    await picker.getByRole("button", { name: "应用", exact: true }).click();
    await expect(picker).toBeHidden();
  };
  const anchor = async (trigger: Locator) => {
    const button = (await trigger.boundingBox())!;
    const dialog = (await picker.boundingBox())!;
    expect(dialog.y - (button.y + button.height)).toBeCloseTo(6, 0);
    expect(Math.abs(dialog.x + dialog.width - (button.x + button.width))).toBeLessThan(18);
    expect(await picker.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  };
  const go = (id: string) => page.evaluate((hash) => { location.hash = hash; }, `#chat/${id}`);

  await page.goto(`/#chat/${conversation.id}`);
  if (!await details.isVisible()) await detailsButton(page).click();
  await expect(details).toContainText("codex-fast");
  await details.press("Enter");
  await anchor(details);
  await screenshot(page, info, "session-runtime-details-anchor");
  await choose("Codex Deep");
  await expect(details).toBeFocused();
  await expect(chat).toContainText("codex-deep");
  await chat.press("Enter");
  await anchor(chat);
  await screenshot(page, info, "session-runtime-chat-anchor");
  const search = picker.getByRole("searchbox", { name: "搜索模型" });
  await search.fill("grok");
  await picker.getByRole("button", { name: "Grok Deep", exact: true }).click();
  await expect(picker.getByRole("button", { name: "Grok", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(search).toHaveValue("");
  await picker.getByRole("slider").press("End");
  await screenshot(page, info, "runtime-model-changed");
  await page.keyboard.press("Escape");
  await expect(chat).toBeFocused();
  await expect(details).toBeVisible();
  await chat.click();
  await choose("Codex Fast");
  await expect(details).toContainText("codex-fast");

  const defaults = page.getByRole("button", { name: "新工作区默认模型", exact: true });
  await expect(defaults).toContainText("codex-fast");
  await defaults.click();
  await choose("Codex Deep");
  await expect(defaults).toContainText("codex-deep");
  await expect(chat).toContainText("codex-fast");
  const next = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "新工作区" } });
  expect((await next.json()).conversation.runtimeOverride.modelName).toBe("codex-deep");

  await go(workspace.id);
  await expect(chat).not.toHaveAttribute("data-hint", /继承 Bot 默认/u);
  await expect(chat).toContainText("codex-fast");
  await chat.click();
  await picker.getByRole("button", { name: "Codex Deep", exact: true }).click();
  await picker.getByRole("slider", { name: "推理强度" }).press("End");
  await picker.getByRole("button", { name: "应用", exact: true }).click();
  await expect(chat).toContainText("codex-deep");
  await expect(details).toContainText("codex-fast");
  await page.reload();
  await expect(chat).toContainText("codex-deep");
  await chat.click();
  await expect(picker.getByRole("slider")).toHaveValue("1");
  await picker.getByRole("button", { name: "使用 Bot 默认" }).click();
  await expect(chat).toContainText("codex-fast");
  await expect(chat).toHaveAttribute("data-hint", /继承 Bot 默认/u);

  await chat.click();
  await expect(picker).toBeVisible();
  await go(conversation.id);
  await expect(chat).not.toHaveAttribute("data-hint", /继承 Bot 默认/u);
  await expect(picker).toBeHidden();
});

test("keeps cached model choices available during background refresh and retries failures", async ({ page }) => {
  let reads = 0;
  const finishRefresh = Promise.withResolvers<void>();
  const endpoint = "**/api/providers/codex-app-server/models";
  await page.clock.install();
  await page.route(endpoint, async (route) => {
    reads++;
    if (reads === 2) {
      await finishRefresh.promise;
      await route.fulfill({ status: 502, json: { message: "fixture refresh failure" } });
    } else if (reads === 3) {
      await route.fulfill({ json: { models: [
        { id: "codex-fast", name: "Codex Fast" },
        { id: "codex-next", name: "Codex Next" },
      ] } });
    } else {
      await route.continue();
    }
  });
  try {
    const firstCatalog = page.waitForResponse(endpoint);
    await page.goto("/#chat");
    expect((await firstCatalog).ok()).toBe(true);
    await chooseCreate(page, "新建助手");
    const picker = form(page).locator(".runtime-picker").first();
    const trigger = picker.getByRole("button", { name: /运行时和模型/ });
    await trigger.click();
    const fast = picker.getByRole("button", { name: "Codex Fast", exact: true });
    await fast.click();
    await trigger.click();
    expect(reads).toBe(1);

    await page.clock.fastForward(6 * 60_000);
    await expect.poll(() => reads).toBe(2);
    await trigger.click();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await expect(picker.getByText("正在读取模型…")).toHaveCount(0);
    await picker.getByRole("button", { name: "OpenCode" }).click();
    await expect(picker.getByRole("button", { name: "Big Pickle 免费" })).toBeVisible();
    await expect(trigger).toContainText("Codex Fast");
    await picker.getByRole("button", { name: "Codex", exact: true }).click();
    await expect(fast).toBeVisible();
    expect(reads).toBe(2);

    finishRefresh.resolve();
    await expect(picker.getByText("模型列表更新失败。")).toBeVisible();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await picker.getByRole("button", { name: "重试" }).click();
    await expect(picker.getByRole("button", { name: "Codex Next" })).toBeVisible();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await expect(picker.getByText("模型列表更新失败。")).toHaveCount(0);
    expect(reads).toBe(3);
  } finally {
    finishRefresh.resolve();
  }
});

test("shows one live sent notice for a private reply and opens it after reload", async ({ page, request }, info) => {
  const create = async (name: string) => {
    const response = await request.post("/api/agents", { data: { name, providerId: "codex-app-server" } });
    await expect(response).toBeOK();
    const { agent } = await response.json();
    const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: name } });
    await expect(chat).toBeOK();
    return (await chat.json()).conversation.id;
  };
  const sender = await create("签名提问助手");
  const recipient = await create("签名回复助手");
  await page.goto(`/#chat/${recipient}`);
  await expect(composer(page).getByRole("textbox")).toBeVisible();
  const sent = page.locator(".transcript").getByRole("button", { name: /已发消息给.*签名提问助手/u });
  await expect(await request.post(`/api/conversations/${sender}/prompt`, {
    data: { content: "请让「签名回复助手」检查安装包签名。" },
  })).toBeOK();
  await expect(sent).toBeVisible({ timeout: 15_000 });
  await screenshot(page, info, "private-reply-sent");
  await page.reload();
  await expect(sent).toHaveCount(1);
  await sent.click();
  const history = page.getByRole("region", { name: "Bot 私聊记录" });
  await expect(history.getByText("签名检查通过。", { exact: true })).toBeVisible();
  await expect(history.locator(".assistant-chat-bubble")).toHaveCount(2);
  await page.goto(`/#chat/${sender}`);
  await expect(page.locator('.transcript [data-peer-kind="reply"]')).toHaveCount(1);
  await page.goto(`/#chat/${recipient}`);
  await expect(sent).toHaveCount(1);
});

test("opens the two-Bot chat from a private message and returns to its actions", async ({ page, context, request }, info) => {
  await page.addInitScript(() => localStorage.setItem("entra.replyBackground", "1"));
  const setup = async (path: string, data: Record<string, string>) => {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  };
  const { agent: sender } = await setup("agents", { name: "私聊发布助手", providerId: "codex-app-server" });
  await setup("agents", { name: "私聊验收助手", providerId: "codex-app-server" });
  const { conversation } = await setup("conversations", { agentId: sender.id, title: "发布验收私聊" });
  await page.setViewportSize({ width: 1200, height: 820 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  const prompt = "请让「私聊验收助手」检查安装包签名。";
  await editor.fill(prompt);
  await editor.press("Enter");
  const transcript = page.locator(".transcript");
  const userMessage = transcript.getByText(prompt, { exact: true });
  await expect(userMessage).toBeVisible();
  const receipt = transcript.locator('[data-peer-kind="sent"]');
  const reply = transcript.locator('[data-peer-kind="reply"]');
  const receiptSummary = receipt.getByRole("button", { name: /已发消息给/u });
  const replySummary = reply.getByRole("button", { name: /消息来自/u });
  const replyBody = reply.getByText("签名检查通过。", { exact: true });
  const trigger = reply.getByRole("button", { name: "消息操作" });
  const replyActions = reply.locator(".message-actions");
  await expect(receiptSummary).toHaveText(/已发消息给\s*私聊验收助手/u);
  await expect(replySummary).toHaveText(/消息来自\s*私聊验收助手/u);
  await expect(receiptSummary.locator(".avatar")).toBeVisible();
  await expect(replySummary.locator(".avatar")).toBeVisible();
  await expect(receipt.locator(".bubble")).toBeHidden();
  await expect(replyBody).toBeHidden();
  await expect(reply.getByLabel(/^耗时/u)).toHaveCount(0);
  await expect(transcript.getByText("已发送给验收助手。", { exact: true })).toHaveCount(0);
  await expect(userMessage).toHaveCSS("font-size", "15px");
  await expect(userMessage).toHaveCSS("line-height", "24.75px");
  await expect(editor).toHaveCSS("font-size", "14px");
  await expect(replySummary).toHaveCSS("font-size", "12px");
  await expectCentered(receiptSummary);
  await expectCentered(replySummary);
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`));
  await page.mouse.move(0, 0);
  await expect(replyActions).toHaveCSS("opacity", "0");
  await screenshot(page, info, "private-assistant-reply");
  const privateChat = page.getByRole("region", { name: "Bot 私聊记录" });
  const closePrivateChat = privateChat.getByRole("button", { name: "关闭聊天" });
  await editor.fill("回到原对话时保留草稿");
  const originalScroll = await transcript.evaluate((element) => element.scrollTop);
  await page.route("**/assistant-chat", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await receiptSummary.press("Enter");
  await expect(privateChat.getByRole("alert")).toContainText("无法读取私聊记录。");
  await page.route("**/assistant-chat", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.messages[1].deliveryStatus = "original_chat";
    for (const item of json.messages) item.content += "\n\n- 已复核\n- 有记录";
    await route.fulfill({ response, json });
  }, { times: 1 });
  await privateChat.getByRole("button", { name: "重试" }).click();
  const bubbles = privateChat.locator(".assistant-chat-bubble");
  await expect(bubbles.locator("ul")).toHaveCount(2);
  await expect(privateChat.getByRole("status")).toContainText("当前工作区无权回复");
  await expect(privateChat.getByRole("button", { name:"重试" })).toHaveCount(0);
  for (const width of [650, 1200]) {
    await page.setViewportSize({ width, height: 820 });
    for (const bubble of await bubbles.all()) {
      const difference = await bubble.evaluate(node => {
        const box = node.getBoundingClientRect();
        return (node.querySelector("p")!.getBoundingClientRect().top - box.top)
          - (box.bottom - node.querySelector("ul")!.getBoundingClientRect().bottom);
      });
      expect(Math.abs(difference)).toBeLessThanOrEqual(1);
    }
  }
  await expect(privateChat.getByText("检查安装包签名。", { exact: true })).toBeVisible();
  await expect(privateChat.getByText("签名检查通过。", { exact: true })).toBeVisible();
  await expect(privateChat.locator(".assistant-chat-bubble").first()).toHaveCSS("background-color", /^rgb\((30, 30, 32|242, 242, 244)\)$/u);
  await expect(privateChat.getByText("已发送给验收助手。", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveCount(0);
  await closePrivateChat.click();
  await expect(receiptSummary).toBeFocused();
  await expect(editor).toHaveValue("回到原对话时保留草稿");
  expect(await transcript.evaluate((element) => element.scrollTop)).toBe(originalScroll);
  await replySummary.click();
  await expect(privateChat.getByText("签名检查通过。", { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await screenshot(page, info, "private-assistant-history");
  await closePrivateChat.press("Escape");
  await expect(privateChat).toHaveCount(0);
  await expect(replySummary).toBeFocused();
  const messageId = await reply.getAttribute("data-message-id");
  const data = async () => (await (await request.get(`/api/conversations/${conversation.id}/messages`)).json()).messages;
  const record = (await data()).find(({ id }: { id: string }) => id === messageId);
  const action = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const menu = () => trigger.click();
  await replySummary.click({ button: "right" });
  await expect(action("回复")).toBeFocused();
  await expect(action("查看关联消息")).toBeVisible();
  await expect(replyActions.locator("time")).toHaveAttribute("datetime", record.createdAt);
  await screenshot(page, info, "private-message-actions");
  await action("复制请求 ID").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(record.assistantInteraction.requestId);
  await trigger.press("ArrowDown");
  await expect(action("回复")).toBeFocused();
  await action("复制消息").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("签名检查通过。");

  await menu();
  await expect(action("查看 Trace")).toHaveCount(0);
  await expect(action("置顶消息")).toHaveCount(0);
  await action("标为未读").click();
  await expect(transcript.getByText("从这里未读")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("region", { name: "置顶消息" })).toHaveCount(0);
  await expect(replyBody).toBeHidden();
  await expect(privateChat).toHaveCount(0);
  await transcript.getByRole("button", { name: "标为已读" }).click();
  await expect(transcript.getByText("从这里未读")).toHaveCount(0);
  await menu();
  await action("回复").click();
  await expect(page.locator(".composer-reply")).toContainText("签名检查通过。");
  await expect(editor).toBeFocused();
  await editor.fill("收到，");
  await editor.press("End");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("收到，\n");
  await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
  await expect(editor).toHaveValue("收到，\n");
  await expect(page.locator(".composer-reply")).toBeVisible();
  await editor.fill("收到，按此结果继续。");
  await editor.press("Enter");
  await expect.poll(async () => (await data()).find(({ content }: { content: string }) => content === "收到，按此结果继续。")?.replyToMessageId)
    .toBe(messageId);
  const quote = transcript.locator(".message-turn.user").last().locator(".message-reply");
  await expect(quote).toContainText("签名检查通过。");
  await expect(page.locator(".composer-reply")).toHaveCount(0);
  await quote.getByRole("button").click();
  await expect(reply).toBeFocused();
  await expect(privateChat).toHaveCount(0);
  const mobile = await context.newPage();
  try {
    await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.emulateMedia({ reducedMotion: "reduce" });
    await mobile.goto(`/#chat/${conversation.id}`);
    const mobileReply = mobile.locator('[data-peer-kind="reply"]');
    await expectCentered(mobile.getByRole("button", { name: /已发消息给.*私聊验收助手/u }));
    await expectCentered(mobileReply.getByRole("button", { name: /消息来自/u }));
    const mobileTrigger = mobileReply.getByRole("button", { name: "消息操作" });
    await mobileReply.hover();
    await expect(mobileReply.locator(".message-actions")).toHaveCSS("opacity", "1");
    await mobileTrigger.click();
    await expect(mobile.getByRole("menuitem", { name: "从这条消息创建工作区" })).toHaveCount(0);
    await expect(mobile.locator(".message-menu")).toHaveCSS("animation-name", "none");
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await screenshot(mobile, info, "message-actions-mobile");
    await mobile.evaluate(() => localStorage.setItem("entra.theme", "light"));
    await mobile.reload();
    await expect(mobile.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(mobileReply).toBeVisible();
    await screenshot(mobile, info, "private-reply-mobile-light");
    await mobileReply.getByRole("button", { name: /消息来自/u }).click();
    const mobileHistory = mobile.getByRole("region", { name: "Bot 私聊记录" });
    await expect(mobileHistory.getByText("签名检查通过。", { exact: true })).toBeVisible();
    await screenshot(mobile, info, "private-history-mobile-light");
    await mobileHistory.getByRole("button", { name: "关闭聊天" }).click();
    await mobile.getByRole("button", { name: "返回对话列表" }).click();
    await expect(conversationList(mobile)).toBeVisible();
    await expect(mobile.getByRole("button", { name: "搜索", exact: true })).toBeVisible();
    await screenshot(mobile, info, "mobile-inbox");
    await mobile.getByRole("button", { name: "打开工作区导航" }).click();
    const drawer = mobile.getByRole("dialog", { name: "工作区" });
    await expect(nav(mobile).getByRole("button")).toHaveText(["目标", "自动化", "连接器"]);
    await expect(drawer.getByRole("button", { name: "设置", exact: true })).toBeVisible();
    await screenshot(mobile, info, "mobile-workspace-drawer");
    await drawer.getByRole("button", { name: "自动化", exact: true }).click();
    await expect(mobile).toHaveURL(/#routines$/u);
  } finally {
    await mobile.close();
  }
  await menu();
  await action("查看关联消息").click();
  await expect(page).toHaveURL(new RegExp(`#chat/${record.assistantInteraction.peerConversationId}$`));
  const incoming = transcript.locator('[data-peer-kind="received"]');
  const incomingSummary = incoming.getByRole("button", { name: /消息来自.*私聊发布助手/u });
  await expectCentered(incomingSummary);
  await expect(transcript.locator(`[data-message-id="${record.assistantInteraction.peerMessageId}"]`)).toBeFocused();
  await expect(transcript.getByText("检查安装包签名。", { exact: true })).toHaveCount(0);
  await screenshot(page, info, "private-message-recipient");
  await incomingSummary.click();
  await expect(privateChat.getByText("检查安装包签名。", { exact: true })).toBeVisible();
  await expect(privateChat.getByText("签名检查通过。", { exact: true })).toBeVisible();
});

test("reveals actions for only the hovered or tapped message in a legacy reply", async ({ page, browser, baseURL, request }, info) => {
  const added = await request.post("/api/agents", { data: { name: "消息操作验收", providerId: "codex-app-server" } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: "历史回复验收" } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  const messageId = "legacy-reply";
  const createdAt = "2026-12-07T03:05:00.000Z";
  const parts = ["第一条历史消息。", "第二条历史消息。", "第三条历史消息。"];
  const menu = (surface: Page) => surface.getByRole("menu", { name: "消息操作" });
  const action = (surface: Page, name: string) => menu(surface).getByRole("menuitem", { name, exact: true });
  async function openHistory(surface: Page) {
    await surface.route(`**/api/conversations/${conversation.id}/messages?replyParts=1*`, (route) => route.fulfill({
      json: {
        messages: [{
          id: messageId, conversationId: conversation.id, seq: 1, role: "assistant",
          content: parts.join(""), createdAt, traceSteps: [], a2uiSurfaces: [], artifacts: [],
        }],
        replyParts: { [messageId]: parts },
        canReplyToParts: true,
      },
    }));
    await surface.goto(`/#chat/${conversation.id}`);
    const rows = surface.locator(`article[data-reply-message-id="${messageId}"]`);
    await expect(rows.locator(".bubble")).toHaveText(parts);
    return rows;
  }
  async function expectControls(rows: Locator, activeIndex?: number) {
    await expect.poll(() => rows.locator(".message-actions").evaluateAll(
      (strips) => strips.map((strip) => getComputedStyle(strip).opacity),
    )).toEqual(parts.map((_, index) => index === activeIndex ? "1" : "0"));
  }

  const rows = await openHistory(page);
  const second = rows.nth(1);
  await page.mouse.move(0, 0);
  await expectControls(rows);
  await second.locator(".bubble").hover();
  await expectControls(rows, 1);
  await expect(second.locator("time")).toHaveAttribute("datetime", createdAt);
  await expect(second.locator("time")).toHaveText(/^\d{2}:\d{2}$/u);
  await second.locator(".bubble").click();
  await expect(second).toHaveCSS("outline-style", "none");
  await expect(menu(page)).toHaveCount(0);
  await expectControls(rows, 1);
  await screenshot(page, info, "single-message-actions");
  const previousActions = second.locator(".message-actions");
  await previousActions.evaluate((strip) => strip.style.setProperty("--message-motion", "30s linear"));
  await rows.nth(2).locator(".bubble").hover();
  expect(await previousActions.evaluate((strip) => getComputedStyle(strip).opacity)).toBe("0");
  await expectControls(rows, 2);

  const secondTrigger = second.getByRole("button", { name: "消息操作" });
  await secondTrigger.click();
  await expect(action(page, "置顶消息")).toHaveCount(0);
  await action(page, "标为未读").click();
  await expect(page.locator(".message-unread + article")).toHaveAttribute("data-reply-part-index", "1");
  await secondTrigger.click();
  await action(page, "回复").click();
  await expect(page.locator(".composer-reply")).toContainText(parts[1]);
  await expect(page.locator(".composer-reply")).not.toContainText(parts[0]);

  const touch = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const mobile = await touch.newPage();
    const touchRows = await openHistory(mobile);
    await expectControls(touchRows);
    await touchRows.nth(1).locator(".bubble").tap();
    await expectControls(touchRows, 1);
    await expect(touchRows.nth(1)).toHaveCSS("outline-style", "none");
    await expect(menu(mobile)).toHaveCount(0);
    await touchRows.first().locator(".bubble").tap();
    await expectControls(touchRows, 0);
    await screenshot(mobile, info, "single-message-actions-touch");
    await touchRows.first().getByRole("button", { name: "消息操作" }).tap();
    await action(mobile, "回复").tap();
    await expect(mobile.locator(".composer-reply")).toContainText(parts[0]);
  } finally {
    await touch.close();
  }
});

test("submits an ENTRA chat form from a Grok structured message", async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: { name: "发布确认", providerId: "grok-acp" } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: "发布确认" } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("打开发布确认表单。");
  await editor.press("Enter");
  const card = page.locator("article[data-message-id]").getByRole("region", { name: "确认发布信息" });
  const version = card.getByRole("textbox", { name: "版本" });
  await expect(version).toHaveValue("1.2.3");
  await expect(composer(page).getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await version.fill("1.2.4");
  await select(page, card.getByRole("combobox", { name: "发布范围" }), "正式");
  await screenshot(page, info, "structured-chat-card");
  const submission = page.waitForRequest(`**/api/conversations/${conversation.id}/a2ui-action`);
  await card.getByRole("button", { name: "确认发布", exact: true }).click();
  expect((await submission).postDataJSON()).toMatchObject({ payload: { releaseVersion: "1.2.4", scope: "stable" } });
  await expect(card.getByRole("status")).toHaveText("已提交");
  await expect(page.locator(".transcript")).toContainText("已收到发布信息。");
  await expect.poll(async () => {
    const { messages } = await (await request.get(`/api/conversations/${conversation.id}/messages`)).json();
    return messages.some(({ content }: { content: string }) =>
      content.includes('"releaseVersion":"1.2.4"') && content.includes('"scope":"stable"'));
  }).toBe(true);
  await page.reload();
  await expect(card.getByRole("button", { name: "确认发布", exact: true })).toBeDisabled();
});

test("shows the memory title and content before approving a forget request", async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: { name: "记忆审批验收", providerId: "codex-app-server" } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: "记忆审批验收" } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  const card = page.locator(".chat-approval");
  for (const [decision, result] of [["拒绝", "已保留排班约定。"], ["批准", "已遗忘排班约定。"]]) {
    await editor.fill("Fixture forget memory");
    await composer(page).getByRole("button", { name: "发送", exact: true }).click();
    await expect(card.getByText("遗忘记忆", { exact: true })).toBeVisible();
    await expect(card.getByText("排班约定", { exact: true })).toBeVisible();
    await expect(card).toContainText("下一班负责核对。");
    await expect(card.locator("code")).toHaveCount(0);
    if (decision === "拒绝") {
      await page.reload();
      await expect(card).toContainText("下一班负责核对。");
      await screenshot(page, info, "forget-memory-approval");
    }
    await card.getByRole("button", { name: decision, exact: true }).click();
    await expect(page.locator(".transcript")).toContainText(result);
    await expect(card).toHaveCount(0);
  }
});

test("automates native GitHub writes and restores review on resume", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: { name: "GitHub 审批验收", providerId: "codex-app-server" } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: "GitHub 审批验收" } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);

  const editor = composer(page).getByRole("textbox");
  const approval = page.locator(".chat-approval");
  const transcript = page.locator(".transcript");
  const githubWrites = [
    ["Fixture create GitHub PR\nFixture item metadata", "测试 PR 已创建。"],
    ["Fixture edit GitHub comment", "测试评论已编辑。"],
    ["Fixture merge GitHub PR", "测试 PR 已合并。"],
    ["Fixture create GitHub issue", "测试 Issue 已创建。"],
    ["Fixture comment on GitHub issue", "测试 Issue 已评论。"],
    ["Fixture close GitHub issue\nFixture thread scope", "测试 Issue 已关闭。"],
  ];
  for (const [prompt, result] of githubWrites) {
    await editor.fill(prompt);
    await editor.press("Enter");
    await expect(transcript.getByText(result, { exact: true })).toBeVisible();
    await expect(approval).toHaveCount(0);
  }
  await expect.poll(async () => (await request.patch("/api/connectors/runtimes/codex-app-server",
    {data:{disabled:false,ask:true}})).status()).toBe(200);
  for (const [decision, result] of [["拒绝", "测试 Issue 操作已拒绝。"], ["批准", "测试 Issue 已编辑。"]]) {
    await editor.fill("Fixture edit GitHub issue");
    await editor.press("Enter");
    await expect(approval).toContainText("github.update_issue");
    await expect(approval).toContainText("fixture-repo");
    await expect(transcript.getByText("测试 Issue 已编辑。", { exact: true })).toHaveCount(0);
    if (decision === "拒绝") {
      await page.reload();
      await expect(approval).toContainText("允许写入 GitHub Issue？");
      await screenshot(page, info, "github-issue-approval");
    }
    await approval.getByRole("button", { name: decision, exact: true }).click();
    await expect(transcript.getByText(result, { exact: true })).toBeVisible();
    await expect(approval).toHaveCount(0);
  }
});

async function openInteractionChat(page: Page, request: APIRequestContext, providerId: string, name: string) {
  const added = await request.post("/api/agents", { data: { name, providerId } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: name } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  return {
    card: page.locator(".chat-approval"),
    async send(content: string) {
      const response = page.waitForResponse(`**/api/conversations/${conversation.id}/prompt`);
      await composer(page).getByRole("textbox").fill(content);
      await composer(page).getByRole("button", { name: "发送", exact: true }).click();
      return (await response).json();
    },
  };
}

test("recovers a Codex question and retains the reply when approval delivery fails", async ({ page, request }, info) => {
  const { card, send } = await openInteractionChat(page, request, "codex-app-server", "Codex 提问验收");
  const { taskId } = await send("Fixture Codex question");
  await expect(card.getByText("回答助手", { exact: true })).toBeVisible();
  const journal = await request.get(`/api/tasks/${taskId}/events`);
  const approvalId = (await journal.json()).events.find(({ type }: { type: string }) => type === "approval_requested").payload.approvalId;
  const invalid = await request.post(`/api/approvals/${approvalId}/resolve`, { data: {
    approved: true, parameters: { scope: "unknown", review: "fixture-private" },
  } });
  expect(invalid.status()).toBe(422);
  await page.reload();
  await expect(card.getByLabel("发布范围")).toBeVisible();
  await card.getByLabel("发布范围").selectOption("预览");
  const secret = card.getByLabel("验收短码");
  await expect(secret).toHaveAttribute("type", "password");
  await secret.fill("fixture-private");
  await screenshot(page, info, "codex-question");
  await page.route("**/api/approvals/*/resolve", (route) => route.fulfill({ status: 502, json: {
    message: "The provider could not receive the approval decision",
  } }), { times: 1 });
  await card.getByRole("button", { name: "提交回答" }).click();
  await expect(card.getByRole("alert")).toContainText("could not receive");
  await expect(card.getByLabel("发布范围")).toHaveValue("预览");
  await expect(secret).toHaveValue("fixture-private");
  await card.getByRole("button", { name: "提交回答" }).click();
  await expect(page.locator(".transcript").getByText("Codex 收到回答。", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  const events = await request.get(`/api/tasks/${taskId}/events`);
  expect(await events.text()).not.toContain("fixture-private");
});

for (const [name, provider] of [["Codex", "codex-app-server"], ["Grok", "grok-acp"]] as const) {
  test(`submits ${name} runtime forms and handles connector sign-in`, async ({ page, request, context }, info) => {
    const { card, send } = await openInteractionChat(page, request, provider, `${name} 运行器交互验收`);
    await send("Fixture runtime form");
    await expect(card.getByText("填写回归表单", { exact: true })).toBeVisible();
    await card.getByLabel("范围", { exact: true }).selectOption("preview");
    await expect(card.getByLabel("次数", { exact: true })).toHaveValue("3");
    await expect(card.getByLabel("发送通知", { exact: true })).toHaveValue("false");
    await card.getByRole("button", { name: "提交回答" }).click();
    const transcript = page.locator(".transcript");
    await expect(transcript.getByText("运行器收到表单。", { exact: true })).toBeVisible();
    await send("Fixture connector login");
    await expect(card.getByText("login.example.invalid", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "继续", exact: true })).toBeDisabled();
    await card.getByRole("button", { name: "取消请求" }).click();
    await expect(transcript.getByText("登录请求已取消。", { exact: true })).toBeVisible();
    await send("Fixture connector login");
    await context.route("https://login.example.invalid/**", (route) => route.fulfill({ body: "Fixture sign-in" }));
    const popup = context.waitForEvent("page");
    await card.getByRole("link", { name: "打开登录" }).click();
    await (await popup).close();
    await screenshot(page, info, `${name.toLowerCase()}-connector-login`);
    await card.getByRole("button", { name: "继续", exact: true }).click();
    await expect(transcript.getByText("连接器收到登录确认。", { exact: true })).toBeVisible();
  });
}

test("shows changed files before approving a Codex patch", async ({ page, request }) => {
  const { card, send } = await openInteractionChat(page, request, "codex-app-server", "文件审批验收");
  await send("Fixture file change approval");
  await expect(card).toContainText("fixture/notes.txt");
  await expect(card).toContainText("+new line");
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(page.locator(".transcript").getByText("已取消测试修改。", { exact: true })).toBeVisible();
});

test("does not present a Grok permanent permission as a one-time approval", async ({ page, request }) => {
  const { card, send } = await openInteractionChat(page, request, "grok-acp", "Grok 权限验收");
  await send("Fixture permanent permission");
  await expect(card.getByRole("status")).toContainText("did not offer a one-time approval option");
  await expect(card.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(page.locator(".transcript").getByText("本次权限已拒绝。", { exact: true })).toBeVisible();
});

test("keeps live approvals and stop controls available in the transcript", async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: { name: "运行过程验收", providerId: "codex-app-server" } });
  await expect(added).toBeOK();
  const { agent } = await added.json();
  const created = await request.post("/api/conversations", { data: { agentId: agent.id, title: "运行过程验收" } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  const approval = page.locator(".chat-approval");
  const remainingScroll = () => page.locator(".transcript").evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
  async function prompt(reason: string, split = false) {
    await expect(composer(page).getByRole("button", { name: "发送", exact: true })).toBeVisible();
    await editor.fill(`${split ? "Fixture streaming replies\n" + "Keep this earlier prompt above the latest reply.\n".repeat(35) : ""}Fixture approval: ${reason}`);
    await editor.press("Enter");
    await expect(approval).toContainText(reason);
    await expect(page.locator(".run-process-summary")).toHaveCount(0);
  }
  await prompt("检查待批准步骤", true);
  const streamed = page.locator(".transcript .bubble.streaming");
  await expect(streamed).toHaveCount(2);
  await expect(page.locator(".transcript .message-turn:has(.streaming)")).toHaveCount(2);
  await expect(page.locator(".message-turn.message-joined-previous .streaming")).toHaveCount(1);
  await expect.poll(remainingScroll).toBeLessThan(2);
  await expect(streamed.nth(0).locator("strong")).toHaveText("正在检查");
  await expect(streamed.nth(1).getByRole("heading", { name: "检查清单" })).toBeVisible();
  await expect(streamed.nth(1).getByRole("listitem")).toHaveText(["验证分段", "验证 Markdown"]);
  await expect(page.locator(".run-process")).toHaveCount(0);
  await page.reload();
  await expect(approval).toContainText("检查待批准步骤");
  await expect(streamed).toHaveCount(2);
  await expect(streamed.nth(0).locator("strong")).toHaveText("正在检查");
  await screenshot(page, info, "run-approval");
  await approval.getByRole("button", { name: "拒绝", exact: true }).click();
  const saved = page.locator(".transcript article.message-turn.assistant .bubble");
  await expect(saved.first()).toHaveText("我会准备这项操作供你确认。");
  await expect(saved).toHaveCount(4);
  await expect(saved.last()).toHaveText("测试操作已拒绝。");
  await expect.poll(remainingScroll).toBeLessThan(2);
  await page.reload();
  await expect(saved).toHaveCount(4);
  await expect(saved.nth(2).getByRole("listitem")).toHaveText(["验证分段", "验证 Markdown"]);
  const assistantMessages = page.locator(".transcript article.message-turn.assistant");
  const ids = await assistantMessages.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id")));
  expect(new Set(ids).size).toBe(4);
  const quoted = assistantMessages.nth(2);
  await quoted.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await expect(page.locator(".composer-reply")).toContainText("检查清单");
  await expect(page.locator(".composer-reply")).not.toContainText("正在检查");
  await editor.fill("Fixture echo quote");
  const quotedPrompt = page.waitForRequest(`**/api/conversations/${conversation.id}/prompt`);
  await editor.press("Enter");
  expect((await quotedPrompt).postDataJSON()).toEqual({ content: "Fixture echo quote", replyToMessageId: ids[2], runId: expect.any(String), allowFollowUp: true, followUpMode: "steer" });
  const echoed = assistantMessages.last();
  await expect(echoed.getByText("收到的引用：", { exact: true })).toBeVisible();
  await expect(echoed).toContainText("检查清单");
  await expect(echoed).not.toContainText("正在检查");
  const { messages } = await (await request.get(`/api/conversations/${conversation.id}/messages`)).json();
  expect(messages.find((message: { content: string }) => message.content === "Fixture echo quote"))
    .toMatchObject({ replyToMessageId: ids[2], replyToPart: null });
  await prompt("检查批准后继续");
  await approval.getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.locator(".transcript")).toContainText("测试操作已批准。");
  await prompt("检查停止后清理");
  await composer(page).getByRole("button", { name: "停止生成" }).click();
  await expect(approval).toHaveCount(0);
  await expect(composer(page).getByRole("button", { name: "发送", exact: true })).toBeVisible();
  const transcript = page.locator(".transcript");
  await transcript.hover();
  await page.mouse.wheel(0, -380);
  await expect.poll(remainingScroll).toBeGreaterThan(120);
  const readingOffset = await transcript.evaluate((node) => node.scrollTop);
  await expect(await request.post(`/api/conversations/${conversation.id}/prompt`, {
    data: { content: "Fixture reply: 阅读历史期间到达的新回复" },
  })).toBeOK();
  await expect(saved.last()).toHaveText("阅读历史期间到达的新回复");
  expect(await transcript.evaluate((node) => node.scrollTop)).toBe(readingOffset);
});

test("branches a conversation and manages a channel with directed messages from its title", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  await page.addInitScript(() => localStorage.setItem("entra.replyBackground", "1"));
  const post = async (path: string, data: object) => {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  };
  const { agent } = await post("agents", { name: "分支策划", providerId: "codex-app-server" });
  await post("agents", { name: "群聊验收", providerId: "codex-app-server" });
  await post("agents", { name: "协作校对", providerId: "codex-app-server" });
  await post("agents", { name: "旁听助手", providerId: "codex-app-server" });
  const { conversation } = await post("conversations", { agentId: agent.id, title: "发布计划" });
  await page.goto(`/#chat/${conversation.id}`);
  const mainTab = conversationTab(page, conversation.id);
  await openChatPicker(page);
  await expect(mainTab).toHaveAccessibleName(agent.name);
  await expect(mainTab.locator(".avatar")).toBeVisible();
  await mainTab.click({ button: "right" });
  await expect(page.getByRole("menu", { name: "会话操作" })).toHaveCount(0);
  await chooseChatCreate(page, "新建工作区");
  await expect(page.getByRole("dialog", { name: "新建工作区" })).toBeVisible();
  await page.getByRole("dialog", { name: "新建工作区" }).getByRole("button", { name: "关闭" }).click();
  const editor = composer(page).getByRole("textbox");
  await editor.fill("Fixture reply: 保留这条验收决定。");
  await editor.press("Enter");
  const source = page.locator("article.turn.assistant").filter({ hasText: "保留这条验收决定。" });
  await expect(source).toBeVisible();
  await expect(page.locator(".transcript .run-process")).toHaveCount(0);
  await source.getByRole("button", { name: "消息操作" }).click();
  await expect(page.getByRole("menuitem", { name: "查看 Trace" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "从这条消息创建工作区" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const parent = await post(`conversations/${conversation.id}/side-threads`, { title: "验收工作区" });
  await openChatPicker(page);
  await conversationTab(page, parent.thread.id).click();
  await expectSelectedChat(page, page.getByRole("tab", { name: "验收工作区" }));
  await expect(source).toHaveCount(0);
  await editor.fill("Fixture reply: 保留这条验收决定。");
  await editor.press("Enter");
  await expect(source).toBeVisible();
  await editor.fill("Fixture reply: 不带入后续决定。");
  await editor.press("Enter");
  await expect(page.locator("article.turn.assistant").last()).toContainText("不带入后续决定。");
  await source.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "从这条消息创建工作区" }).click();
  const branch = page.getByRole("dialog", { name: "从这条消息创建工作区" });
  await branch.getByRole("textbox", { name: "名称" }).fill("备选发布");
  await branch.getByRole("button", { name: "创建工作区" }).click();
  await expect(branch).toBeHidden();
  await expectSelectedChat(page, page.getByRole("tab", { name: "备选发布" }));
  await expect(source).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(`#chat/${conversation.id}$`));
  await expect(page.locator(".transcript")).not.toContainText("不带入后续决定。");
  await screenshot(page, info, "side-thread");
  await expect(page.getByRole("button", { name: "归档工作区", exact: true })).toBeVisible();
  const sideTab = page.getByRole("tab", { name: "备选发布" });
  await openChatPicker(page);
  await sideTab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "归档工作区", exact: true }).click();
  await expectSelectedChat(page, mainTab);
  const archived = await openChatPicker(page);
  await archived.getByRole("button", { name: /^已归档 \d/u }).click();
  await archived.getByRole("tab", { name: "备选发布" }).click();
  await expect(page.getByText("恢复工作区后可以继续发消息。")).toBeVisible();
  await openChatPicker(page);
  await sideTab.press("Shift+F10");
  await page.getByRole("menuitem", { name: "恢复工作区", exact: true }).click();
  await expect(editor).toBeVisible();

  await chooseCreate(page, "创建群聊");
  const create = page.getByRole("region", { name: "创建群聊" });
  const recipient = create.getByRole("searchbox", { name: "收件人" });
  await recipient.fill("分支策划");
  await expect(create.getByRole("button", { name: "群聊验收", exact: true })).toHaveCount(0);
  await recipient.press("Enter");
  await create.getByRole("button", { name: "群聊验收", exact: true }).click();
  const channelName = create.getByRole("textbox", { name: "群聊名称" });
  await expect(channelName).toHaveValue("分支策划、群聊验收");
  await screenshot(page, info, "channel-create");
  await channelName.fill("发布群");
  await create.getByRole("button", { name: "创建", exact: true }).click();
  const title = page.getByRole("button", { name: /^查看群聊资料：/u });
  await expect(title).toHaveText("发布群");
  await expect(page.getByRole("button", { name: "管理群聊", exact: true })).toHaveCount(0);
  const channelRow = conversationList(page).getByRole("button", { name: "发布群", exact: true });
  await expect(channelRow).toHaveAttribute("aria-current", "true");
  await expect(channelRow.locator(".channel-avatar")).toHaveCSS("width", "40px");
  await expect(title.locator(".channel-avatar")).toHaveCSS("width", "24px");
  const avatars = channelRow.locator(".channel-avatar .avatar");
  await expect(avatars).toHaveCount(2);
  await expect(avatars.first()).toHaveCSS("box-shadow", "none");
  await expect(avatars.last()).toHaveCSS("box-shadow", "none");
  const input = page.getByRole("textbox", { name: "群聊消息" });
  const directed = "@群聊验收 检查签名。";
  const channelComposer = page.locator(".channel-compose");
  await channelComposer.getByText("知道了").click();
  await expect(channelComposer.getByRole("combobox")).toHaveCount(0);
  await expect(channelComposer).toBeInViewport();
  await expect(channelComposer).toHaveCSS("border-top-left-radius", "24px");
  await input.fill(directed);
  await input.dispatchEvent("keydown", { key: "Enter", bubbles: true, isComposing: true });
  await expect(input).toHaveValue(directed);
  await input.press("Shift+Enter");
  await expect(input).toHaveValue(`${directed}\n`);
  await expect(channelComposer).toHaveCSS("border-top-left-radius", "24px");
  const send = page.waitForRequest((request) => request.method() === "POST" && /\/api\/channels\/[^/]+\/messages$/u.test(request.url()));
  await input.press("Enter");
  expect((await send).postDataJSON()).toEqual({ content: directed, requestId: expect.any(String) });
  const feed = page.getByRole("log", { name: "群聊消息", exact: true });
  await expect(feed.locator(".channel-author").filter({hasText:"群聊验收"})).toBeVisible();
  await expect(feed.getByText("Codex fixture reply.")).toBeVisible();
  await expect(feed.getByText("分支策划", { exact: true })).toHaveCount(0);
  const botMessage = feed.locator("article").filter({ hasText: "Codex fixture reply." }).last();
  await expect(botMessage.locator(".channel-bubble")).toHaveCSS("background-color", /^rgb\((30, 30, 32|242, 242, 244)\)$/u);
  await expect(botMessage).not.toContainText(/\d+ ms\b/u);
  await botMessage.getByRole("button", { name: "消息操作" }).click();
  const { channels } = await (await request.get("/api/channels")).json();
  const channelId = channels.find(({ title }: { title: string }) => title === "发布群").id;
  const refresh = page.waitForResponse(async (response) =>
    response.url().endsWith(`/api/channels/${channelId}`) && response.request().method() === "GET"
      && (await response.json()).channel.instructions === "确认验收结果");
  await expect(await request.patch(`/api/channels/${channelId}`, { data: { instructions: "确认验收结果" } })).toBeOK();
  await refresh;
  await page.getByRole("menuitem", { name: "引用", exact: true }).click();
  await expect(channelComposer.locator(".channel-tag")).toHaveCount(0);
  await expect(channelComposer.locator(".message-reply")).toContainText("Codex fixture reply.");
  await botMessage.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await expect(channelComposer.locator(".channel-tag")).toHaveText("群聊验收");
  await channelComposer.locator(".channel-tag").click();
  await expect(channelComposer.locator(".channel-tag")).toHaveCount(0);
  await expect(page.locator(".channel-compose .message-reply")).toContainText("Codex fixture reply.");
  await input.fill("@分支策划 收到群聊验收结果。");
  await input.press("Enter");
  await expect(feed.locator("article").filter({ hasText: "收到群聊验收结果。" }).first().locator(".message-reply")).toContainText("Codex fixture reply.");
  // The quoted text is visible before the Bot responds. A late reply would
  // group with the next handoff and move its author and avatar.
  await expect(feed.locator(".channel-bubble").filter({ hasText: "Codex fixture reply." })).toHaveCount(2);
  await input.fill("@群聊验收 发布前还需要复核哪些项？");
  await input.press("Enter");
  const handoff = feed.locator("article").filter({ hasText: "复核已分给另一位群成员，我继续检查安装包签名。" });
  const verdict = feed.locator("article").filter({ hasText: "签名检查通过。验收结果已记入发布清单。" });
  await expect(handoff).toHaveClass(/\bchannel-followed\b/u);
  const acceptance = feed.locator("article").filter({ hasText:"我先核对安装包签名，再请另一位成员复核。" });
  await expect(acceptance.locator(".channel-author")).toHaveText("群聊验收");
  await expect(acceptance).toHaveClass(/\bchannel-followed\b/u);
  await expect(handoff).toHaveClass(/\bchannel-continuation\b/u);
  await expect(handoff.locator(".channel-author")).toHaveCount(0);
  await expect(handoff.locator(".channel-tag")).toHaveText("分支策划");
  await expect(handoff.locator(".channel-bubble")).toHaveCSS("border-bottom-left-radius", "6px");
  await expect(verdict).toHaveClass(/\bchannel-continuation\b/u);
  await expect(verdict.locator(".channel-author")).toHaveCount(0);
  const avatar = await verdict.locator(".channel-message-avatar .avatar").boundingBox();
  expect(avatar!.width).toBeGreaterThan(34);
  expect(avatar!.y).toBeCloseTo((await verdict.locator(".channel-bubble").boundingBox())!.y, 0);
  await expect(verdict.locator(".channel-bubble")).toHaveCSS("border-top-left-radius", "6px");
  await expect(channelRow.locator(".sidebar-agent-preview")).toContainText("签名检查通过");
  await screenshot(page, info, "channel-desktop");

  await verdict.getByRole("button", { name: "消息操作" }).click();
  await expect(page.getByRole("menuitem", { name: "置顶消息" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await input.fill("先保留这条群聊草稿");
  await title.click();
  const panel = page.getByRole("complementary", { name: "群聊资料", exact: true });
  const close = panel.getByRole("button", { name: "收起群聊资料" });
  await expect(title).toHaveAttribute("aria-expanded", "true");
  await expect(close).toBeFocused();
  await expect(feed).toBeVisible();
  await expect(input).toHaveValue("先保留这条群聊草稿");
  await panel.getByRole("textbox", { name: "群聊名称" }).fill("发布验收群");
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await expect(title).toHaveText("发布验收群");
  await expect(conversationList(page).getByRole("button", { name: "发布验收群", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "资料库" })).toHaveCount(0);
  await panel.getByRole("button", { name: "成员", exact: true }).click();
  const members = panel.getByRole("list", { name: "群成员", exact: true });
  await expect(members.getByRole("link", { name: "群聊验收", exact: true })).toBeVisible();
  const add = panel.getByRole("button", { name: "添加成员", exact: true });
  await add.click();
  const filter = panel.getByRole("searchbox", { name: "搜索 Bot" });
  await expect(filter).toBeFocused();
  await filter.fill("协作校对");
  await screenshot(page, info, "channel-member-picker");
  await filter.press("Enter");
  const added = members.getByRole("link", { name: "协作校对", exact: true });
  await expect(added).toHaveAttribute("href", /#chat\//u);
  const thread = await added.getAttribute("href");
  await members.getByRole("button", { name: "移除 协作校对", exact: true }).click();
  await expect(added).toHaveCount(0);
  await filter.fill("协作校对");
  await panel.getByRole("button", { name: "协作校对", exact: true }).click();
  // A new membership must not resume the former member's native session.
  await expect(added).toHaveAttribute("href", /#chat\//u);
  await expect(added).not.toHaveAttribute("href", thread!);
  await filter.press("Escape");
  await expect(filter).toHaveCount(0);
  await expect(panel).toBeVisible();
  await screenshot(page, info, "channel-members");

  await panel.getByRole("button", { name: "详情", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/channels/${channelId}`)).json()).pending).toBe(0);
  await panel.getByRole("button", { name: "归档群聊" }).click();
  await expect(input).toHaveCount(0);
  await panel.getByRole("button", { name: "恢复群聊" }).click();
  await expect(input).toHaveValue("先保留这条群聊草稿");
  await close.click();
  await expect(panel).toHaveCount(0);
  await expect(title).toBeFocused();
  const mobile = await page.context().newPage();
  try {
    await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.goto(`/#channels/${encodeURIComponent(channelId)}`);
    const mobileTitle = mobile.getByRole("button", { name: "查看群聊资料：发布验收群", exact: true });
    await expect(mobileTitle).toBeVisible();
    await expect(mobile.getByRole("textbox", { name: "群聊消息" })).toBeVisible();
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await screenshot(mobile, info, "channel-mobile");
    await mobileTitle.click();
    const mobilePanel = mobile.getByRole("complementary", { name: "群聊资料", exact: true });
    await mobilePanel.getByRole("button", { name: "成员", exact: true }).click();
    await expect(mobilePanel.getByRole("link", { name: "协作校对", exact: true })).toBeVisible();
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await screenshot(mobile, info, "channel-members-mobile");

    await expect(mobilePanel.getByRole("button", { name: "资料库" })).toHaveCount(0);
    await mobilePanel.getByRole("button", { name: "成员", exact: true }).press("Escape");
    await expect(mobilePanel).toHaveCount(0);
    await expect(mobileTitle).toBeFocused();
  } finally {
    await mobile.close();
  }
});

test("updates the open devices page when Android revokes and pairs again", async ({ page, request }) => {
  await page.goto("/#devices");
  await expect(page.getByRole("heading", { name: "设备与配对" })).toBeVisible();
  const redeem = async () => {
    const session = await request.post("/api/pairing/sessions", { data: { tailnetEndpoint: "100.64.0.1:3192" } });
    expect(session.status()).toBe(201);
    const response = await request.post("/api/pairing/redeem", { data: {
      pairCode: (await session.json()).pairing.pairCode, name: "配对测试手机",
      platform: "android", pairingKey: "C".repeat(42) + "A",
    } });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const row = page.locator(".library-row").filter({ hasText: "配对测试手机" });
  const first = await redeem();
  await expect(row).toHaveCount(1);
  await expect(row.getByText("已授权", { exact: true })).toBeVisible();
  const revoked = await request.delete("/api/devices/current", {
    headers: { authorization: `Bearer ${first.deviceToken}` },
  });
  expect(revoked.status()).toBe(200);
  await expect(row.getByText("已撤销", { exact: true })).toBeVisible();
  const next = await redeem();
  expect(next.device.id).toBe(first.device.id);
  await expect(row).toHaveCount(1);
  await expect(row.getByText("已授权", { exact: true })).toBeVisible();
});

test("saves the upward glance for legacy eyes across material changes", async ({ page, request }, info) => {
  const result = await request.post("/api/agents", { data: {
    name: "晴蓝", greetingLanguage: "zh-CN", providerId: "codex-app-server", modelName: "codex-fast", avatarId: "ocean",
    avatarDesign: { shape: "orb", eyes: "arc", accessory: "beret", brows: "none", material: "toon" },
  } });
  await expect(result).toBeOK();
  const { conversation } = await result.json();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`/#chat/${conversation.id}`);
  const editor = page.getByRole("region", { name: "编辑助手形象" });
  const open = async () => {
    if (await detailsButton(page).getAttribute("aria-expanded") !== "true") await detailsButton(page).click();
    await page.getByRole("button", { name: "编辑助手形象" }).click();
  };
  const save = async () => {
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor).toBeHidden();
    await page.reload();
  };
  await open();
  await expect(editor.locator(".avatar-preview")).toHaveAttribute("data-material", "flat");
  await expect(editor.locator(".avatar-preview")).toHaveAttribute("data-accessory", "none");
  await chooseLook(page, "材质", "短绒", editor);
  await save();
  await expect(detailsButton(page).locator("[data-material=short][data-accessory=none][data-eyes=glance] canvas[data-ready]")).toBeVisible();
  await open();
  await chooseLook(page, "材质", "纯色", editor);
  await expect(editor.getByRole("tab", { name: "眼睛" })).toHaveCount(0);
  await expect(editor.locator(".avatar-preview canvas[data-ready]")).toHaveAttribute("data-yaw", "0.450");
  await screenshot(page, info, "solid-glance-editor");
  await save();
  const avatar = detailsButton(page).locator("[data-material=flat] canvas[data-ready]");
  await expect(avatar).toHaveAttribute("data-yaw", "0.450");
  await open();
  await chooseLook(page, "材质", "长绒", editor);
  await save();
  await expect(detailsButton(page).locator("[data-material=plush][data-eyes=glance] canvas[data-ready]")).toHaveAttribute("data-yaw", "0.450");
});

test("saves the plush bot and only plays moves from its chosen pool", async ({ page, request }, info) => {
  const result = await request.post("/api/agents", { data: {
    name: "动效助手", greetingLanguage: "zh-CN", providerId: "codex-app-server", modelName: "codex-fast", avatarId: "ocean",
    avatarDesign: { shape: "orb", eyes: "classic", accessory: "none", brows: "none" },
  } });
  await expect(result).toBeOK();
  const { agent, conversation } = await result.json();
  await page.goto(`/#chat/${conversation.id}`);
  const look = page.getByRole("region", { name: "编辑助手形象" });
  const open = async () => {
    if (await detailsButton(page).getAttribute("aria-expanded") !== "true") await detailsButton(page).click();
    await page.getByRole("button", { name: "编辑助手形象" }).click();
  };
  await open();
  await chooseLook(page, "材质", "长绒", look);
  await chooseLook(page, "眼镜", "茶色方框", look);
  await chooseLook(page, "配饰", "奶白耳机", look);
  const custom = look.getByRole("button", { name: "自定义颜色" });
  const palette = page.getByRole("dialog", { name: "自定义颜色" });
  await custom.click();
  await palette.getByRole("textbox").fill("#73befb");
  await palette.getByRole("button", { name: "确定" }).click();
  await look.locator(".avatar-motion summary").click();
  const choose = (name: string) => look.getByRole("button", { name, exact: true });
  await choose("清空").click();
  await choose("旋身").click();
  await choose("频繁").click();
  const avatar = look.locator(".avatar-preview canvas[data-ready]");
  await avatar.scrollIntoViewIfNeeded();
  await expect(avatar).toHaveAttribute("data-trick", "twirl", { timeout: 8000 });
  await expect(avatar).toHaveAttribute("data-trick", "");
  await screenshot(page, info, "bot-motion-editor");
  await choose("保存").click();
  await expect(look).toBeHidden();
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents.find((row: { id: string }) => row.id === agent.id).avatarDesign).toMatchObject({
    eyes: "glance", glasses: "tea", accessory: "frost", material: "plush", tint: "#73befb", trickInterval: "often", tricks: ["twirl"],
  });
  await page.reload();
  await expect(detailsButton(page).locator("[data-accessory=frost] canvas[data-ready]")).toBeVisible();
  await open();
  await look.locator(".avatar-motion summary").click();
  await expect(choose("频繁")).toHaveAttribute("aria-pressed", "true");
  await expect(choose("旋身")).toHaveAttribute("aria-pressed", "true");
  await expect(choose("侧翻")).toHaveAttribute("aria-pressed", "false");
  await custom.click();
  await expect(palette.getByRole("textbox")).toHaveValue("73befb");
  await palette.getByRole("textbox").fill("ffffff");
  await palette.getByRole("button", { name: "取消" }).click();
  await expect(palette).toBeHidden();
  await look.locator(".avatar-speed").getByRole("button", { name: "关闭" }).click();
  await expect(avatar).toHaveAttribute("data-trick", "");
});

test("keeps orchestrator variant and effort legible in the chat header", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: { name: "长型号", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" } });
  const { conversation } = await created.json();
  const modelName = "gemini-pro-orchestrator-neon";
  await page.route("**/api/agents", async route => {
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.agents.find((agent: { name: string }) => agent.name === "长型号"), { modelName, reasoningEffort: "high" });
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/providers/codex-app-server/models", route => route.fulfill({
    json: { models: [{ id: modelName, name: "Orchestrator (Neon)", reasoningEfforts: ["low", "high"] }] },
  }));
  await page.goto("/#chat/" + conversation.id);
  const button = page.getByRole("button", { name: "切换运行时", exact: true });
  await expect(button).toHaveAttribute("data-hint", /Orchestrator \(Neon\).*gemini-pro-orchestrator-neon.*高/u);
  const label = button.locator("span:not(.runtime-logo)").last();
  await expect(label).toHaveText("gemini-orch-neon 高");
  for (const width of [1200, 980, 860]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(label).toBeVisible();
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await screenshot(page, info, "short-model-name");
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText(modelName);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toBeHidden();
  await button.focus();
  await expect(page.getByRole("tooltip")).toContainText("Orchestrator (Neon)");
  await page.setViewportSize({ width: 760, height: 820 });
  await expect(label).toBeHidden();
  await button.press("Enter");
  await expect(page.getByRole("dialog", { name: "切换运行时" })).toBeVisible();
});

test("offers only isolated memory models and allows clearing the creation choice", {tag:"@fresh-daemon"}, async({page})=>{
  await page.route("**/api/memory-runtimes",route=>route.fulfill({json:{models:[{providerId:"fixture",modelName:"private-small",name:"Private Small",reasoningEfforts:["low","high"],defaultReasoningEffort:"low"}]}}));
  await page.goto("/#chat");
  await chooseCreate(page,"新建助手");
  const choice=form(page).getByRole("button",{name:"记忆整理模型",exact:true});
  await expect(choice).toContainText("关闭");
  await choice.click();
  await form(page).getByRole("button",{name:"Private Small",exact:true}).click();
  await expect(choice).toContainText("Private Small");
  await form(page).locator(".runtime-picker-actions").getByRole("button",{name:"关闭",exact:true}).click();
  await expect(choice).toContainText("关闭");
});

for (const scenario of ["initial load", "live update", "reconnect", "active mode"]) test(`system alerts report the selected private message once on ${scenario} and open the originating conversation @fresh-daemon`, async ({page,request})=>{
  const create=async(name:string)=>(await (await request.post("/api/agents",{data:{name,providerId:"codex-app-server",modelName:"codex-fast",greetingLanguage:"zh-CN"}})).json()).conversation.id;
  const main=await create("当前会话");
  const other=await create("需要关注的助手");
  const outcomes:string[]=[];
  const reconnect = scenario === "reconnect";
  const mode = scenario === "active mode" ? "active" : "standard";
  let pending = scenario === "initial load" || mode === "active";
  const initial = Promise.withResolvers<WebSocketRoute>();
  const resumed = Promise.withResolvers<WebSocketRoute>();
  let disconnected = false;
  if (reconnect) await page.routeWebSocket(/\/ws\?/u, socket => {
    if (disconnected) return resumed.resolve(socket);
    socket.connectToServer().onMessage(message => {
      socket.send(message);
      if (JSON.parse(String(message)).type === "journal") initial.resolve(socket);
    });
  });
  await page.addInitScript(mode=>{
    localStorage.setItem("entra.notificationMode",mode);
    localStorage.setItem("entra.quietNight","1");
    Object.defineProperty(window,"Notification",{value:class {
      static permission="granted";
      onclick?:()=>void;
      constructor(title:string,options:NotificationOptions){
        document.documentElement.dataset.alert=JSON.stringify([title,options.body]);
        window.addEventListener("open-fixture-alert",()=>this.onclick?.(),{once:true});
      }
      close(){document.documentElement.dataset.closed="yes"}
    }});
  }, mode);
  await page.route("**/api/conversations?replies=1**",async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),notifications:pending ? {
      [other]:{seq:101,messageId:"later-progress",intent:"progress",version:1,read:false,candidates:{
        standard:{seq:100,messageId:"fixture-private",version:1},
        active:{seq:101,messageId:"later-progress",version:1},
      }},
    } : {}}});
  });
  await page.route("**/notifications/delivery",route=>{
    const data=route.request().postDataJSON();
    expect(data).toMatchObject({start:1320,end:480,mode,messageId:mode === "active" ? "later-progress" : "fixture-private"});
    outcomes.push(data.result??"claimed");
    return route.fulfill({json:{decision:data.result??"deliver"}});
  });
  await page.goto("/#chat/"+main);
  if (reconnect) {
    const socket = await initial.promise;
    disconnected = true;
    await socket.close({code:1012,reason:"Interrupted journal"});
    const next = await resumed.promise;
    expect(outcomes).toEqual([]);
    pending = true;
    next.connectToServer();
  } else if (scenario === "live update") {
    await composer(page).locator("textarea").fill("Trigger journal refresh");
    pending = true;
    await composer(page).getByRole("button", {name:"发送", exact:true}).click();
    await expect(page.locator("article[data-message-id]").getByText("Trigger journal refresh", {exact:true})).toBeVisible();
  }
  await expect.poll(()=>outcomes).toEqual(["claimed","shown"]);
  await expect(page.locator("html")).toHaveAttribute("data-alert",JSON.stringify(["ENTRA","有新的助手消息"]));
  await page.goto("/#channels");
  await expect(page.locator(".channels-page")).toBeVisible();
  await page.evaluate(()=>window.dispatchEvent(new Event("open-fixture-alert")));
  await expect(page).toHaveURL(new RegExp("#chat/" + other + "$"));
  await expect(page.locator("html")).toHaveAttribute("data-closed","yes");
  await expect(detailsButton(page)).toHaveAccessibleName(/需要关注的助手/);
  expect(outcomes).toEqual(["claimed","shown"]);
  await page.unrouteAll({behavior:"wait"});
});

test("isolates draft workspace reasoning effort and shows workspace defaults when collapsed @fresh-daemon", async ({ page, request }, info) => {
  const providerId = "codex-app-server";
  const createAgent = async (data: object) => {
    const response = await request.post("/api/agents", { data: { providerId, modelName: "codex-deep", greetingLanguage: "zh-CN", ...data } });
    await expect(response).toBeOK();
    return response.json();
  };
  const { agent: splitBot, conversation: splitMain } = await createAgent({
    name: "草稿分档助手", reasoningEffort: "high",
    workspaceRuntime: { providerId, modelName: "codex-deep", reasoningEffort: "medium" },
  });
  const { agent: unsetBot, conversation: unsetMain } = await createAgent({
    name: "草稿未设助手", reasoningEffort: null,
  });
  const chat = page.getByRole("button", { name: "切换运行时", exact: true });
  const defaults = page.getByRole("button", { name: "新工作区默认模型", exact: true });
  const picker = page.getByRole("dialog", { name: "切换运行时" });
  const editor = page.locator(".composer textarea");
  const startDraft = async (title: string) => {
    const menu = await openChatPicker(page);
    await menu.getByRole("button", { name: "新建工作区", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建工作区", exact: true });
    await dialog.getByRole("textbox", { name: "名称" }).fill(title);
    await dialog.getByRole("button", { name: "创建工作区" }).click();
    await expect(editor).toHaveAttribute("placeholder", `在「${title}」中发消息`);
  };
  const sendAndWaitSaved = async (text: string) => {
    const saved = page.waitForResponse((response) => response.request().method() === "POST" && /\/api\/conversations\/[^/]+\/side-threads/u.test(new URL(response.url()).pathname) && response.ok());
    await editor.fill(text);
    await editor.press("Enter");
    const response = await saved;
    const { conversation } = await response.json();
    await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`));
    await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toBeVisible();
    return conversation;
  };
  const getAgent = async (id: string) => {
    const { agents } = await (await request.get("/api/agents")).json();
    return agents.find((agent: { id: string }) => agent.id === id);
  };
  const getConversation = async (id: string) => {
    const { conversations } = await (await request.get("/api/conversations")).json();
    return conversations.find((conversation: { id: string }) => conversation.id === id);
  };

  // 1. Bot=high, workspaceRuntime=medium -> draft shows medium, sends medium, persists medium.
  await page.goto(`/#chat/${splitMain.id}`);
  if (!await defaults.isVisible()) await detailsButton(page).click();
  await expect(defaults).toContainText("codex-deep · 中");
  await startDraft("默认中档草稿");
  await expect(chat).toContainText("codex-deep 中");
  await chat.click();
  await expect(picker.getByRole("slider", { name: "推理强度" })).toHaveValue("0");
  await expect(picker.getByRole("button", { name: "使用 Bot 默认" })).toBeVisible();
  await page.keyboard.press("Escape");
  const inherited = await sendAndWaitSaved("检查新工作区默认中档");
  await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toContainText("codex-deep:medium");
  expect((await getConversation(inherited.id)).runtimeOverride.reasoningEffort).toBe("medium");
  await expect(chat).toContainText("codex-deep 中");
  await page.reload();
  await expect(chat).toContainText("codex-deep 中");
  await chat.click();
  await expect(picker.getByRole("slider", { name: "推理强度" })).toHaveValue("0");
  await page.keyboard.press("Escape");

  // 2. Draft clicks "使用 Bot 默认" -> inherits Bot high and saves runtimeOverride: null.
  await page.goto(`/#chat/${splitMain.id}`);
  await startDraft("继承Bot高档");
  await chat.click();
  await picker.getByRole("button", { name: "使用 Bot 默认" }).click();
  await expect(picker).toBeHidden();
  await expect(chat).toContainText("codex-deep 高");
  await expect(chat).toHaveAttribute("data-hint", /继承 Bot 默认/u);
  const botDefault = await sendAndWaitSaved("检查继承Bot默认高档");
  await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toContainText("codex-deep:high");
  expect((await getConversation(botDefault.id)).runtimeOverride ?? null).toBeNull();
  await page.reload();
  await expect(chat).toContainText("codex-deep 高");
  await expect(chat).toHaveAttribute("data-hint", /继承 Bot 默认/u);
  expect((await getAgent(splitBot.id)).workspaceRuntime.reasoningEffort).toBe("medium");

  // 3. Bot=null, workspaceRuntime=null -> collapsed summary shows default state, draft hand-select high only overrides this workspace.
  await page.goto(`/#chat/${unsetMain.id}`);
  if (!await defaults.isVisible()) await detailsButton(page).click();
  await expect(defaults).toContainText("codex-deep · 默认强度");
  await screenshot(page, info, "workspace-default-unset-collapsed");
  await startDraft("手选高档草稿");
  await expect(chat).toContainText("codex-deep");
  await expect(chat).not.toContainText("高");
  await expect(chat).not.toContainText("中");
  await chat.click();
  await picker.getByRole("slider", { name: "推理强度" }).press("End");
  await picker.getByRole("button", { name: "应用", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(chat).toContainText("codex-deep 高");
  await expect(defaults).toContainText("codex-deep · 默认强度");
  const beforeSendAgent = await getAgent(unsetBot.id);
  expect(beforeSendAgent.reasoningEffort).toBeNull();
  expect(beforeSendAgent.workspaceRuntime.reasoningEffort).toBeNull();
  const manualHigh = await sendAndWaitSaved("检查草稿手选高档");
  await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toContainText("codex-deep:high");
  expect((await getConversation(manualHigh.id)).runtimeOverride.reasoningEffort).toBe("high");
  const afterSendAgent = await getAgent(unsetBot.id);
  expect(afterSendAgent.reasoningEffort).toBeNull();
  expect(afterSendAgent.workspaceRuntime.reasoningEffort).toBeNull();
  await page.reload();
  await expect(chat).toContainText("codex-deep 高");
  await chat.click();
  await expect(picker.getByRole("slider", { name: "推理强度" })).toHaveValue("1");
  await page.keyboard.press("Escape");

  // 4. Unmodified draft with unset Bot & workspaceRuntime omits effort.
  await page.goto(`/#chat/${unsetMain.id}`);
  await startDraft("未手选草稿");
  const plain = await sendAndWaitSaved("检查未手选默认");
  await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toHaveText("codex-deep");
  expect((await getConversation(plain.id)).runtimeOverride.reasoningEffort).toBeNull();

  // 5. Fallback for older daemons rejecting runtime on POST side-threads.
  let fallbackCalls = 0;
  await page.route("**/side-threads**", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    fallbackCalls++;
    if (fallbackCalls === 1) {
      expect(route.request().postDataJSON().runtime).toMatchObject({ providerId, modelName: "codex-deep", reasoningEffort: "high" });
      return route.fulfill({ status: 400, json: { message: "Unrecognized key(s) in object: 'runtime'" } });
    }
    expect(route.request().postDataJSON()).not.toHaveProperty("runtime");
    return route.continue();
  });
  await page.goto(`/#chat/${unsetMain.id}`);
  await startDraft("旧服务回退高档");
  await chat.click();
  await picker.getByRole("slider", { name: "推理强度" }).press("End");
  await picker.getByRole("button", { name: "应用", exact: true }).click();
  const fallbackSaved = await sendAndWaitSaved("检查旧服务回退");
  expect(fallbackCalls).toBe(2);
  await expect(page.locator(".turn.assistant .bubble:not(.streaming)").last()).toContainText("codex-deep:high");
  expect((await getConversation(fallbackSaved.id)).runtimeOverride.reasoningEffort).toBe("high");
  await page.unroute("**/side-threads**");

  // 6. Updating workspaceRuntime shows high when collapsed, persists across reload, leaves existing workspaces unchanged.
  if (!await defaults.isVisible()) await detailsButton(page).click();
  await defaults.click();
  await expect(defaults).toHaveAttribute("aria-expanded", "true");
  await picker.getByRole("slider", { name: "推理强度" }).press("End");
  await picker.getByRole("button", { name: "应用", exact: true }).click();
  await expect(defaults).toContainText("codex-deep · 高");
  await screenshot(page, info, "workspace-default-high-collapsed");
  expect((await getAgent(unsetBot.id)).reasoningEffort).toBeNull();
  expect((await getAgent(unsetBot.id)).workspaceRuntime.reasoningEffort).toBe("high");
  await page.reload();
  await expect(defaults).toContainText("codex-deep · 高");
  await defaults.click();
  await expect(picker.getByRole("slider", { name: "推理强度" })).toHaveValue("1");
  await page.keyboard.press("Escape");
  expect((await getConversation(plain.id)).runtimeOverride.reasoningEffort).toBeNull();
  expect((await getConversation(manualHigh.id)).runtimeOverride.reasoningEffort).toBe("high");
});

for (const mode of ["standard", "active"]) test(`counts channel replies once and reads them only in the focused room (${mode}) @fresh-daemon`, async ({page, request}, info) => {
  test.slow();
  const post = async (path: string, data: object) => {
    const response = await request.post("/api/" + path, {data});
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const {agent, conversation} = await post("agents", {name:"群提醒", providerId:"codex-app-server", greetingLanguage:"zh-CN"});
  const {channel} = await post("channels", {title:"收件群", memberIds:[agent.id]});
  await page.addInitScript(mode => {
    localStorage.setItem("entra.notificationMode", mode);
    Object.defineProperty(window, "Notification", {value: class {
      static permission = "granted";
      onclick?: () => void;
      constructor(title: string, options: NotificationOptions) {
        sessionStorage.alerts = String(Number(sessionStorage.alerts ?? 0) + 1);
        document.documentElement.dataset.notice = JSON.stringify([title,options.body]);
        window.addEventListener("open-notice-" + sessionStorage.alerts, () => this.onclick?.(), {once:true});
      }
      close() {}
    }});
  }, mode);
  await page.goto("/#chat/" + conversation.id);
  const row = page.locator('[data-channel-id="' + channel.id + '"]');
  const badge = row.locator(".channel-unread-count");
  await expect(row).toBeVisible();
  const send = (content: string) => post("channels/" + channel.id + "/messages", {content});
  const alerts = () => page.evaluate(() => Number(sessionStorage.alerts ?? 0));
  await send("第一条");
  await expect(badge).toHaveText("1");
  await expect.poll(alerts).toBe(1);
  await send("@群提醒 第二条");
  await expect(badge).toHaveText("2");
  await expect.poll(alerts).toBe(2);
  await expect(page.locator("html")).toHaveAttribute("data-notice", JSON.stringify(["ENTRA","有新的助手消息"]));
  await screenshot(page, info, "channel-unread");
  if (mode === "active") {
    // GTK activated the window, but the first click reaches JS only after
    // the second banner has replaced it in the same unread room.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("open-notice-1"));
    });
    await expect(page).toHaveURL(new RegExp("#channels/" + channel.id + "$"));
    await expect(badge).toHaveCount(0);
    await page.goto("/#chat/" + conversation.id);
    await page.evaluate(() => window.dispatchEvent(new Event("open-notice-2")));
    await expect(page).toHaveURL(new RegExp("#chat/" + conversation.id + "$"));
    return;
  }
  // Activation may be refused by the window manager. Navigation must still
  // succeed, without marking an unfocused room as read.
  await page.evaluate(() => {
    Object.defineProperty(document, "hasFocus", {value: () => false, configurable: true});
    window.dispatchEvent(new Event("blur"));
    window.focus = () => { throw new Error("Activation denied"); };
    window.dispatchEvent(new Event("open-notice-2"));
  });
  await expect(page).toHaveURL(new RegExp("#channels/" + channel.id + "$"));
  await expect(page.locator(".channel-feed")).toContainText("第二条");
  await expect(badge).toHaveText("2");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hasFocus");
    window.dispatchEvent(new Event("focus"));
  });
  await expect(badge).toHaveCount(0);
  await page.goto("/#chat/" + conversation.id);
  await expect(row).not.toHaveAttribute("aria-current", "true");
  await send("刷新前");
  await expect(badge).toHaveText("1");
  await expect.poll(alerts).toBe(3);
  await page.reload();
  await expect(badge).toHaveText("1");
  await row.click();
  await expect(badge).toHaveCount(0);
  await page.evaluate(() => {
    Object.defineProperty(document, "hasFocus", {value: () => false, configurable:true});
    window.dispatchEvent(new Event("blur"));
  });
  await send("失焦");
  await expect(badge).toHaveText("1");
  await expect.poll(alerts).toBe(4);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hasFocus");
    window.dispatchEvent(new Event("focus"));
  });
  await expect(badge).toHaveCount(0);
  const read = page.waitForResponse(response => response.url().endsWith("/notifications/read") && response.ok());
  await send("前台");
  await read;
  await expect(page.getByRole("log", {name:"群聊消息"}).getByText("Codex fixture reply.")).toHaveCount(5);
  await expect.poll(alerts).toBe(4);
  const reply = page.locator(".channel-message").filter({hasText:"Codex fixture reply."}).last();
  await reply.getByRole("button", {name:"消息操作"}).click();
  await page.getByRole("menuitem", {name:"标为未读"}).click();
  await expect(row.locator(".unread-dot")).toBeVisible();
  await page.locator(".message-unread").getByRole("button", {name:"标为已读"}).click();
  await expect(row.locator(".unread-dot")).toHaveCount(0);
  await page.goto("/#chat/" + conversation.id);
  await expect(row).not.toHaveAttribute("aria-current", "true");
  await page.evaluate(() => Object.defineProperty(Notification, "permission", { value:"denied" }));
  const denied = page.waitForRequest(req => req.url().endsWith("/notifications/delivery") && req.postDataJSON().result === "denied");
  await send("无授权");
  await denied;
  await expect(badge).toHaveText("1");
  expect(await alerts()).toBe(4);
});

test("channel catch-up alerts follow the selected mode while reads cover the latest ack @fresh-daemon", async ({page, request}) => {
  const post = async (path: string, data: object) => {
    const response = await request.post("/api/" + path, {data});
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const {agent, conversation} = await post("agents", {name:"提醒", providerId:"codex-app-server", greetingLanguage:"zh-CN"});
  const {channel} = await post("channels", {title:"离线消息", memberIds:[agent.id]});
  const path = "/api/channels/" + channel.id;
  const first = Promise.withResolvers<WebSocketRoute>();
  const reconnect = Promise.withResolvers<WebSocketRoute>();
  let disconnected = false;
  await page.routeWebSocket(/\/ws\?/u, socket => {
    if (disconnected) return reconnect.resolve(socket);
    socket.connectToServer().onMessage(message => {
      socket.send(message);
      if (JSON.parse(String(message)).type === "journal") first.resolve(socket);
    });
  });
  const replies: {messageId: string; seq: number; version: number}[] = [];
  await page.route("**/api/channels?previews=1", async route => {
    const response = await route.fetch();
    const index = await response.json();
    const notice = index.notifications[channel.id];
    if (notice) Object.assign(notice, {intent:"ack", candidates:{standard:replies[0], active:replies[1]}});
    await route.fulfill({response, json:index});
  });
  const claims: string[] = [];
  await page.route("**/notifications/delivery", route => {
    const {messageId, result} = route.request().postDataJSON();
    const duplicate = claims.includes(messageId);
    if (!result) claims.push(messageId);
    return route.fulfill({json:{decision:result ?? (duplicate ? "duplicate" : "deliver")}});
  });
  await page.addInitScript(() => {
    localStorage.setItem("entra.notificationMode", sessionStorage.mode ?? "standard");
    Object.defineProperty(window, "Notification", {value: class {
      static permission = "granted";
      onclick?: () => void;
      constructor() {
        sessionStorage.alerts = String(Number(sessionStorage.alerts ?? 0) + 1);
        window.addEventListener("open-notice", () => this.onclick?.(), {once:true});
      }
      close() {}
    }});
  });
  await page.goto("/#chat/" + conversation.id);
  const initial = await first.promise;
  await expect(page.locator(".sidebar-channel")).toBeVisible();
  disconnected = true;
  await initial.close({code:1012, reason:"Interrupted journal"});
  const resumed = await reconnect.promise;
  for (const content of ["结果", "进度", "确认"]) {
    await post("channels/" + channel.id + "/messages", {content});
    await expect.poll(async () => (await (await request.get(path)).json()).pending).toBe(0);
    const message = (await (await request.get(path)).json()).messages.at(-1);
    replies.push({messageId:message.id, seq:message.seq, version:1});
  }

  const [result, progress, ack] = replies;
  expect(claims).toEqual([]);
  disconnected = false;
  resumed.connectToServer();
  const badge = page.locator(".channel-unread-count");
  await expect(badge).toHaveText("3");
  await expect.poll(() => claims).toEqual([result.messageId]);
  const alerts = () => page.evaluate(() => Number(sessionStorage.alerts));
  await expect.poll(alerts).toBe(1);
  await page.reload();
  await expect.poll(() => claims).toEqual([result.messageId, result.messageId]);
  await page.evaluate(() => { sessionStorage.mode = "active"; });
  await page.reload();
  await expect.poll(alerts).toBe(2);
  expect(claims.at(-1)).toBe(progress.messageId);
  const read = page.waitForRequest(req => req.url().endsWith(path + "/notifications/read"));
  await page.evaluate(() => window.dispatchEvent(new Event("open-notice")));
  expect((await read).postDataJSON()).toEqual({messageId:ack.messageId});
  await expect(page).toHaveURL(new RegExp("#channels/" + channel.id + "$"));
  await expect(badge).toHaveCount(0);
  await page.unrouteAll({behavior:"wait"});
});
