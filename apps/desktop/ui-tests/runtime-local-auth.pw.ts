import type { ProviderProfile } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("finds and imports a local runtime authorization after temporary failures", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const id = "codex-app-server";
  const profiles = await request.get("/api/providers");
  await expect(profiles).toBeOK();
  const { providers } = await profiles.json() as { providers: ProviderProfile[] };
  const codexProfile = providers.find((runner) => runner.id === id)!;
  let imported = false;
  const configured = () => ({ ...codexProfile, isolationMode: "l1-home", status: imported ? "ready" : "auth_required" });
  await page.route("**/api/providers", (route) => route.fulfill({ json: {
    providers: providers.map((runner) => runner.id === id ? configured() : runner),
  } }));
  let reads = 0;
  await page.route("**/api/providers/local-auth", (route) => ++reads === 1
    ? route.fulfill({ status: 503 }) : route.fulfill({ json: { providerIds: [id] } }));
  const importEndpoint = `**/api/providers/${id}/import`;
  let attempts = 0;
  await page.route(importEndpoint, (route) => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { message: "本机授权文件暂时无法读取" } });
    imported = true;
    return route.fulfill({ json: { provider: configured() } });
  });
  await page.goto("/#providers");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const codex = settings.locator(".provider-row").filter({ has: page.getByRole("link", { name: /^Codex/u }) });
  const prepare = codex.getByRole("button", { name: "导入本机授权", exact: true });
  await expect(codex.getByRole("button", { name: "连接 Codex", exact: true })).toBeVisible();
  await expect(prepare).toHaveCount(0);
  await settings.getByRole("button", { name: "刷新运行时", exact: true }).click();
  await prepare.click();
  const alert = settings.getByRole("alert");
  await expect(alert).toContainText("本机授权文件暂时无法读取");
  await alert.getByRole("button", { name: "关闭提示", exact: true }).click();
  await prepare.click();
  await expect(codex.getByRole("status")).toHaveText("已导入本机授权。");
  await expect(codex.getByRole("link", { name: /Codex.*可用/u })).toBeVisible();
  await expect(codex.getByRole("button", { name: "更新本机授权", exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  await page.goto("/#providers/removed-runtime-fixture");
  const missing = page.getByRole("dialog", { name: "找不到这条记录", exact: true });
  await expect(missing.getByText("该记录可能已被移除。", { exact: true })).toBeVisible();
  await missing.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(missing).toBeHidden();
  await page.screenshot({ path: info.outputPath("local-runtime-authorization.png"), animations: "disabled" });
  await page.unrouteAll({ behavior: "wait" });
});
