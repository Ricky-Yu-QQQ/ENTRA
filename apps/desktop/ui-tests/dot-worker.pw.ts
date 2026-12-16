import { expect, test } from "./fixtures.js";

test("deploys a personal Worker after retry and confirms disabling it", async ({ page }, info) => {
  let attempts = 0;
  let enabled = false;
  const issuer = "https://entra-dot-0123456789abcdef.personal.workers.dev";
  const account = "a".repeat(32);
  const token = "test-only".repeat(4);
  await page.route("**/api/dot/worker", async route => {
    const request = route.request();
    if (request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({ account, token });
      if (++attempts === 1) return route.fulfill({ status: 502, json: { message: "Cloudflare 403" } });
      enabled = true;
    }
    if (request.method() === "PATCH") enabled = request.postDataJSON().enabled;
    await route.fulfill({ json: attempts < 2 ? { mode: "available" } :
      { mode: "worker", enabled, issuer, online: enabled, connected: false, subscribed: false } });
  });
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await button("手动配置").click();
  await expect(button("一键部署")).toBeVisible();
  await page.screenshot({ path: info.outputPath("setup.png") });
  await page.getByPlaceholder("32 位账户 ID").fill(account);
  const field = page.getByPlaceholder("Workers Scripts · Edit");
  await field.fill(token);
  await button("一键部署").click();
  await expect(page.getByText("Cloudflare 403")).toBeVisible();
  await expect(field).toHaveValue("");
  await field.fill(token);
  await button("一键部署").click();
  await expect(page.getByText(issuer + "/mcp")).toBeVisible();
  await expect(button("生成一次性配对码")).toBeVisible();
  await page.screenshot({ path: info.outputPath("worker.png") });
  await button("停用连接").click();
  await button("确认停用").click();
  await expect(button("重新启用")).toBeVisible();
  await expect(button("生成一次性配对码")).toHaveCount(0);
  await button("重新启用").click();
  await expect(button("生成一次性配对码")).toBeVisible();
  expect(attempts).toBe(2);
});

test("Cloudflare sign-in chooses a workspace account without exposing a deployment token", async ({ page }, info) => {
  const login = "11111111-1111-4111-a111-111111111111";
  const account = "b".repeat(32);
  let authorised = false;
  let deployed = false;
  await page.route("**/api/dot/cloudflare**", async route => {
    if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
    await route.fulfill({ json: { id: login, failed: false,
      challenge: authorised ? undefined : { url: "https://dash.cloudflare.com/oauth2/device/verify", code: "TEST-ONLY" },
      accounts: authorised ? [{ id: "a".repeat(32), name: "Example" }, { id: account, name: "Personal" }] : [] } });
  });
  await page.route("**/api/dot/worker", async route => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toEqual({ login, account });
      deployed = true;
    }
    await route.fulfill({ json: deployed ? { mode: "worker", shared: true, enabled: true, online: true,
      issuer: "https://entra-dot-0123456789abcdef.example.workers.dev" } : { mode: "available" } });
  });
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await expect(button("连接 Cloudflare")).toBeVisible();
  await page.screenshot({ path: info.outputPath("login.png") });
  await button("连接 Cloudflare").click();
  await expect(page.getByText("TEST-ONLY")).toBeVisible();
  authorised = true;
  await page.getByLabel("部署账户").selectOption(account);
  await button("一键部署").click();
  await expect(page.getByText(/停用将影响整个工作区/)).toBeVisible();
  await expect(button("生成一次性配对码")).toBeVisible();
  await page.screenshot({ path: info.outputPath("cloud.png") });
});

test("offers all three Dot listeners until online and delivery events are connected", async ({ page }, info) => {
  let deliverySubscribed = false;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { document.body.dataset.instructions = text; },
    } });
  });
  await page.route("**/api/dot/worker", route => route.fulfill({ json: {
    mode: "worker", enabled: true, online: true, connected: true, subscribed: true, onlineSubscribed: true,
    deliverySubscribed, issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
  } }));
  await page.goto("/#devices");
  await page.getByRole("button", { name: "配置 Dot" }).click();
  await expect(page.getByText("部分订阅")).toBeVisible();
  await page.screenshot({ path: info.outputPath("partial.png") });
  await page.getByRole("button", { name: "复制订阅指令" }).click();
  const text = await page.locator("body").getAttribute("data-instructions");
  for (const event of ["entra.message", "entra.bot_online", "entra.delivery"]) expect(text).toContain(event);
  deliverySubscribed = true;
  await expect(page.getByText("已订阅",{exact:true})).toBeVisible({timeout:8000});
  await expect(page.getByText("部分订阅")).toHaveCount(0);
});

