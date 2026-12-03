import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

const nav = (page: Page) => page.getByRole("navigation", { name: "主导航" });
const form = (page: Page) => page.locator(".agent-create-form");
const composer = (page: Page) => page.locator(".composer");
const detailsButton = (page: Page) => page.getByRole("button", { name: /^查看助手资料：/u });
const screenshot = (page: Page, info: TestInfo, name: string) =>
  page.screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });

async function chooseLook(page: Page, category: string, option: string, picker = form(page)) {
  await picker.getByRole("tab", { name: category, exact: true }).click();
  const choice = picker.getByRole("tabpanel", { name: category }).getByRole("button", { name: option, exact: true });
  await expect(choice.locator(".avatar")).toBeVisible();
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
}

async function select(page: Page, trigger: Locator, label: string) {
  await trigger.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

test("creates an agent inline and preserves drafts and chat state across navigation", async ({ page, request }, info) => {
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
  await page.goto("/#chat");
  expect((await codexCatalog).ok()).toBe(true);
  expect((await grokCatalog).ok()).toBe(true);
  expect((await openCodeCatalog).ok()).toBe(true);
  expect([...modelReads].sort()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);
  await expect(page.getByRole("heading", { name: "还没有助手" })).toBeVisible();
  await expect(nav(page).getByRole("button", { name: "助手", exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole("button", { name: "对话" }).locator("svg")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "未读", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "助手列表" })).toHaveText("暂无助手");

  const newAgent = page.locator(".chat-search-row").getByRole("button", { name: "新建助手" });
  await newAgent.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const name = form(page).getByRole("textbox", { name: "助手名称" });
  const responsibility = form(page).getByRole("textbox", { name: "助手职责" });
  await expect(name).toHaveAttribute("required", "");
  await expect(responsibility).toHaveAttribute("required", "");
  await name.fill("值班助手");
  await responsibility.fill("汇总团队计划与未决事项。");
  await form(page).getByRole("button", { name: "创建助手", exact: true }).click();
  await expect(form(page).getByRole("alert")).toContainText("选择一个模型");
  await expect(form(page).locator("img.avatar-preview")).toHaveAttribute("src", /felt-iris/);
  const outline = (label: string) => form(page).getByRole("button", { name: label, exact: true }).locator("[data-role=bodyMain]").getAttribute("d");
  expect(await outline("猫头")).not.toEqual(await outline("猫耳"));
  await chooseLook(page, "形状", "猫头");
  await chooseLook(page, "眼睛", "星光眼");
  await chooseLook(page, "眉毛", "皱眉");
  await chooseLook(page, "眼镜", "圆框眼镜");
  await chooseLook(page, "配饰", "耳机");
  await form(page).getByRole("button", { name: "青蓝" }).click();
  const portrait = form(page).locator(".avatar-preview");
  await expect(portrait).toHaveAttribute("data-shape", "cat");
  await expect(portrait).toHaveAttribute("data-eyes", "sparkle");
  await expect(portrait).toHaveAttribute("data-glasses", "round");
  await expect(portrait).toHaveAttribute("data-accessory", "headphones");
  await expect(portrait.locator("svg image:not(.hidden)")).toHaveAttribute("href", /^data:image\/png;base64,/);
  const accessories = form(page).getByRole("tabpanel", { name: "配饰" });
  await expect(accessories.getByRole("button", { name: "贝雷帽" }).locator(".avatar")).toHaveAttribute("data-shape", "cat");
  await expect(accessories.getByRole("button", { name: "耳机" }).locator(".avatar")).toHaveAttribute("data-glasses", "round");
  await screenshot(page, info, "avatar-accessories-dark");
  const shapeTab = form(page).getByRole("tab", { name: "形状" });
  await shapeTab.click();
  await screenshot(page, info, "avatar-builder-dark");
  await shapeTab.press("End");
  const textures = form(page).getByRole("tab", { name: "纹理" });
  await expect(textures).toBeFocused();
  await expect(textures).toHaveAttribute("aria-selected", "true");
  await chooseLook(page, "纹理", "纯色");
  await expect(portrait.locator("svg [data-role=bodyMain]")).toBeVisible();
  await expect(portrait.locator("svg image")).toBeHidden();
  await screenshot(page, info, "avatar-textures-dark");

  const picker = form(page).locator(".runtime-picker");
  await picker.getByRole("button", { name: /运行时和模型/ }).click();
  const blossom = picker.getByRole("button", { name: "Codex", exact: true }).locator(".runtime-blossom img:visible");
  await expect(blossom).toHaveCount(1);
  await expect(blossom).toHaveAttribute("src", /fill=(?:%22|')white(?:%22|')/);
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(picker.getByText(/默认模型|模拟运行时/)).toHaveCount(0);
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
  await expect(responsibility).toHaveValue("汇总团队计划与未决事项。");
  await expect(portrait).toHaveAttribute("data-accessory", "headphones");
  await expect(portrait).toHaveAttribute("data-material", "flat");
  await expect(form(page).getByRole("tabpanel", { name: "纹理" }).getByRole("button", { name: "纯色" })).toHaveAttribute("aria-pressed", "true");
  await expect(picker.getByText("1.0.98 · grok")).toBeVisible();
  await picker.getByRole("searchbox", { name: "搜索模型" }).fill("deep");
  await expect(picker.getByRole("button", { name: "Grok Fast" })).toHaveCount(0);
  await picker.getByRole("button", { name: "Grok Deep", exact: true }).click();

  const effort = picker.getByRole("combobox", { name: "推理强度" });
  await effort.focus();
  await effort.press("Enter");
  await expect(page.getByRole("listbox", { name: "推理强度" })).toBeVisible();
  await effort.press("End");
  await effort.press("Enter");
  await expect(effort).toContainText("高");
  await picker.getByRole("button", { name: "Grok Deep", exact: true }).click();
  await expect(effort).toContainText("高");
  await screenshot(page, info, "new-agent-model-picker");
  await nav(page).getByRole("button", { name: "设置", exact: true }).click();
  await nav(page).getByRole("button", { name: "对话", exact: true }).click();
  await expect(picker.getByRole("searchbox")).toHaveValue("deep");
  await expect(effort).toContainText("高");
  expect(modelReads.toSorted()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);

  await form(page).getByRole("button", { name: "创建助手", exact: true }).click();
  const editor = composer(page).getByRole("textbox");
  await expect(editor).toBeVisible();
  await expect(page.getByRole("tab", { name: "新对话", exact: true })).toHaveAttribute("aria-selected", "true");
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents).toEqual(expect.arrayContaining([expect.objectContaining({
    name: "值班助手", description: "汇总团队计划与未决事项。", providerId: "grok-acp", modelName: "grok-deep",
    reasoningEffort: "high", avatarId: "lagoon",
    avatarDesign: { shape: "cat", accessory: "headphones", brows: "focused", eyes: "sparkle", glasses: "round", material: "flat" },
  })]));
  await expect(page.locator(".sidebar-agent .avatar-studio")).toHaveAttribute("data-shape", "cat");
  await expect(page.locator(".chat-empty .avatar-studio")).toHaveAttribute("data-accessory", "headphones");
  await editor.fill("验证真实桌面消息链路。\n" + "这是一段用于检查滚动位置的本地测试文本。\n".repeat(35));
  await editor.press("Enter");
  const transcript = page.locator(".transcript");
  await expect(transcript.getByText("grok-deep:high")).toBeVisible();
  await transcript.evaluate((element) => { element.scrollTop = 45; });
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(45);
  await editor.fill("尚未发送的草稿");
  await nav(page).getByRole("button", { name: "设置", exact: true }).click();
  await nav(page).getByRole("button", { name: "对话", exact: true }).click();
  await expect(editor).toHaveValue("尚未发送的草稿");
  await expect(transcript.getByText("grok-deep:high")).toBeVisible();
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(45);
  const border = await composer(page).evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundImage, width: style.borderTopWidth, clip: style.backgroundClip };
  });
  expect(border.background).toContain("rgb(75, 141, 255)");
  expect(border.background).toContain("rgb(246, 154, 91)");
  expect(border.background).toContain("linear-gradient(151deg");
  expect(border).toMatchObject({ width: "1px", clip: "padding-box, border-box" });
  await screenshot(page, info, "chat-gradient");
  await detailsButton(page).click();
  const details = page.getByRole("complementary", { name: "助手资料" });
  await expect(details.getByRole("heading", { name: "值班助手" })).toBeVisible();
  await expect(details.getByRole("button", { name: "助手设置", exact: true })).toHaveCount(0);
  await details.getByRole("button", { name: "切换运行时与模型" }).click();
  const switcher = page.getByRole("dialog", { name: "切换运行时" });
  await expect(switcher.getByRole("button", { name: "Grok Deep", exact: true })).toHaveAttribute("aria-pressed", "true");
  await switcher.getByRole("button", { name: "OpenCode" }).click();
  await expect(switcher.getByRole("button", { name: "Big Pickle 免费" })).toBeVisible();
  await switcher.getByRole("button", { name: "取消" }).click();
  expect(modelReads.toSorted()).toEqual(["codex-app-server", "grok-acp", "opencode-acp"]);
  expect(pageErrors).toEqual([]);
});

