import { expect, test } from "./fixtures.js";

test("changes the shared wake limit and resumes a paused cycle", async ({
  page,
  request,
}) => {
  const bot = await request.post("/api/agents", {
    data: {
      name: "唤醒测试",
      greetingLanguage: "zh-CN",
      avatarId: "iris",
      providerId: "codex-app-server",
      modelName: "codex-fast",
    },
  });
  const { conversation } = await bot.json();
  await page.goto("/#chat/" + conversation.id);
  await page.getByRole("button", { name: "自动唤醒设置" }).click();
  await page.getByLabel("每周期自动唤醒上限").fill("4");
  await page.getByRole("button", { name: "保存上限" }).click();
  await expect
    .poll(
      async () =>
        (await (await request.get("/api/automatic-wakes")).json()).limit,
    )
    .toBe(4);
  let paused = true;
  await page.route("**/api/automatic-wakes", (route) =>
    route.fulfill({
      json: {
        limit: 4,
        late: [{ cycle: 1, event: "late-event", parent: "parent-event" }],
        paused: paused
          ? [
              {
                chain: "root",
                cycle: 1,
                used: 4,
                cap: 4,
                pending: 1,
                summary: ["复核结果"],
                history: ["1 · 4"],
              },
            ]
          : [],
      },
    }),
  );
  await page.route("**/api/automatic-wakes/control", (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      chain: "root",
      cycle: 1,
      action: "continue",
    });
    paused = false;
    return route.fulfill({ json: { cycle: 2 } });
  });
  await page.reload();
  await page.getByText("查看记录").click();
  await expect(page.getByText("复核结果")).toBeVisible();
  await page.screenshot({ path: "build/automatic-wakes.png" });
  await page.getByRole("button", { name: "继续自动链" }).click();
  await expect(page.getByText("查看记录")).toHaveCount(0);
  await page.getByRole("button", { name: "自动唤醒设置" }).click();
  await expect(page.getByText(/parent-event → late-event/u)).toBeVisible();
});
