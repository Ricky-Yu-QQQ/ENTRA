import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "./fixtures.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=";

test.beforeEach(async ({ page, request }) => {
  const result = await request.post("/api/agents", { data: {
    name: "输入区测试", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(result).toBeOK();
  await page.goto(`/#chat/${(await result.json()).conversation.id}`);
});

test("keeps an automatic summary intact across an immediate steer and preserves links at the end of long results", async ({ page }) => {
  const editor = page.locator(".composer textarea");
  const feed = page.locator(".transcript");
  await editor.fill("Fixture Linux acceptance");
  await editor.press("Enter");
  await expect(feed).toContainText("正在汇总原始证据");
  await page.locator(".composer input[type=file]").setInputFiles({
    name: "example.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
  });
  await editor.fill("只处理新要求");
  await page.getByRole("button", { name: "优先发送", exact: true }).click();
  await expect(feed).toContainText("只处理新要求");
  await expect(page.locator(".queued-chat-prompts")).toHaveCount(0);
  await expect(feed).not.toContainText("新要求已单独记录");
  await page.getByRole("button", { name: "批准", exact: true }).click();
  const turns = feed.locator(".message-turn").filter({ hasText: /原始证据|只处理新要求|单独记录/u });
  const order = [/正在汇总原始证据，汇总完成。/u, /只处理新要求/u, /新要求已单独记录/u];
  await expect(turns).toHaveText(order);
  await expect(feed.locator(".streaming")).toHaveCount(0);
  await page.reload();
  await expect(turns).toHaveText(order);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await turns.last().locator(".bubble").click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制消息", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("新要求已单独记录");
  await turns.first().locator(".bubble").click({ button: "right" });
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await expect(page.locator(".composer-reply")).toContainText("正在汇总原始证据");
  await feed.getByRole("button", { name: "已交付 Linux 验收", exact: true }).click();
  const result = feed.locator(".message-turn .markdown").filter({ hasText: "详细记录" });
  await expect(result.getByRole("link", { name: "报告" })).toHaveAttribute("href", "https://example.test/report");
  await result.getByRole("button", { name: "验收文件" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("./证据/结果.txt");
  await expect(result).toBeVisible();
});

test("steers once during a long tool, preserves the result and queues the next user request", async ({ page, request }) => {
  const editor = page.locator(".composer textarea");
  const feed = page.locator(".transcript");
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await editor.fill("Fixture Linux acceptance");
  await editor.press("Enter");
  await expect(approve).toBeVisible();
  const resource = "/api/conversations/" + page.url().split("/").at(-1) + "/prompt";
  const follow = { content: "只处理新要求", runId: crypto.randomUUID(), allowFollowUp: true, followUpMode: "steer" };
  const send = async () => (await request.post(resource, { data: follow })).json();
  const receipt = await send();
  expect(receipt.delivery).toBe("steered");
  expect(await send()).toEqual(receipt);
  const trace = async () => (await (await request.get("/api/runs/" + receipt.runId + "/trace")).json()).run;
  expect((await trace()).status).toBe("WAITING_APPROVAL");
  await editor.fill("Fixture reply: 第二条独立处理");
  await editor.press("Enter");
  await expect(page.locator(".queued-chat-prompts")).toContainText("第二条独立处理");
  await expect(feed).not.toContainText("新要求已单独记录");
  await approve.click();
  await expect(feed.locator(".message-turn").filter({ hasText: /原始证据|只处理新要求|单独记录|第二条独立处理/ }))
    .toHaveText([/正在汇总原始证据，汇总完成。/, /只处理新要求/, /新要求已单独记录/, /Fixture reply: 第二条独立处理/, /第二条独立处理/]);
  const finished = await trace();
  expect(finished.status).toBe("COMPLETED");
  expect(finished.traceSteps.filter((step: {id: string}) => step.id.includes("long-check")))
    .toEqual([expect.objectContaining({ status: "completed" })]);
});

test("runs queued user input before an earlier workspace completion triggers its summary", async ({ page }) => {
  const editor = page.locator(".composer textarea");
  const feed = page.locator(".transcript");
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await editor.fill("Fixture Linux acceptance\nFixture wait for workspace");
  await editor.press("Enter");
  await expect(feed).toContainText("正在等待");
  await expect(feed.getByRole("button", { name: "已收到结果 Linux 验收", exact: true })).toBeVisible();
  await expect(feed).not.toContainText("详细记录");
  await expect(feed).not.toContainText("正在汇总原始证据");
  await editor.fill("只处理新要求");
  await editor.press("Enter");
  await expect(page.locator(".queued-chat-prompts")).toContainText("只处理新要求");
  await approve.click();
  await expect(feed).toContainText("正在汇总原始证据");
  await approve.click();
  await expect(feed).toContainText("正在汇总原始证据，汇总完成。");
  await expect(feed.locator("article.assistant").filter({ hasText: /正在等待|单独记录|正在汇总/ }))
    .toHaveText([/正在等待工作台结果。/, /新要求已单独记录/, /正在汇总原始证据，汇总完成。/]);
});

test("keeps split Markdown in the original item across a correction and reload", async ({ page, request }) => {
  const parent = page.url().split("/").at(-1);
  const side = await request.post(`/api/conversations/${parent}/side-threads`, { data: { title: "分段验证" } });
  await page.goto("/#chat/" + (await side.json()).conversation.id);
  await page.reload();
  await expect(page.locator(".chat-workspace-title")).toBeVisible();
  const editor = page.locator(".composer textarea");
  const feed = page.locator(".transcript");
  await editor.fill("Fixture Markdown continuation");
  await editor.press("Enter");
  await expect(feed).toContainText("检查");
  await editor.fill("调整方向");
  await editor.press("Control+Enter");
  const check = async () => {
    await expect(feed.locator("strong", { hasText: "前半段" })).toHaveCount(1);
    await expect(feed.locator("article.assistant").filter({ hasText: "已调整方向" })).toHaveCount(1);
  };
  await check();
  await expect(feed.locator(".streaming")).toHaveCount(0);
  await page.reload();
  await check();
});

for (const mode of ["same", "missing", "different"]) {
  test("separates consecutive accepted follow-ups with " + mode + " item IDs", async ({ page, request }) => {
    const parent = page.url().split("/").at(-1);
    const side = await request.post(`/api/conversations/${parent}/side-threads`, { data: { title: "追加验证" } });
    await page.goto("/#chat/" + (await side.json()).conversation.id);
    await page.reload();
    await expect(page.locator(".chat-workspace-title")).toBeVisible();
    const editor = page.locator(".composer textarea");
    await editor.fill("Fixture reply boundary " + mode);
    await editor.press("Enter");
    const feed = page.locator(".transcript");
    const ordered = ["原先的半句"];
    const check = () => expect(feed.locator(".message-turn").filter({ hasText: new RegExp(ordered.join("|")) }))
      .toHaveText(ordered.map(text => new RegExp(text)));
    await check();
    for (const n of ["一", "二"]) {
      await editor.fill("第" + n + "次追问");
      await editor.press("Control+Enter");
      ordered.push("第" + n + "次追问", "第" + n + "次的答复");
      await check();
    }
    await expect(feed.locator(".streaming")).toHaveCount(0);
    await page.reload();
    await check();
  });
}

test("centers an empty or single line composer after resizing", async ({ page }) => {
  const box = page.locator(".composer");
  for (const width of [1200, 650, 360]) {
    await page.setViewportSize({ width, height: 800 });
    for (const value of ["", "输入内容"]) {
      await box.locator("textarea").fill(value);
      await expect.poll(() => box.evaluate(element => {
        const mid = (el: Element) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
        return Math.max(...Array.from(element.querySelectorAll("textarea, button")).filter(el => el.clientWidth)
          .map(el => Math.abs(mid(el) - mid(element))));
      })).toBeLessThanOrEqual(1);
    }
  }
});

test("lays out the capsule editor between the keyboard-accessible controls and continues Markdown lists", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const attach = page.getByRole("button", { name: "附加文件", exact: true });
  const send = page.getByRole("button", { name: "发送", exact: true });
  await editor.fill("1. 第一项");
  await editor.press("End");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("1. 第一项\n2. ");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("1. 第一项\n");
  await editor.press("Tab");
  await expect(attach).toBeFocused();
  await attach.press("Tab");
  await expect(send).toBeFocused();
  const box = (await editor.boundingBox())!;
  const tools = (await attach.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(tools.x + tools.width);
  expect(box.y + box.height).toBeCloseTo(tools.y + tools.height, 0);
  expect(box.width).toBeGreaterThan(230);
  await expect(page.locator(".composer").getByRole("button", { name: "委派任务" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("narrow-composer.png") });
  await editor.press("Enter");
  await expect(page.locator(".transcript article.user")).toContainText("第一项");
});

test("pastes an image, opens it from the transcript and retains it after editing the latest prompt", async ({ page }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const quoted = page.locator(".transcript article.assistant").last();
  await quoted.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await editor.fill("Fixture approval: 提早发送的草稿");
  await editor.evaluate((input, content) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(content), (byte) => byte.charCodeAt(0))], "clipboard.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  const preview = page.getByRole("button", { name: /^预览 图片 \d{2}-\d{2}-\d{2} \d{8}\.png$/ });
  await expect(preview).toBeVisible();
  const name = (await preview.getAttribute("aria-label"))!.slice("预览 ".length);
  await preview.click();
  const draftPreview = page.getByRole("region", { name });
  await expect(draftPreview.getByRole("img")).toBeVisible();
  await draftPreview.getByRole("button", { name: "关闭预览" }).click();
  await expect(editor).toHaveValue("Fixture approval: 提早发送的草稿");
  await expect(page.getByRole("button", { name: "移除附件 " + name })).toBeVisible();
  await editor.press("Enter");
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeVisible();
  const row = page.locator(".transcript article.user").last();
  await expect(row.locator(".message-reply")).toBeVisible();
  await expect(row.locator(".bubble").getByRole("button", { name })).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑并重新处理" }).click();
  const edit = page.getByRole("dialog", { name: "编辑并重新处理" });
  await edit.getByRole("textbox").fill("Fixture reply: 已按编辑后的文本处理");
  await edit.getByRole("button", { name: "重新处理", exact: true }).click();
  await expect(page.locator(".transcript")).toContainText("已按编辑后的文本处理");
  await expect(page.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
  await expect(row).toContainText("Fixture reply: 已按编辑后的文本处理");
  await row.getByRole("button", { name }).click();
  await expect(page.getByRole("img", { name })).toBeVisible();
  await page.getByRole("button", { name: "关闭预览" }).click();
  await page.locator(".bot-details-toggle").click();
  await page.locator("#bot-details").getByRole("button", { name: "附件", exact: true }).click();
  const file = page.locator(".context-file").filter({ hasText: name }).first();
  await expect(file.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await file.click();
  await expect(page.getByRole("region", { name })).toBeVisible();
  expect(await page.getByRole("img", { name }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});

test("distinguishes pasted screenshots and keeps the names of existing images when downloading", async ({ page }, info) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("对比附件");
  await editor.evaluate((input, content) => {
    const data = new DataTransfer();
    for (const name of ["image.png", "image.png", "验收.png", "验收.png"]) {
      const bytes = Uint8Array.from(atob(content), byte => byte.charCodeAt(0));
      data.items.add(new File([bytes], name, { type: "image/png" }));
    }
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  const pasted = page.getByRole("button", { name: /^预览 图片 / });
  await expect(pasted).toHaveCount(2);
  const names = await pasted.evaluateAll(buttons => buttons.map(button => button.ariaLabel));
  expect(names[0]).not.toEqual(names[1]);
  await expect(page.getByRole("button", { name: "预览 验收.png" })).toHaveCount(2);
  await editor.press("Enter");
  await expect(page.locator(".transcript article.user .message-file-tile")).toHaveCount(4);
  await page.locator(".bot-details-toggle").click();
  await page.locator("#bot-details").getByRole("button", { name: "附件", exact: true }).click();
  const files = page.locator(".context-file");
  await expect(files.locator("img")).toHaveCount(4);
  expect(new Set(await files.locator("strong").allTextContents()).size).toBe(4);
  await page.screenshot({ path: info.outputPath("image-names.png") });
  await files.filter({ hasText: "验收 (2).png" }).click();
  const preview = page.getByRole("region", { name: "验收 (2).png" });
  await expect(preview.locator("a[download]")).toHaveAttribute("download", "验收.png");
});

test("selects a Bot mention and keeps the caret visible when editing a long draft", async ({ page, request }, info) => {
  const prefix = `发布提及 ${info.repeatEachIndex}`;
  const tester = `${prefix} Tester`, writer = `${prefix} Writer`;
  for (const name of [tester, writer]) {
    await expect(await request.post("/api/agents", { data: { name, providerId: "codex-app-server" } })).toBeOK();
  }
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await page.reload();
  await editor.fill(`@${prefix}`);
  const menu = page.getByRole("listbox", { name: "提及 Bot" });
  await expect(menu.getByRole("option")).toHaveCount(2);
  await editor.press("ArrowDown");
  await expect(menu.getByRole("option", { selected: true })).toHaveCount(1);
  await editor.press("ArrowUp");
  await editor.press("Escape");
  await expect(menu).toBeHidden();
  await editor.fill(`@${prefix} Te`);
  await expect(menu.getByRole("option")).toHaveCount(1);
  await editor.press("Enter");
  await expect(editor).toHaveText(`@${tester} `);
  const mentions = page.locator(".inline-draft .message-bot-mention");
  await expect(mentions).toHaveText("@" + tester);
  await expect(mentions.locator(".avatar")).toBeVisible();
  await expect(editor).toBeFocused();
  await page.keyboard.insertText("复测一下");
  await expect(editor).toHaveText(`@${tester} 复测一下`);
  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await editor.fill(`让 @${prefix} W`);
  await menu.getByRole("option", { name: new RegExp(writer, "u") }).click();
  await expect(editor).toHaveText(`让 @${writer} `);
  await expect(mentions).toHaveText("@" + writer);
  await page.keyboard.insertText("复测一下");
  await expect(mentions.locator("canvas")).toHaveAttribute("data-ready", "true");
  await page.screenshot({ path: info.outputPath("inline-draft.png") });
  await expect(editor).toHaveText(`让 @${writer} 复测一下`);
  await page.keyboard.insertText(` @${prefix} Te`);
  await expect(menu.getByRole("option")).toHaveCount(1);
  await editor.press("Enter");
  await expect(mentions).toHaveText(["@" + writer, "@" + tester]);
  await editor.press("Backspace");
  await editor.press("Backspace");
  await expect(mentions).toHaveText(["@" + writer]);
  await editor.press("ControlOrMeta+a");
  await page.keyboard.insertText(`@${tester} @${writer} `);
  await expect(mentions).toHaveText(["@" + tester, "@" + writer]);
  const draft = `@${writer} 检查\n` + "这是仍然可以继续写的草稿。\n".repeat(38);
  await editor.press("ControlOrMeta+a");
  await page.keyboard.insertText(draft);
  await expect(page.locator(".composer textarea")).toHaveValue(draft);
  await editor.evaluate((field) => window.getSelection()?.collapse(field, 0));
  await editor.press("Home");
  await editor.press("Shift+Enter");
  await expect(page.locator(".composer textarea")).toHaveValue("\n" + draft);
  await expect.poll(() => editor.evaluate((field) => field.scrollTop)).toBeLessThan(40);
  await editor.evaluate((field) => window.getSelection()?.collapse(field, field.childNodes.length));
  await editor.press("Shift+Enter");
  await expect(page.locator(".composer textarea")).toHaveValue("\n" + draft + "\n");
  await expect.poll(() => editor.evaluate((field) => field.scrollHeight - field.clientHeight - field.scrollTop)).toBeLessThan(32);
  await editor.press("Enter");
  await expect(page.locator(".message-turn.user")).toContainText(`@${writer} 检查`);
  await expect(page.locator(".message-turn.user .message-bot-mention")).toHaveText(`@${writer}`);
});

test("positions the scrollable Bot menu at the caret and ignores IME confirmation", async ({ page, request }, info) => {
  for (let i = 0; i < 9; i++) {
    await expect(await request.post("/api/agents", { data: { name: `光标示例 ${i}`, providerId: "codex-app-server" } })).toBeOK();
  }
  await page.reload();
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const menu = page.getByRole("listbox", { name: "提及 Bot" });
  const draft = "保留上文\n".repeat(30) + "请看这里 ";
  await editor.fill(draft);
  await editor.press("End");
  await editor.press("@");
  const anchor = (await menu.boundingBox())!;
  const field = (await editor.boundingBox())!;
  expect(anchor.x).toBeGreaterThan(field.x + 30);
  expect(Math.abs(anchor.y + anchor.height - (field.y + field.height))).toBeLessThan(35);
  expect(await menu.evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true);
  await editor.evaluate((field) => {
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(editor).toHaveValue(draft + "@");
  await editor.evaluate((field) => field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await editor.fill(draft + "@光标示例");
  await expect(menu.getByRole("option")).toHaveCount(9);
  await editor.press("ArrowUp");
  await expect(menu.getByRole("option", { selected: true })).toHaveText(/光标示例/u);
  await page.screenshot({ path: info.outputPath("caret-bot-menu.png") });
  const choice = (await menu.getByRole("option", { selected: true }).locator("span").last().textContent())!;
  await editor.press("Enter");
  await expect(page.locator(".composer textarea")).toHaveValue(draft + "@" + choice + " ");
});

test("keeps the Bot menu in view below a caret near the top of the window", async ({ page, request }) => {
  for (let i = 0; i < 2; i++) {
    await expect(await request.post("/api/agents", { data: { name: "同名候选", providerId: "codex-app-server" } })).toBeOK();
  }
  await page.setViewportSize({ width: 395, height: 220 });
  await page.reload();
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const draft = "@同" + "\n草稿".repeat(12);
  await editor.fill(draft);
  await editor.press("ControlOrMeta+Home");
  await editor.evaluate((field: HTMLTextAreaElement) => { field.setSelectionRange(1, 1); field.scrollTop = 0; });
  await editor.press("ArrowRight");
  const menu = page.getByRole("listbox", { name: "提及 Bot" });
  await expect(menu.getByRole("option")).toHaveCount(2);
  await expect.poll(async () => (await menu.boundingBox())!.y - (await editor.boundingBox())!.y).toBeGreaterThan(0);
  await editor.press("Tab");
  await expect(menu).toBeHidden();
  await expect(editor).toHaveValue(draft);
  await editor.focus();
  await editor.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(1, 1));
  await editor.press("ArrowRight");
  await expect(menu.getByRole("option")).toHaveCount(2);
  await editor.press("Enter");
  await expect(page.locator(".inline-draft .message-bot-mention")).toHaveText("@同名候选");
  await expect(editor).not.toContainText("Bot ID");
  const source = page.locator(".composer textarea");
  await expect(source).toHaveValue(/^@同名候选 \(Bot ID [^)]+\) \n草稿/u);
  const token = (await source.inputValue()).split("\n")[0].trim();
  await page.keyboard.insertText("请复测");
  await expect(source).toHaveValue(token + " 请复测" + "\n草稿".repeat(12));
  await editor.press("Enter");
  const sent = page.locator(".message-turn.user .message-bot-mention");
  await expect(sent).toHaveText("@同名候选");
  await expect(sent).toHaveAttribute("data-source", token);
});

test("deletes resolved Bot mentions atomically without reopening the menu", { tag: "@fresh-daemon" }, async ({ page, request }) => {
  for (const name of ["Alpha", "Alpha Pro", "重名核验", "重名核验"]) {
    await expect(await request.post("/api/agents", { data: { name, providerId: "codex-app-server" } })).toBeOK();
  }
  await page.reload();
  const source = page.locator(".composer textarea");
  const inline = page.locator(".inline-draft");
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const menu = page.getByRole("listbox", { name: "提及 Bot" });
  const mentions = inline.locator(".message-bot-mention");
  const pick = async (name: string) => {
    await menu.getByRole("option").filter({ has: page.getByText(name, { exact: true }) }).click();
  };
  const selection = () => source.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]);

  // Only mention + auto trailing space: 1st Backspace removes space without reopening menu,
  // 2nd Backspace is intercepted atomically and clears mention + binding with caret at 0.
  await editor.fill("@");
  await expect(menu).toBeVisible();
  await pick("Alpha");
  await expect(inline).toBeVisible();
  await expect(mentions).toHaveText(["@Alpha"]);
  await expect(source).toHaveValue("@Alpha ");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(source).toHaveValue("@Alpha");
  await expect(mentions).toHaveText(["@Alpha"]);
  await expect(menu).toBeHidden();
  await inline.evaluate((node) => {
    const events: string[] = [];
    (window as unknown as { __beforeInputs: string[] }).__beforeInputs = events;
    node.addEventListener("beforeinput", (event) => {
      events.push((event as InputEvent).inputType);
    });
  });
  await editor.press("Backspace");
  expect(await page.evaluate(() => (window as unknown as { __beforeInputs: string[] }).__beforeInputs)).toEqual([]);
  await expect(inline).toBeHidden();
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("");
  expect(await selection()).toEqual([0, 0]);
  await expect(menu).toBeHidden();

  // Duplicate-name mention: 1st Backspace removes trailing space, 2nd removes mention + Bot ID binding.
  await editor.fill("@重名核验");
  await expect(menu.getByRole("option")).toHaveCount(2);
  await editor.press("Enter");
  await expect(mentions).toHaveText(["@重名核验"]);
  await expect(source).toHaveValue(/^@重名核验 \(Bot ID [^)]+\) $/u);
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(source).toHaveValue(/^@重名核验 \(Bot ID [^)]+\)$/u);
  await expect(mentions).toHaveText(["@重名核验"]);
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(inline).toBeHidden();
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("");
  expect(await selection()).toEqual([0, 0]);
  await expect(menu).toBeHidden();

  // Caret immediately right of mention with surrounding text: one Backspace removes the mention and keeps caret at start.
  await editor.fill("前文 @");
  await pick("Alpha");
  await page.keyboard.insertText("后文");
  await expect(source).toHaveValue("前文 @Alpha 后文");
  for (let i = 0; i < 3; i++) await editor.press("ArrowLeft");
  expect(await selection()).toEqual([9, 9]);
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(inline).toBeHidden();
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("前文  后文");
  expect(await selection()).toEqual([3, 3]);
  await expect(menu).toBeHidden();
  await page.keyboard.insertText("中");
  await expect(source).toHaveValue("前文 中 后文");

  // Caret immediately left of mention: one Delete removes the mention and keeps caret at start.
  await editor.fill("前文 @");
  await pick("Alpha");
  await page.keyboard.insertText("后文");
  await expect(source).toHaveValue("前文 @Alpha 后文");
  await editor.evaluate((field) => window.getSelection()?.collapse(field, 0));
  for (let i = 0; i < 3; i++) await editor.press("ArrowRight");
  expect(await selection()).toEqual([3, 3]);
  await editor.press("Delete");
  await expect(inline).toBeHidden();
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("前文  后文");
  expect(await selection()).toEqual([3, 3]);
  await expect(menu).toBeHidden();

  // Esc before Backspace: menu stays closed and mention deletes cleanly.
  await editor.fill("@");
  await pick("Alpha");
  await editor.press("Backspace");
  await expect(source).toHaveValue("@Alpha");
  await expect(menu).toBeHidden();
  await editor.press("Escape");
  await editor.press("Backspace");
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("");
  expect(await selection()).toEqual([0, 0]);
  await expect(menu).toBeHidden();

  await editor.fill("@");
  await pick("Alpha");
  await page.keyboard.insertText("@");
  await expect(menu).toBeVisible();
  await editor.press("Escape");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(source).toHaveValue("@Alpha ");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(source).toHaveValue("@Alpha");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(source).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("");
  expect(await selection()).toEqual([0, 0]);
  await expect(menu).toBeHidden();

  // Prefix-sharing Bot: typing after "@Alpha " does not open menu; typing "@Pro" before an existing mention does.
  await editor.fill("@");
  await pick("Alpha");
  await page.keyboard.insertText("P");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await editor.press("Backspace");
  await editor.press("Backspace");
  await expect(source).toHaveValue("");
  expect(await selection()).toEqual([0, 0]);

  await editor.fill(" @");
  await pick("Alpha");
  await expect(source).toHaveValue(" @Alpha ");
  await editor.evaluate((field) => window.getSelection()?.collapse(field, 0));
  await editor.press("ArrowLeft");
  expect(await selection()).toEqual([0, 0]);
  await page.keyboard.insertText("@Pro");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await expect(menu.getByRole("option")).toContainText("Alpha Pro");
  await editor.press("Escape");
  await expect(menu).toBeHidden();
  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await expect(source).toHaveValue("");

  // Two mentions: deleting trailing space and second mention keeps the first mention focused in inline-draft.
  await editor.fill("@");
  await pick("Alpha Pro");
  await page.keyboard.insertText("@");
  await pick("Alpha");
  await expect(mentions).toHaveText(["@Alpha Pro", "@Alpha"]);
  await editor.press("Backspace");
  await expect(menu).toBeHidden();
  await editor.press("Backspace");
  await expect(mentions).toHaveText(["@Alpha Pro"]);
  await expect(source).toHaveValue("@Alpha Pro ");
  await expect(inline).toBeFocused();
  await expect(menu).toBeHidden();
});

test("fits and switches draft and sent images in a narrow gallery", async ({ page }, info) => {
  await page.setViewportSize({ width: 395, height: 620 });
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("Fixture reply: 图片已收到");
  await editor.evaluate((input) => {
    const data = new DataTransfer();
    for (const [index, width, height] of [[1, 1200, 300], [2, 300, 1200], [3, 48, 48], [4, 48, 48], [5, 48, 48], [6, 48, 48]]) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.fillStyle = ["#185bd1", "#a13018"][index % 2];
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#ffffff";
      context.fillRect(10, 10, width - 20, 4);
      const content = canvas.toDataURL().split(",")[1];
      data.items.add(new File([Uint8Array.from(atob(content), (byte) => byte.charCodeAt(0))], `image-${index}.png`, { type: "image/png" }));
    }
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.getByRole("button", { name: "预览 image-1.png" }).click();
  const viewer = page.getByRole("region", { name: /image-/u });
  const image = viewer.getByRole("img");
  await expect(image).toHaveJSProperty("naturalWidth", 1200);
  const checkFit = async (ratio: number) => {
    const bounds = (await image.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(395);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(620);
    expect(bounds.width / bounds.height).toBeCloseTo(ratio, 1);
  };
  await checkFit(4);
  await image.hover();
  const zoom = viewer.locator(".image-zoom-reset");
  await page.mouse.wheel(0, -120);
  await expect(zoom).not.toHaveText("100%");
  await page.keyboard.press("Control+0");
  await expect(zoom).toHaveText("100%");
  await viewer.getByRole("button", { name: "放大", exact: true }).click();
  expect((await image.boundingBox())!.width).toBeGreaterThan(395);
  await viewer.getByRole("button", { name: "适应窗口" }).click();
  await checkFit(4);
  await viewer.locator(".image-viewport").evaluate(el => {
    for (const [type, scale] of [["gesturestart", 1], ["gesturechange", 1.6], ["gestureend", 1.6]] as const) {
      el.dispatchEvent(Object.assign(new MouseEvent(type, { clientX: 130, clientY: 240 }), { scale }));
    }
  });
  await expect(zoom).toHaveText("160%");
  await page.keyboard.press("Meta+-");
  await expect(zoom).toHaveText("128%");
  await page.keyboard.press("Meta+0");
  await checkFit(4);
  await page.screenshot({ path: info.outputPath("draft-landscape.png") });
  await viewer.getByRole("button", { name: "下一张", exact: true }).click();
  await expect(viewer).toHaveAccessibleName("image-2.png");
  await expect(image).toHaveJSProperty("naturalHeight", 1200);
  await checkFit(0.25);
  await expect(viewer.getByRole("link", { name: "下载" })).toHaveAttribute("download", "image-2.png");
  await page.screenshot({ path: info.outputPath("draft-portrait.png") });
  await viewer.getByRole("button", { name: "关闭预览" }).click();
  await page.getByRole("button", { name: "移除附件 image-6.png" }).click();

  await page.route("**/api/conversations?attachmentLimits=1", (route) => route.fulfill({ json: { conversations: [] } }), { times: 1 });
  await editor.press("Enter");
  await expect(page.getByRole("alert")).toContainText("此主机每条消息最多支持 4 张图片");
  await expect(page.locator(".transcript .message-file-tile")).toHaveCount(0);
  await expect(editor).toHaveValue("Fixture reply: 图片已收到");
  await expect(page.getByRole("button", { name: /移除附件 image-/u })).toHaveCount(5);
  const capability = "**/api/conversations?attachmentLimits=1";
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(capability, async (route) => {
    checking.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await editor.press("Enter");
  await checking.promise;
  try {
    await page.getByRole("button", { name: "停止生成" }).click();
    await expect(page.getByRole("button", { name: "正在停止" })).toBeDisabled();
  } finally {
    release.resolve();
  }
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await expect(page.locator(".transcript .message-file-tile")).toHaveCount(0);
  await expect(editor).toHaveValue("Fixture reply: 图片已收到");
  await editor.press("Enter");
  const sent = page.locator(".transcript .message-file-tile");
  await expect(sent).toHaveCount(5);
  await sent.last().click();
  await expect(image).toHaveAccessibleName("image-5.png");
  await viewer.getByRole("button", { name: "上一张", exact: true }).click();
  await expect(image).toHaveAccessibleName("image-4.png");
  const download = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "下载" }).click();
  expect((await download).suggestedFilename()).toBe("image-4.png");
  await viewer.getByRole("button", { name: "关闭预览" }).click();
  await page.locator(".composer input[type=file]").setInputFiles({
    name: "broken.png", mimeType: "image/png", buffer: Buffer.from("invalid image data"),
  });
  await page.getByRole("button", { name: "预览 broken.png" }).click();
  await expect(page.getByRole("region", { name: "broken.png" }).getByRole("alert")).toHaveText("无法显示图片");
});

test("renders local file references inside a Bot Markdown reply", async ({ page }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("Fixture reply: **报告** [发布](https://example.test/releases) · [草稿](</workspace/notes/Draft file.md>) · [证据](./报告/验收.tar.gz) · [拒绝](./%2e%2e/private)");
  await editor.press("Enter");
  const reply = page.locator("article.message-turn.assistant").last();
  await expect(reply.locator("strong")).toHaveText("报告");
  await expect(reply.getByRole("link", { name: "发布" })).toHaveAttribute("href", "https://example.test/releases");
  await expect(reply.locator(".markdown-file-reference")).toHaveText(["草稿", "证据"]);
  const file = reply.getByRole("button", { name: "证据" });
  await expect(file).toHaveAttribute("data-hint", "./报告/验收.tar.gz");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await file.press("Enter");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("./报告/验收.tar.gz");
  await expect(reply.locator(".markdown-file-reference").first()).toHaveAttribute("data-hint", "/workspace/notes/Draft file.md");
  await expect(reply.getByRole("link", { name: "草稿" })).toHaveCount(0);
  await page.route("**/api/link-preview", route => route.fulfill({ json: {
    title: "发布记录", description: "最新版本与改动说明", image: "data:image/png;base64," + png,
  } }));
  await expect(page.getByRole("button", { name: "停止生成", exact: true })).toHaveCount(0);
  const link = reply.getByRole("link", { name: "发布" });
  const hint = page.getByRole("tooltip");
  await link.hover();
  await expect(link).toHaveAttribute("aria-describedby", "entra-hover-preview");
  await expect(hint).toHaveText("https://example.test/releases");
  await expect(hint).toContainText("最新版本与改动说明");
  await expect(hint.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await hint.hover();
  await page.keyboard.press("Escape");
  await expect(hint).toBeHidden();
  await link.focus();
  await expect(hint).toContainText("发布记录");
});

test("accepts stop while a prompt request is queued", async ({ page, request }) => {
  const prompt = "**/api/conversations/*/prompt";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(prompt, async (route) => {
    entered.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("Fixture approval: 发送中停止");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await entered.promise;
  const response = page.waitForResponse(prompt);
  try {
    const stop = page.getByRole("button", { name: "停止生成", exact: true });
    await expect(stop).toBeEnabled({ timeout: 1500 });
    const cancelled = page.waitForResponse("**/api/conversations/*/cancel");
    await stop.click();
    expect(await (await cancelled).json()).toEqual({ cancelled: true });
  } finally {
    release.resolve();
  }
  const result = await response;
  const { runId } = await result.json();
  await expect.poll(async () => {
    const trace = await request.get(`/api/runs/${runId}/trace`);
    return (await trace.json()).run?.status;
  }).toBe("CANCELLED");
});

test("keeps text paste and ordinary newlines, including fenced Markdown and a selected range", async ({ page, context }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await editor.focus();
  await page.evaluate(() => navigator.clipboard.writeText("@Bot 请检查"));
  await editor.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
  await expect(editor).toHaveValue("@Bot 请检查");

  for (const [initial, expected] of [
    ["普通正文", "普通正文\n"],
    ["```text\n1. 示例", "```text\n1. 示例\n"],
    ["~~~\n内容\n~~~\n  008) 示例", "~~~\n内容\n~~~\n  008) 示例\n  009) "],
    ["999999999. 示例", "999999999. 示例\n"],
    ["1. ", ""],
  ]) {
    await editor.fill(initial);
    await editor.press("End");
    await editor.press("Shift+Enter");
    await expect(editor).toHaveValue(expected);
  }
  for (const suffix of ["乙", " ", "\n下一行", "\n2. 原项", ""]) {
    await editor.fill("1. 甲" + suffix);
    await editor.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(4, 4));
    await editor.press("Shift+Enter");
    await expect(editor).toHaveValue("1. 甲\n2. " + suffix);
    expect(await editor.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd])).toEqual([8, 8]);
  }
  await editor.fill("1. 保留");
  await editor.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(3, 4));
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("1. \n留");
});

test("validates image limits, preserves an unconfirmed attachment and sends it on retry", async ({ page }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const attach = page.getByRole("button", { name: "附加文件", exact: true });
  const send = page.getByRole("button", { name: "发送", exact: true });
  const error = page.getByRole("alert");
  const chip = (name: string) => page.getByRole("button", { name: `移除附件 ${name}`, exact: true });
  async function pick(name: string, buffer: Buffer) {
    const choosing = page.waitForEvent("filechooser");
    await attach.click();
    await (await choosing).setFiles({ name, buffer, mimeType: "image/png" });
  }
  await pick("empty.png", Buffer.alloc(0));
  await expect(error).toContainText("请选择 4 MB 以内的非空文件");
  await pick("large.png", Buffer.alloc(4 * 1024 * 1024));
  await expect(chip("large.png")).toBeVisible();
  await pick("second.png", Buffer.alloc(2 * 1024 * 1024 + 1));
  await expect(error).toContainText("附件总大小不能超过 6 MB");
  await chip("large.png").click();
  await expect(editor).toBeFocused();
  const image = Buffer.from(png, "base64");
  for (let index = 0; index < 8; index++) {
    await pick(`${index}.png`, image);
    await expect(chip(`${index}.png`)).toBeVisible();
  }
  await pick("extra.png", image);
  await expect(error).toContainText("每条消息最多添加 8 个附件");
  for (let index = 1; index < 8; index++) await chip(`${index}.png`).click();
  await page.route("**/api/conversations/*/prompt", (route) => route.fulfill({
    status: 202, json: { runId: "fixture-older-daemon" },
  }), { times: 1 });
  await send.click();
  await expect(error).toContainText("主机未确认附件，草稿已保留");
  await expect(chip("0.png")).toBeVisible();
  await expect(editor).toBeEmpty();
  await page.route("**/api/conversations/*/prompt", (route) => route.fulfill({ status: 413 }), { times: 1 });
  await send.click();
  await expect(error).toContainText("消息请求过大");
  await expect(chip("0.png")).toBeVisible();
  await send.click();
  await expect(page.locator(".transcript article.user").getByRole("button", { name: "0.png" })).toBeVisible();
  await expect(chip("0.png")).toHaveCount(0);
});

test("stops before dispatch if the first conversation is still being created", async ({ page, request }) => {
  const result = await request.post("/api/agents", { data: { name: "首条待发送", providerId: "codex-app-server" } });
  await expect(result).toBeOK();
  const newChat = `/#chat/new/${(await result.json()).agent.id}`;
  await page.goto(newChat);
  await page.reload();
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await expect(editor).toHaveAttribute("placeholder", "发消息给 首条待发送");
  await editor.fill("保留尚未发送的草稿");
  const release = Promise.withResolvers<void>();
  await page.route("**/api/conversations", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await release.promise;
    await route.continue();
  });
  const started = page.waitForRequest((request) =>
    request.method() === "POST" && new URL(request.url()).pathname === "/api/conversations");
  await editor.press("Enter");
  await started;
  try {
    await page.getByRole("button", { name: "停止生成", exact: true }).click();
    await expect(page.getByRole("button", { name: "正在停止", exact: true })).toBeDisabled();
  } finally {
    release.resolve();
  }
  const send = page.getByRole("button", { name: "发送", exact: true });
  await expect(send).toBeEnabled();
  await expect(editor).toHaveValue("保留尚未发送的草稿");
  await expect(page.locator(".transcript article.user")).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
  await send.click();
  await expect(page.locator(".transcript article.user")).toContainText("保留尚未发送的草稿");
});

test("keeps controls usable after a failed stop or edit request", async ({ page, request }) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("Fixture approval: 等待实际停止");
  const accepted = page.waitForResponse("**/api/conversations/*/prompt");
  await editor.press("Enter");
  const { runId } = await (await accepted).json();
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeVisible();
  await page.route("**/api/conversations/*/cancel", (route) => route.fulfill({
    status: 503, json: { message: "暂时无法停止" },
  }), { times: 1 });
  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await stop.click();
  await expect(page.getByRole("alert")).toContainText("暂时无法停止");
  await stop.click();
  await expect.poll(async () => (await (await request.get(`/api/runs/${runId}/trace`)).json()).run.status).toBe("CANCELLED");

  const message = page.locator(".transcript article.user");
  await message.hover();
  await message.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑并重新处理" }).click();
  const dialog = page.getByRole("dialog", { name: "编辑并重新处理" });
  const edit = dialog.getByRole("textbox");
  const reprocess = dialog.getByRole("button", { name: "重新处理", exact: true });
  await edit.fill("");
  await expect(reprocess).toBeDisabled();
  await edit.fill("Fixture reply: 停止后重新处理");
  await page.route("**/api/conversations/*/messages/*/reprocess", (route) => route.fulfill({
    status: 409, json: { message: "暂时无法重新处理" },
  }), { times: 1 });
  await reprocess.click();
  await expect(dialog.getByRole("alert")).toContainText("暂时无法重新处理");
  await expect(edit).toHaveValue("Fixture reply: 停止后重新处理");
  await reprocess.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".transcript article.assistant").getByText("停止后重新处理", { exact: true })).toBeVisible();
});

test("keeps the conversation composer mounted in large-image mode and opens new replies", async ({ page }, info) => {
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("Fixture reply: 原始图片");
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1024;
    canvas.height = 600;
    const context = canvas.getContext("2d")!;
    const gradient = context.createLinearGradient(0, 0, 1024, 600);
    gradient.addColorStop(0, "#153461");
    gradient.addColorStop(1, "#19455c");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 1024, 600);
    context.font = "36px sans-serif";
    context.fillStyle = "#ffffff";
    context.fillText("Workspace preview fixture", 64, 95);
    context.fillStyle = "#4cc7c5";
    for (let index = 0; index < 7; index++) {
      const height = 145 + index * 35;
      context.fillRect(64 + index * 132, 534 - height, 86, height);
    }
    return canvas.toDataURL().split(",")[1];
  });
  await page.locator(".composer input[type=file]").setInputFiles({ name: "fixture.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") });
  await editor.press("Enter");
  await expect(page.locator(".transcript article.assistant").last()).toContainText("原始图片");
  await editor.fill("Fixture reply: 大图中的新回复");
  await page.locator(".transcript").getByRole("button", { name: "fixture.png", exact: true }).click();
  const viewer = page.getByRole("region", { name: "fixture.png", exact: true });
  await expect(viewer.getByRole("img")).toBeVisible();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue("Fixture reply: 大图中的新回复");
  await expect(page.locator(".transcript")).toBeVisible();
  await page.screenshot({ path: info.outputPath("large-image-chat-split.png") });
  await editor.press("Enter");
  await expect(editor).toBeEmpty();
  await expect(viewer.getByRole("img")).toBeVisible();
  const replies = page.locator(".transcript article.assistant");
  await expect(replies.last().getByText("大图中的新回复", { exact: true })).toBeInViewport();
  await editor.fill("Fixture hold for follow-up");
  await editor.press("Enter");
  const followUp = page.getByRole("button", { name: "优先发送", exact: true });
  await expect(page.getByRole("button", { name: "停止生成" })).toBeVisible();
  await expect(page.locator(".composer-activity")).toBeVisible();
  await expect(editor).toBeEmpty();
  await editor.fill("Fixture reply: 大图打开时的实时追加");
  const receipt = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url().endsWith("/prompt"));
  await followUp.click();
  expect(await (await receipt).json()).toMatchObject({delivery:"steered"});
  await expect(page.locator(".queued-chat-prompts")).toHaveCount(0);
  const newReply = page.locator(".transcript article.assistant").last();
  await expect(newReply).toContainText("大图打开时的实时追加");
  await expect(viewer.getByRole("img")).toBeVisible();
  await newReply.hover();
  await newReply.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await page.locator(".composer input[type=file]").setInputFiles({
    name: "retained.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
  });
  await editor.fill("保留退出前的草稿");
  await viewer.getByRole("button", { name: "关闭预览" }).click();
  await expect(page.locator(".transcript")).toBeVisible();
  await expect(editor).toHaveValue("保留退出前的草稿");
  await expect(page.getByRole("button", { name: "移除附件 retained.png" })).toBeVisible();
  await expect(page.locator(".composer-reply")).toContainText("大图打开时的实时追加");

  const sentImage = page.locator(".transcript").getByRole("button", { name: "fixture.png", exact: true });
  await sentImage.click();
  await page.getByRole("button", { name: "预览 retained.png", exact: true }).click();
  const draftViewer = page.getByRole("region", { name: "retained.png", exact: true });
  await expect(draftViewer.getByRole("img")).toBeVisible();
  await expect(viewer).toHaveCount(0);
  await sentImage.click();
  await expect(viewer.getByRole("img")).toBeVisible();
  await expect(draftViewer).toHaveCount(0);
  // Escape while focused inside composer textarea must NOT close the preview.
  await editor.focus();
  await editor.press("Escape");
  await expect(viewer).toBeVisible();
  await editor.blur();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(editor).toHaveValue("保留退出前的草稿");
});

