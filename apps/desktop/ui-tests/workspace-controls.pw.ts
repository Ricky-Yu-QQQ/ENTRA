import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures.js";

test("previews image and UTF-8 attachments, and downloads binary files intact", async ({ page, request }, info) => {
  const response = await request.post("/api/agents", { data: {
    name: "归档助手", providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(response).toBeOK();
  const { agent } = await response.json();
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "归档材料" } });
  await expect(chat).toBeOK();
  const { conversation } = await chat.json();
  const files = [
    { id: "pixel", name: "像素.png", mimeType: "image/png", bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=", "base64") },
    { id: "text", name: "记录.bin", mimeType: "application/octet-stream", bytes: Buffer.from("归档记录\n") },
    { id: "raw", name: "归档.bin", mimeType: "application/octet-stream", bytes: Buffer.from([0, 1, 2, 255]) },
    { id: "control", name: "运行日志.bin", mimeType: "application/octet-stream", bytes: Buffer.from("log\u0000data") },
    { id: "removed", name: "过期记录.txt", mimeType: "text/plain", bytes: Buffer.from("") },
  ];
  await page.route(`**/api/agents/${agent.id}/artifacts`, (route) => route.fulfill({ json: {
    artifacts: files.map(({ bytes, ...file }) => ({ ...file, sizeBytes: bytes.length })),
  } }));
  const releaseImage = Promise.withResolvers<void>();
  await page.route("**/api/artifacts/*?encoding=base64", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    const file = files.find((entry) => entry.id === id);
    if (!file || file.id === "removed") return route.fulfill({ status: 410, json: { message: "附件已过期" } });
    if (file.id === "pixel") await releaseImage.promise;
    await route.fulfill({ json: { content: file.bytes.toString("base64") } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "查看助手资料：归档助手" }).click();
  const details = page.getByRole("complementary", { name: "助手资料" });
  await details.getByRole("button", { name: "附件", exact: true }).click();
  await details.getByRole("button", { name: "媒体", exact: true }).click();
  await details.getByRole("button", { name: /像素\.png/u }).click();
  const image = page.getByRole("region", { name: "像素.png" });
  try { await expect(image.getByRole("status")).toHaveText("正在读取文件…"); }
  finally { releaseImage.resolve(); }
  await expect(image.getByRole("img", { name: "像素.png" })).toHaveJSProperty("naturalWidth", 1);
  await page.screenshot({ path: info.outputPath("artifact-image.png") });
  await image.getByRole("button", { name: "关闭预览" }).click();

  await details.getByRole("button", { name: "文件", exact: true }).click();
  await details.getByRole("button", { name: /记录\.bin/u }).click();
  await expect(page.getByRole("region", { name: "记录.bin" }).locator("pre")).toHaveText("归档记录");
  await page.keyboard.press("Escape");
  await details.getByRole("button", { name: /运行日志\.bin/u }).click();
  await expect(page.getByRole("region", { name: "运行日志.bin" }).getByText("保存后可打开此文件。")).toBeVisible();
  await page.keyboard.press("Escape");
  await details.getByRole("button", { name: /归档\.bin/u }).click();
  const binary = page.getByRole("region", { name: "归档.bin" });
  await expect(binary.getByText("保存后可打开此文件。")).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await binary.getByRole("link", { name: "下载" }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("归档.bin");
  expect(await readFile(await file.path())).toEqual(files[2].bytes);
  await page.keyboard.press("Escape");
  await details.getByRole("button", { name: /过期记录\.txt/u }).click();
  await expect(page.getByRole("region", { name: "过期记录.txt" }).getByRole("alert")).toHaveText("附件已过期");
  await expect(page.getByRole("region", { name: "过期记录.txt" }).getByRole("link", { name: "下载" })).toHaveCount(0);
});

test("opens transcript media in the preview and keeps large videos out of the inline player", async ({ page, request }) => {
  const created = await request.post("/api/agents", { data: {
    name: "媒体验收", providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(created).toBeOK();
  const { agent } = await created.json();
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "媒体附件" } });
  await expect(chat).toBeOK();
  const { conversation } = await chat.json();
  // Three 16×16 VP8 frames and 10 ms of silent mono PCM keep this test independent of remote media and codecs installed on the host.
  const video = [
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAH9EU2bdLlNu4tTq4QVSalmU6yBbk27i1OrhBZUrmtTrIGT",
    "TbuLU6uEH0O2dVOsgdRNu4xTq4QcU7trU6yCAevsrgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCr",
    "XsYMPQkBEiYRDODMzTYCGQ2hyb21lV0GGQ2hyb21lFlSua7yuuteBAXPFh0tb8T/I2mmDgQFV7oEBhoVWX1ZQOOCdsIEQuoEQU8CBAVWwkF",
    "WxgQFVuYECVbqBDVW7gQEfQ7Z1AQAAAAAAAQvngQCg6KG9gQAAAPACAJ0BKhAAEAAABwiFhYiZhIgBJBATrVAfwB/QEGpvcP7Xlf/6/mxHM",
    "9L/6/n//oWQYLocf+g3AHWhpqak7oEBpZ8QAgCdASoQABAAAAcIhYWImYSIASQQAGBrAP7/uoMAoM2hrIEAXACxAQAAEAkgAMABgf+gYAYQ/",
    "vkqb/+U9jivo/8p+//xDtjUH3n/4fwAdaGZppfugQGlktEBAAAQCSAAwADCwX+gAEAAAPuBAKDNoayBALgAsQEAABAJIADAAYH/oGAHeP7e1j",
    "/80F4SW6//zQb/+7Aiypev//dWAHWhmaaX7oEBpZLRAQAAEAkgAMAAwsF/oABAAAD7gVwcU7trjbuLs4EAt4b3gQHxgdQ=",
  ].join("");
  const audio = Buffer.concat([
    Buffer.from("UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAA=", "base64"),
    Buffer.alloc(160),
  ]).toString("base64");
  const artifacts = [
    { id: "clip", name: "回归录屏.webm", mimeType: "Video/WebM; codecs=vp8", sizeBytes: 557 },
    { id: "long-clip", name: "完整录像.webm", mimeType: "video/webm", sizeBytes: 5 * 1024 * 1024 },
    { id: "audio", name: "录音.wav", mimeType: "audio/wav", sizeBytes: 2048 },
    { id: "missing-image", name: "失效附件.png", mimeType: "image/png", sizeBytes: 2048 },
  ];
  await page.route(`**/api/conversations/${conversation.id}/messages?replyParts=1*`, (route) => route.fulfill({
    json: { messages: [{
      id: "media-reply", conversationId: conversation.id, seq: 1, role: "assistant", content: "回归测试媒体附件",
      createdAt: "2026-12-10T08:00:00.000Z", traceSteps: [], a2uiSurfaces: [], artifacts,
    }] },
  }));
  const mediaRequests: string[] = [];
  await page.route("**/api/artifacts/*?encoding=base64", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    if (id === "missing-image") return route.fulfill({ status: 410, json: { message: "附件已过期" } });
    mediaRequests.push(id!);
    return route.fulfill({ json: { content: id === "audio" ? audio : video } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  const transcript = page.locator(".transcript");
  const clip = transcript.getByRole("button", { name: "回归录屏.webm", exact: true });
  const long = transcript.getByRole("button", { name: "完整录像.webm", exact: true });
  await expect(clip.locator("video")).toHaveJSProperty("videoWidth", 16);
  await expect(clip.locator("video")).toHaveJSProperty("controls", false);
  await expect(long).toContainText("5.0 MB");
  await expect(long).toBeInViewport();
  await expect(long.locator("video")).toHaveCount(0);
  expect(mediaRequests).toEqual(["clip"]);
  await long.click();
  const player = page.getByRole("region", { name: "完整录像.webm" }).locator("video");
  await expect(player).toHaveJSProperty("videoWidth", 16);
  await expect(player).toHaveJSProperty("controls", true);
  expect(mediaRequests).toEqual(["clip", "long-clip"]);
  await page.keyboard.press("Escape");

  const recording = transcript.getByRole("button", { name: "录音.wav", exact: true });
  await expect(recording).toContainText("2.0 KB");
  await recording.click();
  await expect(page.getByRole("region", { name: "录音.wav" }).locator("audio")).toHaveJSProperty("duration", 0.01);
  await page.keyboard.press("Escape");
  const missing = transcript.getByRole("button", { name: "失效附件.png", exact: true });
  await expect(missing.locator("img")).toHaveCount(0);
  await missing.click();
  await expect(page.getByRole("region", { name: "失效附件.png" }).getByRole("alert")).toHaveText("附件已过期");
});

test("pairs a device, filters the list, and confirms revocation from its details", async ({ page, request }, info) => {
  await page.route("**/api/pairing/sessions", (route) => route.request().postDataJSON().tailnetEndpoint === "invalid endpoint"
    ? route.fulfill({ status: 422, json: { message: "无效的 Tailnet 地址" } })
    : route.continue());
  await page.goto("/#devices");
  await page.clock.install();
  const pair = page.getByRole("button", { name: "配对设备", exact: true });
  await pair.click();
  const dialog = page.getByRole("dialog", { name: "配对设备", exact: true });
  const endpoint = dialog.getByRole("textbox", { name: "Tailnet 地址（可选）" });
  const generate = dialog.getByRole("button", { name: "生成配对码" });
  await endpoint.fill("invalid endpoint");
  await generate.click();
  await expect(dialog.getByRole("alert")).toHaveText("无效的 Tailnet 地址");
  await endpoint.fill(" 100.64.0.1:3192 ");
  async function generateCode() {
    const session = page.waitForResponse((response) => response.url().endsWith("/api/pairing/sessions") && response.status() === 201);
    await generate.click();
    return (await (await session).json()).pairing;
  }
  const qr = dialog.getByRole("img", { name: "设备配对码" });
  const first = await generateCode();
  await expect(qr).toBeVisible();
  const expiresIn = Date.parse(first.expiresAt) - await page.evaluate(() => Date.now());
  await page.clock.fastForward(expiresIn + 1000);
  await expect(dialog.getByRole("alert")).toHaveText("配对码已过期，可以重新生成。");
  await expect(qr).toBeHidden();
  await page.clock.setSystemTime(Date.now());
  const pairing = await generateCode();
  expect(pairing.pairCode).not.toBe(first.pairCode);
  await expect(qr).toHaveAttribute("src", /^data:image\/png;base64,/u);
  await expect(dialog.getByText("100.64.0.1:3192", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("device-pairing.png"), mask: [qr] });
  await dialog.getByRole("button", { name: "完成" }).click();
  await expect(dialog).toBeHidden();

  const redeemed = await request.post("/api/pairing/redeem", { data: {
    pairCode: pairing.pairCode, name: "外勤测试手机", platform: "android", pairingKey: "D".repeat(42) + "A",
  } });
  expect(redeemed.status()).toBe(200);
  const filters = page.getByRole("group", { name: "筛选", exact: true });
  const search = page.getByRole("searchbox", { name: "搜索设备" });
  await search.fill("找不到的手机");
  await expect(page.getByText("没有匹配的记录")).toBeVisible();
  await page.getByRole("button", { name: "清除筛选" }).click();
  await expect(search).toBeEmpty();
  await filters.getByRole("button", { name: /^已授权/u }).click();
  const phone = page.getByRole("link", { name: /外勤测试手机/u });
  await phone.click();
  const details = page.getByRole("dialog", { name: "外勤测试手机" });
  await expect(details.getByText("Android", { exact: true })).toBeVisible();
  const revoke = details.getByRole("button", { name: "撤销授权" });
  await revoke.click();
  const confirm = page.getByRole("dialog", { name: "撤销设备授权 · 外勤测试手机" });
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(revoke).toBeVisible();
  await revoke.click();
  await confirm.getByRole("button", { name: "撤销授权" }).click();
  await expect(details.getByText("已撤销", { exact: true })).toBeVisible();
  await expect(revoke).toHaveCount(0);
  await details.getByRole("button", { name: "关闭" }).click();
  await expect(phone).toHaveCount(0);
  await filters.getByRole("button", { name: /^已撤销/u }).click();
  await expect(phone).toBeVisible();
});

test("refreshes Tailnet diagnostics and confirms enabling TCP Serve", async ({ page }, info) => {
  const statuses = [
    { installed: false, running: false, serveTcpActive: null, magicDns: null, tailnetIp: null },
    { installed: true, running: false, serveTcpActive: false, magicDns: null, tailnetIp: null },
    { installed: true, running: true, serveTcpActive: null, magicDns: null, tailnetIp: "100.64.1.20" },
    { installed: true, running: true, serveTcpActive: false, magicDns: "workstation.example.ts.net", tailnetIp: "100.64.1.20" },
    { installed: true, running: true, serveTcpActive: true, magicDns: "workstation.example.ts.net", tailnetIp: "100.64.1.20" },
  ];
  let statusIndex = 0;
  await page.route("**/api/network/tailscale", (route) => route.fulfill({ json: { port: 3192, ...statuses[statusIndex] } }));
  await page.route("**/api/network/tailscale/serve", (route) => {
    expect(route.request().method()).toBe("POST");
    statusIndex = 4;
    return route.fulfill({ status: 204 });
  });
  await page.goto("/#devices");
  const panel = page.locator(".network-panel");
  const refresh = page.getByRole("button", { name: "刷新设备与网络" });
  await expect(panel).toContainText("未安装");
  for (const [index, label] of ["未运行", "状态未知", "未启用"].entries()) {
    statusIndex = index + 1;
    await refresh.click();
    await expect(panel).toContainText(label);
  }
  await expect(panel).toContainText("workstation.example.ts.net");
  await panel.getByRole("button", { name: "启用", exact: true }).click();
  const enable = page.getByRole("dialog", { name: "启用 Tailscale TCP Serve" });
  await enable.getByRole("button", { name: "启用", exact: true }).click();
  await expect(panel).toContainText("已启用");
  await expect(enable).toBeHidden();
  await page.screenshot({ path: info.outputPath("tailnet-enabled.png") });
});

test("opens settings from keyboard search and exercises the interactive A2UI examples", async ({ page }, info) => {
  await page.goto("/#chat");
  await expect(page.getByRole("button", { name: "快速查找", exact: true })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "快速查找" });
  const query = palette.getByRole("searchbox");
  await expect(query).toBeFocused();
  await query.fill("无此设置的唯一关键字");
  await expect(palette.getByText("没有找到结果")).toBeVisible();
  await query.press("Enter");
  await expect(palette).toBeVisible();
  await query.fill("设置");
  const choices = palette.locator("button[data-search-index]");
  await expect(choices.first()).toHaveClass(/chosen/u);
  await query.press("ArrowUp");
  await expect(choices.last()).toHaveClass(/chosen/u);
  await query.press("ArrowDown");
  await expect(choices.first()).toHaveClass(/chosen/u);
  await query.fill(" a2ui ");
  await query.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(/#a2ui$/u);
  const catalog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(catalog.getByRole("heading", { name: "A2UI 组件图鉴", exact: true })).toBeVisible();
  const activeSection = catalog.getByRole("navigation").locator('[aria-current="page"]');
  await expect(activeSection).toHaveAccessibleName("A2UI 组件图鉴");
  await expect(activeSection).toBeFocused();
  const group = catalog.getByRole("group", { name: "组件分类" });
  await group.getByRole("button", { name: /^输入与操作/u }).click();
  const form = catalog.locator("article").filter({ has: page.getByRole("heading", { name: "表单", exact: true }) });
  await expect(catalog.getByRole("heading", { name: "图表", exact: true })).toHaveCount(0);
  await form.getByRole("textbox", { name: "发布说明" }).fill("补齐设备配对回归");
  await form.getByRole("combobox", { name: "发布渠道" }).click();
  await page.getByRole("option", { name: "稳定版" }).click();
  const submit = form.getByRole("button", { name: "提交记录" });
  await submit.click();
  await expect(submit).toBeDisabled();
  await expect(form.locator("output")).toHaveText("submit_release · 补齐设备配对回归 · stable");
  await form.getByRole("button", { name: "重试示例" }).click();
  await expect(form.getByRole("textbox", { name: "发布说明" })).toBeEmpty();
  await expect(submit).toBeEnabled();
  const approval = catalog.locator("article").filter({ has: page.getByRole("heading", { name: "审批", exact: true }) });
  await approval.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(approval.locator("output")).toHaveText("reject");

  await group.getByRole("button", { name: /^数据展示/u }).click();
  const chart = catalog.locator("article").filter({ has: page.getByRole("heading", { name: "图表", exact: true }) });
  await expect(chart.locator(".message-bars")).toBeVisible();
  await chart.getByRole("combobox", { name: "图表样式" }).click();
  await page.getByRole("option", { name: "折线" }).click();
  await expect(chart.locator(".message-line-chart polyline")).toHaveAttribute("points", /8,.+312,/u);
  await expect(catalog.getByRole("table").getByText("离线恢复")).toBeVisible();
  await expect(catalog.getByText("docs/README.md")).toBeVisible();
  await page.screenshot({ path: info.outputPath("a2ui-visualization.png") });

  await catalog.getByRole("button", { name: "外观", exact: true }).click();
  await catalog.getByLabel("跟随系统").check();
  await catalog.getByRole("switch", { name: /减少动态效果/u }).check();
  await catalog.getByRole("combobox", { name: "界面语言" }).click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/a2ui.html");
  await expect(page.getByRole("main").getByRole("heading", { name: "A2UI component catalog" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
});

test("reconnects the browser after an expired session and handles an invalid token", async ({ page }, info) => {
  const fixtureToken = "fixture-browser-session";
  let authenticated = false;
  let pending = false;
  let expire = false;
  const release = Promise.withResolvers<void>();
  await page.route("**/api/agents", (route) => authenticated
    ? route.continue()
    : route.fulfill({ status: 401, json: { message: "Session expired" } }));
  await page.route("**/api/auth/session", async (route) => {
    const { token } = route.request().postDataJSON();
    if (pending) await release.promise;
    authenticated = token === fixtureToken;
    await route.fulfill(authenticated ? { status: 204 } : { status: 401, json: { message: "令牌无效" } });
  });
  await page.route("**/api/network/tailscale", (route) => {
    if (!expire) return route.continue();
    expire = false;
    authenticated = false;
    return route.fulfill({ status: 401, json: { message: "Session expired" } });
  });

  await page.goto("/#devices");
  const login = page.getByRole("heading", { name: "连接本地工作区" });
  const token = page.getByLabel("本地访问令牌");
  const connect = page.getByRole("button", { name: "连接", exact: true });
  await expect(login).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await token.fill("incorrect-fixture-token");
  await connect.click();
  await expect(page.getByRole("alert")).toHaveText("令牌无效");
  await token.fill(fixtureToken);
  pending = true;
  await connect.click();
  try { await expect(connect).toBeDisabled(); }
  finally { release.resolve(); }
  const devices = page.getByRole("heading", { name: "设备与配对" });
  await expect(devices).toBeVisible();
  await expect(page.locator(".network-panel")).toBeVisible();
  await expect(login).toBeHidden();
  expect(await page.evaluate((value) => Object.values(localStorage).includes(value), fixtureToken)).toBe(false);

  expire = true;
  await page.getByRole("button", { name: "刷新设备与网络" }).click();
  await expect(login).toBeVisible();
  await expect(token).toBeEmpty();
  await page.screenshot({ path: info.outputPath("browser-session-expired.png") });
  await token.fill(fixtureToken);
  await connect.click();
  await expect(devices).toBeVisible();
});
