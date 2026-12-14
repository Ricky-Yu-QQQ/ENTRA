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