test("keeps long quoted messages and both controls inside the chat when resizing", async ({ page }, info) => {
  const dock = page.locator(".chat-dock");
  const composer = dock.locator(".composer");
  const editor = composer.getByRole("textbox", { name: "消息", exact: true });
  await page.setViewportSize({ width: 1200, height: 820 });
  await editor.fill("Fixture reply: " + "长消息预览不应挤出发送按钮".repeat(32));
  await editor.press("Enter");
  const message = page.locator(".transcript article.assistant").last();
  await expect(message).toContainText("长消息预览");
  const cancel = composer.getByRole("button", { name: "取消回复" });
  const send = composer.locator("button.send");
  const bounds = () => composer.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return [rect.left, rect.right];
  });
  for (const width of [1200, 900, 650, 480]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(send).toBeVisible();
    if (width === 480) await expect.poll(() => dock.evaluate(node => node.getBoundingClientRect().left)).toBeLessThan(20);
    const before = await bounds();
    await message.hover();
    await message.getByRole("button", { name: "消息操作" }).click();
    await page.getByRole("menuitem", { name: "回复", exact: true }).click();
    await editor.fill("确认引用");
    await expect(cancel).toBeVisible();
    await page.screenshot({ path: info.outputPath("quote-" + width + ".png") });
    await expect.poll(bounds).toEqual(before);
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    expect(await dock.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    await expect.poll(bounds).toEqual(before);
    await editor.fill("");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const details = page.locator("#bot-details");
  if (!await details.isVisible()) await page.locator(".bot-details-toggle").click();
  await expect(details).toBeVisible();
  await message.hover();
  await message.getByRole("button", { name: "消息操作" }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await editor.fill("确认引用");
  await expect(cancel).toBeVisible();
  expect((await bounds())[1]).toBeLessThanOrEqual((await details.boundingBox())!.x);
  const preview = composer.locator(".message-reply-text span");
  expect(await preview.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await send.click({ trial: true });
  await details.getByRole("button", { name: "收起助手资料" }).click();
  await expect(details).toBeHidden();
  await page.setViewportSize({ width: 650, height: 820 });
  await expect(send).toBeInViewport({ ratio: 1 });
  await send.click();
  await expect(cancel).toHaveCount(0);
  const row = page.locator(".transcript article.user").last();
  await expect(row).toContainText("确认引用");
  for (const width of [650, 1200]) {
    await page.setViewportSize({ width, height: 820 });
    await row.hover();
    const bubble = (await row.locator(".bubble").boundingBox())!;
    const menu = (await row.getByRole("button", { name: "消息操作" }).boundingBox())!;
    expect(Math.abs(bubble.x - menu.x - menu.width / 2 - 18)).toBeLessThan(2);
  }
});

test("retains multiline editor height alongside images in either order", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  const attach = () => editor.evaluate((input, content) => {
    const data = new DataTransfer();
    const bytes = Uint8Array.from(atob(content), byte => byte.charCodeAt(0));
    data.items.add(new File([bytes], "fixture.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  const remove = page.locator(".draft-remove");
  for (const lines of [2, 5, 8]) {
    const value = Array(lines).fill("一行文字").join("\n");
    await editor.fill(value);
    const height = (await editor.boundingBox())!.height;
    expect(height).toBeGreaterThan(35);
    if (lines === 8) expect(height).toBe(120);
    await attach();
    await expect(remove).toBeVisible();
    await expect(editor).toHaveCSS("height", height + "px");
    await expect(editor).toHaveValue(value);
    expect(await editor.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe(value.length);
    await remove.click();
    await editor.fill("");
    await attach();
    await expect(remove).toBeVisible();
    await editor.fill(value);
    await expect(editor).toHaveCSS("height", height + "px");
    await expect(page.locator(".draft-image img")).toHaveJSProperty("naturalWidth", 1);
    if (lines === 8) await page.screenshot({ path: info.outputPath("multiline.png") });
    await remove.click();
    await expect(editor).toHaveValue(value);
  }
});

test("keeps the Grok quota diagnostic with the failed turn on desktop and mobile", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  await editor.fill("Fixture failed reply: Grok API 402 Payment Required · spending-limit: private fixture data");
  await editor.press("Enter");
  const notice = page.locator(".message-turn.user .prompt-failure");
  await expect(notice).toContainText("402 Payment Required");
  await expect(notice).toContainText("spending-limit");
  await expect(notice).not.toContainText("private fixture data");
  await page.reload();
  await notice.locator("summary").click();
  await expect(notice.locator("code")).toContainText("You have run out of credits");
  await expect(page.locator(".workspace-alert")).toHaveCount(0);
  await page.screenshot({path:info.outputPath("quota.png")});
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toBeInViewport();
  expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({path:info.outputPath("quota-narrow.png")});
});

test("anchors a partial failure without pushing up the composer", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  await expect(editor).toBeVisible();
  const bottom = () => editor.evaluate(node => node.getBoundingClientRect().bottom);
  const before = await bottom();
  await editor.fill("Fixture partial response\nFixture failed reply: Internal error");
  await editor.press("Enter");
  const failed = page.locator(".message-turn.assistant").filter({hasText:"已获取仓库信息。"}).locator(".prompt-failure");
  await expect(failed).toContainText("运行时返回内部错误");
  await expect(page.locator(".workspace-alert")).toHaveCount(0);
  await expect.poll(bottom).toBe(before);
  await page.reload();
  await expect(failed).toBeVisible();
  await expect(page.locator(".prompt-failure")).toHaveCount(1);
  await page.screenshot({path:info.outputPath("partial-failure.png")});
});

test("persists a routing failure and retries only the original prompt", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  await editor.fill("Fixture failed reply: workspace routing discovery failed");
  await editor.press("Enter");
  const failure = page.locator(".message-turn.user .prompt-failure");
  await expect(failure).toContainText("无法发现工作区路由");
  await page.reload();
  await expect(failure).toContainText("无法发现工作区路由");
  await page.screenshot({ path: info.outputPath("routing-failure.png") });
  const retry = page.waitForResponse(r => r.url().endsWith("/reprocess"));
  await failure.getByRole("button", { name: "重试" }).click();
  expect((await retry).status()).toBe(202);
  await expect(page.locator(".message-turn.user")).toHaveCount(1);
  await expect(failure).toHaveCount(1);
});

test("relabels today's divider at local midnight", async ({ page }) => {
  const first = page.locator(".transcript .day").first();
  await expect(first).toContainText("今天");
  const date = await page.evaluate(() => new Date().setHours(23, 59, 58, 0));
  await page.clock.install({ time: date });
  await page.reload();
  await expect(first).toContainText("今天");
  await page.clock.fastForward(3000);
  await expect(first).not.toContainText("今天");
  await expect(first).toContainText(/月.*日 · .*:/u);
});

test("widens long messages toward the opposite edge without clipping their actions", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  const text = "核对提交记录和测试结果，确认所有平台的发布时间。".repeat(9);
  await editor.fill("Fixture reply: " + text);
  await editor.press("Enter");
  const long = page.locator(".transcript .message-turn").filter({ hasText: text });
  await expect(long).toHaveCount(2);
  for (const width of [1200, 650, 390]) {
    await page.setViewportSize({ width, height: 820 });
    for (const row of await long.all()) {
      await row.hover();
      const line = (await row.locator(".message-line").boundingBox())!;
      const bubble = (await row.locator(".bubble").boundingBox())!;
      const actions = (await row.locator(".message-actions").boundingBox())!;
      expect(bubble.width / line.width).toBeGreaterThan(.85);
      expect(bubble.width / line.width).toBeLessThanOrEqual(.901);
      expect(actions.x).toBeGreaterThanOrEqual(line.x - 1);
      expect(actions.x + actions.width).toBeLessThanOrEqual(line.x + line.width + 1);
      const mine = await row.evaluate(node => node.classList.contains("user"));
      expect(mine ? line.x + line.width - bubble.x - bubble.width : bubble.x - line.x).toBeCloseTo(0, 0);
      expect(mine ? bubble.x - actions.x - actions.width : actions.x - bubble.x - bubble.width).toBeCloseTo(6, 0);
    }
    await page.screenshot({ path: info.outputPath(`message-width-${width}.png`) });
  }
});

test("drops files into the chat and composer without navigating or sending", async ({ page }, info) => {
  const editor = page.locator(".composer textarea");
  await editor.fill("草稿");
  const drop = (selector: string, names: string[]) => page.locator(selector).evaluate((target, { names, png }) => {
    const data = new DataTransfer();
    for (const name of names) {
      const image = name.endsWith(".png");
      const body = image ? Uint8Array.from(atob(png), c => c.charCodeAt(0)) :
        name.endsWith(".bin") ? "\0" : name === "large.txt" ? "a".repeat(262145) : "测试内容";
      data.items.add(new File([body], name, { type: image ? "image/png" : "text/plain" }));
    }
    return ["dragover", "drop"].map(type => target.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer: data,
    })));
  }, { names, png });
  expect(await drop(".transcript", ["first.png"])).toEqual([false, false]);
  await drop(".composer textarea", ["second.png", "内容.txt"]);
  await expect(editor).toHaveValue("草稿\n\n内容.txt\n\n测试内容");
  await expect(page.locator(".composer-files .artifact")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("dropped-files.png") });
  const composerBottom = () => editor.evaluate(el => el.getBoundingClientRect().bottom);
  const beforeError = await composerBottom();
  await drop(".transcript", ["large.txt"]);
  await expect(page.locator(".workspace-alert")).toContainText("256 KB");
  await expect.poll(composerBottom).toBe(beforeError);
  await drop(".transcript", ["unsupported.bin"]);
  await expect(page.locator(".workspace-alert")).toContainText("只支持图片和文本文件");
  await expect(page.locator(".transcript .message-turn.user")).toHaveCount(0);
  await page.getByRole("button", { name: "移除附件 first.png" }).click();
  await editor.press("Enter");
  await expect(page.locator(".message-turn.user")).toContainText("测试内容");
  await expect(page.locator(".message-turn.user img")).toBeVisible();
});

