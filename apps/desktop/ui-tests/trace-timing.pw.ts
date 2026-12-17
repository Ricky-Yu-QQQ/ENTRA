import type { Conversation, TraceStep } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("shows historical trace timing and preserves the failed step details", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "轨迹时间助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json() as { conversation: Conversation };
  const text = "耗时检查的运行结果。";
  const prompted = await request.post(`/api/conversations/${conversation.id}/prompt`, { data: {
    content: `Fixture metered reply: ${JSON.stringify({ reply: text, inputTokens: 20, cachedInputTokens: 10, outputTokens: 5 })}`,
  } });
  await expect(prompted).toBeOK();
  const { runId } = await prompted.json() as { runId: string };
  const trace = `/api/runs/${runId}/trace`;
  const history = async () => {
    const response = await request.get(trace);
    await expect(response).toBeOK();
    return response.json();
  };
  await expect.poll(async () => (await history()).run.status).toBe("COMPLETED");
  const saved = await history();
  const startedAt: string = saved.run.startedAt;
  const finishedAt = new Date(Date.parse(startedAt) + 125_000).toISOString();
  const steps: TraceStep[] = [
    { id: "archive", label: "核对记录", kind: "tool", status: "completed", startedAt, durationMs: 12_000 },
    { id: "wait", label: "等待确认", kind: "approval", status: "waiting", startedAt, durationMs: 0 },
    { id: "check", label: "读取文件", kind: "tool", status: "failed", startedAt, durationMs: 63_000, detail: "原始附件已移除。" },
  ];
  await page.route(`**/api/conversations/${conversation.id}/messages?*`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    const message = data.messages.find((m: { role: string; runId: string }) => m.role === "assistant" && m.runId === runId);
    Object.assign(message, { traceSteps: steps, createdAt: finishedAt, traceMetrics: saved.traceMetrics });
    await route.fulfill({ json: data });
  });
  await page.goto(`/#chat/${conversation.id}`);
  const reply = page.locator("article.message-turn.assistant[data-message-id]").filter({ hasText: text });
  await reply.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "查看 Trace", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "运行轨迹", exact: true });
  await expect(panel.getByText("2 分 5 秒", { exact: true })).toBeVisible();
  await expect(panel.getByText("首字延迟", { exact: true })).toBeVisible();
  const timeline = panel.locator(".trace-timeline");
  await expect(timeline.locator('[data-status="waiting"]')).toContainText("等待中");
  await expect(timeline.locator('[data-status="completed"]')).toContainText("12 秒");
  const failure = timeline.locator('[data-status="failed"]');
  await expect(failure).toContainText("1 分 3 秒");
  await expect(failure.getByText("原始附件已移除。", { exact: true })).toBeHidden();
  await failure.getByText("读取文件", { exact: true }).click();
  await expect(failure.getByText("原始附件已移除。", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("historical-trace-duration.png"), animations: "disabled" });
});

