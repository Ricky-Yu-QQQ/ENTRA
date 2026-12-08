import type { A2uiAction, Agent, Conversation, Message } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("keeps fields in a structured Bot reply after failure and submits the clicked button only once", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: { name: "发布复核表单助手", providerId: "grok-acp" } });
  await expect(created).toBeOK();
  const { agent } = await created.json() as { agent: Agent };
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "发布复核表单" } });
  await expect(chat).toBeOK();
  const { conversation } = await chat.json() as { conversation: Conversation };
  await page.goto(`/#chat/${conversation.id}`);
  await page.locator(".composer textarea").fill("打开带检查记录的发布确认表单。");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.locator("article[data-message-id]").getByRole("region", { name: "确认发布信息", exact: true });
  await expect(card.getByRole("row", { name: /macOS/u })).toBeVisible();
  await expect(card.getByText("等待复核", { exact: true })).toBeVisible();
  await expect(card.getByRole("progressbar")).toHaveJSProperty("position", -1);
  await expect(card.getByText("暂无图表数据", { exact: true })).toBeVisible();
  await expect(card.locator(".message-line-chart circle")).toHaveAttribute("cx", "160");
  await expect(card.getByRole("listitem").filter({ hasText: /audit\.log.*待复核/u })).toBeVisible();

  const version = card.getByRole("textbox", { name: "版本", exact: true });
  const scope = card.getByRole("combobox", { name: "发布范围", exact: true });
  await version.fill("1.2.7");
  await scope.click();
  await page.getByRole("listbox", { name: "发布范围", exact: true }).getByRole("option", { name: "stable", exact: true }).click();
  const destination = `**/api/conversations/${conversation.id}/a2ui-action`;
  const attempts: A2uiAction[] = [];
  const started = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<void>();
  await page.route(destination, async (route) => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    started.resolve();
    await rejected.promise;
    await route.fulfill({ status: 503, json: { message: "审核服务暂时不可用" } });
  });
  const submit = card.getByRole("button", { name: "提交复核", exact: true });
  await submit.click();
  await started.promise;
  await expect(submit).toBeDisabled();
  await expect(version).toBeDisabled();
  rejected.resolve();
  await expect(card.getByRole("alert")).toContainText("审核服务暂时不可用");
  await expect(version).toHaveValue("1.2.7");
  await expect(scope).toHaveText("stable");
  await submit.click();
  await expect(card.getByRole("status")).toHaveText("已提交");
  await expect(page.locator(".transcript")).toContainText("已收到发布信息。");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toMatchObject({
    actionName: "confirm_release", componentId: "send", payload: { kind: "audit", releaseVersion: "1.2.7", scope: "stable" },
    targetMessageId: expect.any(String),
  });
  const result = await request.get(`/api/conversations/${conversation.id}/messages`);
  await expect(result).toBeOK();
  const { messages } = await result.json() as { messages: Message[] };
  expect(messages.filter(({ content }) => content.includes('"kind":"audit"') && content.includes('"releaseVersion":"1.2.7"')))
    .toHaveLength(1);
  await page.reload();
  await expect(submit).toBeDisabled();
  await page.screenshot({ path: info.outputPath("structured-release-reviewed.png"), animations: "disabled" });
  await page.unrouteAll({ behavior: "wait" });
});