test("isolates settings errors without moving the panel or underlying chat", async ({ page }, info) => {
  await page.route("**/api/conversations/*/prompt", route => route.fulfill({status:413}));
  const editor = page.locator(".composer textarea");
  await editor.fill("保留草稿");
  await editor.press("Enter");
  await expect(page.locator(".workspace-alert")).toBeVisible();
  await page.locator(".workspace-account").getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.locator(".workspace-settings-layout");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".workspace-alert")).toHaveCount(0);
  await panel.getByRole("button", {name:"运行时",exact:true}).click();
  await page.route("**/api/providers/*/check", route => route.fulfill({status:503, json:{message:"检查失败"}}));
  const content = panel.locator(".workspace-settings-content");
  const check = panel.getByRole("button",{name:/^检查 /}).first();
  await expect(check).toBeVisible();
  const panelSize = () => content.evaluate(el => [el.clientWidth, el.clientHeight, el.scrollHeight]);
  const size = await panelSize();
  await check.click();
  await expect(panel.locator(".workspace-alert")).toBeVisible();
  await expect.poll(panelSize).toEqual(size);
  await page.screenshot({path:info.outputPath("settings-alert.png")});
  await panel.getByRole("button", {name:"关闭",exact:true}).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".workspace-alert")).toHaveCount(0);
  await expect(editor).toHaveValue("保留草稿");
});

