import assert from "node:assert/strict";
// Exercise the native fixtures without a desktop window. Requires build:web.
import { chromium, expect } from "@playwright/test";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { workspace, waitFor, verifyCandidateWindow } from "./fixtures.mjs";

test("candidate desktop with isolated native fixtures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "entra-headless-"));
  const host = await workspace({}, join(root, "case"), "Candidate", {
    codex: true,
  });
  const bin = join(root, "case", "bin");
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/server/src/index.ts"],
    {
      cwd: new URL("../../../", import.meta.url),
      stdio: "ignore",
      env: {
        HOME: root,
        PATH: bin,
        TMPDIR: root,
        ENTRA_DATA_DIR: host.data,
        CODEX_HOME: join(root,"case","codex"),
        ENTRA_NATIVE_UI_TESTS: "1",
        ENTRA_ROUTINE_INTERVAL_MS: "0",
        ENTRA_SIMULATED_PROVIDERS: "0",
        PORT: String(host.port),
      },
    },
  );
  const done = once(child, "exit");
  t.after(async () => {
    child.kill();
    await done;
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await waitFor(
    "candidate",
    async () => (await host.api("runtime/capabilities")).schemaVersion === 41,
  );
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    if (location.protocol === "http:")
      sessionStorage.setItem("entra.launched", "1");
  });
  const token = (await readFile(join(host.data, "local-token"), "utf8")).trim();
  expect(
    (
      await page.request.post(host.url + "/api/auth/session", {
        data: { token },
      })
    ).status(),
  ).toBe(204);
  if (process.env.ENTRA_DELAY_ROSTER === "1")
    await page.route("**/api/agents", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 650));
      await route.continue();
    });
  const feed = page.locator(".transcript");
  const enter = async (text) => {
    const box = page.locator(".composer textarea");
    await box.fill(text);
    await expect(box).toHaveValue(text);
    await expect(page.locator(".composer-toolbar .send:enabled")).toHaveCount(
      1,
    );
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/prompt"),
      ),
      box.press("Enter"),
    ]);
    expect(response.status()).toBe(202);
  };
  const approve = () =>
    page.locator(".chat-approval").getByText("批准", { exact: true }).click();
  async function open(name, side = false) {
    const { conversation } = await host.api("agents", {
      body: {
        name,
        providerId: "codex-app-server",
        modelName: "codex-fast",
        greetingLanguage: "zh-CN",
      },
    });
    const id = side
      ? (
          await host.api("conversations/" + conversation.id + "/side-threads", {
            body: { title: "Process workspace" },
          })
        ).conversation.id
      : conversation.id;
    await page.goto("about:blank");
    await page.goto(host.url + "/#chat/" + id);
    await verifyCandidateWindow(page, host);
    await expect(page.locator(".composer textarea")).toBeEnabled();
  }
  await t.test("process", async () => {
    await open("Process Bot", true);
    await enter("Fixture process pages");
    await expect(feed).toContainText("检查完成。");
    const toggle = page.locator(".run-process > .process-toggle:not(.process-group)");
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    await expect(page.locator(".process-comment")).toContainText(
      "正在核对构建结果。",
    );
    await page.locator(".process-group").first().click();
    await page
      .locator(".trace-timeline li:first-child .trace-step")
      .first()
      .click();
    await expect(page.locator(".trace-step-detail pre")).toContainText(
      "echo check-1",
    );
  });
  await t.test("reports", async () => {
    await open("回报验证");
    await enter("Fixture simultaneous reports");
    const rows = feed.locator(".timeline-summary");
    await expect(rows.filter({ hasText: "已收到结果" })).toHaveCount(2);
    await expect(feed).not.toContainText(
      /evidence END|internal process only|均已核对/,
    );
    await approve();
    await expect(feed).toContainText("两个工作台的结果均已核对。");
    await expect(rows.filter({ hasText: "已交付" })).toHaveCount(2);
    const answers = await feed.locator("article.assistant .bubble").allInnerTexts();
    assert.deepEqual(answers.slice(-3).map(text => text.trim()), [
      "我会分别核对 Alpha 和 Beta，再汇报结果。",
      "我在核对你的问题。",
      "两个工作台的结果均已核对。",
    ]);
  });
  await t.test("main", async () => {
    await open("Queue Bot");
    await enter("Fixture uninterrupted answer");
    await expect(page.locator(".chat-approval")).toContainText(
      "Finish the answer",
    );
    await enter("Fixture reply: Next question");
    await expect(page.locator(".queued-chat-prompts")).toContainText(
      "当前回复结束后优先处理",
    );
    await approve();
    await expect(feed.locator("article.assistant").last()).toContainText(
      "Next question",
    );
    await enter("Fixture Linux acceptance");
    await expect(page.locator(".chat-approval")).toContainText(
      "Finish the summary",
    );
    await enter("Review that result");
    await expect(feed).toContainText("Review that result");
    await approve();
    await expect(feed).toContainText("正在汇总原始证据，汇总完成。");
    await expect(feed.locator("article.assistant").last()).toContainText(
      "Review that result",
    );
  });
  await t.test("side", async () => {
    await open("Workspace Queue", true);
    await enter("Fixture reply boundary same");
    await expect(feed).toContainText("原先的半句");
    await enter("Review the changes");
    await page.locator(".queued-chat-prompts").getByText("改为追加").click();
    await expect(feed).toContainText("第一次的答复");
    await expect(page.locator(".queued-chat-prompts")).toHaveCount(0);
  });
});
