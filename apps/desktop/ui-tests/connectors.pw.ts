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
  await expect(catalog.getByRole("link", { name: /^Outlook/u })).toHaveCount(0);
  await catalog.getByRole("link", { name: /^GitHub/u }).click();
  const github = page.getByRole("region", { name: "GitHub", exact: true });
  await github.getByText("连接设置", { exact: true }).click();
  await github.getByRole("button", { name: "使用令牌", exact: true }).click();
  const connect = page.getByRole("dialog", { name: "连接 GitHub", exact: true });
  const token = connect.getByLabel("细粒度访问令牌");
  await expect(token).toHaveAttribute("type", "password");
  await token.fill("github_pat_browser_fixture");
  await connect.getByRole("combobox", { name: "账号权限", exact: true }).click();
  await connect.getByRole("option", { name: "读写", exact: true }).click();
  await connect.getByRole("button", { name: "连接", exact: true }).click();
  await expect(github.getByText("entra-browser-fixture", { exact: true })).toBeVisible();
  await github.getByRole("button", { name: "授权 Bot", exact: true }).click();
  const grant = page.getByRole("dialog", { name: "授权 Bot", exact: true });
  const search = grant.getByRole("searchbox", { name: "搜索已加载仓库" });
  await search.fill("sample");
  await grant.getByRole("button", { name: "搜索 GitHub 公开仓库" }).click();
  await expect(grant.getByRole("checkbox", { name: "open/sample 公开" })).toBeVisible();
  await grant.getByRole("button", { name: "返回我的仓库" }).click();
  await search.fill("APPROVED");
  await expect(grant.getByText("team/reference")).toHaveCount(0);
  await grant.getByRole("checkbox", { name: "team/approved 私有" }).click();
  await grant.getByRole("combobox", { name: "Bot", exact: true }).click();
  await grant.getByRole("option", { name: "连接器验收助手", exact: true }).click();
  await expect(grant.getByRole("checkbox", {name:"team/approved 私有"})).toBeChecked();
  await grant.getByRole("combobox", { name: "操作身份" }).click();
  await grant.getByRole("option", { name: "GitHub App [bot]" }).click();
  await grant.getByRole("button", { name: "保存", exact: true }).click();
  await expect(github.getByText("只读 · team/approved", { exact: true })).toBeVisible();
  await github.getByRole("button", { name: "编辑权限", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "编辑 Bot 权限", exact: true });
  await edit.getByRole("checkbox", { name: /team\/reference/ }).check();
  const first = edit.locator("section").filter({hasText:"team/approved"});
  const permissions = edit.getByRole("table", {name:"team/approved"});
  const deletion = (mode: string) => permissions.getByRole("radio", {name:"删除远端分支 · " + mode});
  await expect(deletion("禁止")).toBeChecked();
  await deletion("免审批").check();
  await expect(deletion("禁止")).not.toBeChecked();
  await first.getByRole("button", {name:"协作免审批"}).click();
  await expect(deletion("禁止")).toBeChecked();
  await first.getByRole("button", {name:"只读",exact:true}).click();
  await deletion("需审批").check();
  await permissions.getByRole("radio", {name:"Issue 与评论 · 免审批"}).check();
  await expect(permissions.locator("input:checked")).toHaveCount(5);
  await expect(edit.getByRole("table", {name:"team/reference"}).getByRole("radio", {name:/禁止/}).and(page.locator(":checked"))).toHaveCount(5);
  await page.screenshot({path:info.outputPath("permission-columns.png")});
  await page.setViewportSize({width:390,height:844});
  await permissions.scrollIntoViewIfNeeded();
  expect(await edit.locator(".repo-results").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath("permission-columns-narrow.png")});
  await page.setViewportSize({width:990,height:865});
  await edit.getByRole("combobox", { name: "已配对设备" }).click();
  await edit.getByRole("option", { name: "允许查看和撤销仓库权限" }).click();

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
  const native = page.getByRole("table", {name:"运行时自带连接器"});
  await expect(native.getByRole("radio", {name:"Codex · 免审批"})).toBeChecked();
  await native.getByRole("radio", {name:"Codex · 需审批"}).check();
  await expect.poll(async () => (await (await request.get("/api/connectors")).json()).nativeAsk).toEqual(["codex-app-server"]);
  await expect(native.getByRole("radio", {name:"Grok Build · 免审批"})).toBeChecked();
  await native.getByRole("radio", { name: "Codex · 禁止" }).check();
  await expect.poll(async () => (await (await request.get("/api/connectors")).json()).nativeDisabled).toEqual(["codex-app-server"]);
  await expect(native.getByRole("radio", { name: "Codex · 禁止" })).toBeChecked();
  await native.getByRole("radio", { name: "Grok Build · 禁止" }).check();
  await expect.poll(async () => (await (await request.get("/api/connectors")).json()).nativeDisabled).toHaveLength(2);
  await page.screenshot({ path: info.outputPath("connector-catalog.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "连接器", exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("connector-catalog-mobile.png"), animations: "disabled" });

  const snapshot = await (await request.get("/api/connectors")).json();
  expect(snapshot.nativeDisabled).toEqual(["codex-app-server", "grok-acp"]);
  expect(snapshot.grants).toContainEqual(expect.objectContaining({
    githubMobile: "manage", githubAccess: [expect.objectContaining({issues:"auto",pulls:"deny",merge:"deny",code:"deny",deleteBranch:"ask"}),expect.objectContaining({issues:"deny"})], repositories: ["team/approved", "team/reference"], writeRepositories: ["team/approved"],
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
  await native.getByRole("radio", { name: "Codex · 免审批" }).check();
  await expect.poll(async () => (await (await request.get("/api/connectors")).json()).nativeDisabled).toEqual(["grok-acp"]);
  await expect(native.getByRole("radio", { name: "Codex · 免审批" })).toBeChecked();
  await native.getByRole("radio", { name: "Grok Build · 免审批" }).check();
  await expect.poll(async () => (await (await request.get("/api/connectors")).json()).nativeDisabled).toEqual([]);
});

test("opens the connector catalog from mobile navigation and authorizes GitHub", { tag: "@fresh-daemon" }, async ({ page, context }, info) => {
  await context.route("https://github.com/login/device", (route) => route.fulfill({ body: "Fixture sign-in" }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#chat");
  await page.getByRole("button", { name: "打开工作区导航", exact: true }).click();
  await page.getByRole("navigation", { name: "主导航", exact: true }).getByRole("button", { name: "连接器", exact: true }).click();
  const catalog = page.getByRole("region", { name: "连接器目录", exact: true });
  await catalog.getByRole("link", { name: /^GitHub/u }).click();
  const github = page.getByRole("region", { name: "GitHub", exact: true });
  await github.getByRole("button", { name: "连接账号", exact: true }).click();
  await page.getByRole("button", { name: "配置 OAuth", exact: true }).click();
  const configuration = page.getByRole("dialog", { name: "配置 GitHub OAuth", exact: true });
  await configuration.getByLabel("客户端 ID", { exact: true }).fill("github-ui-fixture");
  await configuration.getByRole("button", { name: "保存", exact: true }).click();
  const opened = context.waitForEvent("page");
  await page.getByRole("dialog", { name: "连接 GitHub", exact: true }).getByRole("button", { name: "连接", exact: true }).click();
  const provider = await opened;
  await expect(provider).toHaveURL("https://github.com/login/device");
  await provider.close();
  const signIn = page.getByRole("dialog", { name: "登录 GitHub", exact: true });
  await expect(signIn.getByText("BROW-SER")).toBeVisible();
  await expect(signIn.getByRole("link", { name: "打开登录页", exact: true }))
    .toHaveAttribute("href", "https://github.com/login/device");
  await page.screenshot({ path: info.outputPath("github-device.png") });
  await expect(signIn.getByRole("status")).toHaveText("账号已连接");
  await signIn.getByRole("button", { name: "完成", exact: true }).click();
  await expect(github.getByText("entra-browser-fixture", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回连接器目录", exact: true }).click();
  await expect(catalog.getByRole("link", { name: /^GitHub.*已连接 1 个账号/u })).toBeVisible();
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
    await start.getByRole("combobox").click();
    await start.getByRole("option", { name: "读取和发送邮件" }).click();
    await authorize("first-fixture");
    await expect(wait.getByRole("status")).toHaveText("账号已连接");
    await wait.getByRole("button", { name: "授权 Bot" }).click();
    const grant = page.getByRole("dialog", { name: "授权 Bot" });
    await grant.getByRole("combobox", { name: "Bot", exact: true }).click();
    await grant.getByRole("option", { name: "工作助手" }).click();
    await expect(grant.getByRole("radio", {name:"发送邮件 · 禁止"})).toBeChecked();
    await grant.getByRole("radio", {name:"发送邮件 · 免审批"}).check();
    await expect(grant.getByText("Bot 可直接向任意收件人发送邮件。")).toBeVisible();
    await page.screenshot({ path: info.outputPath("gmail-columns.png"), animations: "disabled" });
    await grant.getByRole("button", { name: "保存" }).click();
    await panel.getByRole("link", { name: "管理 Gmail" }).click();
    await expect(panel.getByText("personal@example.test", { exact: true })).toBeVisible();
    await expect(panel.getByText("发送邮件 · 免审批", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "编辑权限" }).click();
    const edit = page.getByRole("dialog", { name: "编辑 Bot 权限" });
    await expect(edit.getByRole("radio", {name:"发送邮件 · 免审批"})).toBeChecked();
    await edit.getByRole("radio", {name:"发送邮件 · 需审批"}).check();
    await edit.getByRole("button", { name: "保存" }).click();
    await expect(panel.getByText("发送邮件 · 每次审批", { exact: true })).toBeVisible();
    await expect.poll(async () => (await (await request.get("/api/connectors")).json()).grants[0].autoApproveWrites).toBeUndefined();
    await panel.getByRole("button", { name: "编辑权限" }).click();
    await expect(edit.getByRole("radio", {name:"发送邮件 · 需审批"})).toBeChecked();
    await edit.getByRole("radio", {name:"发送邮件 · 禁止"}).check();
    await edit.getByRole("button", { name: "保存" }).click();
    await expect.poll(async () => (await (await request.get("/api/connectors")).json()).grants[0].access).toBe("read");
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
    await second.getByRole("button", { name: "授权 Bot", exact: true }).click();
    await expect(grant.getByRole("radio", {name:"发送邮件 · 禁止"})).toBeChecked();
    await expect(grant.getByRole("radio", {name:"发送邮件 · 需审批"})).toBeDisabled();
    await expect(grant.getByRole("radio", {name:"发送邮件 · 免审批"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(grant).toBeHidden();
    await second.getByRole("button", { name: "编辑账号标签" }).click();
    const rename = page.getByRole("dialog", { name: "编辑账号标签" });
    await rename.getByLabel("账号标签").fill("设计");
    await rename.getByRole("button", { name: "保存" }).click();
    await expect(second.getByText("设计", { exact: true })).toBeVisible();
    await second.getByRole("button", { name: "重新授权" }).click();
    await authorize("first-fixture");
    await expect(wait.getByRole("alert")).toContainText("原账号");
    await page.keyboard.press("Escape");
    await expect(panel.getByText("尚未授权 Bot", { exact: true })).toHaveCount(1);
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
  let installed = false;
  await page.route("**/api/connectors/github/*/repositories?*", r => r.fulfill({json:{repositories:[
    {full_name:"team/demo",private:true,has_issues:installed,permissions:{admin:true,push:true},
      appAccess:{status:installed ? "granted" : "missing",installationId:42,writes:installed ? ["issues","pulls"] : []}},
  ],more:false}}));
  await panel.getByRole("button", { name: "授权 Bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "授权 Bot" });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await dialog.getByRole("option", { name: "构建助手 · Ubuntu" }).click();
  await dialog.getByRole("checkbox", {name:"team/demo 私有"}).check();
  await expect(dialog.getByText("App 未授权", {exact:true})).toBeVisible();
  await expect(dialog.getByRole("link", {name:/管理 App 授权/})).toHaveAttribute("href", /installations\/42$/);
  await expect(dialog.getByRole("link", {name:/仓库设置/})).toHaveAttribute("href","https://github.com/team/demo/settings");
  await expect(dialog.getByRole("button",{name:"协作免审批"})).toBeDisabled();
  await expect(dialog.getByLabel("Issue 与评论 · 需审批")).toBeDisabled();
  await page.screenshot({path:info.outputPath("missing-access.png")});
  installed = true;
  await dialog.getByRole("button",{name:"刷新权限"}).click();
  await expect(dialog.getByLabel("Issue 与评论 · 需审批")).toBeEnabled();
  await expect(dialog.getByLabel("提交与推送代码 · 需审批")).toBeDisabled();
  await expect(dialog.getByLabel("删除远端分支 · 需审批")).toBeDisabled();
  await expect(dialog.getByLabel("合并 PR · 需审批")).toBeDisabled();
  await expect(dialog.getByRole("checkbox", {name:"team/demo 私有"})).toBeChecked();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(panel.getByText("只读 · team/demo")).toBeVisible();
  expect(grants[0]).toMatchObject({ agentId: remote.id, connectionId: account.id, repositories: ["team/demo"] });
  await panel.getByText("工作区主机", { exact: true }).click();
  await expect(panel.getByRole("button", { name: "撤销访问" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("joined.png"), animations: "disabled" });
});

test("respects disabled runtime connectors on older hosts without offering an unsupported approval mode", async ({ page }) => {
  let disabled = true;
  await page.route("**/api/connectors", async route => {
    const response = await route.fetch();
    const json = await response.json();
    delete json.nativeAsk;
    json.nativeDisabled = disabled ? ["codex-app-server"] : [];
    await route.fulfill({ response, json });
  });
  await page.route("**/api/connectors/runtimes/codex-app-server", async route => {
    expect(route.request().postDataJSON()).toEqual({ disabled: !disabled });
    disabled = !disabled;
    await route.fulfill({ json: {} });
  });
  await page.goto("/#connectors");
  const legacy = page.getByRole("switch", { name: "Codex 自带连接器" });
  await expect(legacy).not.toBeChecked();
  await expect(page.getByRole("radio", { name: "Codex · 免审批" })).toHaveCount(0);
  await legacy.click();
  await expect(legacy).toBeChecked();
  await legacy.click();
  await expect(legacy).not.toBeChecked();
});

test("groups verified cloud Dot in sidebar and agent details while keeping unverified legacy Dot separate", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const { agent: localDot, conversation } = await (await request.post("/api/agents", { data: {
    name: "OpenAI Dot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } })).json();
  const hostA = "1".repeat(64);
  const hostB = "2".repeat(64);
  const hostC = "3".repeat(64);
  const remoteUnverifiedId = "dot-legacy-unverified";
  const remoteUnverifiedAgent = {
    ...localDot,
    id: remoteUnverifiedId,
    name: "OpenAI Dot",
    providerId: "external-dot-mcp",
    cloudIdentity: { source: "dot_legacy", status: "unverified", reason: "legacy_binding" },
    connectorCapabilities: [],
  };
  const verifiedDot = {
    ...localDot,
    providerId: "external-dot-mcp",
    cloudIdentity: {
      principalId: "dot:v1:verified123",
      source: "dot_worker_mesh",
      status: "verified",
      issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
      accountLabel: "entra-dot-0123456789abcdef.example.workers.dev",
      authEpoch: "a".repeat(24),
      hosts: [
        { hostId: hostA, hostName: "MacBook", agentId: localDot.id, online: true },
        { hostId: hostB, hostName: "Ubuntu", agentId: hostB + "~" + localDot.id, online: true },
        { hostId: "4".repeat(64), hostName: "Fedora", agentId: "4".repeat(64) + "~" + localDot.id, online: false },
      ],
    },
    connectorCapabilities: [],
  };
  await page.route("**/api/agents", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.agents = json.agents.map((item: { id: string }) => item.id === localDot.id ? verifiedDot : item);
    await route.fulfill({ response, json });
  });
  await page.route("**/api/workspace**", route => route.fulfill({ json: {
    hostId: hostA,
    workspaceId: hostA,
    mesh: true,
    shared: true,
    selection: null,
    hosts: [
      { id: hostA, name: "MacBook", platform: "macos", online: true, agents: [verifiedDot] },
      { id: hostB, name: "Ubuntu", platform: "linux", online: true, agents: [] },
      { id: hostC, name: "Debian", platform: "linux", online: true, agents: [remoteUnverifiedAgent] },
    ],
  } }));
  await page.route("**/api/workspace/hosts/" + hostC + "/**", route => route.fulfill({ json: {
    conversations: [], threads: [], previews: {}, replySeqs: {}, waitingConversationIds: [],
  } }));
  await page.goto("/#chat/" + conversation.id);
  const verifiedRow = page.locator(".sidebar .sidebar-agent").filter({ hasText: "云端 · 3 台主机" });
  const unverifiedRow = page.locator(".sidebar .sidebar-agent").filter({ hasText: "Debian · 待核验" });
  await expect(verifiedRow).toHaveCount(1);
  await expect(unverifiedRow).toHaveCount(1);
  await page.getByRole("button", { name: /^查看助手资料：/u }).click();
  const panel = page.getByRole("complementary", { name: "助手资料" });
  await expect(panel).toContainText("已核验");
  await expect(panel).toContainText("entra-dot-0123456789abcdef.example.workers.dev");
  await expect(panel).toContainText("MacBook · 此电脑");
  await expect(panel).toContainText("Ubuntu · 在线");
  await expect(panel).toContainText("Fedora · 离线");
  await page.screenshot({ path: info.outputPath("dot-directory-identity.png"), animations: "disabled" });
  await unverifiedRow.click();
  await expect(panel).toContainText("待核验");
  await expect(panel).toContainText("旧绑定");
});

test("filters Gmail candidates by capability, groups verified cloud grants, and supports per-host revoke", { tag: "@fresh-daemon" }, async ({ page }, info) => {
  const hostA = "a".repeat(64);
  const hostB = "b".repeat(64);
  const hostC = "c".repeat(64);
  const dotId = "11111111-1111-4111-8111-111111111111";
  const mailBotId = "22222222-2222-4222-8222-222222222222";
  const legacyDotId = hostC + "~" + dotId;
  const remoteDotId = hostB + "~" + dotId;
  const account = {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "gmail" as const,
    label: "ops@example.test",
    canWrite: true,
    needsSignIn: false,
  };
  let grants = [
    { connectionId: account.id, agentId: dotId, access: "read", repositories: [] },
    { connectionId: account.id, agentId: remoteDotId, access: "write", repositories: [] },
    { connectionId: account.id, agentId: legacyDotId, access: "read", repositories: [] },
  ];
  const verifiedIdentity = {
    principalId: "dot:v1:verified123",
    source: "dot_worker_mesh",
    status: "verified",
    issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
    accountLabel: "entra-dot-0123456789abcdef.example.workers.dev",
    authEpoch: "a".repeat(24),
  };
  await page.route("**/api/connectors", route => route.fulfill({ json: {
    accounts: [account],
    grants,
    nativeDisabled: [],
    nativeAsk: [],
    signInAvailable: { github: false, gmail: false, outlook: false },
    selfHost: { id: hostA, name: "MacBook" },
    localBots: [
      { id: mailBotId, name: "邮件助手", providerId: "codex-app-server", connectorCapabilities: ["github", "gmail"] },
      { id: dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: verifiedIdentity, connectorCapabilities: [] },
    ],
    connectorHosts: [
      {
        id: hostB,
        name: "Ubuntu",
        accounts: [account.id],
        blocked: [],
        bots: [{ id: remoteDotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: verifiedIdentity, connectorCapabilities: [] }],
      },
      {
        id: hostC,
        name: "Debian",
        accounts: [account.id],
        blocked: [],
        bots: [{ id: legacyDotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_legacy", status: "unverified", reason: "legacy_binding" }, connectorCapabilities: [] }],
      },
    ],
  } }));
  await page.route("**/api/connectors/grants/revoke", async route => {
    const body = route.request().postDataJSON();
    grants = grants.filter(g => !(g.connectionId === body.connectionId && g.agentId === body.agentId));
    await route.fulfill({ json: {} });
  });
  await page.route("**/api/connectors/grants/" + account.id + "/*", async route => {
    const id = decodeURIComponent(route.request().url().split("/").at(-1)!);
    grants = grants.filter(g => !(g.connectionId === account.id && g.agentId === id));
    await route.fulfill({ json: {} });
  });

  await page.goto("/#connectors/gmail");
  const panel = page.getByRole("region", { name: "Gmail", exact: true });
  const group = panel.locator(".connector-grant-group");
  await expect(group).toHaveCount(1);
  await expect(group).toContainText("已核验云端主体");
  await expect(group).toContainText("ops@example.test");
  await expect(group).toContainText("2 台主机");
  await expect(group).toContainText("MacBook（此电脑）");
  await expect(group).toContainText("Ubuntu");
  await expect(group).toContainText("无 Gmail 工具能力 · 仅可查看和撤销");
  await expect(group.getByRole("button", { name: "编辑权限" })).toHaveCount(0);
  await expect(panel).toContainText("Debian");
  await expect(panel).toContainText("待核验");
  await expect(panel).toContainText("旧绑定");
  await page.screenshot({ path: info.outputPath("gmail-dot-grouped-grants.png"), animations: "disabled" });

  // Dot without Gmail capability must be excluded from new grant candidates.
  await panel.getByRole("button", { name: "授权 Bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "授权 Bot", exact: true });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  const listbox = page.getByRole("listbox", { name: "Bot", exact: true });
  await expect(listbox.getByRole("option", { name: "邮件助手", exact: true })).toBeVisible();
  await expect(listbox.getByRole("option", { name: /OpenAI Dot/u })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // Revoke Ubuntu only; MacBook and Debian stay intact.
  const ubuntuRow = group.locator(".connector-grant").filter({ hasText: "Ubuntu" });
  await ubuntuRow.getByRole("button", { name: "撤销", exact: true }).click();
  await page.getByRole("dialog", { name: "撤销 Bot 权限", exact: true }).getByRole("button", { name: "确认", exact: true }).click();
  await expect(group).toContainText("1 台主机");
  await expect(group).toContainText("MacBook（此电脑）");
  await expect(panel).toContainText("Debian");

  // Revoke unverified Debian grant independently; MacBook stays intact.
  const debianRow = panel.locator(".connector-account > .connector-grant").filter({ hasText: "Debian" });
  await debianRow.getByRole("button", { name: "撤销", exact: true }).click();
  await page.getByRole("dialog", { name: "撤销 Bot 权限", exact: true }).getByRole("button", { name: "确认", exact: true }).click();
  await expect(debianRow).toHaveCount(0);
  await expect(group).toContainText("MacBook（此电脑）");
});

test("renders distinct unverified Dot reasons and groups capability-enabled Dot candidates by host scope", { tag: "@fresh-daemon" }, async ({ page }) => {
  const hostB = "b".repeat(64);
  const hostD = "d".repeat(64);
  const hostE = "e".repeat(64);
  const hostF = "f".repeat(64);
  const host0 = "0".repeat(64);
  const dotId = "11111111-1111-4111-8111-111111111111";
  const unverifiedCandidateId = "55555555-5555-4555-8555-555555555555";
  const remoteDotId = hostB + "~" + dotId;
  const account = {
    id: "44444444-4444-4444-8444-444444444444",
    kind: "gmail" as const,
    label: "ops@example.test",
    canWrite: true,
    needsSignIn: false,
  };
  const verifiedIdentity = {
    principalId: "dot:v1:verified123",
    source: "dot_worker_mesh",
    status: "verified",
    issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
    accountLabel: "entra-dot-0123456789abcdef.example.workers.dev",
    authEpoch: "a".repeat(24),
  };
  const savedGrants: Record<string, unknown>[] = [];
  await page.route("**/api/connectors", route => route.fulfill({ json: {
    accounts: [account],
    grants: [
      { connectionId: account.id, agentId: hostD + "~" + dotId, access: "read", repositories: [] },
      { connectionId: account.id, agentId: hostE + "~" + dotId, access: "read", repositories: [] },
      { connectionId: account.id, agentId: hostF + "~" + dotId, access: "read", repositories: [] },
      { connectionId: account.id, agentId: host0 + "~" + dotId, access: "read", repositories: [] },
    ],
    nativeDisabled: [],
    nativeAsk: [],
    signInAvailable: { github: false, gmail: false, outlook: false },
    selfHost: undefined,
    localBots: [
      { id: dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: verifiedIdentity, connectorCapabilities: ["gmail"] },
    ],
    connectorHosts: [
      {
        id: hostB, name: "Ubuntu", accounts: [account.id], blocked: [],
        bots: [{ id: remoteDotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: verifiedIdentity, connectorCapabilities: ["gmail"] }],
      },
      {
        id: hostD, name: "Host-1", accounts: [account.id], blocked: [],
        bots: [
          { id: hostD + "~" + dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_worker_mesh", status: "unverified", reason: "unverified_source" }, connectorCapabilities: [] },
          { id: hostD + "~" + unverifiedCandidateId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_legacy", status: "unverified", reason: "legacy_binding" }, connectorCapabilities: ["gmail"] },
        ],
      },
      {
        id: hostE, name: "Host-2", accounts: [account.id], blocked: [],
        bots: [{ id: hostE + "~" + dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_worker_mesh", status: "unverified", reason: "verification_failed" }, connectorCapabilities: [] }],
      },
      {
        id: hostF, name: "Host-3", accounts: [account.id], blocked: [],
        bots: [{ id: hostF + "~" + dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_worker_mesh", status: "unverified", reason: "session_mismatch" }, connectorCapabilities: [] }],
      },
      {
        id: host0, name: "", accounts: [account.id], blocked: [],
        bots: [{ id: host0 + "~" + dotId, name: "OpenAI Dot", providerId: "external-dot-mcp", cloudIdentity: { source: "dot_worker_mesh", status: "unverified" }, connectorCapabilities: [] }],
      },
    ],
  } }));
  await page.route("**/api/connectors/grants", async route => {
    const body = route.request().postDataJSON();
    savedGrants.push(body);
    await route.fulfill({ json: {} });
  });

  await page.goto("/#connectors/gmail");
  const panel = page.getByRole("region", { name: "Gmail", exact: true });
  await expect(panel).toContainText("来源未核验");
  await expect(panel).toContainText("核验失败");
  await expect(panel).toContainText("会话不一致");
  await expect(panel).toContainText("缺少可信标识");
  await expect(panel).toContainText("远端主机");

  await panel.getByRole("button", { name: "授权 Bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "授权 Bot", exact: true });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  const listbox = page.getByRole("listbox", { name: "Bot", exact: true });
  await expect(listbox.locator(".select-group-label")).toContainText("已核验云端主体");
  await expect(listbox.getByRole("option", { name: "OpenAI Dot · 此电脑", exact: true })).toBeVisible();
  await expect(listbox.getByRole("option", { name: "OpenAI Dot · Host-1 · 待核验", exact: true })).toBeVisible();
  await listbox.getByRole("option", { name: "OpenAI Dot · Ubuntu", exact: true }).click();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => savedGrants[0]).toMatchObject({ connectionId: account.id, agentId: remoteDotId });
});

test("offers separate Microsoft revocation and local cleanup for legacy accounts", async ({ page }, info) => {
  const id = "22ba65e3-7b53-49aa-9829-7a86b37ab6b8";
  let removed = false;
  await page.route("**/api/connectors", async route => {
    const settings = await (await route.fetch()).json();
    await route.fulfill({ json: { ...settings, accounts: removed ? [] :
      [{ id, kind: "outlook", label: "legacy", canWrite: true, needsSignIn: false }] } });
  });
  await page.route("**/api/connectors/accounts/" + id, async route => {
    expect(route.request().method()).toBe("DELETE");
    removed = true;
    await route.fulfill({ status: 204 });
  });
  await page.goto("/");
  await page.locator(".workspace-account").getByRole("button", { name: "连接器", exact: true }).click();
  const legacy = page.getByText("Outlook (已停用) · legacy");
  await expect(legacy).toBeVisible();
  await expect(page.getByRole("link", { name: /个人账号撤权/ })).toHaveAttribute("href", "https://account.live.com/consent/Manage");
  await expect(page.getByRole("link", { name: /工作或学校账号撤权/ })).toHaveAttribute("href", "https://myapps.microsoft.com/");
  await page.screenshot({ path: info.outputPath("retired.png") });
  await page.getByRole("button", { name: "断开旧账号" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Microsoft 端的授权需另行撤销");
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(legacy).toHaveCount(0);
  expect(removed).toBe(true);
});