test("workspace queues Enter, steers Ctrl+Enter and can promote a queued message", async ({ page, request }, info) => {
  const parent = page.url().split("/").at(-1);
  const response = await request.post(`/api/conversations/${parent}/side-threads`, { data: { title: "周报" } });
  await expect(response).toBeOK();
  const { conversation } = await response.json();
  await page.goto("/#chat/" + conversation.id);
  await page.reload();
  await expect(page.locator(".chat-workspace-title")).toContainText("周报");
  const editor = page.locator(".composer textarea");
  const queue = page.getByRole("list", { name: "待处理的消息" });
  const feed = page.locator(".transcript");
  await editor.fill("Fixture reply boundary same");
  await editor.press("Enter");
  await expect(feed).toContainText("原先的半句");
  await editor.fill("整理更新");
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("整理更新\n");
  await editor.fill("整理更新并附上测试结果");
  await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(editor).toHaveValue("整理更新并附上测试结果");
  await editor.press("Enter");
  await expect(queue).toContainText("整理更新并附上测试结果");
  await page.reload();
  await expect(queue).toContainText("整理更新并附上测试结果");
  await editor.fill("只撤回这条");
  await editor.press("Enter");
  await queue.getByRole("listitem").filter({hasText:"只撤回这条"}).getByRole("button", {name:"撤回"}).click();
  await expect(queue).not.toContainText("只撤回这条");
  await page.reload();
  await expect(queue).toContainText("整理更新并附上测试结果");
  await expect(queue).not.toContainText("只撤回这条");
  await page.screenshot({ path: info.outputPath("workspace-queue.png") });
  await editor.fill("先检查发布范围");
  await editor.press("Control+Enter");
  await expect(feed).toContainText("第一次的答复");
  await expect(queue).toContainText("整理更新并附上测试结果");
  await editor.fill("未发送的草稿");
  const promote = queue.getByRole("button", { name: "改为追加" });
  for (const status of [409, 503]) {
    await page.route("**/steer-queued", route => route.fulfill({status, json:{message:"暂时无法追加"}}), {times:1});
    await promote.click();
    await expect(page.getByRole("alert")).toContainText(status === 409 ? "当前回复或队列已经变化" : "暂时无法追加");
    await expect(promote).toBeEnabled();
    await expect(queue).toContainText("整理更新并附上测试结果");
    await expect(editor).toHaveValue("未发送的草稿");
  }
  await promote.click();
  await expect(feed).toContainText("第二次的答复");
  await expect(queue).toHaveCount(0);
  await expect(editor).toHaveValue("未发送的草稿");
  await expect(feed.locator(".user").filter({ hasText: "整理更新并附上测试结果" })).toHaveCount(1);
});

