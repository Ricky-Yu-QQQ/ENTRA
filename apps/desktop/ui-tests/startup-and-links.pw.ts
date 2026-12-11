import type { Agent, Conversation, Task } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("recovers from a startup failure and opens an old task link only while it is selected", async ({ page, request }, info) => {
  async function post<T>(path: string, data: object): Promise<T> {
    const response = await request.post(`/api/${path}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const runner = { providerId: "codex-app-server", modelName: "codex-fast" };
  const { agent: owner } = await post<{ agent: Agent }>("agents", { ...runner, name: "旧链接任务助手" });
  const { agent: reader } = await post<{ agent: Agent }>("agents", { ...runner, name: "当前对话助手" });
  const { conversation: target } = await post<{ conversation: Conversation }>("conversations", { agentId: owner.id, title: "旧链接来源" });
  const { conversation: current } = await post<{ conversation: Conversation }>("conversations", { agentId: reader.id, title: "保留这条对话" });
  const { task } = await post<{ task: Task }>("tasks", { agentId: owner.id, conversationId: target.id,
    title: "从历史书签打开的任务", description: "确认旧版链接能找到资料。",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/providers", (route) => route.fulfill({ status: 503, json: { message: "暂时无法读取工作区" } }), { times: 1 });
  await page.goto("/#chat");
  const startupError = page.getByRole("alert");
  await expect(startupError).toContainText("暂时无法读取工作区");
  const nav = page.getByRole("button", { name: "打开工作区导航", exact: true });
  const drawer = page.getByRole("dialog", { name: "工作区", exact: true });
  await nav.click();
  await expect(drawer.getByText("重新连接中", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "关闭工作区导航", exact: true }).click();
  await startupError.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("button", { name: reader.name, exact: true })).toBeVisible();
  await expect(startupError).toHaveCount(0);
  await nav.click();
  await expect(drawer.getByText("已连接", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "关闭工作区导航", exact: true }).click();
  await page.getByRole("button", { name: reader.name, exact: true }).click();
  const draft = page.locator(".composer textarea");
  await draft.fill("旧链接打开前的草稿。");
  await page.setViewportSize({ width: 1100, height: 850 });

  const lookup = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const taskList = (url: URL) => url.pathname === "/api/tasks" && url.search === "";
  await page.route(`**/api/tasks/${task.id}`, (route) =>
    route.fulfill({ status: 404, json: { message: "Endpoint unavailable on this daemon" } }), { times: 1 });
  await page.route(taskList, async (route) => {
    lookup.resolve();
    await release.promise;
    await route.fulfill({ json: { tasks: [task] } });
  }, { times: 1 });
  await page.goto(`/#tasks/${task.id}`);
  await lookup.promise;
  await page.getByRole("button", { name: reader.name, exact: true }).click();
  const completed = page.waitForResponse((response) => taskList(new URL(response.url())));
  release.resolve();
  await (await completed).finished();
  await expect(page).toHaveURL(new RegExp(`#chat/${current.id}$`, "u"));
  await expect(draft).toHaveValue("旧链接打开前的草稿。");

  await page.goto(`/#tasks/${task.id}`);
  const details = page.getByRole("complementary", { name: "助手资料", exact: true });
  await expect(details.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#chat/${target.id}$`, "u"));
  await page.screenshot({ path: info.outputPath("legacy-task-link.png"), animations: "disabled" });

  await page.goto("/#agents/missing-agent-fixture");
  await expect(page.getByRole("alert")).toContainText("找不到这个助手");
  await expect(page).toHaveURL(new RegExp(`#chat/${target.id}$`, "u"));
});

test("opens local chat when an older daemon has no workspace, channel or journal index metadata", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "旧守护进程对话助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { agent, conversation } = await created.json() as { agent: Agent; conversation: Conversation };
  const missing = { status: 404, json: { message: "Endpoint unavailable on this daemon" } };
  await page.route((url) => url.pathname === "/api/workspace" || url.pathname === "/api/channels", (route) => route.fulfill(missing));
  await page.route((url) => url.pathname === "/api/conversations" && url.searchParams.has("previews"), async (route) => {
    const response = await route.fetch();
    const { conversations } = await response.json();
    await route.fulfill({ response, json: { conversations } });
  });
  await page.goto(`/#chat/${conversation.id}`);
  await expect(page.getByRole("button", { name: agent.name, exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const draft = page.locator(".composer textarea");
  await expect(page.locator(".transcript")).toContainText("你好！有什么我可以帮你的吗？");
  await draft.fill("Fixture reply: 旧工作区也能继续聊天。");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const reply = page.locator("article[data-message-id]").getByText("旧工作区也能继续聊天。", { exact: true });
  await expect(reply).toBeVisible();
  await expect(draft).toHaveValue("");
  await page.reload();
  await expect(reply).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("legacy-daemon-chat.png"), animations: "disabled" });
  await page.unrouteAll({ behavior: "wait" });
});

test("dismisses settings from the backdrop and restores the chat at every edge of the window", async ({ page, request }) => {
  const added = await request.post("/api/agents", { data: {
    name: "设置返回助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(added).toBeOK();
  const { conversation } = await added.json() as { conversation: Conversation };
  const viewport = { width: 1280, height: 980 };
  await page.setViewportSize(viewport);
  await page.goto(`/#chat/${conversation.id}`);
  const editor = page.locator(".composer textarea");
  const draft = "关闭设置后仍在原会话。";
  await editor.fill(draft);
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  for (const side of ["left", "right", "above", "below"] as const) {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(settings).toBeVisible();
    const box = (await settings.boundingBox())!;
    const points = {
      left: { x: box.x / 2, y: box.y + box.height / 2 },
      right: { x: (box.x + box.width + viewport.width) / 2, y: box.y + box.height / 2 },
      above: { x: box.x + box.width / 2, y: box.y / 2 },
      below: { x: box.x + box.width / 2, y: (box.y + box.height + viewport.height) / 2 },
    };
    await page.mouse.click(points[side].x, points[side].y);
    await expect(settings).toBeHidden();
    await expect(editor).toHaveValue(draft);
    await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`, "u"));
  }
});
