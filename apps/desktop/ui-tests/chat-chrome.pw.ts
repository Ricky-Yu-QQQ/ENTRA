import { chatPicker, expect, test } from "./fixtures.js";

for (const scale of [1, 2]) {
  test.describe(`desktop at ${scale}x`, () => {
    test.use({ deviceScaleFactor: scale });

    test("keeps chat controls anchored across titles, themes and drafts", async ({ page, request }, info) => {
      await page.setViewportSize({ width: 1200, height: 820 });
      const avatarId = scale === 1 ? "ocean" : "iris";
      const bot = await request.post("/api/agents", { data: {
        name: "界面验收" + scale, greetingLanguage: "zh-CN", avatarId, providerId: "codex-app-server", modelName: "codex-fast",
      } });
      await expect(bot).toBeOK();
      const { conversation } = await bot.json();
      const side = await request.post(`/api/conversations/${conversation.id}/side-threads`, {
        data: { title: "长标题".repeat(24) },
      });
      await expect(side).toBeOK();
      const workspace = (await side.json()).conversation;
      const picker = chatPicker(page);
      for (const width of [900, 1200]) {
        await page.setViewportSize({ width, height: 820 });
        await page.goto(`/#chat/${conversation.id}`);
        await expect(picker).toHaveAttribute("title", "会话列表");
        const x = (await picker.boundingBox())!.x;
        await page.goto(`/#chat/${workspace.id}`);
        await expect(page.locator(".chat-workspace-title")).toBeVisible();
        expect((await picker.boundingBox())!.x).toBe(x);
      }

      const editor = page.getByRole("textbox", { name: "消息", exact: true });
      const action = page.locator(".composer-toolbar > :is(.send, .stop)");
      await editor.fill("Fixture hold for follow-up");
      await action.click();
      await expect(editor).toBeEmpty();
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => localStorage.setItem("entra.theme", value), theme);
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(action).toHaveAccessibleName("停止生成");
        const box = await action.boundingBox();
        const fill = avatarId === "ocean" ? "rgb(17, 109, 210)" : "rgb(120, 69, 215)";
        await expect(action).toHaveCSS("background-color", fill);
        await page.screenshot({ path: info.outputPath(`chat-${theme}-${scale}x.png`) });
        await editor.fill("继续");
        await expect(action).toHaveAccessibleName("追加发送");
        await expect(action).toHaveCSS("background-color", fill);
        expect(await action.boundingBox()).toEqual(box);
        await editor.fill("");
        await expect(action).toHaveAccessibleName("停止生成");
      }
      await action.click();
      await expect(action).toHaveAccessibleName("发送");
    });
  });
}

test("distinguishes live, unread and waiting chats and honors reduced motion", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "状态助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  const { conversation } = await created.json();
  const side = async (title: string) => {
    const response = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title } });
    return (await response.json()).conversation.id;
  };
  const active = await side("整理资料");
  const unread = await side("检查文档");
  await page.goto(`/#chat/${conversation.id}`);
  const picker = chatPicker(page);
  const sidebar = page.getByRole("button", { name: "状态助手", exact: true }).locator(".sidebar-agent-status");
  await expect(picker).toBeVisible();
  await expect(picker.locator(".chat-running-ring")).toHaveCount(0);
  const prompt = async (id: string, content: string) => {
    await expect(await request.post(`/api/conversations/${id}/prompt`, { data: { content } })).toBeOK();
  };
  await prompt(active, "Fixture hold for follow-up");
  await expect(picker.locator(".chat-running-count")).toHaveText("1");
  await prompt(unread, "Fixture reply: 文档已检查");
  await expect(picker.locator(".chat-unread-count")).toHaveText("1");
  await picker.hover();
  const menu = page.locator(".conversation-compact");
  const ring = menu.getByRole("tab", { name: "整理资料" }).locator(".chat-running-ring");
  for (const icon of [ring, picker.locator(".chat-running-ring"), sidebar.locator(".chat-running-ring")]) {
    await expect(icon).toHaveCSS("animation-name", "run-spin");
    await expect(icon).toHaveCSS("animation-play-state", "running");
  }
  const blue = "rgb(29, 140, 255)";
  await expect(menu.getByRole("tab", { name: "检查文档" }).locator(".unread-dot")).toHaveCSS("background-color", blue);
  await expect(picker.locator(".unread-dot")).toHaveCSS("background-color", blue);
  await expect(picker).toHaveAttribute("title", "会话列表 · 1 个会话运行中 · 1 个会话未读");
  await page.screenshot({ path: info.outputPath("chat-activity.png"), animations: "disabled" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(ring).toHaveCSS("animation-name", "none");
  await menu.getByRole("tab", { name: "检查文档" }).click();
  await expect(picker.locator(".chat-unread-count")).toHaveCount(0);
  await picker.hover({ position: { x: 15, y: 17 } });
  await page.mouse.down();
  try {
    await expect(await request.post(`/api/conversations/${active}/cancel`)).toBeOK();
    await expect(picker.locator(".chat-running-ring")).toHaveCount(0);
  } finally {
    await page.mouse.up();
  }
  await expect(page.getByRole("searchbox", { name: "搜索工作区" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);
  await prompt(active, "Fixture approval: 确认整理资料");
  await expect(sidebar.locator(".waiting-dot")).toHaveCSS("background-color", "rgb(255, 107, 26)");
  await picker.hover();
  await expect(menu.getByRole("tab", { name: "整理资料" }).locator(".waiting-dot")).toBeVisible();
  await page.screenshot({ path: info.outputPath("chat-waiting.png") });
  await menu.getByRole("tab", { name: "整理资料" }).click();
  await page.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(picker.locator(".waiting-dot")).toHaveCount(0);
  await expect(sidebar.locator(".chat-running-ring")).toHaveCount(0);
});