test("workspace shortcut preference survives reload and leaves both main chat shortcuts queued", async ({ page, request }, info) => {
  const parent = page.url().split("/").at(-1);
  await page.locator(".workspace-account").getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("combobox", { name: "运行时按 Enter" }).click();
  await page.getByRole("option", { name: "追加到当前回复" }).click();
  await page.screenshot({ path: info.outputPath("workspace-send-settings.png") });
  await page.keyboard.press("Escape");
  const side = await request.post(`/api/conversations/${parent}/side-threads`, { data: { title: "设置验证" } });
  const { conversation } = await side.json();
  await page.goto("/#chat/" + conversation.id);
  await page.reload();
  const editor = page.locator(".composer textarea");
  const queue = page.locator(".queued-chat-prompts");
  const feed = page.locator(".transcript");
  await editor.fill("Fixture reply boundary different");
  await editor.press("Enter");
  await expect(feed).toContainText("原先的半句");
  await editor.fill("下一步");
  await editor.press("Control+Enter");
  await expect(queue).toContainText("下一步");
  await editor.fill("当前补充");
  await editor.press("Enter");
  await expect(feed).toContainText("第一次的答复");
  await queue.getByRole("button", { name: "改为追加" }).click();
  await expect(feed).toContainText("第二次的答复");
  await page.goto("/#chat/" + parent);
  await expect(page.locator(".chat-workspace-title")).toHaveCount(0);
  await editor.fill("Fixture uninterrupted answer");
  await editor.press("Enter");
  await expect(feed).toContainText("此时 Bot");
  await editor.fill("Fixture reply: 第一条");
  await editor.press("Control+Enter");
  await expect(queue).toContainText("第一条");
  await editor.fill("Fixture reply: 第二条");
  await editor.press("Enter");
  await expect(queue.locator("li")).toHaveText([/第一条/, /第二条/]);
  await expect(queue.getByRole("button", {name:"改为追加"})).toHaveCount(0);
  await expect(queue.getByRole("button", {name:"撤回"})).toHaveCount(2);
  await expect(feed).not.toContainText("第一条");
  await page.reload();
  await expect(queue.locator("li")).toHaveCount(2);
  await page.getByRole("button", { name: "批准", exact: true }).click();
  await expect(feed.locator("article.assistant").filter({ hasText: /此时 Bot|应该知道|第一条|第二条/ }))
    .toHaveText([/此时 Bot B 应该知道完整的上下文。/, /第一条/, /第二条/]);
  await expect(queue).toHaveCount(0);
});

