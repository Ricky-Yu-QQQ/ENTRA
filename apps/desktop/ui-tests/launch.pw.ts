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
    await page.goto("/");
    await expect(page.locator(".entra-launch canvas")).toBeVisible();
    await expect(page.locator(".shell")).toBeAttached();
    await expect(page.locator("#root")).toHaveJSProperty("inert", true);
    await page.waitForFunction(() => document.querySelector<SVGElement>(".entra-launch svg")?.style.opacity === "1");
    await interactive(page);
    await page.reload();
    await interactive(page);
    await page.getByRole("button", { name: "打开工作区导航" }).click();
    await expect(page.getByRole("dialog", { name: "工作区", exact: true })).toBeVisible();
  });

  for (const via of ["点击", "Escape", "切换减少动态效果"]) {
    test(via + "可以提前结束开屏", async ({ page }) => {
      await page.goto("/");
      const skip = page.getByRole("button", { name: "跳过开屏动画" });
      await expect(skip).toBeVisible();
      if (via === "点击") await skip.click();
      else if (via === "Escape") await page.keyboard.press("Escape");
      else await page.emulateMedia({ reducedMotion: "reduce" });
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
