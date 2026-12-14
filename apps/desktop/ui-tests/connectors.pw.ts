import { expect, test } from "./fixtures.js";

test("connects GitHub with a repository grant and switches off runtime connectors", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const added = await request.post("/api/agents", { data: {
    name: "连接器验收助手", providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(added).toBeOK();
  await page.goto("/");
  await page.locator(".workspace-account").getByRole("button", { name: "连接器", exact: true }).click();
  const catalog = page.getByRole("region", { name: "连接器目录", exact: true });
  await expect(catalog.getByRole("button", { name: "连接 Gmail" })).toBeVisible();
  await expect(catalog.getByRole("link", { name: /^Outlook/u })).toBeVisible();
  await catalog.getByRole("link", { name: /^GitHub/u }).click();
  const github = page.getByRole("region", { name: "GitHub", exact: true });
  await github.getByText("连接设置", { exact: true }).click();
  await github.getByRole("button", { name: "使用令牌", exact: true }).click();
  const connect = page.getByRole("dialog", { name: "连接 GitHub", exact: true });
  const token = connect.getByLabel("细粒度访问令牌");
  await expect(token).toHaveAttribute("type", "password");
  await token.fill("github_pat_browser_fixture");
  await connect.getByRole("combobox", { name: "权限", exact: true }).click();
  await connect.getByRole("option", { name: "读写 · 写入需审批", exact: true }).click();
  await connect.getByRole("button", { name: "连接", exact: true }).click();
  await expect(github.getByText("entra-browser-fixture", { exact: true })).toBeVisible();
  await github.getByText("浏览仓库", { exact: true }).click();
  const search = github.getByRole("searchbox", { name: "搜索已加载仓库" });
  await search.fill("sample");
  await github.getByRole("button", { name: "搜索 GitHub 公开仓库" }).click();
  await expect(github.getByRole("button", { name: "open/sample 公开" })).toBeVisible();
  await github.getByRole("button", { name: "返回我的仓库" }).click();
  await search.fill("APPROVED");
  await expect(github.getByText("team/reference")).toHaveCount(0);
  await github.getByRole("button", { name: "team/approved 私有" }).click();
  await github.getByRole("button", { name: /授权所选仓库/ }).click();
  const grant = page.getByRole("dialog", { name: "授权 Bot", exact: true });
  await grant.getByRole("combobox", { name: "Bot", exact: true }).click();
  await grant.getByRole("option", { name: "连接器验收助手", exact: true }).click();
  await expect(grant.getByLabel(/仓库 owner\/repo/u)).toHaveValue("team/approved");
  await grant.getByRole("combobox", { name: "操作身份" }).click();
  await grant.getByRole("option", { name: "GitHub App [bot]" }).click();
  await grant.getByRole("button", { name: "保存", exact: true }).click();
  await expect(github.getByText("只读 · team/approved", { exact: true })).toBeVisible();
  await github.getByRole("button", { name: "编辑权限", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "编辑 Bot 权限", exact: true });
  await edit.getByRole("combobox", { name: "权限", exact: true }).click();
  await edit.getByRole("option", { name: "读写 · 写入需审批", exact: true }).click();
  await edit.getByLabel(/仓库 owner\/repo/u).fill("Team/approved\nTeam/reference");
  await edit.getByRole("combobox", { name: "已配对设备" }).click();
  await edit.getByRole("option", { name: "允许查看和撤销仓库权限" }).click();
  await edit.getByLabel(/允许写入的仓库/u).fill("Team/approved");
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await expect(github.getByText("可写仓库 team/approved", { exact: true })).toBeVisible();
  await expect(github.getByText("GitHub App [bot]", { exact: true })).toBeVisible();
  await github.getByRole("button", { name: "添加自动化" }).click();
  const rule = page.getByRole("dialog", { name: "GitHub 自动化" });
  await rule.getByRole("button", { name: "team/reference" }).click();
  await rule.getByRole("button", { name: "检查失败" }).click();
  await rule.getByRole("button", { name: "新建 PR" }).click();
  await rule.getByLabel("任务要求").fill("分析检查结果");
  await rule.getByLabel(/来源分支/).fill("demo");
  await rule.getByLabel("仅首次贡献者").check();
  await page.screenshot({ path: info.outputPath("github-rule.png") });
  await rule.getByRole("button", { name: "保存规则" }).click();
  await expect(github.getByText("分析检查结果")).toBeVisible();
  await page.screenshot({ path: info.outputPath("connector-github.png"), animations: "disabled" });
  await github.getByRole("link", { name: "所有连接器", exact: true }).click();
  const codex = page.getByRole("switch", { name: "Codex 自带连接器", exact: true });
  const grok = page.getByRole("switch", { name: "Grok Build 自带连接器", exact: true });
  await codex.click();
  await expect(codex).toHaveAttribute("aria-checked", "false");
  await grok.click();
  await expect(grok).toHaveAttribute("aria-checked", "false");
  await page.screenshot({ path: info.outputPath("connector-catalog.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "连接器", exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("connector-catalog-mobile.png"), animations: "disabled" });

  const snapshot = await (await request.get("/api/connectors")).json();
  expect(snapshot.nativeDisabled).toEqual(["codex-app-server", "grok-acp"]);
  expect(snapshot.grants).toContainEqual(expect.objectContaining({
    githubMobile: "manage", repositories: ["team/approved", "team/reference"], writeRepositories: ["team/approved"],
  }));
  await catalog.getByRole("link", { name: /^GitHub/u }).click();
  await expect(github.getByText("分析检查结果")).toBeVisible();
  await page.screenshot({ path: info.outputPath("github-narrow.png") });
  await github.getByRole("button", { name: "移除规则" }).click();
  await page.getByRole("dialog", { name: "移除 GitHub 自动化" }).getByRole("button", { name: "确认" }).click();
  await expect(github.getByText("分析检查结果")).toHaveCount(0);
  await github.getByRole("button", { name: "撤销", exact: true }).click();
  await page.getByRole("dialog", { name: "撤销 Bot 权限", exact: true }).getByRole("button", { name: "确认", exact: true }).click();
  await expect(github.getByText("尚未授权 Bot", { exact: true })).toBeVisible();
  await github.getByRole("button", { name: "断开连接", exact: true }).click();
  await page.getByRole("dialog", { name: "断开 entra-browser-fixture", exact: true }).getByRole("button", { name: "确认", exact: true }).click();
  await expect(github.getByText("尚未连接账号", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回连接器目录", exact: true }).click();
  await codex.click();
  await grok.click();
  await expect(codex).toHaveAttribute("aria-checked", "true");
  await expect(grok).toHaveAttribute("aria-checked", "true");
});

test("opens the connector catalog from mobile navigation and authorizes Outlook", { tag: "@fresh-daemon" }, async ({ page, context }, info) => {
  await context.route("https://microsoft.com/devicelogin", (route) => route.fulfill({ body: "Fixture sign-in" }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#chat");
  await page.getByRole("button", { name: "打开工作区导航", exact: true }).click();
  await page.getByRole("navigation", { name: "主导航", exact: true }).getByRole("button", { name: "连接器", exact: true }).click();
  const catalog = page.getByRole("region", { name: "连接器目录", exact: true });
  await catalog.getByRole("link", { name: /^Outlook/u }).click();
  const outlook = page.getByRole("region", { name: "Outlook", exact: true });
  await outlook.getByRole("button", { name: "连接账号", exact: true }).click();
  await page.getByRole("button", { name: "配置 OAuth", exact: true }).click();
  const configuration = page.getByRole("dialog", { name: "配置 Outlook OAuth", exact: true });
  await configuration.getByLabel("客户端 ID", { exact: true }).fill("outlook-ui-fixture");
  await configuration.getByRole("button", { name: "保存", exact: true }).click();
  const opened = context.waitForEvent("page");
  await page.getByRole("dialog", { name: "连接 Outlook", exact: true }).getByRole("button", { name: "连接", exact: true }).click();
  const provider = await opened;
  await expect(provider).toHaveURL("https://microsoft.com/devicelogin");
  await provider.close();
  const signIn = page.getByRole("dialog", { name: "登录 Outlook", exact: true });
  await expect(signIn.getByText("BROW-SER")).toBeVisible();
  await expect(signIn.getByRole("link", { name: "打开登录页", exact: true }))
    .toHaveAttribute("href", "https://microsoft.com/devicelogin");
  await page.screenshot({ path: info.outputPath("outlook-device.png") });
  await expect(signIn.getByRole("status")).toHaveText("账号已连接");
  await signIn.getByRole("button", { name: "完成", exact: true }).click();
  await expect(outlook.getByText("outlook-browser@example.test", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回连接器目录", exact: true }).click();
  await expect(catalog.getByRole("link", { name: /^Outlook.*已连接 1 个账号/u })).toBeVisible();
});

test("opens Google authorization, adds a second account and returns to the draft", { tag: "@fresh-daemon" },
  async ({ page, request, context }, info) => {
    const created = await request.post("/api/agents", { data: {
      name: "工作助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
    } });
    await expect(created).toBeOK();
    await context.route("https://accounts.google.com/**", (route) => route.fulfill({ body: "Google sign-in fixture" }));
    await page.goto("/#chat");
    const editor = page.locator(".composer textarea");
    await editor.fill("切换账号后保留草稿");
    await page.locator(".workspace-account").getByRole("button", { name: "连接器", exact: true }).click();
    const panel = page.locator(".page-scroller");
    await expect(page.getByRole("dialog", { name: "连接器", exact: true })).toHaveCount(0);
    await expect(page.locator(".sidebar .avatar canvas[data-ready]").first()).toBeVisible();
    const search = panel.getByRole("searchbox");
    await expect(search).toBeVisible();
    await page.screenshot({ path: info.outputPath("apps.png"), animations: "disabled" });
    await search.fill("gmail");
    await expect(panel.getByRole("link", { name: /^Outlook/u })).toHaveCount(0);
    await panel.getByRole("button", { name: "连接 Gmail", exact: true }).click();
    const start = page.getByRole("dialog", { name: "连接 Gmail", exact: true });
    await expect(start.getByText(/尚未启用 Gmail/u)).toBeVisible();
    await start.getByRole("button", { name: "配置 OAuth" }).click();
    const config = page.getByRole("dialog", { name: "配置 Gmail OAuth" });
    await config.getByLabel("客户端 ID", { exact: true }).fill("gmail-ui-fixture");
    await config.getByLabel("客户端密钥", { exact: true }).fill("fixture-only");
    await config.getByRole("button", { name: "保存" }).click();

    const wait = page.getByRole("dialog", { name: "登录 Gmail", exact: true });
    async function authorize(code: string, retry = false) {
      const opened = context.waitForEvent("page");
      if (retry) await wait.getByRole("button", { name: "重试", exact: true }).click();
      else await start.getByRole("button", { name: "连接", exact: true }).click();
      const provider = await opened;
      await provider.waitForURL("https://accounts.google.com/**");
      const login = new URL(provider.url());
      expect(login.searchParams.get("prompt")).toContain("select_account");
      const callback = new URL(login.searchParams.get("redirect_uri")!);
      expect(callback.hostname).toBe("127.0.0.1");
      callback.searchParams.set("state", login.searchParams.get("state")!);
      callback.searchParams.set("code", code);
      await expect(wait.getByText("等待浏览器授权")).toBeVisible();
      if (retry) await page.screenshot({ path: info.outputPath("gmail-waiting.png"), animations: "disabled" });
      await expect(await request.get(callback.href)).toBeOK();
      await provider.close();
    }
    await authorize("first-fixture");
    await expect(wait.getByRole("status")).toHaveText("账号已连接");
    await wait.getByRole("button", { name: "完成" }).click();
    await panel.getByRole("link", { name: "管理 Gmail" }).click();
    await expect(panel.getByText("personal@example.test", { exact: true })).toBeVisible();
    const another = panel.getByRole("button", { name: "添加另一个账号", exact: true });
    await another.click();
    await start.getByLabel("账号标签（可选）").fill("工作");
    await start.locator("img").evaluateAll((images) => Promise.all(images.map((img) => (img as HTMLImageElement).decode())));
    await page.screenshot({ path: info.outputPath("add-another.png"), animations: "disabled" });
    await authorize("first-fixture");
    await expect(wait.getByRole("alert")).toContainText("此账号已连接");
    await page.screenshot({ path: info.outputPath("duplicate.png"), animations: "disabled" });
    await authorize("second-fixture", true);
    await expect(wait.getByRole("status")).toHaveText("账号已连接");
    await page.screenshot({ path: info.outputPath("success.png"), animations: "disabled" });
    await wait.getByRole("button", { name: "完成" }).click();
    const second = panel.locator(".connector-account").filter({ hasText: "studio@example.test" });
    await expect(second.getByText("工作", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("accounts.png"), animations: "disabled" });
    await second.getByRole("button", { name: "编辑账号标签" }).click();
    const rename = page.getByRole("dialog", { name: "编辑账号标签" });
    await rename.getByLabel("账号标签").fill("设计");
    await rename.getByRole("button", { name: "保存" }).click();
    await expect(second.getByText("设计", { exact: true })).toBeVisible();
    await second.getByRole("button", { name: "重新授权" }).click();
    await authorize("first-fixture");
    await expect(wait.getByRole("alert")).toContainText("原账号");
    await page.keyboard.press("Escape");
    await expect(panel.getByText("尚未授权 Bot", { exact: true })).toHaveCount(2);
    await panel.getByRole("link", { name: "所有连接器" }).click();
    await search.fill("");
    await panel.getByRole("button", { name: "已连接 2 个账号" }).click();
    await expect(panel.getByRole("link", { name: /^GitHub/u })).toHaveCount(0);
    await page.locator(".chat-list .sidebar-agent").first().click();
    await expect(panel).toBeHidden();
    await expect(editor).toHaveValue("切换账号后保留草稿");
  });

test("keeps a fallback link for blocked browser windows and cancels the pending session", { tag: "@fresh-daemon" },
  async ({ page, request }, info) => {
    await expect(await request.patch("/api/connectors/oauth/gmail", {
      data: { clientId: "gmail-ui-fixture", secret: "fixture-only" },
    })).toBeOK();
    await page.addInitScript(() => {
      localStorage.setItem("entra.theme", "light");
      window.open = () => null;
    });
    await page.goto("/#connectors");
    const panel = page.locator(".page-scroller");
    await panel.getByRole("button", { name: "连接 Gmail" }).click();
    const modal = page.getByRole("dialog", { name: "连接 Gmail", exact: true });
    await modal.getByRole("button", { name: "连接", exact: true }).click();
    const login = page.getByRole("dialog", { name: "登录 Gmail", exact: true });
    await expect(login.getByRole("alert")).toContainText("浏览器未打开");
    await expect(login.getByRole("link", { name: "打开登录页" })).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//u);
    await page.screenshot({ path: info.outputPath("popup-blocked.png"), animations: "disabled" });
    const cancelled = page.waitForResponse((response) => response.request().method() === "DELETE" &&
      new URL(response.url()).pathname.startsWith("/api/connectors/logins/"));
    await login.getByRole("button", { name: "取消登录" }).click();
    expect((await (await cancelled).json()).status).toBe("cancelled");
    await expect(login).toBeHidden();
    await expect(panel).toBeVisible();
    expect((await (await request.get("/api/connectors")).json()).accounts).toEqual([]);
  });

test("offers GitHub OAuth before token entry and saves or clears a workspace relay", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  await page.goto("/");
  await page.locator(".workspace-account").getByRole("button", { name: "连接器", exact: true }).click();
  await page.getByRole("link", { name: /^GitHub/u }).click();
  const panel = page.getByRole("region", { name: "GitHub", exact: true });
  await expect(panel.getByText(/个人令牌直连 GitHub/)).toBeVisible();
  await panel.getByRole("button", { name: "连接账号", exact: true }).click();
  const setup = page.getByRole("dialog", { name: "连接 GitHub" });
  await expect(setup.getByRole("button", { name: "配置 OAuth" })).toBeVisible();
  await expect(page.getByLabel("细粒度访问令牌")).toHaveCount(0);
  await setup.getByRole("button", { name: "使用令牌" }).click();
  await expect(page.getByLabel("细粒度访问令牌")).toBeVisible();
  await page.keyboard.press("Escape");
  await panel.getByText("连接设置", { exact: true }).click();
  await panel.getByRole("button", { name: "配置 Cloudflare 中转" }).click();
  const form = page.getByRole("dialog", { name: "配置自己的 GitHub App" });
  await form.getByLabel("客户端 ID").fill("Iv23fixture");
  await form.getByLabel(/应用标识/).fill("personal-app");
  await form.getByLabel(/自己的 Worker 地址/).fill("https://entra-github.example.workers.dev/");
  await page.screenshot({ path: info.outputPath("github-setup.png") });
  await form.getByRole("button", { name: "保存", exact: true }).click();
  await expect(panel.getByRole("link", { name: /安装 GitHub App/ })).toHaveAttribute("href", "https://github.com/apps/personal-app/installations/new");
  await page.reload();
  await expect(panel.getByText(/entra-github.example.workers.dev/)).toBeVisible();
  await expect(panel.getByText("工作区已配置浏览器登录")).toBeVisible();
  await panel.getByRole("button", { name: "连接账号", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "连接 GitHub" }).getByRole("button", { name: "连接", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await panel.getByText("连接设置", { exact: true }).click();
  await panel.getByRole("button", { name: "清除应用配置" }).click();
  await page.getByRole("dialog", { name: /清除 GitHub 应用配置/ }).getByRole("button", { name: "确认" }).click();
  await expect(panel.getByText(/个人令牌直连 GitHub/)).toBeVisible();
  expect((await (await request.get("/api/connectors")).json()).github.relayUrl).toBeUndefined();
});

test("joins a discovered account and grants a remote Bot without entering credentials", { tag: "@fresh-daemon" }, async ({ page }, info) => {
  const account = { id: "22ba65e3-7b53-49aa-9829-7a86b37ab6b8", kind: "github", label: "team-demo", canWrite: true, needsSignIn: false };
  const host = "a".repeat(64);
  const remote = { id: host + "~build", name: "构建助手" };
  let joined = false;
  const grants: Record<string, unknown>[] = [];
  await page.route("**/api/connectors", async route => {
    const result = await route.fetch();
    await route.fulfill({ json: { ...await result.json(), accounts: joined ? [account] : [], grants,
      availableAccounts: joined ? [] : [account],
      connectorHosts: [{ id: host, name: "Ubuntu", accounts: [account.id], blocked: [], bots: [remote] }] } });
  });
  await page.route("**/api/connectors/accounts/" + account.id + "/join", async route => {
    expect(route.request().method()).toBe("POST");
    joined = true;
    await route.fulfill({ json: {} });
  });
  await page.route("**/api/connectors/grants", async route => {
    grants.push(route.request().postDataJSON());
    await route.fulfill({ json: {} });
  });
  await page.goto("/#connectors");
  await page.getByRole("link", { name: /^GitHub/u }).click();
  const panel = page.getByRole("region", { name: "GitHub", exact: true });
  await expect(panel.getByText("team-demo")).toBeVisible();
  await page.screenshot({ path: info.outputPath("discovered.png"), animations: "disabled" });
  await panel.getByRole("button", { name: "加入连接器" }).click();
  await panel.getByRole("button", { name: "授权 Bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "授权 Bot" });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await dialog.getByRole("option", { name: "构建助手 · Ubuntu" }).click();
  await dialog.getByLabel(/仓库 owner\/repo/u).fill("team/demo");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(panel.getByText("只读 · team/demo")).toBeVisible();
  expect(grants[0]).toMatchObject({ agentId: remote.id, connectionId: account.id, repositories: ["team/demo"] });
  await panel.getByText("工作区主机", { exact: true }).click();
  await expect(panel.getByRole("button", { name: "撤销访问" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("joined.png"), animations: "disabled" });
});