test("previews file URLs with spaces and balanced parentheses", async ({page}, info) => {
  const editor = page.getByRole("textbox",{name:"消息",exact:true});
  const base = "file:///example/";
  const calls:string[]=[];
  await page.route("**/api/message-files*",route=>{
    const {url,inline} = route.request().postDataJSON();
    calls.push(url);
    return route.fulfill({json:inline ? {src:"data:image/png;base64,"+png} :
      {id:"fixture",name:"报告.txt",mimeType:"text/plain"}});
  });
  await page.route("**/api/artifacts/fixture?encoding=base64",route=>route.fulfill({json:{content:btoa("preview")}}));
  await editor.fill("Fixture reply: [报告]("+base+"测试 报告.txt) [图]("+base+"图.jpg)) ![效果]("+base+"效果(终稿).png)");
  await editor.press("Enter");
  const reply=page.locator("article.message-turn.assistant").last();
  await expect(reply.getByRole("img",{name:"效果"})).toHaveJSProperty("naturalWidth",1);
  await expect(reply).toContainText("图)");
  expect(calls).toEqual([base+"效果(终稿).png"]);
  await reply.getByRole("button",{name:"报告"}).click();
  await expect(page.locator(".right-pane-preview pre")).toHaveText("preview");
  expect(calls.at(-1)).toBe(base+"测试 报告.txt");
  await page.screenshot({path:info.outputPath("message-file.png")});
});

