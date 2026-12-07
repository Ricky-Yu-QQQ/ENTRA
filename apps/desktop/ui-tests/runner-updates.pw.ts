import { expect, test } from "@playwright/test";
import type { ProviderProfile, RunnerUpdate } from "@entra/contracts";

test("reminds about a newer runtime and downloads from the workbench", async ({ page, request }, info) => {
  const current = await request.get("/api/providers");
  expect(current.ok()).toBe(true);
  const { providers } = await current.json() as { providers: ProviderProfile[] };
  let openCodeVersion = "2.4.4";
  let phase: RunnerUpdate["phase"] = "idle";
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
        ...(phase === "downloading" ? { downloadedBytes: 1024 ** 2, totalBytes: 2 * 1024 ** 2 } : {}) },
    ],
  } }));
  await page.route("**/api/providers/opencode-acp/install", (route) => {
    expect(route.request().method()).toBe("POST");
    requested++;
    phase = "downloading";
    return route.fulfill({ status: 202, json: { accepted: true } });
  });

  await page.goto("/#chat");
  const reminder = page.locator(".toast").filter({ hasText: "OpenCode 2.4.5 可更新" });
  await expect(reminder).toBeVisible();
  await page.screenshot({ path: info.outputPath("runtime-update-reminder.png") });
  await reminder.getByRole("button", { name: "更新", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settings.getByText("正在下载 1.0 MiB / 2.0 MiB…", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("runtime-download-progress.png") });
  expect(requested).toBe(1);
  openCodeVersion = "2.4.5";
  phase = "idle";
  await expect(settings.getByText("2.4.5", { exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);

  await settings.getByRole("dialog", { name: "OpenCode", exact: true }).getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings.getByRole("button", { name: "安装 Codex", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "安装 Grok", exact: true })).toBeVisible();
});