test("lists bots in the sidebar and keeps their chats, drafts, and history in the top tabs", async ({ page, request }, info) => {
  async function post(path: string, data: Record<string, string>) {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const { agent: research } = await post("agents", { name: "资料研究员", providerId: "codex-app-server", modelName: "codex-fast" });
  const { agent: writer } = await post("agents", { name: "写作搭档", providerId: "codex-app-server", modelName: "codex-fast" });
  const { conversation: researchFirst } = await post("conversations", { agentId: research.id, title: "资料整理" });
  const { conversation: researchSecond } = await post("conversations", { agentId: research.id, title: "项目周报" });
  const { conversation: writerFirst } = await post("conversations", { agentId: writer.id, title: "文章提纲" });
  await page.goto(`/#chat/${researchFirst.id}`);

  const bots = page.getByRole("group", { name: "助手列表", exact: true });
  const researchBot = bots.getByRole("button", { name: "资料研究员", exact: true });
  const writerBot = bots.getByRole("button", { name: "写作搭档", exact: true });
  const tabs = page.getByRole("tablist", { name: "资料研究员的会话", exact: true });
  const first = tabs.getByRole("tab", { name: "资料整理", exact: true });
  const second = tabs.getByRole("tab", { name: "项目周报", exact: true });
  const editor = composer(page).getByRole("textbox");
  await expect(researchBot).toHaveAttribute("aria-current", "true");
  await expect(writerBot).toBeVisible();
  await expect(researchBot.locator(".sidebar-agent-preview")).toHaveText("暂无消息");
  await expect(bots.getByText("资料整理", { exact: true })).toHaveCount(0);
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(first).toHaveAttribute("aria-selected", "true");
  await editor.fill("资料整理的草稿");
  await first.press("ArrowRight");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(new RegExp(`#chat/${researchSecond.id}$`));
  await editor.fill("项目周报的草稿");

  await writerBot.click();
  const writerTabs = page.getByRole("tablist", { name: "写作搭档的会话", exact: true });
  await expect(writerTabs.getByRole("tab", { name: "文章提纲" })).toHaveAttribute("aria-selected", "true");
  await expect(tabs).toHaveCount(0);
  await expect(editor).toHaveValue("");
  await editor.fill("写作搭档的草稿");
  await researchBot.click();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(editor).toHaveValue("项目周报的草稿");

  const add = page.getByRole("button", { name: "新建对话", exact: true });
  await add.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#chat/new/${research.id}$`));
  await expect(tabs.getByRole("tab", { name: "新对话", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("");
  await editor.fill("新会话的第一条消息");
  await first.click();
  await expect(editor).toHaveValue("资料整理的草稿");
  await page.getByRole("button", { name: "后退", exact: true }).click();
  await expect(editor).toHaveValue("新会话的第一条消息");
  await page.getByRole("button", { name: "前进", exact: true }).click();
  await expect(editor).toHaveValue("资料整理的草稿");
  await add.click();
  await expect(editor).toHaveValue("新会话的第一条消息");
  const list = async () => (await (await request.get("/api/conversations")).json()).conversations;
  expect((await list()).filter((chat: { agentId: string }) => chat.agentId === research.id)).toHaveLength(2);
  await editor.press("Enter");
  const newTab = tabs.getByRole("tab", { name: "新会话的第一条消息", exact: true });
  await expect(newTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".transcript .assistant")).toContainText("codex-fast");
  await expect(researchBot.locator(".sidebar-agent-preview")).toContainText("codex-fast");
  const saved = (await list()).find((chat: { title: string }) => chat.title === "新会话的第一条消息");
  expect(saved).toMatchObject({ agentId: research.id });
  await expect(page).toHaveURL(new RegExp(`#chat/${saved.id}$`));

  await post(`conversations/${writerFirst.id}/prompt`, { content: "测试另一个助手的未读回复" });
  await expect(writerBot).toHaveAttribute("aria-description", /有未读会话/);
  await expect(writerBot.locator(".sidebar-agent-preview")).toContainText("codex-fast");
  const status = page.getByRole("group", { name: "状态筛选", exact: true });
  await status.getByRole("button", { name: "未读", exact: true }).click();
  await expect(researchBot).toHaveCount(0);
  await writerBot.click();
  await expect(page.locator(".transcript")).toContainText("测试另一个助手的未读回复");
  await expect(editor).toHaveValue("写作搭档的草稿");
  await expect(writerBot).toHaveCount(0);
  await status.getByRole("button", { name: "全部", exact: true }).click();

  const search = page.getByRole("textbox", { name: "搜索助手或对话", exact: true });
  await search.fill("项目周报");
  await expect(writerBot).toHaveCount(0);
  await researchBot.click();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(editor).toHaveValue("项目周报的草稿");
  await search.clear();
  await page.getByRole("button", { name: "置顶当前对话", exact: true }).click();
  await expect(tabs.getByRole("tab").first()).toHaveText("项目周报");
  await newTab.click();
  await page.reload();
  await expect(newTab).toHaveAttribute("aria-selected", "true");
  await screenshot(page, info, "bot-conversations-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "切换侧栏", exact: true }).click();
  await expect(add).toBeInViewport();
  await expect(newTab).toBeInViewport();
  await add.click();
  await expect(tabs.getByRole("tab", { name: "新对话" })).toHaveAttribute("aria-selected", "true");
  await expect(editor).toBeFocused();
  await screenshot(page, info, "bot-conversations-narrow");
});

test("shows bot details and saved attachments and turns avatars toward nearby mouse input", async ({ page, request }, info) => {
  async function post(path: string, data: Record<string, string>) {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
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
  await page.goto(`/#chat/${active.id}`);
  const bots = page.getByRole("group", { name: "助手列表", exact: true });
  const mainBot = bots.getByRole("button", { name: "资料助手", exact: true });
  const otherBot = bots.getByRole("button", { name: "速记助手", exact: true });
  const trigger = detailsButton(page);
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  const tabs = page.getByRole("tablist", { name: "资料助手的会话" });
  await expect(mainBot.locator(".sidebar-agent-preview")).toHaveText("暂无消息");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toHaveText("资料助手");
  await expect(trigger.locator(".avatar")).toBeVisible();
  await expect(page.locator(".titlebar .bot-details-toggle")).toHaveCount(0);
  const chatBox = (await page.locator("main.chat-main").boundingBox())!;
  const floatBox = (await trigger.boundingBox())!;
  expect(Math.abs(floatBox.x + floatBox.width / 2 - (chatBox.x + chatBox.width / 2))).toBeLessThan(2);
  expect(floatBox.y - chatBox.y).toBeLessThan(16);
  const hint = trigger.locator(".bot-details-hint");
  const pillStyle = () => trigger.evaluate((element) => {
    const { backgroundColor, borderColor, boxShadow } = getComputedStyle(element);
    return { backgroundColor, borderColor, boxShadow };
  });
  await expect(hint).toBeHidden();
  const restingPill = await pillStyle();
  await trigger.hover();
  await expect(hint).toBeVisible();
  await screenshot(page, info, "bot-pill-hover");
  await trigger.click();
  await expect(panel.getByRole("heading", { name: "资料助手" })).toBeVisible();
  await expect(panel.getByText("整理工作记录与审阅笔记。")).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", { name: "收起助手资料" })).toBeFocused();
  await trigger.hover();
  await expect(hint).toBeHidden();
  expect(await pillStyle()).toEqual(restingPill);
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
  const preview = page.getByRole("dialog", { name: "Workspace notes.diff" });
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
  await tabs.getByRole("tab", { name: "项目资料整理" }).click();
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
  const eye = portrait.locator("[data-role=faceLayer] ellipse").first();
  const eyeX = async () => Number(await eye.getAttribute("cx"));
  const box = (await portrait.boundingBox())!;
  const rest = await eyeX();
  await page.mouse.move(box.x + box.width + 28, box.y + box.height / 2);
  await expect.poll(eyeX).toBeGreaterThan(rest + 15);
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await expect.poll(eyeX).toBeLessThan(rest - 5);
  await page.mouse.move(530, 300);
  await expect.poll(eyeX).toBe(rest);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.move(box.x + box.width + 28, box.y + box.height / 2);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await eyeX()).toBe(rest);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("entra.theme", "light"));
  await page.reload();
  await trigger.click();
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "新建对话", exact: true })).toBeInViewport({ ratio: 1 });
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
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  const panelButton = (name: string | RegExp) => panel.getByRole("button", { name, exact: typeof name === "string" });
  const record = panel.locator(".context-record");
  const hash = new RegExp(`#chat/${chat.id}$`);
  const draft = "留在当前对话里的草稿";
  const untouched = async () => {
    await expect(page).toHaveURL(hash);
    await expect(transcript).toContainText(prompt);
    await expect(editor).toHaveValue(draft);
    await expect(page.locator(".page-scroller")).toHaveCount(0);
  };
  await editor.fill(draft);
  await expect(nav(page).getByRole("button", { name: /^(任务|记忆|记忆整理|技能)$/u })).toHaveCount(0);

  await transcript.getByRole("button", { name: /关联任务.*整理本周资料/u }).click();
  await expect(record.getByRole("heading", { name: "整理本周资料" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await untouched();
  await panelButton("取消任务").click();
  await expect(record.locator(".task-state")).toHaveText("已取消");
  await panelButton("返回列表").click();
  await expect(panelButton(/整理本周资料/u)).toBeVisible();
  await expect(panelButton(/其他 Bot 的任务/u)).toHaveCount(0);
  await panelButton("新建任务").click();
  const taskForm = page.getByRole("dialog", { name: "新建任务" });
  await taskForm.getByRole("textbox", { name: "标题" }).fill("核对归档清单");
  await taskForm.getByRole("textbox", { name: "任务说明" }).fill("确认本周文件完整。");
  await taskForm.getByRole("button", { name: "保存" }).click();
  await expect(record.getByRole("heading", { name: "核对归档清单" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await untouched();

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

  await page.getByRole("group", { name: "助手列表", exact: true }).getByRole("button", { name: other.name, exact: true }).click();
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

  await nav(page).getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("radio", { name: "浅色" }).check();
  const language = page.getByRole("combobox", { name: "界面语言" });
  await language.click();
  const listbox = page.getByRole("listbox", { name: "界面语言" });
  await expect(listbox).toBeVisible();
  expect(await listbox.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(232, 232, 230)");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await screenshot(page, info, "light-settings-select");
  await language.press("Escape");

  await nav(page).getByRole("button", { name: "对话", exact: true }).click();
  await page.getByRole("button", { name: "切换侧栏" }).click();
  await page.locator(".chat-search-row").getByRole("button", { name: "新建助手" }).click();
  await expect(form(page).locator(".avatar-preview")).toHaveAttribute("data-glasses", "round");
  await expect(form(page).locator(".avatar-preview")).toHaveAttribute("data-material", "plush");
  await chooseLook(page, "形状", "猫头");
  await form(page).getByRole("button", { name: "翡翠" }).click();
  await expect(form(page).locator(".avatar-preview svg image:not(.hidden)")).toHaveAttribute("href", /^data:image\/png;base64,/);
  await screenshot(page, info, "avatar-builder-light-narrow");
  await chooseLook(page, "配饰", "贝雷帽");
  await screenshot(page, info, "avatar-accessories-light-narrow");
  await chooseLook(page, "配饰", "无配饰");
  const picker = form(page).locator(".runtime-picker");
  await picker.getByRole("button", { name: /运行时和模型/ }).click();
  const blossom = picker.getByRole("button", { name: "Codex", exact: true }).locator(".runtime-blossom img:visible");
  await expect(blossom).toHaveAttribute("src", /fill=(?:%22|')black(?:%22|')/);
  await picker.getByRole("button", { name: "OpenCode" }).click();
  await expect(picker.getByRole("button", { name: "Big Pickle 免费" })).toBeVisible();
  await picker.getByRole("button", { name: "Big Pickle 免费" }).click();
  await expect(picker.getByText("无可调档位")).toBeVisible();
  await expect(picker.getByRole("button", { name: "OpenCode", exact: true }).locator("img.runtime-logo-light")).toBeVisible();
  const panel = await picker.locator(".runtime-picker-panel").boundingBox();
  expect(panel).toBeTruthy();
  expect(panel!.x + panel!.width).toBeLessThanOrEqual(390);
  expect(await page.locator(".agent-create-pane").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(348);
  await picker.scrollIntoViewIfNeeded();
  await screenshot(page, info, "light-mobile-model-picker");

  await page.goto("/a2ui.html");
  const a2ui = page.getByRole("combobox", { name: "图表样式" });
  await select(page, a2ui, "折线");
  expect(await page.locator("select").count()).toBe(0);
});

test("matches all three avatar materials to the previous plush portrait size", async ({ page }, info) => {
  await page.goto("/#chat");
  await page.locator(".chat-search-row").getByRole("button", { name: "新建助手" }).click();
  await form(page).getByRole("button", { name: "翡翠", exact: true }).click();
  const stage = form(page).locator(".agent-look-stage");
  for (const [shape, shapeId] of [["圆球", "orb"], ["猫头", "cat"]]) {
    await chooseLook(page, "形状", shape);
    await chooseLook(page, "纹理", "纯色");
    const flat = await measureJadePortrait(stage);
    if (shapeId === "orb") {
      expect(Math.abs(flat.width - 115)).toBeLessThanOrEqual(4);
      expect(Math.abs(flat.height - 113)).toBeLessThanOrEqual(4);
    }
    await stage.screenshot({ path: info.outputPath(`${shapeId}-flat.png`), animations: "disabled" });
    for (const [material, materialId] of [["毛毡", "plush"], ["卡通", "toon"]]) {
      await chooseLook(page, "纹理", material);
      if (material === "毛毡") {
        await expect(stage.locator("img.avatar-preview, svg image:not(.hidden)")).toBeVisible();
      }
      const size = await measureJadePortrait(stage);
      expect(Math.abs(size.width - flat.width), `${shape} ${material} width`).toBeLessThanOrEqual(5);
      expect(Math.abs(size.height - flat.height), `${shape} ${material} height`).toBeLessThanOrEqual(5);
      await stage.screenshot({ path: info.outputPath(`${shapeId}-${materialId}.png`), animations: "disabled" });
    }
  }
});

async function measureJadePortrait(stage: Locator) {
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
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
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
  await action("修改描述").click();
  const description = panel.getByRole("textbox", { name: "描述", exact: true });
  await expect(description).toBeFocused();
  await description.fill("整理周报与文件清单。");
  await description.press("Shift+Enter");
  await description.pressSequentially("Sources");
  await expect(description).toHaveValue("整理周报与文件清单。\nSources");
  await expect(action(/^(保存|取消)$/u)).toHaveCount(0);
  await page.route(`**/api/agents/${agent.id}`, (route) =>
    route.fulfill({ status: 503, json: { message: "资料暂时无法保存" } }), { times: 1 });
  await panel.getByText("空闲", { exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("资料暂时无法保存");
  await expect(description).toHaveValue("整理周报与文件清单。\nSources");
  await action("附件").click();
  await expect(panel.getByText("暂无附件", { exact: true })).toBeVisible();
  await expect(page.locator(".chat-empty")).toContainText("Sources");
  await action("信息").click();
  await expect(panel).toContainText("整理周报与文件清单。");
  await expect(detailsButton(page)).toContainText("项目资料管家");
  const sidebarAgent = page.getByRole("group", { name: "助手列表", exact: true })
    .getByRole("button", { name: "项目资料管家", exact: true });
  await expect(sidebarAgent).toBeVisible();
  await action("修改描述").click();
  await description.fill("取消时应保留原描述");
  await description.press("Escape");
  await expect(panel).toContainText("Sources");
  await expect(description).toHaveCount(0);

  const look = page.getByRole("dialog", { name: "编辑助手形象" });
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
  await chooseLook(page, "纹理", "卡通", look);
  await chooseLook(page, "配饰", "领结", look);
  await screenshot(page, info, "edit-bot-avatar");
  await look.getByRole("button", { name: "保存" }).click();
  await expect(look).toHaveCount(0);
  const avatars = [
    { element: sidebarAgent.locator(".avatar"), previous: 36 },
    { element: detailsButton(page).locator(".avatar"), previous: 24 },
    { element: page.locator(".chat-empty .avatar"), previous: 64 },
  ];
  for (const { element, previous } of avatars) {
    await expect(element).toHaveAttribute("data-shape", "cat");
    await expect(element).toHaveAttribute("data-material", "toon");
    await expect(element).toHaveAttribute("data-accessory", "bowtie");
    expect((await element.boundingBox())?.width).toBeGreaterThan(previous);
  }
  await expect(detailsButton(page).locator(".bot-details-hint")).toBeHidden();
  const { agents } = await (await request.get("/api/agents")).json();
  expect(agents.find((row: { id: string }) => row.id === agent.id)).toMatchObject({
    avatarId: "jade", avatarDesign: { shape: "cat", material: "toon", accessory: "bowtie", glasses: "round" },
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
  for (const [label, route] of [["例程", "routines"], ["目标", "outcomes"], ["用量", "usage"]]) {
    const link = nav(page).getByRole("button", { name: label, exact: true });
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#${route}$`));
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".page-content").getByRole("heading", { name: label, exact: true })).toBeVisible();
    await expect(page.locator(".sidebar")).toHaveCount(0);
  }
  await expect(page.getByRole("heading", { name: "用量明细", exact: true })).toBeVisible();
  await screenshot(page, info, "usage-with-rail");
  await nav(page).getByRole("button", { name: "对话", exact: true }).click();
  await expect(page).toHaveURL(hash);
  await expect(draft).toHaveValue("这条对话草稿要保留");

  await action("切换运行时与模型").click();
  const picker = page.getByRole("dialog", { name: "切换运行时" });
  await expect(picker.getByRole("button", { name: "Codex Fast", exact: true })).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "Codex Deep", exact: true }).click();
  await picker.getByRole("button", { name: "应用", exact: true }).click();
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

  await action("自动化任务").click();
  await expect(panel.getByText("还没有自动化任务")).toBeVisible();
  await expect(panel.getByText("另一位助手的自动化")).toHaveCount(0);
  await action("新建自动化任务").click();
  const routineForm = page.getByRole("dialog", { name: "新建自动化任务" });
  await routineForm.getByRole("textbox", { name: "名称" }).fill("定时生成周报");
  await routineForm.getByRole("textbox", { name: "执行指令" }).fill("整理和核对项目周报。");
  await routineForm.getByRole("spinbutton", { name: "间隔（分钟）" }).fill("120");
  await routineForm.getByRole("button", { name: "保存" }).click();
  await expect(record.getByRole("heading", { name: "定时生成周报" })).toBeVisible();
  await action("暂停").click();
  await expect(action("启用")).toBeVisible();
  await action("启用").click();
  await expect(action("暂停")).toBeVisible();
  await action("编辑").click();
  const edit = page.getByRole("dialog", { name: "编辑自动化任务" });
  await edit.getByRole("spinbutton", { name: "间隔（分钟）" }).fill("180");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(record).toContainText("每 3 小时");
  await screenshot(page, info, "bot-automation");
  await action("立即运行").click();
  await expect(panel.getByRole("heading", { name: "任务", exact: true })).toBeVisible();
  await expect(record.getByRole("heading", { name: "定时生成周报" })).toBeVisible();
  await expect(record.locator(".task-state")).toHaveText("已完成");
  await expect(page).toHaveURL(hash);
  await expect(draft).toHaveValue("这条对话草稿要保留");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("entra.theme", "light"));
  await page.reload();
  await expect(panel.getByRole("heading", { name: "项目资料管家", exact: true })).toBeVisible();
  await expect(panel).toContainText("整理周报与文件清单。");
  await toggleDirectories.click();
  await expect(directories.getByText(archivePath, { exact: true })).toBeVisible();
  await expect.poll(() => panel.locator(".context-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
  await screenshot(page, info, "bot-directories-narrow-light");
  await action("编辑助手形象").click();
  await expect(look).toBeInViewport({ ratio: 1 });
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
    await page.locator(".chat-search-row").getByRole("button", { name: "新建助手" }).click();
    const picker = form(page).locator(".runtime-picker");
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

test("shows a delegated assistant's private reply in the originating chat", async ({ page, request }, info) => {
  const setup = async (path: string, data: Record<string, string>) => {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  };
  const { agent: sender } = await setup("agents", { name: "私聊发布助手", providerId: "codex-app-server" });
  await setup("agents", { name: "私聊验收助手", providerId: "codex-app-server" });
  const { conversation } = await setup("conversations", { agentId: sender.id, title: "发布验收私聊" });
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("请让「私聊验收助手」检查安装包签名。");
  await editor.press("Enter");
  const transcript = page.locator(".transcript");
  await expect(transcript.getByText("已发送给验收助手。", { exact: true })).toBeVisible();
  const receipt = transcript.locator(".system .bubble").filter({ hasText: "→ 私聊验收助手" });
  await expect(receipt).toContainText("检查安装包签名。");
  const reply = transcript.locator(".system .bubble").filter({ hasText: "← 私聊验收助手" });
  await expect(reply).toContainText("签名检查通过。");
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`));
  await screenshot(page, info, "private-assistant-reply");
  await page.reload();
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText("签名检查通过。");
});

test("branches the current conversation and sends a directed channel message", async ({ page, request }, info) => {
  const post = async (path: string, data: object) => {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  };
  const { agent } = await post("agents", { name: "分支策划", providerId: "codex-app-server" });
  await post("agents", { name: "群聊验收", providerId: "codex-app-server" });
  const { conversation } = await post("conversations", { agentId: agent.id, title: "发布计划" });
  await page.goto(`/#chat/${conversation.id}`);
  const editor = composer(page).getByRole("textbox");
  await editor.fill("Fixture reply: 保留这条验收决定。");
  await editor.press("Enter");
  const source = page.locator(".turn.assistant").filter({ hasText: "保留这条验收决定。" });
  await expect(source).toBeVisible();
  await source.hover();
  await source.getByRole("button", { name: "从这条消息分支" }).click();
  const branch = page.getByRole("dialog", { name: "从这条消息分支" });
  await branch.getByRole("textbox", { name: "名称" }).fill("备选发布");
  await branch.getByRole("button", { name: "创建侧线程" }).click();
  await expect(page.getByRole("tab", { name: "备选发布" })).toHaveAttribute("aria-selected", "true");
  await expect(source).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(`#chat/${conversation.id}$`));
  await screenshot(page, info, "side-thread");
  await page.getByRole("button", { name: "归档线程", exact: true }).click();
  await expect(page.getByText("恢复线程后可以继续发消息。")).toBeVisible();
  await page.getByRole("button", { name: "恢复线程", exact: true }).click();
  await expect(editor).toBeVisible();

  await nav(page).getByRole("button", { name: "群聊", exact: true }).click();
  await page.getByRole("button", { name: "新建群聊" }).click();
  const create = page.getByRole("dialog", { name: "新建群聊" });
  await create.getByRole("textbox", { name: "名称" }).fill("发布群");
  await create.getByRole("checkbox", { name: "分支策划" }).check();
  await create.getByRole("checkbox", { name: "群聊验收" }).check();
  await create.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("heading", { name: "发布群" })).toBeVisible();
  const input = page.getByRole("textbox", { name: "群聊消息" });
  await input.fill("@群聊验收 检查签名。");
  await input.press("Enter");
  const feed = page.getByLabel("群聊消息", { exact: true }).filter({ has: page.locator("article") });
  await expect(feed.getByText("群聊验收", { exact: true })).toBeVisible();
  await expect(feed.getByText("Codex fixture reply.")).toBeVisible();
  await expect(feed.getByText("分支策划", { exact: true })).toHaveCount(0);
  await screenshot(page, info, "channel-desktop");
  const mobile = await page.context().newPage();
  try {
    await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.goto("/#channels");
    await expect(mobile.getByRole("textbox", { name: "群聊消息" })).toBeVisible();
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await screenshot(mobile, info, "channel-mobile");
  } finally {
    await mobile.close();
  }
});
