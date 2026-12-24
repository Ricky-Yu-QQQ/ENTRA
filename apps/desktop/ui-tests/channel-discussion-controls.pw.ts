import type { Channel } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("shows discussion pause banner, continues past limit, adjusts limit/mode per channel, detects loops, and stops", async ({ page, request }, info) => {
  async function post<T>(resource: string, data: object): Promise<T> {
    const response = await request.post(`/api/${resource}`, { data });
    await expect(response).toBeOK();
    return response.json() as Promise<T>;
  }
  const { agent: alpha } = await post<{ agent: { id: string } }>("agents", {
    name: "协作甲",
    providerId: "codex-app-server",
    modelName: "codex-fast",
  });
  const { agent: beta } = await post<{ agent: { id: string } }>("agents", {
    name: "协作乙",
    providerId: "codex-app-server",
    modelName: "codex-fast",
  });
  const { channel } = await post<{ channel: Channel }>("channels", {
    title: "讨论上限验证",
    memberIds: [alpha.id, beta.id],
  });
  const { channel: other } = await post<{ channel: Channel }>("channels", {
    title: "对照默认群",
    memberIds: [alpha.id, beta.id],
  });

  await page.goto(`/#channels/${channel.id}`);
  await page.getByRole("button", { name: "知道了", exact: true }).click().catch(() => {});

  // 1. Trigger limit_reached (10/10) using route stub on GET snapshot and real PATCH/POST actions.
  const rootId = crypto.randomUUID();
  let state: "limit" | "continued" | "loop" | "running" | "stopped" = "limit";
  let continueCalls = 0;
  let stopCalls = 0;
  let savedLimit = 10;
  let savedMode: "limited" | "continuous" = "limited";
  let patchBodies: object[] = [];

  await page.route(`**/api/channels/${channel.id}`, async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as { discussionMode?: "limited" | "continuous"; discussionLimit?: number };
      patchBodies.push(body);
      if (body.discussionMode) savedMode = body.discussionMode;
      if (body.discussionLimit !== undefined) savedLimit = body.discussionLimit;
      if (state === "limit" && (savedMode === "continuous" || savedLimit > 10)) state = "continued";
      const response = await route.fetch();
      return route.fulfill({ response });
    }
    const response = await route.fetch();
    const room = await response.json();
    room.channel.discussionMode = savedMode;
    room.channel.discussionLimit = savedLimit;
    if (state === "limit") {
      room.discussion = {
        mode: savedMode,
        limit: savedLimit,
        effectiveLimit: savedLimit,
        rootMessageId: rootId,
        used: 10,
        pausedReason: "limit_reached",
        canContinue: true,
        canStop: false,
      };
    } else if (state === "continued") {
      room.discussion = {
        mode: savedMode,
        limit: savedLimit,
        effectiveLimit: savedMode === "continuous" ? null : 20,
        rootMessageId: rootId,
        used: 12,
        pausedReason: null,
        canContinue: false,
        canStop: false,
      };
    } else if (state === "loop") {
      room.discussion = {
        mode: savedMode,
        limit: savedLimit,
        effectiveLimit: savedMode === "continuous" ? null : savedLimit,
        rootMessageId: rootId,
        used: 3,
        pausedReason: "loop_detected",
        canContinue: true,
        canStop: false,
      };
    } else if (state === "running") {
      room.discussion = {
        mode: savedMode,
        limit: savedLimit,
        effectiveLimit: savedMode === "continuous" ? null : savedLimit,
        rootMessageId: rootId,
        used: 4,
        pausedReason: null,
        canContinue: false,
        canStop: true,
      };
    } else {
      room.discussion = {
        mode: savedMode,
        limit: savedLimit,
        effectiveLimit: savedMode === "continuous" ? null : savedLimit,
        rootMessageId: rootId,
        used: 4,
        pausedReason: "stopped",
        canContinue: false,
        canStop: false,
      };
    }
    return route.fulfill({ response, json: room });
  });

  await page.route(`**/api/channels/${channel.id}/continue`, async (route) => {
    continueCalls++;
    expect(route.request().postDataJSON()).toEqual({ root: rootId });
    if (continueCalls === 1) {
      return route.fulfill({ status: 409, json: { message: "暂不可继续" } });
    }
    state = "continued";
    return route.fulfill({ json: { discussion: { mode: "limited", limit: 10, effectiveLimit: 20, rootMessageId: rootId, used: 10, pausedReason: null, canContinue: false, canStop: false } } });
  });

  await page.route(`**/api/channels/${channel.id}/stop`, async (route) => {
    stopCalls++;
    if (stopCalls === 1) {
      return route.fulfill({ status: 500, json: { message: "停止失败" } });
    }
    state = "stopped";
    return route.fulfill({ status: 204 });
  });

  await page.reload();
  const banner = page.locator(".channel-discussion-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("自由讨论已达上限（10/10）");
  await page.screenshot({ path: info.outputPath("channel-limit-reached.png") });

  // Continue error path then success path.
  await banner.getByRole("button", { name: "继续讨论", exact: true }).click();
  await expect(page.getByText("暂不可继续")).toBeVisible();
  await banner.getByRole("button", { name: "继续讨论", exact: true }).click();
  await expect(banner).toHaveCount(0);
  expect(continueCalls).toBe(2);

  // Re-enter limit_reached, click 调整上限 -> expands options & focuses mode select.
  state = "limit";
  await page.reload();
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "调整上限", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "群聊资料", exact: true });
  const modeSelect = panel.getByLabel("自由讨论模式");
  await expect(modeSelect).toBeFocused();
  const limitInput = panel.getByLabel("自由讨论上限");
  await expect(limitInput).toHaveValue("10");

  // Validate invalid limit error branch (noValidate via direct input "0").
  await limitInput.fill("0");
  await panel.evaluate((el) => el.querySelector("form")!.setAttribute("novalidate", ""));
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("1–200");

  // Raise limit to 15 and save.
  await limitInput.fill("15");
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => patchBodies.length).toBe(1);
  expect(patchBodies[0]).toEqual({ discussionLimit: 15 });
  await expect(banner).toHaveCount(0);

  // Switch to continuous mode and save.
  await modeSelect.selectOption("continuous");
  await expect(panel.getByText("Bot 可跨过 10 条继续协作")).toBeVisible();
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => patchBodies.length).toBe(2);
  expect(patchBodies[1]).toEqual({ discussionMode: "continuous" });

  // Verify the second channel keeps default limited / 10 config.
  const otherSnap = await (await request.get(`/api/channels/${other.id}`)).json();
  expect(otherSnap.discussion).toMatchObject({ mode: "limited", limit: 10, effectiveLimit: 10 });

  // Loop detected banner (continuous mode -> shows reply count without denominator, then limited mode -> x/y).
  state = "loop";
  await page.reload();
  await expect(banner).toContainText("检测到重复互相点名");
  await expect(banner).toContainText("3 条");
  savedMode = "limited";
  await page.reload();
  await expect(banner).toContainText("3/15");
  await page.screenshot({ path: info.outputPath("channel-loop-detected.png") });

  // Running state -> composer Stop button error then success -> stopped banner.
  state = "running";
  await page.reload();
  const stopButton = page.getByRole("button", { name: "停止讨论", exact: true });
  await expect(stopButton).toBeVisible();
  await stopButton.click();
  await expect(page.getByText("停止失败")).toBeVisible();
  await stopButton.click();
  await expect(stopButton).toHaveCount(0);
  await expect(banner).toContainText("已手动停止本轮讨论");
  await expect(banner.getByRole("button", { name: "继续讨论" })).toHaveCount(0);
  await expect(banner.getByRole("button", { name: "调整上限" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("channel-stopped.png") });
});