test("copies the external endpoint and clears the pairing code after authorization", async ({ page }) => {
  let connected = false;
  const issuer = "https://dot.example.invalid";
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => { document.body.dataset.copied = value; },
    } });
  });
  await page.route("**/api/dot/worker", route => route.fulfill({ json: {
    mode: "external", issuer, connected, subscribed: false,
  } }));
  await page.route("**/api/dot/pairing", route => route.fulfill({ json: {
    code: "fixture-only", expiresAt: new Date(Date.now() + 600000).toISOString(),
  } }));
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await expect(page.getByText("自定义入口", { exact: true })).toBeVisible();
  await expect(button("停用连接")).toHaveCount(0);
  await button("复制地址").click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", issuer + "/mcp");
  await button("生成一次性配对码").click();
  await button("复制配对码").click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "fixture-only");
  await expect(page.locator(".dot-setup")).not.toContainText("fixture-only");
  connected = true;
  await expect(button("复制订阅指令")).toBeVisible({ timeout: 9000 });
  await expect(button("生成一次性配对码")).toHaveCount(0);
  await expect(button("已复制")).toHaveCount(0);
});

test("cleans up expired Cloudflare login and supports manual fallback and cancellation", async ({ page }) => {
  let deleted = 0;
  let attempts = 0;
  await page.route("**/api/dot/worker", route => route.fulfill({ json: { mode: "available" } }));
  await page.route("**/api/dot/cloudflare**", async route => {
    const method = route.request().method();
    if (method === "DELETE") {
      deleted++;
      return route.fulfill({ status: 204 });
    }
    if (method === "POST") attempts++;
    await route.fulfill({ json: {
      id: "login-" + attempts, accounts: [], failed: method === "GET" && attempts === 1,
    } });
  });
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await button("连接 Cloudflare").click();
  await expect(page.getByText(/授权失败或已过期/)).toBeVisible({ timeout: 8000 });
  await expect.poll(() => deleted).toBe(1);
  await button("手动配置").click();
  await button("返回登录").click();
  await button("连接 Cloudflare").click();
  await button("取消登录").click();
  await expect.poll(() => deleted).toBe(2);
  await expect(button("连接 Cloudflare")).toBeVisible();
  await expect(page.getByText(/授权失败或已过期/)).toHaveCount(0);
});

test("waits for the Worker to reconnect and discards expired pairing codes", async ({ page }) => {
  let online = false;
  await page.route("**/api/dot/worker", route => route.fulfill({ json: {
    mode: "worker", enabled: true, online, connected: false, subscribed: false,
    issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
  } }));
  await page.route("**/api/dot/pairing", route => route.fulfill({ json: {
    code: "expired-fixture", expiresAt: new Date(0).toISOString(),
  } }));
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await expect(page.locator(".dot-steps")).toContainText("正在回连");
  await expect(button("生成一次性配对码")).toHaveCount(0);
  online = true;
  await button("生成一次性配对码").click({ timeout: 9000 });
  await expect(button("复制配对码")).toBeVisible();
  await expect(button("复制配对码")).toHaveCount(0, { timeout: 9000 });
  await expect(button("生成一次性配对码")).toBeEnabled();
});

test("keeps missing npx guidance visible after the login button returns", async ({ page }) => {
  await page.route("**/api/dot/worker", route => route.fulfill({ json: { mode: "available" } }));
  await page.route("**/api/dot/cloudflare**", route => {
    const method = route.request().method();
    if (method === "DELETE") return route.fulfill({ status: 204 });
    return route.fulfill({ json: { id: "fixture", accounts: [], failed: method === "GET", reason: "missing_npx" } });
  });
  await page.goto("/#devices");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("配置 Dot").click();
  await button("连接 Cloudflare").click();
  const alert = page.locator(".dot-setup [role=alert]");
  await expect(alert).toContainText("未找到 npx");
  await expect(button("连接 Cloudflare")).toBeEnabled();
  await expect(button("手动配置")).toBeVisible();
  await page.waitForResponse(response => response.url().endsWith("/api/dot/worker"));
  await expect(alert).toBeInViewport();
});
