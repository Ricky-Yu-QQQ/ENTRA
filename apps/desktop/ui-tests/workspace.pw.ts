import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page } from "@playwright/test";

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

test("imports and pastes an invitation image and shares Bot chats and tasks across two workspaces", async ({ browser }, info) => {
  test.setTimeout(50_000);
  const service = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./workspace-server.mts", import.meta.url))],
    { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(service, "exit");
  const output = createInterface({ input: service.stdout });
  const read = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
  try {
    const hostList = await Promise.race([
      once(output, "line").then(([line]) => JSON.parse(String(line)) as Host[]),
      exited.then(() => { throw new Error("Workspace test service stopped before it accepted connections"); }),
    ]);
    const [mac, linux] = hostList;
    const left = await openHost(browser, mac, "devices"), right = await openHost(browser, linux, "devices");
    try {
      await read(left.tab, "邀请主机").click();
      await left.tab.getByRole("textbox", { name: "工作区地址" }).fill(mac.url);
      await read(left.tab, "生成邀请二维码").click();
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
      await expect(join).toContainText("Mac fixture");
      await expect(join).toContainText(mac.url);
      await right.tab.screenshot({ path: info.outputPath("workspace-join-image.png") });
      await read(right.tab, "换一个邀请").click();
      await right.tab.setViewportSize({ width: 390, height: 844 });
      await right.tab.getByRole("textbox", { name: "邀请内容" }).evaluate((element, data) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(data), (value) => value.charCodeAt(0))], "screenshot.png", { type: "image/png" }));
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
      }, image.toString("base64"));
      await expect(join).toContainText("Mac fixture");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-paste-narrow.png") });
      await read(right.tab, "确认加入").click();
      await expect(right.tab.getByRole("heading", { name: "工作区主机" })).toBeVisible();
      await expect(right.tab.locator(".workspace-host-list")).toContainText("Mac fixture");
      await right.tab.setViewportSize({ width: 1100, height: 880 });
      await left.tab.goto(mac.url + "/#chat/" + mac.conversationId);
      await expect(read(left.tab, "Mac 开发 Bot")).toBeVisible();
      await expect(read(left.tab, "Linux 测试 Bot")).toBeVisible();
      await read(left.tab, "Linux 测试 Bot").click();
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
    } finally {
      await Promise.all([left.context.close(), right.context.close()]);
    }
  } finally {
    output.close();
    service.kill("SIGTERM");
    await exited;
  }
});
