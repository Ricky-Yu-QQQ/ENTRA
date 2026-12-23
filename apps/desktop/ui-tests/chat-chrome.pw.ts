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
        await expect(picker).toHaveAccessibleDescription("2 个活跃会话");
        await expect(picker).toContainText("会话 2");
        const model = page.locator(".chat-header-tools .runner");
        await model.hover();
        await expect(model).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        const x = (await picker.boundingBox())!.x;
        await page.goto(`/#chat/${workspace.id}`);
        const title = page.locator(".chat-workspace-title");
        await expect(title).toBeVisible();
        await title.hover();
        await expect(page.getByRole("tooltip")).toContainText(workspace.title);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip")).toBeHidden();
        // The two title rectangles overlap. Re-enter from outside after dismissing the hint.
        await page.mouse.move(0, 0);
        expect((await picker.boundingBox())!.x).toBe(x);
      }

      const desktop = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByRole("button", { name: "返回对话列表", exact: true })).toBeVisible();
      await expect(page.locator(".chat-compact-workspace-title")).toBeVisible();
      const archive = page.getByRole("button", { name: "归档工作区", exact: true });
      await expect(archive).toBeVisible();
      await expect.poll(() => archive.evaluate((button) => {
        const identity = button.closest(".chat-header-controls")!.querySelector(".bot-details-toggle")!;
        return identity.getBoundingClientRect().left - button.getBoundingClientRect().right;
      })).toBeGreaterThan(0);
      await page.setViewportSize(desktop);
      await expect(page.locator(".chat-workspace-title")).toBeVisible();

      const editor = page.getByRole("textbox", { name: "消息", exact: true });
      const action = page.locator(".composer-toolbar > :is(.send, .stop)");
      await editor.fill("Fixture hold for follow-up");
      await action.click();
      await expect(editor).toBeEmpty();
      const activity = page.locator(".composer-activity");
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => localStorage.setItem("entra.theme", value), theme);
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(action).toHaveAccessibleName("停止生成");
        await expect(activity).toHaveText("思考中 · Fixture hold for follow-up");
        const emptyEditor = await editor.boundingBox();
        const box = await action.boundingBox();
        const fill = avatarId === "ocean" ? "rgb(17, 109, 210)" : "rgb(120, 69, 215)";
        await expect(action).toHaveCSS("background-color", fill);
        await page.screenshot({ path: info.outputPath(`chat-${theme}-${scale}x.png`) });
        await editor.fill("继续");
        await expect(activity).toHaveText("思考中 · Fixture hold for follow-up");
        await expect(action).toHaveAccessibleName("排队发送");
        await expect(action).toHaveCSS("background-color", fill);
        expect(await action.boundingBox()).toEqual(box);
        expect(await editor.boundingBox()).toEqual(emptyEditor);
        await editor.fill("");
        await expect(action).toHaveAccessibleName("停止生成");
      }
      await action.click();
      await expect(action).toHaveAccessibleName("发送");
      await expect(activity).toHaveCount(0);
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
  const avatar = page.getByRole("button", { name: "状态助手", exact: true }).locator(".avatar");
  await expect(avatar).toHaveAttribute("data-state", "idle");
  await prompt(active, "Fixture hold for follow-up");
  await expect(avatar).toHaveAttribute("data-state", /thinking|working/);
  await expect(page.locator(".bot-details-toggle .avatar")).toHaveAttribute("data-state", /thinking|working/);
  await expect(page.locator(".composer-activity")).toHaveCount(0);
  await expect(picker.locator(".chat-running-count")).toContainText("1");
  await expect(picker).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await prompt(unread, "Fixture reply: 文档已检查");
  await expect(picker.locator(".chat-unread-count")).toContainText("1");
  await picker.hover();
  const menu = page.locator(".conversation-compact");
  await expect(picker).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const ring = menu.getByRole("tab", { name: "整理资料" }).locator(".chat-running-ring");
  for (const icon of [ring, picker.locator(".chat-running-ring"), sidebar.locator(".chat-running-ring")]) {
    await expect(icon).toHaveCSS("animation-name", "run-spin");
    await expect(icon).toHaveCSS("animation-play-state", "running");
  }
  const blue = "rgb(29, 140, 255)";
  await expect(menu.getByRole("tab", { name: "检查文档" }).locator(".unread-dot")).toHaveCSS("background-color", blue);
  await expect(picker.locator(".unread-dot")).toHaveCSS("background-color", blue);
  await expect(picker).toHaveAccessibleDescription("3 个活跃会话 · 1 个会话运行中 · 1 个会话未读");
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
  await expect(avatar).toHaveAttribute("data-state", "waiting");
  await expect(page.locator(".bot-details-toggle .avatar")).toHaveAttribute("data-state", "waiting");
  await expect(sidebar.locator(".waiting-dot")).toHaveCSS("background-color", "rgb(255, 107, 26)");
  await picker.hover();
  await expect(menu.getByRole("tab", { name: "整理资料" }).locator(".waiting-dot")).toBeVisible();
  await page.screenshot({ path: info.outputPath("chat-waiting.png") });
  await menu.getByRole("tab", { name: "整理资料" }).click();
  await expect(page.locator(".composer-activity")).toHaveCount(0);
  await page.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(picker.locator(".waiting-dot")).toHaveCount(0);
  await expect(sidebar.locator(".chat-running-ring")).toHaveCount(0);
});

