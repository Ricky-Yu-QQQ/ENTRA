import type { ProviderProfile } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("checks a runtime and recovers from an invalid CLI path", async ({ page }, info) => {
  const selectedPath = "/fixture/bin/codex";
  let command: string | null = null;
  let checks = 0;
  const submitted: Array<string | null> = [];
  await page.route("**/api/providers", async (route) => {
    const response = await route.fetch();
    const { providers }: { providers: ProviderProfile[] } = await response.json();
    await route.fulfill({ response, json: { providers: providers.map((runner) => runner.id === "codex-app-server"
      ? { ...runner, command: command ?? "codex", executableSource: command ? "configured" : "path" }
      : runner) } });
  });
  await page.route("**/api/providers/local-auth", (route) => route.fulfill({ json: { providerIds: [] } }));
  await page.route("**/api/providers/codex-app-server/check", async (route) => {
    expect(route.request().method()).toBe("POST");
    if (++checks === 1) return route.fulfill({ status: 404 });
    await route.fulfill({ json: { provider: { id: "codex-app-server", status: "ready" } } });
  });
  await page.route("**/api/providers/codex-app-server/executable", async (route) => {
    expect(route.request().method()).toBe("PATCH");
    const { command: requested } = route.request().postDataJSON();
    submitted.push(requested);
    if (requested !== null && requested !== selectedPath) return route.fulfill({ status: 422 });
    command = requested;
    await route.fulfill({ status: 204 });
  });

  await page.goto("/#providers");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("searchbox", { name: "搜索运行时" }).fill("codex");
  await settings.getByRole("link", { name: /^Codex/u }).click();
  const details = page.getByRole("dialog", { name: "Codex", exact: true });
  await expect(details.getByText("守护进程 PATH", { exact: true })).toBeVisible();
  const check = details.getByRole("button", { name: "检查 Codex", exact: true });
  await check.click();
  await expect(page.getByText("请升级工作区的 ENTRA 守护进程后再连接运行时。")).toBeVisible();
  const retry = page.waitForResponse((response) => response.url().endsWith("/codex-app-server/check") && response.ok());
  await check.click();
  await retry;

  const configure = details.getByRole("button", { name: "配置 CLI", exact: true });
  await configure.click();
  const editor = page.getByRole("dialog", { name: "配置 Codex CLI" });
  const path = editor.getByRole("textbox", { name: "守护进程主机上的可执行文件路径" });
  const save = editor.getByRole("button", { name: "保存并检查" });
  await expect(save).toBeDisabled();
  await path.fill("/fixture/missing/codex");
  await save.click();
  await expect(editor.getByRole("alert")).toHaveText("请选择守护进程主机上的有效可执行文件。");
  await path.fill(selectedPath);
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await save.click();
  await expect(editor).toBeHidden();
  await expect(details.getByText("指定的可执行文件", { exact: true })).toBeVisible();
  await expect(details.locator(".runner-command")).toContainText(selectedPath);
  await page.screenshot({ path: info.outputPath("configured-runtime.png") });
  await configure.click();
  await expect(path).toHaveValue(selectedPath);
  await editor.getByRole("button", { name: "恢复自动查找" }).click();
  await expect(editor).toBeHidden();
  await expect(details.getByText("守护进程 PATH", { exact: true })).toBeVisible();
  expect(submitted).toEqual(["/fixture/missing/codex", selectedPath, null]);
});

