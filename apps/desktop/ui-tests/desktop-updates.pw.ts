import type { DesktopUpdateCheck, DesktopUpdateProgress } from "../src/api.js";
import { expect, test } from "./fixtures.js";

test("shows desktop download progress, opens the release after a 403 and allows retry", async ({ page }, info) => {
  const download = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<string>();
  await page.exposeFunction("finishDesktopDownload", () => download.promise);
  await page.exposeFunction("recordDesktopRelease", (url: string) => opened.resolve(url));
  await page.addInitScript(() => {
    let attempts = 0;
    let restartAttempts = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        async invoke(command: string, args: { path: string; method: string; version: string; url: string }) {
          if (command === "connection_info") return [3192, true];
          if (command === "plugin:app|version") return "1.0.0";
          if (command === "connect") return { version: "0.9.0", canRestart: true, restartError: "local-daemon-busy" };
          if (command === "restart_daemon") {
            if (++restartAttempts === 1) throw "local-daemon-busy";
            return { version: "1.0.0", canRestart: false, restartError: null };
          }
          if (command === "api_request") {
            const response = await fetch(args.path, { method: args.method });
            return { status: response.status, body: await response.text() };
          }
          if (command === "desktop_update_check") return { status: "available", version: "1.0.1", canInstall: true };
          if (command === "desktop_update_install") {
            if (++attempts === 1) {
              await (window as unknown as { finishDesktopDownload: () => Promise<void> }).finishDesktopDownload();
              throw "Download request failed with status: 403 Forbidden";
            }
            if (attempts === 2) throw "error sending request for url (https://example.invalid/download?token=secret)";
            if (attempts === 3) throw "Update signature verification failed";
            throw new Error(`Signature rejected for ${args.version}`);
          }
          if (command === "plugin:opener|open_url") {
            await (window as unknown as { recordDesktopRelease: (url: string) => Promise<void> }).recordDesktopRelease(args.url);
          }
        },
      },
    });
  });

  await page.goto("/#chat");
  const versionNotice = page.locator(".sidebar .update-notice");
  await expect(versionNotice).toContainText("版本不一致");
  await versionNotice.getByRole("button", { name: "查看版本" }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settings.getByText("桌面端 1.0.0", { exact: true })).toBeVisible();
  await expect(settings.getByText("本机守护进程 0.9.0", { exact: true })).toBeVisible();
  const restart = settings.getByRole("button", { name: "重启守护进程", exact: true });
  await restart.click();
  await expect(settings.getByText("本机仍有任务或对话在运行。请完成或取消后重试。", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-daemon-busy.png") });
  await restart.click();
  await expect(settings.getByText("本机守护进程 1.0.0", { exact: true })).toBeVisible();
  await expect(restart).toHaveCount(0);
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
  await page.setViewportSize({ width: 390, height: 844 });
  const selected = settings.getByRole("button", { name: "桌面更新", exact: true });
  await expect(selected).toBeInViewport({ ratio: 1 });
  const close = settings.locator(".workspace-settings-close");
  const tab = (await selected.boundingBox())!;
  expect(tab.x + tab.width).toBeLessThanOrEqual((await close.boundingBox())!.x);
  expect(await settings.locator(".workspace-settings-content").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("desktop-update-error-narrow.png") });
  await release.click();
  await expect(opened.promise).resolves.toBe("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest");
  await expect(install).toBeEnabled();
  await install.click();
  await expect(alert).toContainText("下载失败");
  await expect(alert).not.toContainText("secret");
  await expect(progress).toBeHidden();
  await install.click();
  await expect(alert).toContainText("验签失败");
  await install.click();
  await expect(alert).toContainText("更新安装失败");
  await expect(alert).toContainText("Signature rejected for 1.0.1");
  await expect(release).toBeHidden();
});

