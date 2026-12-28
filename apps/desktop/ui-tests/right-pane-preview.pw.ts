import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures.js";

const desktopDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const screenshotDir = resolve(desktopDir, "build/ui-review/issue-376");

const sampleDoc = [
  "# 统一预览工作区指南",
  "",
  "本文用于验收 **RightPane** 的 Markdown 阅读、目录联动、站内跳转与 Mermaid 图表能力。",
  "",
  "<script>window.__mdXss = true;</script>",
  "",
  "## 架构说明",
  "点击站内文档：[附录文档](file:///workspace/docs/appendix.md) 可在右侧历史栈中切换。",
  "",
  "```typescript",
  "export function greet(name: string): string {",
  "  return `hello ${name}`;",
  "}",
  "```",
  "",
  "## 流程图示例",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[Chat Message] --> B[RightPane]",
  "  B --> C[Markdown Viewer]",
  "  B --> D[Image Viewer]",
  "```",
  "",
  "## 详细章节",
  ...Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 段填充正文，用于验证浮动目录滚动联动高亮与 720px 居中行宽阅读体验。`),
  "",
  "### 结尾小节",
  "滚动到此小节时目录应高亮结尾小节。",
].join("\n");

const appendixDoc = [
  "# 附录文档",
  "",
  "这是通过 `file:///` 跳转打开的关联文档。",
].join("\n");

test("preserves inspector drafts and scroll across stacked previews, resizes with chat floor, switches to drawer and handles Esc levels", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });

  const { agent } = await (await request.post("/api/agents", {
    data: { name: "预览验收助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  const { channel } = await (await request.post("/api/channels", {
    data: { title: "预览验收群", memberIds: [agent.id], leadAgentId: agent.id, instructions: "原始说明" },
  })).json();
  await (await request.post(`/api/channels/${channel.id}/messages`, {
    data: {
      content: "群聊附件测试",
      attachments: [
        { name: "readme.md", mimeType: "text/markdown", bytes: Buffer.from(sampleDoc).toString("base64") },
        { name: "wide.png", mimeType: "image/png", bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=", "base64").toString("base64") },
      ],
    },
  })).json();

  await page.goto(`/#channels/${channel.id}`);
  await page.locator(".channel-details-toggle").click();
  const inspector = page.locator("#channel-details");
  const pane = page.locator(".right-pane");
  await expect(inspector).toBeVisible();
  expect(Math.round((await pane.boundingBox())!.width)).toBe(320);

  // Dirty form draft + expand options details + scroll inspector.
  const nameInput = inspector.getByLabel("群聊名称");
  await nameInput.fill("未保存的群名草稿");
  await inspector.getByText("群聊选项").click();
  await inspector.getByLabel("群聊说明").fill("未保存的说明草稿");
  await inspector.locator(".context-scroll").evaluate((el) => {
    el.scrollTop = 999;
  });
  const savedScroll = await inspector.locator(".context-scroll").evaluate((el) => el.scrollTop);

  // Open Markdown preview over the inspector (single slot, no 4th column).
  await page.locator(".message-artifacts button", { hasText: "readme.md" }).click();
  await expect(pane).toHaveAttribute("data-right-pane-layout", "split");
  await expect(inspector).toBeHidden();
  await expect(page.getByRole("button", { name: "返回设置" })).toBeVisible();
  const initialWidth = Math.round((await pane.boundingBox())!.width);
  expect(initialWidth).toBeGreaterThanOrEqual(480);
  expect(initialWidth).toBeLessThanOrEqual(560);

  // Drag resizer to widen, verify chat column stays >= 420px, and persist per mode.
  const resizer = pane.getByRole("separator", { name: "调整预览宽度" });
  const rBox = (await resizer.boundingBox())!;
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rBox.x - 180, rBox.y + rBox.height / 2);
  await page.mouse.up();
  const draggedDocWidth = Math.round((await pane.boundingBox())!.width);
  expect(draggedDocWidth).toBeGreaterThan(initialWidth);
  const chatWidth = Math.round((await page.locator(".channel-room").boundingBox())!.width);
  expect(chatWidth).toBeGreaterThanOrEqual(420);

  // Fullscreen + multi-stage Escape: fullscreen -> split -> back to inspector.
  await pane.getByRole("button", { name: "全屏聚焦" }).click();
  await expect(pane).toHaveAttribute("data-right-pane-layout", "fullscreen");
  await page.keyboard.press("Escape");
  await expect(pane).toHaveAttribute("data-right-pane-layout", "split");

  // Drawer fallback below 960px.
  await page.setViewportSize({ width: 900, height: 820 });
  await expect(pane).toHaveAttribute("data-right-pane-layout", "drawer");
  await expect(page.locator(".right-pane-scrim")).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 860 });
  await expect(pane).toHaveAttribute("data-right-pane-layout", "split");

  // Return to settings via button and verify draft, expanded details, and scroll offset restored.
  await pane.getByRole("button", { name: "返回设置" }).click();
  await expect(inspector).toBeVisible();
  await expect(nameInput).toHaveValue("未保存的群名草稿");
  await expect(inspector.getByLabel("群聊说明")).toHaveValue("未保存的说明草稿");
  if (savedScroll > 0) {
    await expect.poll(() => inspector.locator(".context-scroll").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  }

  // Reopen preview and close with Escape -> also restores inspector.
  await page.locator(".message-artifacts button", { hasText: "readme.md" }).click();
  await expect(pane.locator(".right-pane-preview")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(inspector).toBeVisible();
  await expect(nameInput).toHaveValue("未保存的群名草稿");

  // Reload to verify persisted document preview width differs cleanly from image mode.
  await page.reload();
  await page.locator(".message-artifacts button", { hasText: "readme.md" }).click();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(draggedDocWidth);
  await page.keyboard.press("Escape");
  await expect(pane).toHaveCount(0); // Without inspector open, closing preview collapses right pane completely.
});

