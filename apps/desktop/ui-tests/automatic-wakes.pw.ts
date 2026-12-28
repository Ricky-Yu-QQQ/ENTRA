import { expect, test } from "./fixtures.js";
import type { Locator, Page } from "@playwright/test";

const openSettings = (page: Page) =>
  page
    .locator(".workspace-account")
    .getByRole("button", { name: "设置", exact: true })
    .click();

const settingsDialog = (page: Page) =>
  page.getByRole("dialog", { name: "设置", exact: true });

async function expectComposerClean(dock: Locator) {
  await expect(
    dock.getByRole("button", { name: "自动唤醒设置" }),
  ).toHaveCount(0);
  await expect(dock.getByLabel("每周期自动唤醒上限")).toHaveCount(0);
  await expect(dock.locator(".wake-controls")).toHaveCount(0);
}

test("preserves existing wake limit, saves in settings, and hides entry above all chat composers", async ({
  page,
  request,
}) => {
  await expect(
    await request.post("/api/automatic-wakes", { data: { limit: 7 } }),
  ).toBeOK();

  const bot = await request.post("/api/agents", {
    data: {
      name: "唤醒测试",
      greetingLanguage: "zh-CN",
      avatarId: "iris",
      providerId: "codex-app-server",
      modelName: "codex-fast",
    },
  });
  await expect(bot).toBeOK();
  const { agent, conversation } = await bot.json();

  const secondBot = await request.post("/api/agents", {
    data: {
      name: "群聊测试",
      greetingLanguage: "zh-CN",
      avatarId: "ocean",
      providerId: "codex-app-server",
      modelName: "codex-fast",
    },
  });
  await expect(secondBot).toBeOK();
  const { agent: peerAgent } = await secondBot.json();

  const sideRes = await request.post(
    `/api/conversations/${conversation.id}/side-threads`,
    { data: { title: "已有工作区" } },
  );
  await expect(sideRes).toBeOK();
  const { conversation: sideThread } = await sideRes.json();

  const channelRes = await request.post("/api/channels", {
    data: { title: "唤醒核查群", memberIds: [agent.id, peerAgent.id] },
  });
  await expect(channelRes).toBeOK();
  const { channel } = await channelRes.json();

  // Main chat: no automatic wake settings entry or placeholder above composer
  await page.goto("/#chat/" + conversation.id);
  const chatDock = page.locator(".chat-dock");
  await expect(chatDock.locator(".composer")).toBeVisible();
  await expectComposerClean(chatDock);
  await expect
    .poll(() =>
      chatDock.locator("> *").evaluateAll((nodes) =>
        nodes
          .filter((el) => {
            const style = getComputedStyle(el);
            return (
              style.display !== "none" && el.getBoundingClientRect().height > 0
            );
          })
          .map((el) => el.className),
      ),
    )
    .toEqual(["composer"]);
  await page.screenshot({ path: "build/issue-375-chat-dark.png", animations: "disabled" });

  // Open Settings: existing limit (7) is shown immediately with no horizontal overflow
  await openSettings(page);
  const dialog = settingsDialog(page);
  const limitInput = dialog.getByLabel("每周期自动唤醒上限");
  await expect(limitInput).toHaveValue("7");
  expect(
    await dialog
      .locator(".workspace-settings-content")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({ path: "build/issue-375-settings-dark.png", animations: "disabled" });

  // Light theme screenshots for Settings and Chat
  await dialog.getByRole("radio", { name: "浅色" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.screenshot({ path: "build/issue-375-settings-light.png", animations: "disabled" });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.screenshot({ path: "build/issue-375-chat-light.png", animations: "disabled" });

  // Reopen Settings, switch back to dark theme, update & save limit to 4
  await openSettings(page);
  await dialog.getByRole("radio", { name: "深色" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await limitInput.fill("4");
  await dialog.getByRole("button", { name: "保存上限" }).click();
  await expect(dialog.getByText("已保存自动唤醒上限。")).toBeVisible();
  await expect
    .poll(
      async () =>
        (await (await request.get("/api/automatic-wakes")).json()).limit,
    )
    .toBe(4);

  // Reopen Settings -> echoes saved value
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toBeHidden();
  await openSettings(page);
  await expect(limitInput).toHaveValue("4");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Reload page and reopen Settings -> still echoes saved value
  await page.reload();
  await expect(chatDock.locator(".composer")).toBeVisible();
  await openSettings(page);
  await expect(limitInput).toHaveValue("4");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Existing workspace (side thread)
  await page.goto("/#chat/" + sideThread.id);
  await expect(chatDock.locator(".composer")).toBeVisible();
  await expectComposerClean(chatDock);

  // Workspace draft (#chat/new/<agentId>)
  await page.goto("/#chat/new/" + agent.id);
  await expect(chatDock.locator(".composer")).toBeVisible();
  await expectComposerClean(chatDock);

  // Group chat (#channels/<channelId>)
  await page.goto("/#channels/" + channel.id);
  const channelDock = page.locator(".channels-page .chat-dock");
  await expect(channelDock.locator(".channel-compose")).toBeVisible();
  await expectComposerClean(channelDock);
});

test("handles load retry, save/control errors, late events, and paused chain recovery", async ({
  page,
  request,
}) => {
  const bot = await request.post("/api/agents", {
    data: {
      name: "唤醒恢复测试",
      greetingLanguage: "zh-CN",
      avatarId: "iris",
      providerId: "codex-app-server",
      modelName: "codex-fast",
    },
  });
  await expect(bot).toBeOK();
  const { conversation } = await bot.json();

  let failGet = false;
  let failSave = false;
  let failControl = false;
  let paused = true;

  await page.route("**/api/automatic-wakes", async (route) => {
    if (route.request().method() === "POST") {
      if (failSave) {
        return route.fulfill({ status: 500, json: { error: "save failed" } });
      }
      return route.fulfill({
        json: { limit: route.request().postDataJSON().limit, paused: [] },
      });
    }
    if (failGet) {
      return route.fulfill({ status: 500, json: { error: "load failed" } });
    }
    return route.fulfill({
      json: {
        limit: 4,
        late: [{ cycle: 1, event: "late-event", parent: "parent-event" }],
        paused: paused
          ? [
              {
                chain: "root",
                cycle: 1,
                used: 4,
                cap: 4,
                pending: 1,
                summary: ["复核结果"],
                history: ["1 · 4"],
              },
            ]
          : [],
      },
    });
  });

  await page.route("**/api/automatic-wakes/control", (route) => {
    if (failControl) {
      return route.fulfill({ status: 500, json: { error: "control failed" } });
    }
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ chain: "root", cycle: 1 });
    expect(["continue", "stop"]).toContain(body.action);
    paused = false;
    return route.fulfill({ json: { cycle: 2 } });
  });

  await page.goto("/#chat/" + conversation.id);
  const chatDock = page.locator(".chat-dock");
  await expect(chatDock.locator(".composer")).toBeVisible();

  // Open Settings: first GET fails -> retry succeeds and shows paused chain + late event
  failGet = true;
  await openSettings(page);
  const dialog = settingsDialog(page);
  await expect(dialog.getByText("无法读取自动唤醒配置。")).toBeVisible();
  failGet = false;
  await dialog.getByRole("button", { name: "重试", exact: true }).click();
  await expect(dialog.getByLabel("每周期自动唤醒上限")).toHaveValue("4");
  await expect(dialog.getByText(/parent-event → late-event/u)).toBeVisible();
  await expect(dialog.getByText("自动唤醒已达上限")).toBeVisible();

  // Save error restores draft to server value (4)
  failSave = true;
  await dialog.getByLabel("每周期自动唤醒上限").fill("6");
  await dialog.getByRole("button", { name: "保存上限" }).click();
  await expect(dialog.getByText("操作未确认，请刷新后核对。")).toBeVisible();
  await expect(dialog.getByLabel("每周期自动唤醒上限")).toHaveValue("4");
  failSave = false;

  // Stop paused chain from Settings
  await dialog.getByRole("button", { name: "停止自动链" }).click();
  await expect(dialog.getByText("自动唤醒已达上限")).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Re-enable paused mock and reload to verify chat banner shows ONLY paused alert (no settings entry)
  paused = true;
  await page.reload();
  await expect(chatDock.getByText("自动唤醒已达上限")).toBeVisible();
  await expect(
    chatDock.getByRole("button", { name: "自动唤醒设置" }),
  ).toHaveCount(0);
  await expect(chatDock.getByLabel("每周期自动唤醒上限")).toHaveCount(0);
  await chatDock.getByText("查看记录").click();
  await expect(chatDock.getByText("复核结果")).toBeVisible();
  await page.screenshot({ path: "build/automatic-wakes.png", animations: "disabled" });

  // Control error in chat banner shows alert, then retry succeeds and removes banner
  failControl = true;
  await chatDock.getByRole("button", { name: "继续自动链" }).click();
  await expect(chatDock.getByText("操作未确认，请刷新后核对。")).toBeVisible();
  failControl = false;
  await chatDock.getByRole("button", { name: "继续自动链" }).click();
  await expect(chatDock.locator(".wake-controls")).toHaveCount(0);
});
