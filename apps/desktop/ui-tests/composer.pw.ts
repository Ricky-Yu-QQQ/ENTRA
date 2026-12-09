import { expect, test } from "./fixtures.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=";

test.beforeEach(async ({ page, request }) => {
  const result = await request.post("/api/agents", { data: {
    name: "输入区测试", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(result).toBeOK();
  await page.goto(`/#chat/${(await result.json()).conversation.id}`);
});

test("lays out the full-width editor above the keyboard-accessible toolbar and continues Markdown lists", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const attach = page.getByRole("button", { name: "附加文件", exact: true });
  const send = page.getByRole("button", { name: "发送", exact: true });
  await editor.fill("1. 第一项");
  await editor.press("End");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("1. 第一项\n2. ");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("1. 第一项\n");
  await editor.press("Tab");
  await expect(attach).toBeFocused();
  await attach.press("Tab");
  await expect(send).toBeFocused();
  const box = (await editor.boundingBox())!;
  const tools = (await attach.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(tools.y);
  expect(box.width).toBeGreaterThan(300);
  await expect(page.locator(".composer").getByRole("button", { name: "委派任务" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("narrow-composer.png") });
  await editor.press("Enter");
  await expect(page.locator(".transcript article.user")).toContainText("第一项");
});

test("pastes an image, opens it from the transcript and retains it after editing the latest prompt", async ({ page }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("Fixture approval: 提早发送的草稿");
  await editor.evaluate((input, content) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(content), (byte) => byte.charCodeAt(0))], "clipboard.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  await expect(page.getByRole("button", { name: "移除附件 clipboard.png" })).toBeVisible();
  await editor.press("Enter");
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeVisible();
  const row = page.locator(".transcript article.user").last();
  await row.hover();
  await row.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑并重新处理" }).click();
  const edit = page.getByRole("dialog", { name: "编辑并重新处理" });
  await edit.getByRole("textbox").fill("Fixture reply: 已按编辑后的文本处理");
  await edit.getByRole("button", { name: "重新处理", exact: true }).click();
  await expect(page.locator(".transcript")).toContainText("已按编辑后的文本处理");
  await expect(page.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
  await expect(row).toContainText("Fixture reply: 已按编辑后的文本处理");
  await row.getByRole("button", { name: "clipboard.png" }).click();
  await expect(page.getByRole("img", { name: "clipboard.png" })).toBeVisible();
  expect(await page.getByRole("img", { name: "clipboard.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});

test("accepts stop while a prompt request is queued", async ({ page, request }) => {
  const prompt = "**/api/conversations/*/prompt";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(prompt, async (route) => {
    entered.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("Fixture approval: 发送中停止");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await entered.promise;
  const response = page.waitForResponse(prompt);
  try {
    const stop = page.getByRole("button", { name: "停止生成", exact: true });
    await expect(stop).toBeEnabled({ timeout: 1500 });
    const cancelled = page.waitForResponse("**/api/conversations/*/cancel");
    await stop.click();
    expect(await (await cancelled).json()).toEqual({ cancelled: true });
  } finally {
    release.resolve();
  }
  const result = await response;
  const { runId } = await result.json();
  await expect.poll(async () => {
    const trace = await request.get(`/api/runs/${runId}/trace`);
    return (await trace.json()).run?.status;
  }).toBe("CANCELLED");
});