test("real channel controls continue past 10, switch to continuous mode, detect loop, and stop", async ({ page, request }) => {
  async function post<T>(resource: string, data: object): Promise<T> {
    const response = await request.post(`/api/${resource}`, { data });
    await expect(response).toBeOK();
    return response.json() as Promise<T>;
  }
  const { agent: alpha } = await post<{ agent: { id: string; name: string } }>("agents", {
    name: "实测甲",
    providerId: "codex-app-server",
    modelName: "codex-fast",
  });
  const { agent: beta } = await post<{ agent: { id: string; name: string } }>("agents", {
    name: "实测乙",
    providerId: "codex-app-server",
    modelName: "codex-fast",
  });
  const { channel: limited } = await post<{ channel: Channel }>("channels", {
    title: "默认限额群",
    memberIds: [alpha.id, beta.id],
  });
  const { channel: continuous } = await post<{ channel: Channel }>("channels", {
    title: "持续协作群",
    memberIds: [alpha.id, beta.id],
  });

  await page.goto(`/#channels/${limited.id}`);
  await page.getByRole("button", { name: "知道了", exact: true }).click().catch(() => {});
  const input = page.getByRole("textbox", { name: "群聊消息" });
  await input.fill(`@${alpha.name} Fixture vary: start`);
  await input.press("Enter");
  const banner = page.locator(".channel-discussion-banner");
  await expect(banner).toContainText("自由讨论已达上限（10/10）", { timeout: 15000 });
  await banner.getByRole("button", { name: "继续讨论", exact: true }).click();
  await expect.poll(async () => {
    const snap = await (await request.get(`/api/channels/${limited.id}`)).json();
    return snap.discussion.used;
  }, { timeout: 15000 }).toBeGreaterThan(10);

  await page.goto(`/#channels/${continuous.id}`);
  await page.getByRole("button", { name: "查看群聊资料：持续协作群", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "群聊资料", exact: true });
  await panel.getByText("群聊选项", { exact: true }).click();
  await panel.getByLabel("自由讨论模式").selectOption("continuous");
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(async () => {
    const snap = await (await request.get(`/api/channels/${continuous.id}`)).json();
    return snap.channel.discussionMode;
  }).toBe("continuous");
  await panel.getByRole("button", { name: "收起群聊资料" }).click();

  await input.fill(`@${alpha.name} Fixture vary: start`);
  await input.press("Enter");
  await expect(banner).toContainText("检测到重复互相点名", { timeout: 20000 });
  const contSnap = await (await request.get(`/api/channels/${continuous.id}`)).json();
  expect(contSnap.discussion.used).toBeGreaterThan(10);

  await input.fill(`@${alpha.name} Fixture hold stop`);
  await input.press("Enter");
  const stopButton = page.getByRole("button", { name: "停止讨论", exact: true });
  await expect(stopButton).toBeVisible({ timeout: 10000 });
  await stopButton.click();
  await expect(stopButton).toHaveCount(0);
  await expect(banner).toContainText("已手动停止本轮讨论");
  await expect.poll(async () => (await (await request.get(`/api/channels/${continuous.id}`)).json()).pending).toBe(0);
});
