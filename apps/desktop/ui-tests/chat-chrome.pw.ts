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