test("holds an unconfirmed steer for explicit verification across reloads", async ({page},info)=>{
  const id="11111111-1111-4111-8111-111111111111";
  let pending=true;
  await page.route("**/api/conversations/*/messages?*",async route=>{
    const response=await route.fetch();
    const json=await response.json();
    if(pending) json.queuedPrompts=[{id,content:"请核对投递",artifacts:[],status:"failed",deliveryUnknown:true}];
    await route.fulfill({response,json});
  });
  await page.route("**/resolve-steer",async route=>{
    expect(route.request().postDataJSON()).toEqual({requestId:id,received:true});
    pending=false;
    await route.fulfill({json:{received:true}});
  });
  await page.reload();
  const queue=page.locator(".queued-chat-prompts");
  await expect(queue).toContainText("追加结果待核对");
  await expect(queue.getByRole("button",{name:"改为追加"})).toHaveCount(0);
  await page.screenshot({path:info.outputPath("pending-steer.png")});
  await queue.getByRole("button",{name:"已收到"}).click();
  await expect(queue).toHaveCount(0);
});

test("keeps historical workspace bodies and folds stage markers into progress", async ({ page, request }, info) => {
  const { agent, conversation } = await (await request.post("/api/agents", { data: {
    name: "历史记录", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } })).json();
  await page.route("**/api/conversations/"+conversation.id+"/messages?*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const conversationId = conversation.id;
    const peerConversationId = crypto.randomUUID();
    for (const [kind, content, extra] of [
      ["sent", "旧工作区请求", {}],
      ["reply", "旧工作区答复", {}],
      ["reply", "中间报告", { taskId: crypto.randomUUID(), taskTitle: "校验", workspaceActivity: "progress", workspaceStage: true }],
    ] as const) {
      data.messages.push({ id: crypto.randomUUID(), role: "assistant", conversationId, content, artifacts: [],
        createdAt: new Date().toISOString(), assistantInteraction: { kind, requestId: crypto.randomUUID(),
          peerAgentId: agent.id, peerConversationId, peerName: "输入区测试", ...extra } });
    }
    await route.fulfill({ response, json: data });
  });
  await page.goto("/#chat/" + conversation.id); await page.reload();
  const feed = page.locator(".transcript");
  await expect(feed.getByRole("button", { name: "收到任务进度 校验" })).toBeVisible();
  await expect(feed).not.toContainText(/阶段完成|已给工作台发消息|收到工作台回复/u);
  for (const body of ["旧工作区请求", "旧工作区答复"]) await expect(feed.getByText(body)).toBeVisible();
  await page.screenshot({ path: info.outputPath("workspace-history.png") });
});

