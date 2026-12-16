import type { WebSocketRoute } from "@playwright/test";
import type { Agent, Conversation } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("keeps a draft and catches up exactly once after the journal reconnects", async ({ browser, page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "断线恢复助手", providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(created).toBeOK();
  const { agent } = await created.json() as { agent: Agent };
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "断线恢复对话" } });
  await expect(chat).toBeOK();
  const { conversation } = await chat.json() as { conversation: Conversation };
  const hash = `/#chat/${conversation.id}`;
  const original = "断线前尚未发送的草稿。";
  const reply = "断线期间的回复只出现一次。";
  const firstConnection = Promise.withResolvers<WebSocketRoute>();
  const reconnecting = Promise.withResolvers<WebSocketRoute>();
  let disconnected = false;
  await page.routeWebSocket(/\/ws\?/u, (socket) => {
    if (disconnected) {
      reconnecting.resolve(socket);
      return;
    }
    socket.connectToServer().onMessage((message) => {
      socket.send(message);
      if (JSON.parse(String(message)).type === "journal") firstConnection.resolve(socket);
    });
  });

  await page.goto(hash);
  const initialSocket = await firstConnection.promise;
  const draft = page.locator(".composer textarea");
  await draft.fill(original);
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByRole("button", { name: "设备与配对", exact: true }).click();
  const indicator = settings.locator(".settings-daemon .status-dot.online");
  await expect(indicator).toHaveCount(1);
  disconnected = true;
  await initialSocket.close({ code: 1012, reason: "Interrupted journal" });
  await expect(indicator).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("journal-disconnected.png"), animations: "disabled" });
  await settings.getByRole("button", { name: "关闭", exact: true }).click();

  const other = await browser.newPage();
  try {
    await other.goto(new URL(hash, page.url()).href);
    await other.locator(".composer textarea").fill(`Fixture metered reply: ${JSON.stringify({
      reply, inputTokens: 20, cachedInputTokens: 3, outputTokens: 5,
    })}`);
    await other.getByRole("button", { name: "发送", exact: true }).click();
    const savedReply = other.locator("article[data-message-id]").getByText(reply, { exact: true });
    await expect(savedReply).toBeVisible();
    await expect(page.getByText(reply, { exact: true })).toHaveCount(0);
    await expect(draft).toHaveValue(original);

    const resumed = await reconnecting.promise;
    expect(new URL(resumed.url()).searchParams.get("journalGeneration")).toBeTruthy();
    resumed.connectToServer().onMessage((message) => {
      if (JSON.parse(String(message)).type === "journal") {
        resumed.send("{malformed fixture frame");
        resumed.send("null");
        resumed.send('{"event":{"type":"unrecognized"}}');
      }
      resumed.send(message);
      if (JSON.parse(String(message)).event) resumed.send(message);
    });
    await expect(page.locator("article[data-message-id]").getByText(reply, { exact: true })).toHaveCount(1);
    await expect(draft).toHaveValue(original);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await settings.getByRole("button", { name: "设备与配对", exact: true }).click();
    await expect(indicator).toHaveCount(1);
  } finally {
    await other.close();
  }
});

test("recovers an ahead journal cursor and returns to the same conversation after a failed Bot run", async ({ page, request }, info) => {
  const bot = await request.post("/api/agents", { data: {
    name: "游标恢复助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(bot).toBeOK();
  const { conversation } = await bot.json() as { conversation: Conversation };
  const initialIndex = (url: URL) => url.pathname === "/api/conversations" && url.searchParams.get("cursor") === "1";
  await page.route(initialIndex, async (route) => {
    const response = await route.fetch();
    await expect(response).toBeOK();
    const index = await response.json();
    await route.fulfill({ response, json: { ...index, maxSeq: index.maxSeq + 10_000 } });
  }, { times: 1 });
  const reset = Promise.withResolvers<string>();
  await page.routeWebSocket(/\/ws\?/u, (socket) => socket.connectToServer().onMessage((message) => {
    const frame = JSON.parse(String(message));
    socket.send(message);
    if (frame.type === "sync_required") reset.resolve(frame.reason);
  }));
  await page.goto(`/#chat/${conversation.id}`);
  expect(await reset.promise).toBe("cursor_ahead");
  const draft = page.locator(".composer textarea");
  const send = page.getByRole("button", { name: "发送", exact: true });
  const failure = "测试运行器没有完成核对。";
  await draft.fill(`Fixture failed reply: ${failure}`);
  await send.click();
  const alert = page.locator(".message-turn.user").filter({ hasText: failure }).locator(".prompt-failure");
  await expect(alert).toContainText("运行失败，未收到回复");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const portrait = page.locator(".bot-details-toggle .avatar");
  await expect(portrait).toHaveAttribute("data-state", "error");
  await expect(send).toBeVisible();
  await page.screenshot({ path: info.outputPath("runner-failed-after-journal-recovery.png"), animations: "disabled" });
  await expect(alert).toBeInViewport();
  await draft.fill("Fixture reply: 本次核对已完成。");
  await send.click();
  await expect(page.locator("article[data-message-id]").getByText("本次核对已完成。", { exact: true })).toBeVisible();
  await expect(portrait).toHaveAttribute("data-state", "success");
  await expect(portrait).toHaveAttribute("data-state", "idle");
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`, "u"));
});
