import { expect, openChatPicker, test } from "./fixtures.js";

test("switches context snapshots without changing cumulative totals or intercepting draft keys", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "用量检测", providerId: "codex-app-server" } })).json();
  const { conversation: main } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "用量检测" } })).json();
  const { conversation: side } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "压缩后的工作台" } })).json();
  await page.route("**/api/conversations/*/usage", route => route.fulfill({ json: {
    inputTokens: 12000, outputTokens: 400, cachedInputTokens: 9000,
    contextWindow: 10000, contextUsed: route.request().url().includes(side.id) ? 1500 : 8700,
  } }));
  await page.goto("/#chat/" + main.id);
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAccessibleName(/87\.0%/);
  await ring.focus();
  const tip = page.locator(".usage-tip");
  for (const text of ["12,400", "9,000", "3,000", "75%", "8,700 / 10,000"]) await expect(tip).toContainText(text);
  await ring.press("Escape");
  await expect(tip).toBeHidden();
  const picker = await openChatPicker(page);
  await expect(picker.locator(".usage-ring")).toHaveCount(2);
  await picker.getByRole("tab", { name: "压缩后的工作台" }).click();
  await expect(ring).toHaveAccessibleName(/15\.0%/);
  await ring.hover();
  await expect(tip).toContainText("12,400");
  const draft = page.locator(".composer textarea");
  await draft.fill("保留");
  await draft.press("Shift+Enter");
  await expect(draft).toHaveValue("保留\n");
});