test("cleans up on session switch and isolates shortcuts from inputs, IME, and dialogs", async ({ page, request }) => {
  const { agent: a1, conversation: c1 } = await (await request.post("/api/agents", {
    data: { name: "会话一助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  const { agent: a2 } = await (await request.post("/api/agents", {
    data: { name: "会话二助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();

  let aborted = false;
  page.on("requestfailed", (req) => {
    if (req.url().includes("/api/message-files")) aborted = true;
  });
  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (route.request().url().includes(c1.id)) {
      data.messages.push({
        id: crypto.randomUUID(),
        role: "assistant",
        conversationId: c1.id,
        content: "[挂起文件](file:///workspace/slow.md)",
        artifacts: [],
        createdAt: new Date().toISOString(),
      });
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/message-files*", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ json: { id: "slow-id", name: "slow.md", mimeType: "text/markdown" } }).catch(() => {});
  });

  await page.goto(`/#chat/${c1.id}`);
  // Click slow message file, then immediately switch Bot -> in-flight request must abort and preview must stay closed.
  await page.getByRole("button", { name: "挂起文件" }).click();
  await page.getByRole("button", { name: a2.name }).click();
  await expect.poll(() => aborted).toBe(true);
  await expect(page.locator(".right-pane-preview")).toHaveCount(0);

  // Switch back to agent 1, upload two draft images, verify shortcut isolation.
  await page.getByRole("button", { name: a1.name }).click();
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await page.locator(".composer input[type=file]").setInputFiles([
    { name: "img1.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=", "base64") },
    { name: "img2.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=", "base64") },
  ]);
  await page.getByRole("button", { name: "预览 img1.png" }).click();
  const viewer = page.getByRole("region", { name: "img1.png" });
  await expect(viewer).toBeVisible();

  // Focus composer textarea -> Escape, ArrowRight, +, -, 0 must NOT trigger preview actions.
  await editor.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("+");
  await page.keyboard.press("Escape");
  await expect(viewer).toBeVisible();
  await expect(viewer.locator(".image-zoom-reset")).toHaveText("100%");

  // IME composing keydown must be ignored.
  await editor.blur();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(viewer).toBeVisible();

  // Open Quick Search dialog -> Escape closes dialog, NOT preview.
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("dialog", { name: "快速查找" });
  await expect(search).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(viewer).toBeVisible();

  // Switching with ArrowRight when focus is neutral works!
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("region", { name: "img2.png" })).toBeVisible();
});

test("renders redesigned image viewer (checkerboard, rotate, 1:1, capsule) and Markdown/Mermaid viewer (TOC, source, history, export, native actions)", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });

  const externalRequests: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (/^https?:\/\//iu.test(url) && !url.startsWith("http://127.0.0.1") && !url.startsWith("http://localhost")) {
      externalRequests.push(url);
    }
  });

  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "文档与图表助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();

  const mdMessageId = crypto.randomUUID();
  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: mdMessageId,
      role: "assistant",
      conversationId: conversation.id,
      content: "打开文档：[guide.md](file:///workspace/docs/guide.md)",
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });

  await page.route("**/api/message-files*", async (route) => {
    const { url } = route.request().postDataJSON();
    if (url.includes("appendix.md")) {
      return route.fulfill({ json: { id: "appendix-md", name: "appendix.md", mimeType: "text/markdown" } });
    }
    return route.fulfill({ json: { id: "guide-md", name: "guide.md", mimeType: "text/markdown" } });
  });

  await page.route("**/api/artifacts/*?encoding=base64", async (route) => {
    if (route.request().url().includes("appendix-md")) {
      return route.fulfill({ json: { content: Buffer.from(appendixDoc).toString("base64") } });
    }
    return route.fulfill({ json: { content: Buffer.from(sampleDoc).toString("base64") } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "guide.md" }).click();

  const pane = page.getByRole("region", { name: "guide.md" });
  await expect(pane).toBeVisible();
  // Browser disables native open/reveal gracefully.
  await expect(pane.getByRole("button", { name: /用系统应用打开/u })).toBeDisabled();
  await expect(pane.getByRole("button", { name: /在文件管理器中定位/u })).toBeDisabled();

  // Strictly html: false — inline script never executed.
  expect(await page.evaluate(() => (window as unknown as { __mdXss?: boolean }).__mdXss)).toBeUndefined();
  await expect(pane.locator(".preview-markdown-article")).toHaveCSS("max-width", "720px");

  // Mermaid rendered locally to SVG with zero external requests.
  const mermaidCard = pane.locator(".mermaid-card");
  await expect(mermaidCard.locator(".mermaid-surface svg")).toBeVisible({ timeout: 15000 });
  expect(externalRequests).toEqual([]);

  // Dark theme Markdown + Mermaid screenshot.
  await page.screenshot({ path: resolve(screenshotDir, "markdown-mermaid-dark.png") });

  // Export SVG and PNG.
  const svgDownloadPromise = page.waitForEvent("download");
  await mermaidCard.getByRole("button", { name: "SVG", exact: true }).click();
  const svgDownload = await svgDownloadPromise;
  expect(svgDownload.suggestedFilename()).toBe("diagram-1.svg");
  const svgContent = await readFile((await svgDownload.path())!, "utf8");
  expect(svgContent).toContain("<svg");

  const pngDownloadPromise = page.waitForEvent("download");
  await mermaidCard.getByRole("button", { name: "PNG", exact: true }).click();
  const pngDownload = await pngDownloadPromise;
  expect(pngDownload.suggestedFilename()).toBe("diagram-1.png");
  const pngBytes = await readFile((await pngDownload.path())!);
  expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // Mermaid focus overlay zoom + Esc closes ONLY focus overlay, keeping RightPane open.
  await mermaidCard.getByRole("button", { name: "放大聚焦" }).click();
  const focusOverlay = page.getByRole("region", { name: "Mermaid 图表聚焦" });
  await expect(focusOverlay).toBeVisible();
  await focusOverlay.getByRole("button", { name: "放大" }).click();
  await expect(focusOverlay.locator(".mermaid-focus-zoom")).toHaveText("125%");
  await page.keyboard.press("Escape");
  await expect(focusOverlay).toBeHidden();
  await expect(pane).toBeVisible();

  // Floating TOC jump + active scroll linkage.
  await pane.getByRole("button", { name: "目录" }).click();
  const toc = pane.getByRole("navigation", { name: "文档目录" });
  await expect(toc).toBeVisible();
  await toc.getByRole("button", { name: "结尾小节" }).click();
  await expect(toc.getByRole("button", { name: "结尾小节" })).toHaveAttribute("aria-current", "location");

  // Source / Preview toggle.
  await pane.getByRole("button", { name: "源码" }).click();
  await expect(pane.locator("pre.preview-code")).toBeVisible();
  await pane.getByRole("button", { name: "渲染" }).click();
  await expect(pane.locator(".preview-markdown-article")).toBeVisible();

  // Light theme Markdown + Mermaid screenshot.
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await expect(mermaidCard.locator(".mermaid-surface svg")).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "markdown-mermaid-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

  // In-pane file:/// navigation pushes onto history stack (Back / Forward).
  await pane.getByRole("button", { name: "附录文档" }).click();
  const appendixPane = page.getByRole("region", { name: "appendix.md" });
  await expect(appendixPane.locator("h1")).toHaveText("附录文档");
  await appendixPane.getByRole("button", { name: "后退" }).click();
  await expect(page.getByRole("region", { name: "guide.md" })).toBeVisible();
  await page.getByRole("region", { name: "guide.md" }).getByRole("button", { name: "前进" }).click();
  await expect(page.getByRole("region", { name: "appendix.md" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Image viewer: checkerboard, 1:1 toggle, 90° CW rotation swaps bounding box aspect ratio, dark/light screenshots.
  const rectPng = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 160;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, 400, 160);
    ctx.fillStyle = "rgba(29, 140, 255, 0.85)";
    ctx.fillRect(40, 20, 320, 120);
    return canvas.toDataURL().split(",")[1];
  });
  await page.locator(".composer input[type=file]").setInputFiles({
    name: "alpha-banner.png",
    mimeType: "image/png",
    buffer: Buffer.from(rectPng, "base64"),
  });
  await page.getByRole("button", { name: "预览 alpha-banner.png" }).click();
  const imgPane = page.getByRole("region", { name: "alpha-banner.png" });
  const box = imgPane.locator(".image-transform-box");
  await expect(imgPane.locator(".image-stage-checker")).toBeVisible();
  await expect.poll(async () => (await box.boundingBox())?.width ?? 0).toBeGreaterThan(0);
  const beforeRot = (await box.boundingBox())!;
  expect(beforeRot.width).toBeGreaterThan(beforeRot.height);
  await page.screenshot({ path: resolve(screenshotDir, "image-viewer-dark.png") });

  await imgPane.getByRole("button", { name: "顺时针旋转 90°" }).click();
  await expect.poll(async () => {
    const b = (await box.boundingBox())!;
    return b.height > b.width;
  }).toBe(true);
  await expect.poll(() =>
    imgPane.locator(".image-transform-box > img").evaluate((el) => {
      const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      return Math.abs(m.a) < 0.01 && Math.abs(m.b - 1) < 0.01;
    }),
  ).toBe(true);

  await imgPane.getByRole("button", { name: "原始尺寸 1:1" }).click();
  await expect(imgPane.getByRole("button", { name: "原始尺寸 1:1" })).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "image-viewer-light.png") });
});