test("checks releases automatically, remembers dismissal, and reports every install phase", { tag: "@fresh-daemon" }, async ({ page }, info) => {
  type CheckResult = DesktopUpdateCheck | { error: string };
  const checks: CheckResult[] = [
    { status: "available", version: "1.1.0", canInstall: false },
    { status: "available", version: "1.1.0", canInstall: false },
    { error: "Manifest request timed out" },
    { status: "releaseUnavailable" },
    { status: "current" },
    { status: "available", version: "1.2.0", canInstall: true },
  ];
  let checkCount = 0;
  const started = Promise.withResolvers<string>();
  const finished = Promise.withResolvers<void>();
  await page.exposeFunction("nextDesktopCheck", () => {
    checkCount++;
    return checks.shift() ?? { status: "current" };
  });
  await page.exposeFunction("installTestVersion", (version: string) => {
    started.resolve(version);
    return finished.promise;
  });
  await page.addInitScript(() => {
    const testWindow = window as unknown as {
      nextDesktopCheck: () => Promise<CheckResult>;
      installTestVersion: (version: string) => Promise<void>;
      desktopInstallProgress?: (progress: DesktopUpdateProgress) => void;
    };
    let callbackId = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => ++callbackId,
        async invoke(command: string, args: {
          path: string; method: string; version: string; progress: { onmessage(progress: DesktopUpdateProgress): void };
          frames?: { onmessage(frame: string): void };
        }) {
          switch (command) {
            case "connection_info": return [Number(location.port), true];
            case "plugin:app|version": return "1.0.0";
            case "connect": return { version: "1.0.0", canRestart: false, restartError: null };
            case "api_request": {
              const response = await fetch(args.path, { method: args.method });
              return { status: response.status, body: await response.text() };
            }
            case "stream_events":
              args.frames?.onmessage(JSON.stringify({ type: "journal", journalGeneration: "test", maxSeq: 0 }));
              return new Promise(() => {});
            case "close_stream": return;
            case "desktop_update_check": {
              const result = await testWindow.nextDesktopCheck();
              if ("error" in result) throw result.error;
              return result;
            }
            case "plugin:opener|open_url": throw "Browser handler unavailable";
            case "desktop_update_install": {
              testWindow.desktopInstallProgress = (progress) => args.progress.onmessage(progress);
              await testWindow.installTestVersion(args.version);
              throw "local-daemon-busy";
            }
          }
        },
      },
    });
  });

  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#chat");
  await expect(page.getByRole("button", { name: "打开工作区导航", exact: true })).toBeVisible();
  expect(checkCount).toBe(0);
  await page.clock.fastForward(12_000);
  const reminder = page.locator(".toast").filter({ hasText: /^ENTRA 1\.1\.0 可更新/u });
  await expect(reminder).toBeVisible();
  await page.setViewportSize({ width: 650, height: 600 });
  await expect(page.locator(".sidebar .update-notice")).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-update-sidebar.png") });
  await reminder.getByRole("button", { name: "关闭桌面更新提醒", exact: true }).click();
  await expect(reminder).toHaveCount(0);
  expect(await page.locator(".workspace-account").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole("button", { name: "打开工作区导航", exact: true })).toBeVisible();
  await page.clock.fastForward(12_000);
  await expect.poll(() => checkCount).toBe(2);
  await expect(reminder).toHaveCount(0);

  await page.setViewportSize({ width: 990, height: 865 });
  await page.getByRole("button", { name: "有可用更新，点击升级", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settings.getByRole("heading", { name: "桌面更新", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "查看发行版", exact: true }).click();
  await expect(settings.getByRole("alert")).toContainText("无法打开发布页面。 Browser handler unavailable");
  const check = settings.getByRole("button", { name: "检查更新", exact: true });
  await check.click();
  await expect(settings.getByRole("alert")).toContainText("检查更新失败。 Manifest request timed out");
  await check.click();
  await expect(settings.getByText("暂未获取到桌面发布清单", { exact: true })).toBeVisible();
  await expect(settings.getByRole("alert")).toHaveCount(0);
  await check.click();
  await expect(settings.getByText("当前已是最新版本", { exact: true })).toBeVisible();
  await check.click();
  const install = settings.getByRole("button", { name: "更新并重启", exact: true });
  await install.click();
  await expect(started.promise).resolves.toBe("1.2.0");
  await expect(check).toBeDisabled();
  await expect(install).toBeDisabled();
  const sendProgress = (progress: DesktopUpdateProgress) => page.evaluate((phase) => {
    (window as unknown as { desktopInstallProgress: (value: DesktopUpdateProgress) => void }).desktopInstallProgress(phase);
  }, progress);
  await sendProgress({ phase: "downloading", percent: 42 });
  await expect(settings.getByRole("progressbar", { name: "更新下载进度" })).toHaveJSProperty("value", 42);
  await expect(settings.getByText("42%", { exact: true })).toBeVisible();
  await sendProgress({ phase: "verifying" });
  await expect(settings.getByText("正在校验更新签名…", { exact: true })).toBeVisible();
  await sendProgress({ phase: "installing" });
  await expect(settings.getByText("正在安装，即将重启 ENTRA…", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-update-installing.png"), animations: "disabled" });
  finished.resolve();
  await expect(settings.getByRole("alert")).toHaveText("本机仍有任务或对话在运行。请完成或取消后重试。");
  await expect(install).toBeEnabled();
});