test("retries device-code login, cancels it, then observes a completed sign-in", async ({ page, context }, info) => {
  let posts = 0, deletes = 0;
  let ready = false;
  const pending = { status: "pending", verificationUrl: "https://signin.example.test/device", userCode: "ENTR-TEST" };
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/api/providers", async (route) => {
    const response = await route.fetch();
    const { providers }: { providers: ProviderProfile[] } = await response.json();
    await route.fulfill({ response, json: { providers: providers.map((runner) => runner.id === "codex-app-server"
      ? { ...runner, isolationMode: "l1-home", status: ready ? "ready" : "auth_required" }
      : runner) } });
  });
  await page.route("**/api/providers/local-auth", (route) => route.fulfill({ json: { providerIds: [] } }));
  await page.route("**/api/providers/codex-app-server/login", (route) => {
    switch (route.request().method()) {
      case "POST": return route.fulfill({ json: ++posts === 1 ? { status: "idle" } : pending });
      case "DELETE": return ++deletes === 1
        ? route.fulfill({ status: 503, json: { message: "暂时无法取消登录" } })
        : route.fulfill({ json: { status: "idle" } });
      case "GET": return route.fulfill({ json: ready ? { status: "ready" } : pending });
      default: return route.fulfill({ status: 405 });
    }
  });

  await page.goto("/#providers");
  const connect = page.getByRole("button", { name: "连接 Codex", exact: true });
  await connect.click();
  const dialog = page.getByRole("dialog", { name: "连接 Codex" });
  await expect(dialog.getByText("在 ChatGPT 安全设置中启用设备码登录后重试。")).toBeVisible();
  await dialog.getByRole("button", { name: "重试", exact: true }).click();
  await expect(dialog.getByText(pending.userCode)).toBeVisible();
  await expect(dialog.getByRole("link", { name: "在浏览器继续" })).toHaveAttribute("href", pending.verificationUrl);
  await dialog.getByRole("button", { name: "复制设备码" }).click();
  await expect(dialog.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(pending.userCode);
  await page.screenshot({ path: info.outputPath("runtime-device-login.png"), mask: [dialog.getByText(pending.userCode)] });
  const cancel = dialog.getByRole("button", { name: "取消登录" });
  await cancel.click();
  await expect(dialog.getByRole("alert")).toHaveText("暂时无法取消登录");
  await cancel.click();
  await expect(dialog).toBeHidden();
  expect(deletes).toBe(2);

  await connect.click();
  await expect(dialog.getByText(pending.userCode)).toBeVisible();
  ready = true;
  await expect(dialog.getByRole("status")).toHaveText("Codex 已连接。");
  await dialog.getByRole("button", { name: "完成" }).click();
  await expect(dialog).toBeHidden();
  await expect(connect).toBeHidden();
  await expect(page.getByRole("link", { name: /Codex.*可用/u })).toBeVisible();
});

test("reports the daemon's runtime diagnostics after each check", async ({ page, request }) => {
  const response = await request.get("/api/providers");
  await expect(response).toBeOK();
  const { providers }: { providers: ProviderProfile[] } = await response.json();
  const codex = providers.find(({ id }) => id === "codex-app-server")!;
  const cases = [
    { diagnostic: "startup_timeout", message: "正在启动" },
    { diagnostic: "executable_missing", message: "守护进程找不到 CLI" },
    { diagnostic: "executable_unusable", message: "CLI 无法执行" },
    { diagnostic: "launcher_dependency_missing", message: "CLI 启动器缺少依赖" },
    { diagnostic: "startup_timeout", message: "等待 CLI 握手超时" },
    { diagnostic: "sandbox_missing", message: "缺少 L2 沙箱程序" },
    { diagnostic: "sandbox_userns_denied", message: "系统拒绝创建 L2 用户命名空间" },
    { diagnostic: "sandbox_setup_failed", message: "L2 沙箱启动失败" },
    { diagnostic: "startup_failed", message: "CLI 启动或握手失败" },
  ] as const;
  let index = 0;
  const profile = () => ({ ...codex, status: "unavailable", startupPending: index === 0, diagnostic: cases[index].diagnostic });
  await page.route("**/api/providers", (route) => route.fulfill({ json: { providers: [profile()] } }));
  await page.route("**/api/providers/updates", (route) => route.fulfill({ json: { updates: [] } }));
  await page.route("**/api/providers/codex-app-server/check", (route) => {
    index++;
    return route.fulfill({ json: { provider: profile() } });
  });

  await page.goto("/#providers/codex-app-server");
  const details = page.getByRole("dialog", { name: "Codex", exact: true });
  await expect(details.getByText("正在启动", { exact: true })).toBeVisible();
  await expect(details.getByText(/等待 CLI 握手超时/u)).toHaveCount(0);
  const check = details.getByRole("button", { name: "检查 Codex", exact: true });
  for (const { message } of cases.slice(1)) {
    await check.click();
    await expect(details.getByRole("status")).toContainText(message);
  }
});

