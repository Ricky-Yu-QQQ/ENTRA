import { expect, test } from "./fixtures.js";

test("shows a save failure and supports retrying the desktop file chooser", async ({ page, request }, info) => {
  const response = await request.post("/api/agents", { data: {
    name: "桌面附件测试助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await expect(response).toBeOK();
  const { agent, conversation } = await response.json();
  const artifact = { id: "handover", name: "交接单.txt", mimeType: "text/plain", sizeBytes: 11 };
  await page.route(`**/api/agents/${agent.id}/artifacts`, (route) => route.fulfill({ json: { artifacts: [artifact] } }));
  await page.route("**/api/artifacts/handover?encoding=base64", (route) => route.fulfill({ json: {
    content: Buffer.from("Date: 12/08").toString("base64"),
  } }));

  const results = ["cancel", "error", "saved"];
  const invocations: { id: string; name: string }[] = [];
  await page.exposeFunction("saveFixtureFile", (item: { id: string; name: string }) => {
    invocations.push(item);
    return results[invocations.length - 1];
  });
  await page.addInitScript(() => {
    const saveFixtureFile = Reflect.get(window, "saveFixtureFile") as (item: { id: string; name: string }) => Promise<string>;
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
      transformCallback: () => 1,
      async invoke(command: string, args: { path: string; method: string; id: string; name: string }) {
        if (command === "connection_info") return [Number(location.port), true];
        if (command === "connect") return { version: "1.1.2", canRestart: false, restartError: null };
        if (command === "plugin:app|version") return "1.1.2";
        if (command === "desktop_update_check") return { status: "current" };
        if (command === "api_request") {
          const response = await fetch(args.path, { method: args.method });
          return { status: response.status, body: await response.text() };
        }
        if (command === "save_artifact") {
          const result = await saveFixtureFile({ id: args.id, name: args.name });
          if (result === "error") throw "所选目录无法写入";
          return result === "saved";
        }
      },
    } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "查看助手资料：桌面附件测试助手" }).click();
  const panel = page.getByRole("complementary", { name: "助手资料" });
  await panel.getByRole("button", { name: "附件", exact: true }).click();
  await panel.getByRole("button", { name: /交接单\.txt/u }).click();
  const preview = page.getByRole("dialog", { name: artifact.name });
  await expect(preview.locator("pre")).toHaveText("Date: 12/08");
  const save = preview.getByRole("button", { name: "保存文件" });
  await save.click();
  await expect.poll(() => invocations.length).toBe(1);
  await expect(save).toBeEnabled();
  await expect(preview.getByRole("status")).toHaveCount(0);
  await expect(preview.getByRole("alert")).toHaveCount(0);
  await save.click();
  await expect(preview.getByRole("alert")).toHaveText("所选目录无法写入");
  await save.click();
  await expect(preview.getByRole("status")).toHaveText("已保存");
  await expect(preview.getByRole("alert")).toHaveCount(0);
  expect(invocations).toEqual(Array.from({ length: 3 }, () => ({ id: artifact.id, name: artifact.name })));
  await page.screenshot({ path: info.outputPath("desktop-artifact-saved.png") });
});
