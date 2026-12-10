import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

async function openAgent(page: Page, request: APIRequestContext, workspacePath: string, name: string) {
  const created = await request.post("/api/agents", { data: {
    name, providerId: "codex-app-server", modelName: "codex-fast", workspacePath,
  } });
  await expect(created).toBeOK();
  const { agent } = await created.json();
  const started = await request.post("/api/conversations", { data: { agentId: agent.id, title: name } });
  await expect(started).toBeOK();
  const { conversation } = await started.json();
  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: `查看助手资料：${name}` }).click();
  const panel = page.getByRole("complementary", { name: "助手资料", exact: true });
  await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
  return { panel, instructions: `/api/agents/${agent.id}/instructions` };
}

test("recovers from a disk conflict and preserves the workspace instruction file's line endings", async ({ page, request }, info) => {
  const root = await mkdtemp(join(tmpdir(), "entra-instructions-crlf-"));
  try {
    const file = join(root, "AGENTS.md");
    const original = "# 每日复盘\r\n\r\n记录每条资料的出处。\r\n";
    const newer = "# 文件维护者的修改\r\n改用最新资料。\r\n";
    const edited = "# 每日复盘\n核对出处。\n保留发布日期。\n";
    await writeFile(file, original);
    const { panel, instructions } = await openAgent(page, request, await realpath(root), "换行保留助手");
    await panel.getByRole("button", { name: "技能与指令", exact: true }).click();
    await panel.getByRole("button", { name: "指令", exact: true }).click();
    const editor = panel.getByRole("textbox", { name: "AGENTS.md" });
    const save = panel.getByRole("button", { name: "保存指令", exact: true });
    const discard = panel.getByRole("button", { name: "取消修改", exact: true });
    await expect(editor).toHaveValue(original.replaceAll("\r\n", "\n"));
    await expect(save).toBeDisabled();
    await editor.fill("暂存的修改\n");
    await discard.click();
    await expect(editor).toHaveValue(original.replaceAll("\r\n", "\n"));
    await expect(save).toBeDisabled();

    await writeFile(file, newer);
    await editor.fill(edited);
    const stale = page.waitForResponse((response) => new URL(response.url()).pathname === instructions
      && response.request().method() === "PATCH");
    await save.click();
    expect((await stale).status()).toBe(409);
    await expect(panel.getByRole("alert")).toContainText("磁盘上的 AGENTS.md 已修改");
    await expect(editor).toHaveValue(edited);
    await expect(save).toBeDisabled();
    expect(await readFile(file, "utf8")).toBe(newer);
    await page.screenshot({ path: info.outputPath("instructions-conflict.png") });
    await panel.getByRole("button", { name: "放弃修改并重新读取" }).click();
    await expect(editor).toHaveValue(newer.replaceAll("\r\n", "\n"));
    await expect(panel.getByRole("alert")).toHaveCount(0);

    await editor.fill(edited);
    await save.click();
    await expect(panel.getByRole("status")).toHaveText("已保存");
    expect(await readFile(file, "utf8")).toBe(edited.replaceAll("\n", "\r\n"));
    await expect(save).toBeDisabled();

    await writeFile(file, "# Mixed line endings\r\nKeep the source date.\n");
    await panel.getByRole("button", { name: "返回助手资料" }).click();
    await panel.getByRole("button", { name: "技能与指令", exact: true }).click();
    await panel.getByRole("button", { name: "指令", exact: true }).click();
    await expect(editor).toHaveValue("# Mixed line endings\nKeep the source date.\n");
    await editor.fill("# Normalized instructions\nKeep the date.\n");
    await save.click();
    await expect(panel.getByRole("status")).toHaveText("已保存");
    expect(await readFile(file, "utf8")).toBe("# Normalized instructions\nKeep the date.\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retries unavailable instructions and a failed save without losing the draft", async ({ page, request }, info) => {
  const root = await mkdtemp(join(tmpdir(), "entra-instructions-retry-"));
  try {
    const workspace = join(root, "work");
    const unavailableWorkspace = join(root, "temporarily unavailable");
    await mkdir(workspace);
    const file = join(workspace, "AGENTS.md");
    const { panel, instructions } = await openAgent(page, request, await realpath(workspace), "指令恢复助手");
    // Reproduce only the route missing from an earlier daemon. Retry requests reach the real fixture.
    await page.route(`**${instructions}`, (route) => route.fulfill({ status: 404 }), { times: 1 });
    await panel.getByRole("button", { name: "技能与指令", exact: true }).click();
    await panel.getByRole("button", { name: "指令", exact: true }).click();
    const alert = panel.getByRole("alert");
    const retry = panel.getByRole("button", { name: "重试", exact: true });
    const editor = panel.getByRole("textbox", { name: "AGENTS.md" });
    await expect(alert).toHaveText("请更新工作区守护进程后再编辑指令。");
    await expect(editor).toHaveCount(0);

    await rename(workspace, unavailableWorkspace);
    await retry.click();
    await expect(alert).toHaveText("Workspace path must be an accessible directory");
    await rename(unavailableWorkspace, workspace);
    await retry.click();
    await expect(editor).toHaveValue("");
    await expect(panel.getByText("保存后会在这个工作目录创建 AGENTS.md。")).toBeVisible();
    await expect(alert).toHaveCount(0);

    const draft = "# 恢复后的指令\n核对原始记录。\n";
    await editor.fill(draft);
    await mkdir(file);
    const save = panel.getByRole("button", { name: "保存指令", exact: true });
    await save.click();
    await expect(alert).toHaveText("AGENTS.md must be a regular workspace file without symbolic or hard links");
    await expect(editor).toHaveValue(draft);
    await expect(save).toBeEnabled();
    await page.screenshot({ path: info.outputPath("instructions-retry.png") });
    await rm(file, { recursive: true });
    await save.click();
    await expect(panel.getByRole("status")).toHaveText("已保存");
    await expect(alert).toHaveCount(0);
    expect(await readFile(file, "utf8")).toBe(draft);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a denied working-directory clipboard write and copies on retry", async ({ page, request, context }, info) => {
  const root = await mkdtemp(join(tmpdir(), "entra-workspace-copy-"));
  try {
    const path = await realpath(root);
    const { panel } = await openAgent(page, request, path, "目录复制助手");
    const cdp = await context.newCDPSession(page);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    const origin = new URL(page.url()).origin;
    await cdp.send("Browser.setPermission", {
      permission: { name: "clipboard-write" }, setting: "denied", origin,
      browserContextId: targetInfo.browserContextId,
    });
    const folders = panel.locator(".context-directories");
    await folders.locator("summary").click();
    const row = folders.getByRole("listitem").filter({ hasText: "默认目录" });
    const copy = row.getByRole("button", { name: "复制路径", exact: true });
    await copy.click();
    await expect(page.getByText("复制路径失败，可以选中路径后手动复制。")).toBeVisible();
    await expect(copy).toBeVisible();
    await expect(row.getByText(path, { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("directory-copy-denied.png") });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await copy.click();
    await expect(row.getByRole("button", { name: "已复制路径", exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