test("invokes native open_file_with_system and reveal_file_in_manager in Tauri", async ({ page, request }) => {
  const invoked: { command: string; path?: string }[] = [];
  await page.exposeFunction("recordNativeCall", (command: string, path?: string) => {
    invoked.push({ command, path });
  });
  await page.addInitScript(() => {
    const record = Reflect.get(window, "recordNativeCall") as (command: string, path?: string) => Promise<void>;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        async invoke(command: string, args: { path?: string; method?: string; body?: unknown }) {
          if (command === "connection_info") return [Number(location.port), true];
          if (command === "connect") return { version: "1.3.26", canRestart: false, restartError: null };
          if (command === "plugin:app|version") return "1.3.26";
          if (command === "desktop_update_check") return { status: "current" };
          if (command === "api_request" && args.path) {
            const response = await fetch(args.path, {
              method: args.method || "GET",
              headers: args.body != null ? { "Content-Type": "application/json" } : undefined,
              body: args.body != null ? JSON.stringify(args.body) : undefined,
            });
            return { status: response.status, body: await response.text() };
          }
          if (command === "open_file_with_system" || command === "reveal_file_in_manager") {
            await record(command, args.path);
            return null;
          }
          return null;
        },
      },
    });
  });

  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "原生文件助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: crypto.randomUUID(),
      role: "assistant",
      conversationId: conversation.id,
      content: "[local.md](file:///workspace/local.md)",
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/message-files*", (route) =>
    route.fulfill({ json: { id: "local-md", name: "local.md", mimeType: "text/markdown" } }),
  );
  await page.route("**/api/artifacts/local-md?encoding=base64", (route) =>
    route.fulfill({ json: { content: Buffer.from("# Local doc").toString("base64") } }),
  );

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "local.md" }).click();
  const pane = page.getByRole("region", { name: "local.md" });
  await pane.getByRole("button", { name: "用系统应用打开" }).click();
  await pane.getByRole("button", { name: "在文件管理器中定位" }).click();
  expect(invoked).toEqual([
    { command: "open_file_with_system", path: "/workspace/local.md" },
    { command: "reveal_file_in_manager", path: "/workspace/local.md" },
  ]);
});

test("auto-scrolls tall source preview to anchored line range #L55-L60", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const longSource = Array.from({ length: 80 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`).join("\n");
  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "长文件滚动助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: crypto.randomUUID(),
      role: "assistant",
      conversationId: conversation.id,
      content: "[long.ts](file:///workspace/src/long.ts#L55-L60)",
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/message-files*", (route) =>
    route.fulfill({ json: { id: "long-ts", name: "long.ts", mimeType: "text/plain" } }),
  );
  await page.route("**/api/artifacts/long-ts?encoding=base64", (route) =>
    route.fulfill({ json: { content: Buffer.from(longSource).toString("base64") } }),
  );

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "long.ts" }).click();
  const pane = page.getByRole("region", { name: "long.ts" });
  await expect(pane.locator(".preview-line-badge")).toHaveText("L55–L60");
  await expect(pane.locator('.preview-line-highlighted[data-line="55"]')).toBeInViewport();
  await expect.poll(() => pane.locator("pre.preview-code").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});
