import { expect, test } from "@playwright/test";

test("shows indeterminate desktop download progress and allows retry after rejection", async ({ page }, info) => {
  const download = Promise.withResolvers<void>();
  await page.exposeFunction("finishDesktopDownload", () => download.promise);
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        async invoke(command: string, args: { path: string; method: string; version: string }) {
          if (command === "connection_info") return [3192, true];
          if (command === "plugin:app|version") return "1.0.0";
          if (command === "api_request") {
            const response = await fetch(args.path, { method: args.method });
            return { status: response.status, body: await response.text() };
          }
          if (command === "desktop_update_check") return { status: "available", version: "1.0.1", canInstall: true };
          if (command === "desktop_update_install") {
            await (window as Window & { finishDesktopDownload?: () => Promise<void> }).finishDesktopDownload?.();
            throw new Error(`Signature rejected for ${args.version}`);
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

  await expect(settings.getByRole("alert")).toContainText("Signature rejected for 1.0.1");
  await expect(install).toBeEnabled();
});
