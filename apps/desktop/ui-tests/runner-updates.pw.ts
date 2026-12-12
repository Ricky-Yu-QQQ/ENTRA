import { expect, test } from "./fixtures.js";
import type { ProviderProfile, RunnerUpdate } from "@entra/contracts";

test("follows runtime install progress and retries a failed download", async ({ page, request }, info) => {
  const current = await request.get("/api/providers");
  expect(current.ok()).toBe(true);
  const { providers } = await current.json() as { providers: ProviderProfile[] };
  let openCodeVersion = "2.4.4";
  let phase: RunnerUpdate["phase"] = "idle";
  let transferred = false;
  let expectedBytes = false;
  let requested = 0;
  await page.route("**/api/providers", (route) => route.fulfill({ json: {
    providers: providers.map((provider) => provider.id === "opencode-acp"
      ? { ...provider, status: "ready", version: openCodeVersion }
      : provider.id === "codex-app-server" || provider.id === "grok-acp"
        ? { ...provider, status: "unavailable", diagnostic: "executable_missing" } : provider),
  } }));
  await page.route("**/api/providers/updates", (route) => route.fulfill({ json: {
    updates: [
      { id: "codex-app-server", supported: true, latestVersion: "0.174.0", updateAvailable: false, phase: "idle" },
      { id: "grok-acp", supported: true, latestVersion: "1.0.104", updateAvailable: false, phase: "idle" },
      { id: "opencode-acp", supported: true, latestVersion: "2.4.5", updateAvailable: openCodeVersion === "2.4.4", phase,
        ...(phase === "downloading" && transferred ? { downloadedBytes: 1024 ** 2 } : {}),
        ...(phase === "downloading" && expectedBytes ? { totalBytes: 2 * 1024 ** 2 } : {}),
        ...(phase === "failed" ? { error: "运行时下载暂时中断" } : {}) },
    ],
  } }));
  await page.route("**/api/providers/opencode-acp/install", (route) => {
    expect(route.request().method()).toBe("POST");
    requested++;
    phase = "checking";
    return route.fulfill({ status: 202, json: { accepted: true } });
  });

  await page.goto("/#chat");
  const reminder = page.locator(".toast").filter({ hasText: "OpenCode 2.4.5 可更新" });
  await expect(reminder).toBeVisible();
  await page.screenshot({ path: info.outputPath("runtime-update-reminder.png") });
  await reminder.getByRole("button", { name: "更新", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const detail = page.getByRole("dialog", { name: "OpenCode", exact: true });
  await expect(detail.getByRole("status")).toHaveText("正在查询官方版本…");
  phase = "downloading";
  await expect(detail.getByRole("status")).toHaveText("正在下载…");
  const bar = detail.getByRole("progressbar", { name: "更新下载进度" });
  await expect(bar).toHaveJSProperty("position", -1);
  transferred = true;
  await expect(detail.getByRole("status")).toHaveText("正在下载 1.0 MiB…");
  expectedBytes = true;
  await expect(detail.getByRole("status")).toHaveText("正在下载 1.0 MiB / 2.0 MiB…");
  await expect(bar).toHaveJSProperty("value", 50);
  await page.screenshot({ path: info.outputPath("runtime-download-progress.png") });
  expect(requested).toBe(1);
  phase = "failed";
  await expect(detail.getByRole("alert")).toHaveText("运行时下载暂时中断");
  await expect(bar).toHaveCount(0);
  await expect(detail.getByText("2.4.4", { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "更新 OpenCode" }).click();
  await expect(detail.getByRole("status")).toHaveText("正在查询官方版本…");
  expect(requested).toBe(2);
  phase = "applying";
  await expect(detail.getByRole("status")).toHaveText("正在安装并检查运行时…");
  openCodeVersion = "2.4.5";
  phase = "idle";
  await expect(settings.getByText("2.4.5", { exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);

  await detail.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings.getByRole("button", { name: "安装 Codex", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "安装 Grok", exact: true })).toBeVisible();
});

test("keeps runtime updates clear of drafts and dismisses only the current version", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: {
    name: "设计助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(added).toBeOK();
  let latestVersion = "2.4.5";
  await page.route("**/api/providers/updates", (route) => route.fulfill({ json: {
    updates: [{ id: "opencode-acp", supported: true, latestVersion, updateAvailable: true, phase: "idle" }],
  } }));
  await page.goto("/#chat");
  const editor = page.locator(".composer textarea");
  const draft = "整理本周进展\n列出待办事项\n准备明天的会议";
  await editor.fill(draft);
  const notice = page.locator(".sidebar .update-notice");
  await expect(notice).toContainText("OpenCode 2.4.5");
  const rect = (await notice.boundingBox())!;
  expect(rect.x + rect.width).toBeLessThanOrEqual((await editor.boundingBox())!.x);
  await page.screenshot({ path: info.outputPath("runtime-update-draft.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  const back = page.getByRole("button", { name: "返回对话列表", exact: true });
  await back.click();
  await page.getByRole("button", { name: "设计助手", exact: true }).click();
  await expect(editor).toHaveValue(draft);
  await expect(page.locator(".update-notice")).toHaveCount(0);
  await back.click();
  await notice.getByRole("button", { name: "关闭更新提醒" }).click();
  await page.reload();
  await expect(page.locator(".sidebar-agent")).toBeVisible();
  await expect(notice).toHaveCount(0);
  latestVersion = "2.4.6";
  await page.reload();
  await expect(notice).toContainText("OpenCode 2.4.6");
});