test("keeps the sidebar head at its original size under both headphones", async ({ page, request }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1200, height: 900 });
  for (const [accessory, name] of [["none", "无耳机"], ["headphones", "石墨耳机"], ["frost", "奶白耳机"]]) {
    const created = await request.post("/api/agents", { data: {
      name, providerId: "codex-app-server", modelName: "codex-fast", avatarId: "ocean",
      avatarDesign: { shape: "orb", accessory, material: "plush", brows: "none", eyes: "glance", glasses: "none" },
    } });
    await expect(created).toBeOK();
  }
  await page.goto("/#chat");
  const rows = page.locator(".sidebar-agent");
  const dimensions = async (name: string) => {
    const row = rows.filter({ hasText: name });
    // Portraits are only painted once the sidebar row intersects the viewport.
    await row.scrollIntoViewIfNeeded();
    return row.locator("canvas[data-ready]").evaluate((canvas: HTMLCanvasElement) => {
      const slot = canvas.parentElement!.getBoundingClientRect().width;
      const n = canvas.width;
      const scale = canvas.getBoundingClientRect().width / n;
      const data = canvas.getContext("2d")!.getImageData(0, 0, n, n).data;
      let radius = 0, edge = 0;
      for (let i = 0; i < n * n; ++i) {
        if (data[4 * i + 3] < 128) continue;
        const x = i % n - n / 2, y = Math.floor(i / n) - n / 2;
        // The centre line below the eyes is clear of both ear cups.
        if (x === 0) radius = Math.max(radius, y + 1);
        edge = Math.max(edge, Math.abs(x + 0.5));
      }
      return { slot, radius: radius * scale, edge: edge * scale };
    });
  };
  const bare = await dimensions("无耳机");
  expect(bare.radius).toBeGreaterThan(bare.slot * 0.43);
  for (const name of ["石墨耳机", "奶白耳机"]) {
    const worn = await dimensions(name);
    await expect(rows.filter({ hasText: name }).locator(".avatar")).toHaveCSS("overflow", "visible");
    expect(worn.slot).toBe(bare.slot);
    expect(Math.abs(worn.radius - bare.radius)).toBeLessThan(1);
    expect(worn.edge).toBeGreaterThan(bare.slot / 2);
  }
  await page.locator(".chat-list").screenshot({ path: info.outputPath("headphone-sizes.png") });
});

test("keeps the Bot in sync and the current step above the composer only while running", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1220, height: 760 });
  const created = await request.post("/api/agents", { data: {
    name: "小蓝", providerId: "codex-app-server", modelName: "codex-fast", avatarId: "ocean", greetingLanguage: "zh-CN",
    avatarDesign: { shape: "orb", eyes: "large", accessory: "frost", glasses: "round", material: "plush",
      brows: "none", tint: "#79bdff", trickInterval: "often", tricks: ["twirl"] },
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);
  const activity = page.locator(".composer-activity");
  const composer = page.locator("form.composer");
  const header = page.locator(".bot-details-toggle");
  const row = page.locator(".sidebar-agent.chosen > .avatar");
  const profile = page.locator(".context-portrait-button .avatar");
  await header.click();
  await expect(profile).toBeVisible();
  await expect(activity).toHaveCount(0);
  await expect(row).toHaveCSS("outline-style", "none");
  // Sidebar portraits only paint while visible, and earlier tests can fill the list.
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeInViewport();
  const before = await composer.boundingBox();
  await composer.locator("textarea").fill("请把这周的更新整理成一份周报。");
  await composer.getByRole("button", { name: "发送", exact: true }).click();
  await expect(activity).toHaveText("执行中 · 整理本周的提交记录");
  const portraits = [row, header.locator(".avatar"), profile, activity.locator(".avatar")];
  for (const avatar of portraits) {
    await expect(avatar).toHaveAttribute("data-state", "working");
    await expect(avatar).toHaveCSS("overflow", "visible");
    await expect(avatar.locator("canvas[data-ready]")).toBeVisible();
  }
  expect(await composer.boundingBox()).toEqual(before);
  const above = (await activity.boundingBox())!;
  expect(above.x).toBe(before!.x);
  expect(above.y + above.height).toBeLessThanOrEqual(before!.y + 1);
  await page.screenshot({ path: info.outputPath("bot-current-step.png") });
  await expect.poll(() => page.locator(".sidebar-agent.chosen .avatar canvas, .bot-details-toggle .avatar canvas, " +
    ".context-portrait-button .avatar canvas, .composer-activity .avatar canvas").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("data-trick"))), { timeout: 8000 }).toEqual(Array(4).fill("twirl"));
  await composer.locator("textarea").fill("Fixture reply: 完成整理");
  await composer.getByRole("button", { name: "优先发送", exact: true }).click();
  await expect(page.locator(".transcript article.assistant").last()).toContainText("完成整理");
  await expect(page.locator(".queued-chat-prompts")).toHaveCount(0);
  await expect(page.locator(".transcript article.user").filter({hasText:"完成整理"})).toHaveCount(1);
  await expect(activity).toHaveCount(0);
  await expect(header.locator(".avatar")).toHaveAttribute("data-state", "success");
  await expect(profile).toHaveAttribute("data-state", "success");
  await expect(row).toHaveAttribute("data-state", "success");
  await expect(row).toHaveAttribute("data-state", "idle");
  expect(await composer.boundingBox()).toEqual(before);
  await page.mouse.move(1, 1);
  const resting = header.locator("canvas[data-ready]");
  await expect(resting).toBeVisible();
  // A stopped task must not leave a continuous render loop behind.
  const frames = await resting.evaluate(async (canvas: HTMLCanvasElement) => {
    const samples = new Set<string>();
    for (let i = 0; i < 16; i++) {
      await new Promise(requestAnimationFrame);
      samples.add(canvas.toDataURL());
    }
    return samples.size;
  });
  expect(frames).toBe(1);
});
