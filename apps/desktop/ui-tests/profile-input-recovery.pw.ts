import type { Agent, Conversation } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("validates Bot profile input and retries after an older daemon rejects an edit", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  const originalName = "资料编辑回归助手";
  const originalDescription = "负责整理项目和后续工作。";
  const renamed = "资料编辑已恢复";
  const created = await request.post("/api/agents", { data: {
    name: originalName, description: originalDescription, providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(created).toBeOK();
  const { agent }: { agent: Agent } = await created.json();
  const chat = await request.post("/api/conversations", { data: { agentId: agent.id, title: "资料编辑回归对话" } });
  await expect(chat).toBeOK();
  const { conversation }: { conversation: Conversation } = await chat.json();
  const writes: unknown[] = [];
  const release = Promise.withResolvers<void>();
  await page.route(`**/api/agents/${agent.id}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length !== 1) return route.continue();
    await release.promise;
    await route.fulfill({ status: 404, json: { message: "旧版守护进程没有这个接口" } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  const source = page.url();
  const composer = page.locator(".composer textarea");
  const draft = "等待发送的原始对话草稿";
  await composer.fill(draft);
  await page.getByRole("button", { name: `查看助手资料：${originalName}`, exact: true }).click();
  const profile = page.getByRole("complementary", { name: "助手资料", exact: true });
  const editName = profile.getByRole("button", { name: "修改助手名称" });
  const name = profile.getByRole("textbox", { name: "助手名称" });
  const localWorkspace = page.getByRole("button", { name: "本地工作区", exact: true });

  await editName.click();
  await name.fill("   ");
  await name.press("Enter");
  await expect(profile.getByRole("alert")).toHaveText("助手名称不能为空。");
  await expect(name).toBeFocused();
  await page.screenshot({ path: info.outputPath("profile-empty-name.png") });
  await localWorkspace.click();
  await expect(name).toBeHidden();
  await expect(profile.getByRole("heading", { name: originalName, exact: true })).toBeVisible();
  await expect(localWorkspace).toHaveAttribute("aria-expanded", "true");
  await localWorkspace.press("Escape");
  await expect(localWorkspace).toHaveAttribute("aria-expanded", "false");

  await editName.click();
  await name.fill(`  ${originalName}  `);
  await name.press("Enter");
  await expect(editName).toBeFocused();
  await expect(profile.getByRole("alert")).toHaveCount(0);
  expect(writes).toEqual([]);

  await editName.click();
  await name.fill(renamed);
  try {
    await name.press("Enter");
    await expect.poll(() => writes).toEqual([{ name: renamed }]);
    await expect(profile.getByRole("status")).toHaveText("正在保存…");
    await name.press("Enter");
    expect(writes).toEqual([{ name: renamed }]);
  } finally {
    release.resolve();
  }
  await expect(profile.getByRole("alert")).toHaveText("请更新工作区守护进程后再编辑助手。");
  await expect(name).toHaveValue(renamed);
  await expect(name).toBeFocused();
  await expect(page.getByRole("button", { name: `查看助手资料：${originalName}`, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("profile-upgrade-feedback.png") });
  await name.press("Enter");
  await expect(profile.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
  await expect(profile.getByRole("alert")).toHaveCount(0);

  const editDescription = profile.getByRole("button", { name: "修改描述" });
  await editDescription.click();
  const description = profile.getByRole("textbox", { name: "描述" });
  await expect(description).toHaveValue(originalDescription);
  await description.clear();
  await composer.click();
  await expect(editDescription).toHaveText("添加描述");
  await expect(page).toHaveURL(source);
  await expect(composer).toHaveValue(draft);
  await expect(localWorkspace).toBeVisible();

  const saved = await request.get("/api/agents");
  await expect(saved).toBeOK();
  const { agents }: { agents: Agent[] } = await saved.json();
  expect(agents.find(({ id }) => id === agent.id)).toMatchObject({ name: renamed, description: "" });
  expect(writes).toEqual([{ name: renamed }, { name: renamed }, { description: "" }]);
});
