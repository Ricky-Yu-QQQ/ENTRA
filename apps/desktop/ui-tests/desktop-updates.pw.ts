import { expect, test } from "@playwright/test";

test("shows desktop download progress, opens the release after a 403 and allows retry", async ({ page }, info) => {
  const download = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<string>();
  await page.exposeFunction("finishDesktopDownload", () => download.promise);
  await page.exposeFunction("recordDesktopRelease", (url: string) => opened.resolve(url));
  await page.addInitScript(() => {
    let attempts = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        async invoke(command: string, args: { path: string; method: string; version: string; url: string }) {
          if (command === "connection_info") return [3192, true];
          if (command === "plugin:app|version") return "1.0.0";
          if (command === "api_request") {
            const response = await fetch(args.path, { method: args.method });
            return { status: response.status, body: await response.text() };
          }
          if (command === "desktop_update_check") return { status: "available", version: "1.0.1", canInstall: true };
          if (command === "desktop_update_install") {
            if (++attempts === 1) {
              await (window as Window & { finishDesktopDownload: () => Promise<void> }).finishDesktopDownload();
              throw "Download request failed with status: 403 Forbidden";
            }
            throw new Error(`Signature rejected for ${args.version}`);
          }
          if (command === "plugin:opener|open_url") {
            await (window as Window & { recordDesktopRelease: (url: string) => Promise<void> }).recordDesktopRelease(args.url);
          }
        },
      },
    });
  });

  await page.goto("/#desktop-updates");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(settings.getByText("1.0.1 可更新", { exact: true })).toBeVisible();
  const install = settings.getByRole("button", { name: "更新并重启", exact: true });
  await install.click();
  const progress = settings.getByRole("progressbar", { name: "更新下载进度" });
  await expect(progress).toBeVisible();
  await expect(progress).toHaveJSProperty("position", -1);
  await page.screenshot({ path: info.outputPath("desktop-update-download.png") });
  download.resolve();

  const alert = settings.getByRole("alert");
  const release = settings.getByRole("button", { name: "查看发行版", exact: true });
  await expect(alert).toContainText("可能触发了访问限流");
  await expect(alert).toContainText("403 Forbidden");
  await page.screenshot({ path: info.outputPath("desktop-update-rate-limit.png") });
  await release.click();
  await expect(opened.promise).resolves.toBe("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest");
  await expect(install).toBeEnabled();
  await install.click();
  await expect(alert).toContainText("Signature rejected for 1.0.1");
  await expect(release).toBeHidden();
});
