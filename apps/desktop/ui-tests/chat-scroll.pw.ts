import { expect, test } from "./fixtures.js";

test("follows the saved reply after a late layout scroll and preserves manual reading", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "本地聊天滚动", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);

  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const transcript = page.locator(".transcript");
  const saved = transcript.locator("article.assistant");
  const streamed = transcript.locator(".streaming");
  const finalMarker = "Final local scroll marker";
  const offset = () => transcript.evaluate((node) => node.scrollTop);
  const remaining = () => transcript.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);

  await editor.fill("Fixture reply: History seeded\n\n" + "Earlier message for scroll history.\n\n".repeat(32));
  await editor.press("Enter");
  await expect(saved.getByText("History seeded", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  await editor.fill("Fixture long streamed reply");
  await editor.press("Enter");
  await expect(streamed.getByText("Stream paragraph 14.", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  await expect(saved.getByText(finalMarker, { exact: true })).toBeInViewport();
  await expect(streamed).toHaveCount(0);

  // WebKit may restore an older offset after the persisted reply has already settled.
  await transcript.evaluate((node) => new Promise<void>((resolve) => {
    setTimeout(() => {
      node.scrollTop -= 585;
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }, 300);
  }));
  await expect.poll(remaining).toBeLessThan(2);
  await expect(saved.getByText(finalMarker, { exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("saved-after-stream.png") });

  await editor.fill("Fixture long streamed reply");
  await editor.press("Enter");
  await expect(streamed.getByText("Stream paragraph 14.", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  const box = (await transcript.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -520);
  await expect.poll(remaining).toBeGreaterThan(300);
  // Playwright's wheel event can return before WebKit completes its wheel animation.
  await expect.poll(async () => {
    const before = await offset();
    await new Promise((resolve) => setTimeout(resolve, 150));
    return await offset() - before;
  }).toBe(0);
  await expect(streamed).toHaveCount(1);
  const readingOffset = await offset();
  await expect(saved.getByText(finalMarker, { exact: true })).toHaveCount(2);
  await expect(streamed).toHaveCount(0);
  expect(await offset()).toBe(readingOffset);
});