test("long inline trace opens with bounded work, pages to the last detail and returns focus", async ({ page, request }, info) => {
  const { conversation } = await (await request.post("/api/agents", { data: {
    name: "Trace load", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } })).json();
  const path = "/api/conversations/" + conversation.id;
  const { runId } = await (await request.post(path + "/prompt", { data: { content: "Fixture reply: Historical result" } })).json();
  await expect.poll(async () => (await (await request.get("/api/runs/" + runId + "/trace")).json()).run.status).toBe("COMPLETED");
  await page.route("**" + path + "/messages?*", async route => {
    const data = await (await route.fetch()).json();
    const reply = data.messages.find((m: { role: string; runId: string }) => m.runId === runId && m.role === "assistant");
    reply.traceSteps = Array.from({ length: 300 }, (_, i) => ({
      id: String(i), kind: "tool", status: "completed", label: "Tool " + i, durationMs: 50,
      startedAt: reply.createdAt, detail: "Detail " + i + "\n" + "x".repeat(8000),
    }));
    await route.fulfill({ json: data });
  });
  await page.goto("/#chat/" + conversation.id);
  const trigger = page.locator("article.assistant").filter({ hasText: "Historical result" }).getByRole("button", {name:"消息操作"});
  const dialog = page.getByRole("dialog", {name:"运行轨迹"});
  for (const escape of [false, true]) {
    await trigger.click();
    await page.getByRole("menuitem", {name:"查看 Trace"}).click();
    await expect(dialog.locator(".run-step-count")).toHaveText("共 300 步");
    expect(await dialog.locator("li").count()).toBeLessThanOrEqual(50);
    await expect(dialog.locator("pre")).toHaveCount(0);
    await expect(dialog.getByText("Tool 0", {exact:true})).toBeVisible();
    if (escape) await page.keyboard.press("Escape");
    else {
      await dialog.getByRole("button", {name:"最后一页"}).click();
      await dialog.getByText("Tool 299", {exact:true}).click();
      await expect(dialog.locator("pre")).toContainText("Detail 299");
      await page.screenshot({path:info.outputPath("large-trace.png")});
      await dialog.getByRole("button", {name:"关闭",exact:true}).click();
    }
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
});

test("Trace and the chat picker remain interactive through tool bursts and completion", async ({ page, request }) => {
  test.setTimeout(90000);
  const { conversation } = await (await request.post("/api/agents", { data: {
    name:"Stream load", providerId:"codex-app-server", modelName:"codex-fast", greetingLanguage:"zh-CN",
  } })).json();
  const endpoint = "/api/conversations/" + conversation.id;
  await page.goto("/#chat/" + conversation.id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  const { runId } = await (await request.post(endpoint + "/prompt", {data:{content:"Fixture trace load"}})).json();
  const row = page.locator(".message-turn.assistant").filter({hasText:"Trace workload"}).last();
  const picker = page.getByRole("button", { name:"会话列表", exact:true });
  const panel = page.getByRole("dialog", {name:"运行轨迹"});
  const trigger = row.getByRole("button", {name:"消息操作"});
  await expect(row).toBeVisible();
  const position = await trigger.boundingBox();
  const length = (await row.innerText()).length;
  await expect.poll(async () => (await row.innerText()).length).toBeGreaterThan(length + 5);
  expect((await trigger.boundingBox())!.x).toBeCloseTo(position!.x, 0);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.evaluate(() => {
    let last = performance.now();
    let maxGap = 0;
    window.setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      document.documentElement.dataset.maxGap = String(maxGap);
      last = now;
    }, 20);
  });
  const saved = Promise.withResolvers<void>();
  for (let i=0; i<20; i++) {
    await picker.click();
    await expect(page.locator(".conversation-search input")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await trigger.click();
    await page.getByRole("menuitem",{name:"查看 Trace"}).click();
    await expect(panel.locator(".trace-step-label").first()).toBeVisible();
    if (i === 19) {
      // Make the server finish before the saved transcript can replace the focused button.
      await page.route("**" + endpoint + "/messages?*", async route => {
        await saved.promise;
        await route.continue();
      });
      const follow = await request.post(endpoint + "/prompt", {data:{content:"Finish",allowFollowUp:true}});
      expect((await follow.json()).delivery).toBe("steered");
      await expect.poll(async () => (await (await request.get("/api/runs/"+runId+"/trace")).json()).run.status, {timeout:15000}).toBe("COMPLETED");
      await expect(panel.locator(".run-step-count")).toBeVisible();
    }
    if (i % 2) await page.keyboard.press("Escape");
    else await panel.getByRole("button",{name:"关闭",exact:true}).click();
    await expect(page.locator("dialog[open], .message-menu, .conversation-tabs")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    if (i === 19) saved.resolve();
  }
  await expect(page.locator(".live-message")).toHaveCount(0);
  await expect(page.locator(".transcript")).toContainText("Load finished");
  await expect(page.locator(".composer textarea")).toBeFocused();
  await page.locator(".composer textarea").fill("Still responsive");
  await expect(page.locator(".composer textarea")).toHaveValue("Still responsive");
  expect(errors).toEqual([]);
  expect(Number(await page.locator("html").getAttribute("data-max-gap"))).toBeLessThan(1500);
});
