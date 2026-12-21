import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

async function interactive(page: Page) {
  await expect(page.locator(".shell")).toBeVisible();
  await expect(page.locator(".entra-launch")).toHaveCount(0, { timeout: 1500 });
  await expect(page.locator("#root")).toHaveJSProperty("inert", false);
}

test.describe("开屏", { tag: "@launch" }, () => {
  test.use({ viewport: { width: 480, height: 360 } });

  test("首次启动时并行恢复工作区，动画收尾后释放画布，刷新不重播", async ({ page }) => {
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 1000);
    await page.goto("/");
    await page.clock.runFor(32);
    await expect(page.locator(".entra-launch canvas")).toBeVisible();
    await expect(page.locator(".shell")).toBeAttached();
    await expect(page.locator("#root")).toHaveJSProperty("inert", true);
    await page.clock.fastForward(3100);
    await expect(page.locator(".entra-launch svg")).toHaveCSS("opacity", "1");
    await page.clock.fastForward(700);
    await page.clock.resume();
    await interactive(page);
    await page.reload();
    await interactive(page);
    await page.getByRole("button", { name: "打开工作区导航" }).click();
    await expect(page.getByRole("dialog", { name: "工作区", exact: true })).toBeVisible();
  });

  for (const via of ["点击", "Escape", "切换减少动态效果"]) {
    test(via + "可以提前结束开屏", async ({ page }) => {
      // Keep autoplay from removing the button while Playwright checks click stability.
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 1000);
      await page.goto("/");
      await page.clock.runFor(32);
      const skip = page.getByRole("button", { name: "跳过开屏动画" });
      await expect(skip).toBeVisible();
      if (via === "点击") await skip.click();
      else if (via === "Escape") await page.keyboard.press("Escape");
      else await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(skip).toHaveCount(0);
      await page.clock.resume();
      await interactive(page);
    });
  }

  for (const mode of ["系统减少动态效果", "应用减少动态效果", "无 WebGL 2"]) {
    test(mode + "可直接进入工作区", async ({ page }) => {
      if (mode === "系统减少动态效果") await page.emulateMedia({ reducedMotion: "reduce" });
      if (mode === "应用减少动态效果") await page.addInitScript(() => localStorage.setItem("entra.reduceMotion", "1"));
      if (mode === "无 WebGL 2") await page.addInitScript(() => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
          value(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
            return type === "webgl2" ? null : Reflect.apply(getContext, this, [type, ...args]);
          },
        });
      });
      await page.goto("/");
      await interactive(page);
    });
  }

  test("首次连接失败时立即显示登录，重试成功后不再播放", async ({ page }) => {
    await page.route("**/api/agents", (route) => route.fulfill({ status: 503 }), { times: 1 });
    await page.goto("/");
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator(".entra-launch")).toHaveCount(0, { timeout: 1500 });
    await page.locator(".login button.primary").click();
    await interactive(page);
  });
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test("慢连接保留末帧并在窗口变化后重绘 " + reducedMotion, { tag: "@launch" }, async ({ page }, info) => {
    await page.setViewportSize({ width: 680, height: 480 });
    await page.emulateMedia({ reducedMotion });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    await page.route("**/api/agents", async route => { await gate; await route.continue(); }, { times: 1 });
    await page.goto("/");
    const still = page.locator(".entra-launch[data-settled=true]");
    try {
      await expect(still).toBeVisible({ timeout: 9000 });
      await expect(still.locator("svg")).toHaveCSS("opacity", "1");
      await expect(page.locator(".workspace-startup img, .workspace-startup svg")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("launch-still.png") });
      await page.setViewportSize({ width: 520, height: 540 });
      await expect(still.locator("canvas")).toHaveJSProperty("width", 520);
      await expect(still).toBeVisible();
    } finally {
      resume();
    }
    await interactive(page);
  });
}