test("keeps the draft on an unmatched receipt and checks capabilities before submitting", async ({ page }) => {
  const editor = page.locator(".composer textarea");
  const probes: string[] = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/capabilities")) probes.push(path);
  });
  let posts = 0;
  await page.route("**/api/conversations/*/prompt", async route => {
    posts++;
    const actual = await route.fetch();
    await route.fulfill({ response: actual, json: { ...await actual.json(), runId: "unrelated" } });
  });
  const text = "Fixture reply: 回执核对";
  await editor.fill(text);
  await editor.press("Enter");
  await expect(page.getByRole("alert")).toContainText("主机回执与请求不匹配");
  await expect(editor).toHaveValue(text);
  expect(posts).toBe(1);
  await editor.fill("Fixture reply: 二次核对");
  await editor.press("Enter");
  await expect.poll(()=>posts).toBe(2);
  await page.unrouteAll({behavior:"wait"});
  expect(probes).toEqual(["/api/runtime/capabilities"]);
});

test("expires chat errors five seconds after the latest failure including repeats and dismissals", async ({page},info) => {
  await page.route("**/api/message-files**", route => route.fulfill({status:500, json:{
    message:route.request().postDataJSON().url.endsWith(".txt") ? "Other error" : "File access denied",
  }}));
  const editor = page.locator(".composer textarea");
  await editor.fill("Fixture reply: [报告](file:///example/report.md) [视频](file:///example/demo.mp4) [其他](file:///example/other.txt)");
  await editor.press("Enter");
  const reply = page.locator("article.message-turn.assistant").last();
  await expect(reply.getByRole("button",{name:"视频"})).toBeEnabled();
  const toast = page.locator(".toast.workspace-alert");
  const now = Date.now();
  await page.clock.install({time:now});
  await page.clock.pauseAt(now + 1000);
  async function fail(name:string) {
    const button = reply.getByRole("button",{name,exact:true});
    await button.click();
    await expect(button).toBeEnabled();
    await expect(toast).toHaveText(name === "其他" ? "Other error" : "File access denied");
  }
  async function expire() {
    await page.clock.fastForward(4999);
    await expect(toast).toBeVisible();
    await page.clock.fastForward(1);
    await expect(toast).toHaveCount(0);
  }
  await fail("报告");
  await page.screenshot({path:info.outputPath("error-visible.png")});
  await expire();
  await page.screenshot({path:info.outputPath("error-expired.png")});
  await fail("视频");
  await expire();
  for (const next of ["其他","报告","dismiss"]) {
    await fail("报告");
    await page.clock.fastForward(2000);
    if (next === "dismiss") {
      await toast.getByRole("button",{name:"关闭提示"}).click();
      await expect(toast).toHaveCount(0);
    }
    await page.clock.fastForward(1000);
    await fail(next === "dismiss" ? "报告" : next);
    await expire();
  }
});

test("opens only the clicked local absolute reference without granting inline access", async ({page},info) => {
  const root = await mkdtemp(join(tmpdir(),"entra-click-"));
  try {
    const file = join(root,"报告 test.md").replaceAll("\\","/");
    const image = join(root,"private.png");
    await writeFile(file,"# Click preview");
    await writeFile(image,Buffer.from(png,"base64"));
    const requests:boolean[] = [];
    page.on("response", response => {
      if (response.url().includes("/api/message-files")) requests.push(response.request().postDataJSON().inline);
    });
    const editor = page.locator(".composer textarea");
    await editor.fill("Fixture reply: [路径](<"+file+">) [文件]("+pathToFileURL(file)+") ![图片]("+pathToFileURL(image)+") [缺失]("+file+".missing)");
    await editor.press("Enter");
    const reply = page.locator("article.message-turn.assistant").last();
    const photo = reply.getByRole("button",{name:"图片"});
    await expect(photo).toHaveAttribute("title",/File access denied/,{timeout:15000});
    expect(requests).toEqual([true]);
    for (const name of ["路径","文件"]) {
      await reply.getByRole("button",{name,exact:true}).click();
      await expect(page.locator(".right-pane-preview h1")).toHaveText("Click preview");
      await page.screenshot({path:info.outputPath(name+".png")});
      await page.keyboard.press("Escape");
    }
    await photo.click();
    await expect(page.getByRole("region",{name:"private.png"}).locator("img")).toHaveJSProperty("naturalWidth",1);
    await page.reload();
    await expect(photo).toHaveAttribute("title",/File access denied/,{timeout:15000});
    await reply.getByRole("button",{name:"缺失"}).click();
    const missingDialog = page.getByRole("region", { name: "报告 test.md.missing" });
    await expect(missingDialog.getByRole("alert")).toHaveText("未找到文件");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await missingDialog.getByRole("button", { name: "复制路径" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(file + ".missing");
    await page.keyboard.press("Escape");
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("never retries remote message files locally on denial, absence or disconnect", async ({page}) => {
  const host = "a".repeat(64);
  const messageId = crypto.randomUUID();
  const url = pathToFileURL(import.meta.filename).href;
  const conversationId = page.url().split("/").at(-1);
  await page.route("**/api/conversations/*/messages?*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({ id:host+"~"+messageId, role:"assistant", conversationId, artifacts:[],
      content:"[远端文件]("+url+")", createdAt:new Date().toISOString() });
    await route.fulfill({response,json:data});
  });
  const local:string[] = [];
  page.on("request",req => {
    if (req.url().includes("/api/message-files")) local.push(req.url());
  });
  const relay = "/api/workspace/hosts/"+host+"/relay";
  let status = 403;
  await page.route("**"+relay, async route => {
    if (route.request().postDataJSON().resource !== "message-files") return route.continue();
    await route.fulfill({status,json:{message:status === 503 ? "The target host is offline" : "File unavailable"}});
  });
  await page.reload();
  const button = page.getByRole("button",{name:"远端文件",exact:true});
  for (status of [403,404,503]) {
    const response = page.waitForResponse(r => r.url().endsWith(relay) && r.status() === status);
    await button.click();
    expect((await response).request().postDataJSON()).toEqual({
      method:"POST",resource:"message-files",body:{messageId,url,inline:false},
    });
    await expect(button).toBeEnabled();
    expect(local).toEqual([]);
    if (status === 403 || status === 404) {
      const dialog = page.locator(".right-pane-preview");
      await expect(dialog.getByRole("alert")).toHaveText(status === 403 ? "无权预览此文件" : "未找到文件");
      await expect(dialog.getByRole("button", { name: "复制路径" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
  }
});
