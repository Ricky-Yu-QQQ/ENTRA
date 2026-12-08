import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { fixtureLoginUrl } from "../../server/test/fixtures/workspace-tailnet.js";

type Host = { url: string; token: string; conversationId: string };

async function openHost(browser: Browser, host: Host, page = "chat") {
  const context = await browser.newContext({ viewport: { width: 1100, height: 880 }, locale: "zh-CN" });
  try {
    const response = await context.request.post(host.url + "/api/auth/session", { data: { token: host.token } });
    expect(response.status()).toBe(204);
    const tab = await context.newPage();
    await tab.goto(host.url + "/#" + page);
    return { context, tab };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function startPairedWorkspaceFixture() {
  const service = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./workspace-server.mts", import.meta.url))],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  const exited = once(service, "exit");
  const output = createInterface({ input: service.stdout });
  const close = async () => {
    output.close();
    service.kill("SIGTERM");
    await exited;
  };
  try {
    const hosts = await Promise.race([
      once(output, "line").then(([line]) => JSON.parse(String(line)) as Host[]),
      exited.then(() => { throw new Error("Workspace test service stopped before it accepted connections"); }),
    ]);
    return { hosts, service, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("imports an invitation and keeps peer chats working after the first host stops", async ({ browser }, info) => {
  test.setTimeout(60_000);
  const { hosts: [mac, linux, spare], service, close } = await startPairedWorkspaceFixture();
  const read = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
  try {
    const left = await openHost(browser, mac), right = await openHost(browser, linux, "devices");
    try {
      const macBot = read(left.tab, "Mac 开发 Bot");
      await expect(macBot.locator(".sidebar-agent-host")).toHaveText("Mac fixture");
      await read(left.tab, "查看助手资料：Mac 开发 Bot").click();
      const details = left.tab.getByRole("complementary", { name: "助手资料" });
      await expect(details.locator(".context-host")).toHaveText(/Mac fixture.*此电脑/u);
      await left.tab.screenshot({ path: info.outputPath("workspace-bot-host.png") });
      await left.tab.goto(mac.url + "/#devices");
      await read(left.tab, "改名 Mac fixture").click();
      const rename = left.tab.getByRole("dialog", { name: "重命名主机" });
      const name = rename.getByRole("textbox", { name: "主机名称" });
      await expect(name).toHaveValue("Mac fixture");
      await left.tab.screenshot({ path: info.outputPath("workspace-host-rename.png") });
      await name.fill("  ");
      await read(left.tab, "保存").click();
      await expect(rename.getByRole("alert")).toBeVisible();
      await name.fill("Mac 开发台");
      await read(left.tab, "保存").click();
      await expect(rename).toBeHidden();
      await expect(read(left.tab, "改名 Mac 开发台")).toBeVisible();

      await read(left.tab, "邀请主机").click();
      await read(left.tab, "生成邀请二维码").click();
      const inviteDialog = left.tab.getByRole("dialog", { name: "邀请主机" });
      const magicDnsEndpoint = `http://workspace-fixture-0.example.ts.net:${new URL(mac.url).port}`;
      await expect(inviteDialog.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      const invitation = JSON.parse(await inviteDialog.getByRole("textbox", { name: "邀请内容" }).inputValue());
      expect(invitation.endpoint).toBe(magicDnsEndpoint);
      const qr = left.tab.getByRole("img", { name: "工作区邀请二维码" });
      const url = await qr.getAttribute("src");
      expect(url).toMatch(/^data:image\/png;base64,/u);
      const image = Buffer.from(url!.slice(url!.indexOf(",") + 1), "base64");

      await read(right.tab, "加入工作区").click();
      const join = right.tab.getByRole("dialog", { name: "加入工作区" });
      const picker = right.tab.getByLabel("二维码图片");
      await picker.setInputFiles({ name: "invalid.png", mimeType: "image/png", buffer: Buffer.from("not a PNG") });
      await expect(join.getByRole("alert")).toBeVisible();
      await picker.setInputFiles({ name: "workspace-invite.png", mimeType: "image/png", buffer: image });
      await expect(join).toContainText("Mac 开发台");
      await expect(join.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      await right.tab.screenshot({ path: info.outputPath("workspace-join-image.png") });
      await read(right.tab, "确认加入").click();
      const login = join.getByRole("link", { name: "打开 Tailscale 登录" });
      await expect(login).toHaveAttribute("href", fixtureLoginUrl);
      await read(right.tab, "取消加入").click();
      await expect(join).toBeHidden();
      await read(right.tab, "加入工作区").click();
      await right.tab.setViewportSize({ width: 390, height: 844 });
      await right.tab.getByRole("textbox", { name: "邀请内容" }).evaluate((element, data) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(data), (value) => value.charCodeAt(0))], "screenshot.png", { type: "image/png" }));
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
      }, image.toString("base64"));
      await expect(join).toContainText("Mac 开发台");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-paste-narrow.png") });
      await read(right.tab, "换一个邀请").click();
      await join.getByRole("textbox", { name: "邀请内容" }).fill(`\`\`\`json\n${JSON.stringify({
        ...invitation, endpoint: `[${magicDnsEndpoint}](${magicDnsEndpoint})`,
      })}\n\`\`\``);
      await read(right.tab, "读取邀请").click();
      await expect(join.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      await right.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({
        status: 202, json: { id: randomUUID(), phase: "failed", failure: {
          status: 503, code: "WORKSPACE_JOIN_IDENTITY_NO_RESPONSE", message: "Connection closed before an HTTP response",
        } },
      }), { times: 1 });
      await read(right.tab, "确认加入").click();
      await expect(join.getByRole("alert")).toContainText("主机身份校验失败。 连接在收到 HTTP 响应前关闭。");
      await expect(join.getByRole("alert")).toContainText("请先在加入端");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-no-response.png") });
      await right.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({
        status: 202, json: { id: randomUUID(), phase: "failed", failure: {
          status: 504, code: "WORKSPACE_JOIN_IDENTITY_TIMEOUT", message: "Host identity check timed out",
        } },
      }), { times: 1 });
      await read(right.tab, "确认加入").click();
      await expect(join.getByRole("alert")).toContainText("主机身份校验失败。 等待响应超时");
      await read(right.tab, "确认加入").click();
      await expect(login).toHaveAttribute("href", fixtureLoginUrl);
      await expect(join.getByRole("status")).toContainText("入网后会自动继续");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-tailnet-login.png") });
      await right.context.route(fixtureLoginUrl, async (route) => {
        service.send("signed-in");
        await route.fulfill({ contentType: "text/html", body: "<title>Tailscale sign-in fixture</title>" });
      });
      const loginPage = right.tab.waitForEvent("popup");
      await login.click();
      await expect(await loginPage).toHaveTitle("Tailscale sign-in fixture");
      await expect(join).toBeHidden();
      await expect(right.tab.getByRole("heading", { name: "工作区主机" })).toBeVisible();
      await expect(right.tab.locator(".workspace-host-list")).toContainText("Mac 开发台");
      await left.tab.getByRole("dialog", { name: "邀请主机" }).getByRole("button", { name: "关闭", exact: true }).click();
      await read(left.tab, "改名 Linux fixture").click();
      await name.fill("Linux 回归机");
      await read(left.tab, "保存").click();
      await expect(read(right.tab, "改名 Linux 回归机")).toBeVisible();
      await right.tab.screenshot({ path: info.outputPath("workspace-renamed-hosts-narrow.png") });
      await right.tab.setViewportSize({ width: 1100, height: 880 });
      await left.tab.goto(mac.url + "/#chat/" + mac.conversationId);
      await expect(macBot.locator(".sidebar-agent-host")).toHaveText("Mac 开发台");
      const linuxBot = read(left.tab, "Linux 测试 Bot");
      await expect(linuxBot.locator(".sidebar-agent-host")).toHaveText("Linux 回归机");
      await linuxBot.click();
      await left.tab.getByRole("textbox", { name: "消息", exact: true }).fill("Check the Linux conversation");
      await read(left.tab, "发送").click();
      await expect(left.tab.getByRole("tabpanel", { name: "Linux 测试 Bot" }).getByText("Check the Linux conversation", { exact: true })).toBeVisible();
      await read(left.tab, "Mac 开发 Bot").click();
      await read(left.tab, "委派任务").click();
      await left.tab.getByRole("combobox", { name: "接收 Bot" }).click();
      await left.tab.getByRole("option", { name: /Linux 测试 Bot/u }).click();
      await left.tab.getByRole("textbox", { name: "任务说明" }).fill("Run Linux regression with approval");
      await read(left.tab, "委派").click();
      const card = left.tab.locator(".workspace-delegation");
      await expect(card).toContainText("Run Linux regression");
      await expect(card.getByRole("status")).toContainText("等待审批");
      await read(left.tab, "批准").click();
      await expect(card.getByRole("status")).toContainText("已完成", { timeout: 12_000 });
      await left.tab.screenshot({ path: info.outputPath("workspace-completed-delegation.png") });
      const reopened = await openHost(browser, linux);
      try {
        await expect(read(reopened.tab, "Mac 开发 Bot")).toHaveAttribute("aria-current", "true");
        await expect(reopened.tab.locator(".workspace-delegation")).toContainText("Run Linux regression");
      } finally { await reopened.context.close(); }
      await card.getByRole("link", { name: "查看任务" }).click();
      await expect(left.tab.getByText("Run Linux regression with approval", { exact: true }).first()).toBeVisible();

      await right.tab.goto(linux.url + "/#devices");
      await expect(read(right.tab, "邀请主机")).toBeVisible();
      const invitationFromLinux = await right.context.request.post(linux.url + "/api/workspace/invites", {
        data: { endpoint: linux.url },
      });
      expect(invitationFromLinux.status()).toBe(201);
      const third = await openHost(browser, spare);
      try {
        const joined = await third.context.request.post(spare.url + "/api/workspace/join", { data: (await invitationFromLinux.json()).invite });
        expect(joined.status()).toBe(204);
        await expect(right.tab.locator(".workspace-host-list")).toContainText("备用机 fixture");
        service.send("stop-first");
        await expect(right.tab.locator(".workspace-host-list li").filter({ hasText: "Mac 开发台" })).toContainText("离线");
        await right.tab.screenshot({ path: info.outputPath("workspace-first-host-offline.png") });
        await right.tab.goto(linux.url + "/#chat");
        await read(right.tab, "备用机 Bot").click();
        await right.tab.getByRole("textbox", { name: "消息", exact: true }).fill("Check after Mac goes offline");
        await read(right.tab, "发送").click();
        const panel = right.tab.getByRole("tabpanel", { name: "备用机 Bot" });
        await expect(panel.getByText("Check after Mac goes offline", { exact: true })).toBeVisible();
        await expect(panel.getByText(/The simulated review is complete/u)).toBeVisible();
        await right.tab.screenshot({ path: info.outputPath("workspace-peer-chat-after-outage.png") });
      } finally { await third.context.close(); }
    } finally {
      await Promise.all([left.context.close(), right.context.close()]);
    }
  } finally {
    await close();
  }
});

test("keeps remote profile editors usable during slow saves and failed requests", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  try {
    const owner = await openHost(browser, mac);
    const { context, tab } = await openHost(browser, linux);
    const invitation = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    expect(invitation.status()).toBe(201);
    const joined = await context.request.post(linux.url + "/api/workspace/join", { data: (await invitation.json()).invite });
    expect(joined.status()).toBe(204);
    const macBot = tab.getByRole("button", { name: "Mac 开发 Bot", exact: true });
    const indexStarted = Promise.withResolvers<void>();
    const releaseIndex = Promise.withResolvers<void>();
    const relayPattern = "**/api/workspace/hosts/*/relay";
    await tab.route(relayPattern, async (route) => {
      const request = route.request().postDataJSON();
      if (request.method === "GET" && request.resource.startsWith("conversations?")) {
        indexStarted.resolve();
        await releaseIndex.promise;
      }
      await route.continue();
    });
    try {
      await tab.reload();
      await indexStarted.promise;
      await expect(macBot).toBeVisible();
      await expect(tab.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeEnabled();
      await tab.screenshot({ path: info.outputPath("workspace-while-remote-index-loads.png") });
    } finally {
      releaseIndex.resolve();
    }
    await macBot.click();
    await tab.getByRole("button", { name: "查看助手资料：Mac 开发 Bot", exact: true }).click();
    const details = tab.getByRole("complementary", { name: "助手资料" });
    await expect(details.locator(".context-host")).toContainText("Mac fixture");
    const editName = details.getByRole("button", { name: "修改助手名称" });
    const name = details.getByRole("textbox", { name: "助手名称" });
    const editDescription = details.getByRole("button", { name: "修改描述" });
    const editAvatar = details.getByRole("button", { name: "编辑助手形象" });
    const avatar = tab.getByRole("dialog", { name: "编辑助手形象" });
    const save = avatar.getByRole("button", { name: "保存", exact: true });
    const cat = avatar.getByRole("button", { name: "猫头", exact: true });

    const releaseName = Promise.withResolvers<void>();
    const nameRequest = Promise.withResolvers<void>();
    const releaseAvatar = Promise.withResolvers<void>();
    const avatarRequest = Promise.withResolvers<void>();
    let avatarAttempts = 0;
    await tab.route(relayPattern, async (route) => {
      const request = route.request().postDataJSON();
      if (request.method !== "PATCH" || !/^agents\/[\w-]+$/u.test(request.resource)) return route.continue();
      if (request.body.name === "延迟的名称") {
        nameRequest.resolve();
        await releaseName.promise;
        return route.fulfill({ status: 503, json: { message: "远端名称保存超时" } });
      }
      if (request.body.avatarDesign && ++avatarAttempts === 1) {
        return route.fulfill({ status: 503, json: { message: "远端头像暂时无法保存" } });
      }
      if (request.body.avatarDesign) {
        avatarRequest.resolve();
        await releaseAvatar.promise;
      }
      return route.continue();
    });

    try {
      await tab.evaluate(() => {
        const focus = HTMLElement.prototype.focus;
        let firstNameFocus = true;
        HTMLElement.prototype.focus = function (options) {
          if (this.getAttribute("aria-label") === "描述") return;
          if (firstNameFocus && this.getAttribute("aria-label") === "助手名称") {
            firstNameFocus = false;
            return;
          }
          focus.call(this, options);
        };
      });
      const retryFocus = tab.waitForRequest((request) => request.url().endsWith("/api/workspace/diagnostics/profile-editor") &&
        request.postDataJSON()?.phase === "focus_retried");
      await editName.click();
      await expect(name).toBeFocused();
      expect((await retryFocus).postDataJSON()).toMatchObject({ field: "name", focused: true });
      await name.fill("延迟的名称");
      await name.press("Enter");
      await nameRequest.promise;
      await name.press("Escape");
      await expect(name).toBeHidden();
      await expect(editName).toBeFocused();
      await editAvatar.click();
      await expect(avatar).toBeVisible();
      releaseName.resolve();
      await expect(avatar).toBeVisible();
      await cat.click();
      await save.click();
      await expect(avatar.getByRole("alert")).toHaveText("远端头像暂时无法保存");
      await expect(cat).toHaveAttribute("aria-pressed", "true");
      await expect(save).toBeEnabled();
      await save.click();
      await avatarRequest.promise;
      await tab.screenshot({ path: info.outputPath("remote-avatar-saving.png") });
      await tab.keyboard.press("Escape");
      await expect(avatar).toBeHidden();
      await expect(editAvatar).toBeFocused();
      await editAvatar.click();
      await expect(avatar).toBeVisible();
      releaseAvatar.resolve();
      await expect(macBot.locator(".avatar")).toHaveAttribute("data-shape", "cat");
      await expect(avatar).toBeVisible();
      await avatar.getByRole("button", { name: "取消", exact: true }).click();
      await expect(avatar).toBeHidden();
      await editDescription.click();
      await expect(details.getByRole("alert")).toHaveText("未能聚焦输入框，请重新打开编辑。");
      await expect(editDescription).toBeVisible();
      await details.getByRole("button", { name: "附件", exact: true }).click();
      await expect(details.getByText("暂无附件")).toBeVisible();
      await details.getByRole("button", { name: "信息", exact: true }).click();

      const releaseRefresh = Promise.withResolvers<void>();
      let refreshing = false;
      await tab.route((url) => url.pathname === "/api/workspace", async (route) => {
        if (refreshing) await releaseRefresh.promise;
        return route.continue();
      });
      try {
        await editName.click();
        await name.fill("Mac 资料管家");
        refreshing = true;
        await name.press("Enter");
        await expect(name).toBeHidden();
        await expect(details.getByRole("heading", { name: "Mac 资料管家", exact: true })).toBeVisible();
      } finally { releaseRefresh.resolve(); }
      const { agents } = await (await owner.context.request.get(mac.url + "/api/agents")).json();
      expect(agents).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Mac 资料管家", avatarDesign: expect.objectContaining({ shape: "cat" }) })]));
      await details.getByRole("button", { name: "收起助手资料" }).click();
      await expect(details).toBeHidden();
      await tab.getByRole("button", { name: "Linux 测试 Bot", exact: true }).click();
      await expect(tab.getByRole("textbox", { name: "消息", exact: true })).toBeEditable();
    } finally {
      releaseName.resolve();
      releaseAvatar.resolve();
    }
    await Promise.all([owner.context.close(), context.close()]);
  } finally { await close(); }
});