test("checks Antigravity and completes Google authorization", { tag: "@fresh-daemon" }, async ({ page }, info) => {
  await page.goto("/#providers/antigravity-acp");
  const details = page.getByRole("dialog", { name: "Antigravity", exact: true });
  const permissions = details.getByRole("combobox", { name: "权限模式" });
  await permissions.click();
  await page.getByRole("option", { name: "--dangerously-skip-permissions" }).click();
  await details.getByRole("button", { name: "确认允许自动执行" }).click();
  await expect(details.getByRole("button", { name: "确认允许自动执行" })).toHaveCount(0);
  await permissions.click();
  await page.getByRole("option", { name: "Auto · default" }).click();
  await expect(permissions).toContainText("Auto · default");
  const connect = details.getByRole("button", { name: "连接 Antigravity" });
  await expect(connect).toBeVisible();
  await expect(details.getByRole("button", { name: "配置 CLI" })).toBeVisible();
  const checked = page.waitForResponse((response) => response.url().endsWith("/antigravity-acp/check") && response.ok());
  await details.getByRole("button", { name: "检查 Antigravity" }).click();
  expect((await (await checked).json()).provider.status).toBe("auth_required");
  await connect.click();
  const dialog = page.getByRole("dialog", { name: "连接 Antigravity" });
  await expect(dialog.getByRole("link", { name: "在浏览器继续" })).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//);
  await expect(dialog.getByRole("button", { name: "提交授权码" })).toBeDisabled();
  await page.screenshot({ path: info.outputPath("antigravity-login.png") });
  await dialog.getByLabel("Google 授权码").fill("4/fixture-only");
  await dialog.getByRole("button", { name: "提交授权码" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Antigravity 已连接。");
  await dialog.getByRole("button", { name: "完成" }).click();
  await expect(connect).toBeHidden();

  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto("/#chat");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".workspace-popover-panel").getByRole("button", { name: "新建助手" }).click();
  const form = page.locator(".agent-create-form");
  await form.getByRole("textbox", { name: "助手名称" }).fill("档位验收");
  const picker = form.locator(".runtime-picker").first();
  await picker.getByRole("button", { name: "运行时和模型" }).click();
  await picker.getByRole("button", { name: "Antigravity", exact: true }).click();
  const hydrogen = picker.getByRole("button", { name: "Gemini 4 Hydrogen" });
  await hydrogen.click();
  const row = picker.locator(".runtime-effort-row");
  await expect(row).toContainText("高");
  await row.click();
  await row.getByText("高", { exact: true }).click();
  const slider = picker.getByRole("slider");
  await expect(picker.locator(".runtime-reasoning")).toBeInViewport({ ratio: 1 });
  await expect(slider).toBeInViewport({ ratio: 1 });
  await expect(slider).toHaveAttribute("max", "3");
  await slider.press("Home");
  await expect(row).toContainText("低");
  await picker.getByRole("button", { name: "Gemini 4 Neon" }).click();
  await expect(row).toContainText("高");
  await hydrogen.click();
  await slider.press("Home");
  await page.screenshot({ path: info.outputPath("hydrogen-effort.png") });
  await form.getByRole("button", { name: "创建助手", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换运行时", exact: true })).toContainText("低");
  const { agents } = await (await page.request.get("/api/agents")).json();
  expect(agents).toContainEqual(expect.objectContaining({
    name: "档位验收", providerId: "antigravity-acp", modelName: "gemini-4-hydrogen", reasoningEffort: "low",
  }));
});

test("keeps Codex details at the same scroll position when a workspace event refreshes linked agents", { tag: "@fresh-daemon" }, async ({ page, request }) => {
  // Ensure the panel overflows even when the test runs alone.
  for (let index = 0; index < 10; index++) {
    await expect(await request.post("/api/agents", { data: {
      name: `滚动检查助手${index}`, providerId: "codex-app-server", modelName: "codex-fast",
    } })).toBeOK();
  }
  const created = await request.post("/api/agents", { data: {
    name: "运行时刷新检查", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.setViewportSize({ width: 1100, height: 500 });
  await page.goto("/#providers/codex-app-server");
  const details = page.getByRole("dialog", { name: "Codex", exact: true });
  const link = details.getByRole("link", { name: "运行时刷新检查", exact: true });
  await expect(link).toBeVisible();
  const first = await link.elementHandle();
  const before = await details.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(before).toBeGreaterThan(0);
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/providers");
  const workspace = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "后台事件" } });
  await expect(workspace).toBeOK();
  await (await refreshed).finished();
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  expect(await first!.evaluate(element => element.isConnected)).toBe(true);
  expect(await details.evaluate(element => element.scrollTop)).toBeCloseTo(before, 0);
});

test("fits runtime details and compact Bot links at laptop height", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  for (const name of ["发布助手", "文档维护 Bot", "质量跟踪", "测试助手", "跨平台自动化验收助手"]) {
    await expect(await request.post("/api/agents", { data: { name, providerId: "codex-app-server", modelName: "codex-fast" } })).toBeOK();
  }
  await page.setViewportSize({ width: 1180, height: 720 });
  await page.goto("/#providers/codex-app-server");
  const details = page.locator(".runtime-detail");
  await expect(details.locator(".runtime-agents .avatar canvas[data-ready]")).toHaveCount(5);
  expect(await details.evaluate(d => d.scrollHeight - d.clientHeight)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("runtime-agents.png"), animations: "disabled" });
  await details.getByRole("link", { name: "发布助手" }).click();
  await expect(page.locator("#bot-details")).toContainText("发布助手");
  await expect(page.locator("#bot-details .context-portrait-button canvas[data-ready]")).toBeVisible();
  await page.screenshot({ path: info.outputPath("bot-sections.png"), animations: "disabled" });
});

test("keeps the effective permission on cancellation and recovery from an active turn", {tag:"@fresh-daemon"},async({page})=>{
  await page.goto("/#providers/codex-app-server");
  const mode=page.getByRole("combobox",{name:"权限模式"});
  const pick=async (name:RegExp)=>{
    await mode.click();
    await page.getByRole("option",{name}).click();
  };
  await pick(/danger-full-access/);
  await page.getByRole("button",{name:"取消",exact:true}).click();
  await expect(mode).toContainText("on-request");
  await page.route("**/codex-app-server/permissions",route=>route.fulfill({status:409,json:{message:"等待当前会话结束"}}),{times:1});
  await pick(/read-only/);
  await expect(page.getByRole("alert").filter({hasText:"等待当前会话结束"})).toBeVisible();
  await pick(/workspace-write/);
  await expect(mode).toContainText("workspace-write");
  await pick(/read-only/);
  await expect(mode).toContainText("read-only");
  await pick(/on-request/);
  await expect(mode).toContainText("on-request");
  await page.goto("/#providers/grok-acp");
  await expect(mode).toContainText("autoMode");
  await pick(/^Ask$/);
  await expect(mode).toContainText("Ask");
  await pick(/yoloMode/);
  await page.getByRole("button",{name:"取消",exact:true}).click();
  await pick(/autoMode/);
  await expect(mode).toContainText("autoMode");
  await page.goto("/#providers/antigravity-acp");
  await pick(/--sandbox/);
  await expect(mode).toContainText("--sandbox");
  await pick(/Auto · default/);
  await expect(mode).toContainText("Auto · default");
});
