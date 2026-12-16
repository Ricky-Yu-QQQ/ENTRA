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
