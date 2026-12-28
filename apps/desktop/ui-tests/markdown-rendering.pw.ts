import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures.js";

const desktopDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const screenshotDir = resolve(desktopDir, "build/ui-review/issue-374");

const sampleMarkdown = [
  "# 渲染验收总览",
  "## 指标与重点",
  "### 耗时变化",
  "#### 细节说明",
  "常规 L1 正文用于对比 **L2 重点结论**、L3 行内胶囊 `worker.py` 以及 L4 焦点数值 **`19.20 → 13.49`**（单位 ms，含 `tabular-nums` 对齐）。",
  "",
  "- 一级列表项：保留清晰缩进与次要标记色",
  "  - 嵌套子项一：检查 `4px` 嵌套间距",
  "  - 嵌套子项二：覆盖 **`99.4%`** 命中率",
  "- 文件芯片示例：[worker.py](file:///workspace/src/worker.py#L10-L20) · [index.ts](file:///workspace/src/index.ts#L10) · [app.js](file:///workspace/src/app.js#L10-20) · [Main.kt](file:///workspace/Main.kt#L10) · [lib.rs](file:///workspace/lib.rs#L10-20) · [run.sh](file:///workspace/run.sh) · [styles.css](file:///workspace/styles.css) · [main.go](file:///workspace/main.go) · [data.json](file:///workspace/data.json) · [spec.md](file:///workspace/spec.md) · [report.pdf](file:///workspace/report.pdf) · [shot.png](file:///workspace/shot.png) · [clip.mp4](file:///workspace/clip.mp4) · [voice.mp3](file:///workspace/voice.mp3) · [archive.bin](file:///workspace/archive.bin) · [本地文档](./docs/note.md#L3-L8) · [Makefile](file:///workspace/Makefile) · [相对越界](./../secret.md)",
  "",
  "```typescript",
  "// compute latency delta",
  "interface Summary { label: string; score: number; }",
  "export function formatDelta(before: number, after: number): Summary {",
  "  const delta = Number((before - after).toFixed(2));",
  '  return { label: "improved", score: delta };',
  "}",
  "```",
  "",
  "```diff",
  "- const weightRange = \"400 500\";",
  "+ const weightRange = \"400 700\";",
  "```",
  "",
  "```unknownlang",
  "<script>window.__xss = true;</script>",
  "```",
  "",
  "```",
  "plain fallback line",
  "```",
  "",
  "```python",
  "# " + "x".repeat(21 * 1024),
  "```",
].join("\n");

const sourceLines = [
  "/* multi-line",
  " * block comment",
  " */",
  'import { readFile } from "node:fs/promises";',
  "export interface Config {",
  "  retries: number;",
  "  label: string;",
  "}",
  "export async function loadConfig(path: string): Promise<Config> {",
  "  const raw = await readFile(path, 'utf8');",
  "  const parsed = JSON.parse(raw) as Config;",
  "  return parsed;",
  "}",
  ...Array.from({ length: 24 }, (_, idx) => `export const pad${idx + 14} = ${idx + 14};`),
].join("\n");

test("renders 4-level Markdown hierarchy, syntax highlighting, file chips, and 4 theme/bubble screenshots", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1200, height: 1120 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const created = await request.post("/api/agents", {
    data: { name: "排版验收助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  const sideResp = await request.post(`/api/conversations/${conversation.id}/side-threads`, {
    data: { title: "后台工作台画布验收" },
  });
  await expect(sideResp).toBeOK();
  const workbench = (await sideResp.json()).conversation;

  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const url = route.request().url();
    const convId = url.includes(workbench.id) ? workbench.id : conversation.id;
    data.messages.push({
      id: crypto.randomUUID(),
      role: "assistant",
      conversationId: convId,
      content: sampleMarkdown,
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });

  await page.route("**/api/message-files*", async (route) => {
    const { url } = route.request().postDataJSON();
    if (url.includes("worker.py") || url.includes("Main.kt") || url.includes("lib.rs")) {
      return route.fulfill({ json: { id: "src-ts", name: "worker.ts", mimeType: "text/plain" } });
    }
    if (url.includes("index.ts")) {
      return route.fulfill({ status: 403, json: { message: "File access denied" } });
    }
    if (url.includes("app.js")) {
      return route.fulfill({ status: 404, json: { message: "File not found" } });
    }
    if (url.includes("Makefile")) {
      return route.fulfill({ json: { id: "src-large", name: "big.py", mimeType: "text/plain" } });
    }
    return route.fulfill({ json: { id: "src-missing", name: "gone.txt", mimeType: "text/plain" } });
  });

  await page.route("**/api/artifacts/*", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/src-ts")) {
      return route.fulfill({ json: { content: btoa(sourceLines) } });
    }
    if (pathname.endsWith("/src-large")) {
      const large = Array.from({ length: 1200 }, (_, i) => `value_${i + 1} = ${i + 1}  # filler text`).join("\n");
      return route.fulfill({ json: { content: btoa(large) } });
    }
    return route.fulfill({ status: 404, json: { message: "Artifact missing" } });
  });

  const combos = [
    { theme: "dark", replyBg: "1", target: conversation.id, file: "dark-reply-bg-on.png", codeBg: "rgb(37, 38, 43)", bodyColor: "rgb(221, 221, 225)", strongColor: "rgb(255, 255, 255)" },
    { theme: "dark", replyBg: "0", target: conversation.id, file: "dark-reply-bg-off.png", codeBg: "rgb(29, 31, 36)", bodyColor: "rgb(221, 221, 225)", strongColor: "rgb(255, 255, 255)" },
    { theme: "dark", replyBg: "1", target: workbench.id, file: "dark-workbench.png", codeBg: "rgb(29, 31, 36)", bodyColor: "rgb(221, 221, 225)", strongColor: "rgb(255, 255, 255)" },
    { theme: "light", replyBg: "1", target: conversation.id, file: "light-reply-bg-on.png", codeBg: "rgb(230, 235, 242)", bodyColor: "rgb(36, 36, 40)", strongColor: "rgb(17, 17, 18)" },
    { theme: "light", replyBg: "0", target: conversation.id, file: "light-reply-bg-off.png", codeBg: "rgb(238, 241, 246)", bodyColor: "rgb(36, 36, 40)", strongColor: "rgb(17, 17, 18)" },
    { theme: "light", replyBg: "1", target: workbench.id, file: "light-workbench.png", codeBg: "rgb(238, 241, 246)", bodyColor: "rgb(36, 36, 40)", strongColor: "rgb(17, 17, 18)" },
  ] as const;

  for (const combo of combos) {
    await page.goto(`/#chat/${combo.target}`);
    await page.evaluate(({ t, bg }) => {
      localStorage.setItem("entra.theme", t);
      localStorage.setItem("entra.replyBackground", bg);
    }, { t: combo.theme, bg: combo.replyBg });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", combo.theme);
    await expect(page.locator("html")).toHaveAttribute("data-reply-background", combo.replyBg === "1" ? "on" : "off");

    const md = page.locator("article.message-turn.assistant .markdown").last();
    await expect(md.locator("h1")).toHaveText("渲染验收总览");
    await expect(md).toHaveCSS("color", combo.bodyColor);
    await expect(md.locator("h1")).toHaveCSS("color", combo.strongColor);
    await expect(md.locator("strong").first()).toHaveCSS("font-weight", "600");

    const inlineCode = md.locator("code", { hasText: /^worker\.py$/u });
    await expect(inlineCode).toHaveCSS("background-color", combo.codeBg);
    await expect(inlineCode).toHaveCSS("font-variant-numeric", "tabular-nums");
    await expect(inlineCode).toHaveCSS("font-weight", "400");

    const boldCode = md.locator("strong code", { hasText: "19.20 → 13.49" });
    await expect(boldCode).toHaveCSS("font-weight", "600");
    await expect(boldCode).toHaveCSS("color", combo.theme === "dark" ? "rgb(255, 255, 255)" : "rgb(14, 17, 22)");

    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts]
        .filter((f) => f.family.replaceAll('"', "") === "JetBrains Mono")
        .map((f) => ({ status: f.status, weight: f.weight }));
    });
    expect(fonts.some((f) => f.status === "loaded" && f.weight === "400 700")).toBe(true);

    // Check heading scale ratios relative to parent body font size (15px default).
    await expect.poll(() => md.evaluate((el) => {
      const base = parseFloat(getComputedStyle(el).fontSize);
      return ["h1", "h2", "h3", "h4"].map((tag) => {
        const heading = el.querySelector(tag);
        return heading && base > 0 ? Number((parseFloat(getComputedStyle(heading).fontSize) / base).toFixed(2)) : NaN;
      });
    })).toEqual([1.26, 1.15, 1.06, 1]);

    // Check list indent and spacing.
    const listMetrics = await md.evaluate((el) => {
      const ul = el.querySelector("ul")!;
      const items = [...ul.children] as HTMLElement[];
      const nestedUl = ul.querySelector("ul")!;
      const nestedItems = [...nestedUl.children] as HTMLElement[];
      return {
        paddingLeft: getComputedStyle(ul).paddingLeft,
        topGap: getComputedStyle(items[1]).marginTop,
        nestedTop: getComputedStyle(nestedUl).marginTop,
        nestedGap: getComputedStyle(nestedItems[1]).marginTop,
      };
    });
    expect(listMetrics).toEqual({ paddingLeft: "20px", topGap: "6px", nestedTop: "4px", nestedGap: "4px" });

    await page.locator(".transcript").evaluate((el) => {
      const target = el.querySelectorAll("article.message-turn.assistant")[1] as HTMLElement | undefined;
      el.scrollTop = target ? Math.max(0, target.offsetTop - 80) : 0;
    });
    await page.screenshot({ path: resolve(screenshotDir, combo.file) });
  }

  // Test file chips, inline layout, categories, and copy interaction.
  const md = page.locator("article.message-turn.assistant .markdown").last();
  const workerLink = md.getByRole("button", { name: "worker.py", exact: true });
  await expect(workerLink).toHaveCSS("display", "inline");
  await expect(workerLink.locator("svg.file-chip-icon")).toHaveAttribute("aria-hidden", "true");
  await expect(workerLink.locator("svg.file-chip-icon")).toHaveAttribute("data-file-kind", "code-py");
  await expect(workerLink.locator("svg.file-chip-icon")).toHaveCSS("width", "14px");

  const expectedKinds: [string, string][] = [
    ["index.ts", "code-ts"],
    ["app.js", "code-js"],
    ["Main.kt", "code-kt"],
    ["lib.rs", "code-rs"],
    ["run.sh", "code-sh"],
    ["styles.css", "code-web"],
    ["main.go", "code-other"],
    ["data.json", "data"],
    ["spec.md", "doc"],
    ["report.pdf", "pdf"],
    ["shot.png", "image"],
    ["clip.mp4", "video"],
    ["voice.mp3", "audio"],
    ["archive.bin", "file"],
    ["Makefile", "code-other"],
  ];
  for (const [label, kind] of expectedKinds) {
    await expect(md.getByRole("button", { name: label, exact: true }).locator("svg.file-chip-icon")).toHaveAttribute("data-file-kind", kind);
  }
  // Traversal link must NOT become a file reference chip.
  await expect(md.locator(".markdown-file-reference", { hasText: "相对越界" })).toHaveCount(0);
  // Valid relative link with line anchor becomes a copyable reference chip.
  const relRef = md.locator("span.markdown-file-reference", { hasText: "本地文档" });
  await expect(relRef).toHaveCSS("display", "inline");
  await expect(relRef).toHaveAttribute("data-hint", "./docs/note.md#L3-L8");

  // Narrow viewport wrapping sanity check (no horizontal overflow).
  await page.setViewportSize({ width: 390, height: 844 });
  const overflows = await md.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(overflows).toBe(false);
  await page.setViewportSize({ width: 1200, height: 900 });

  // Code block syntax highlighting, copy/copied toggle, XSS escaping, >20KB fallback.
  const tsBlock = md.locator(".markdown-code").first();
  await expect(tsBlock.locator(".markdown-code-lang")).toHaveText("typescript");
  await expect(tsBlock.locator("code.hljs")).toBeVisible();
  await expect(tsBlock.locator(".hljs-keyword").first()).toBeVisible();
  await expect(tsBlock.locator(".hljs-comment").first()).toHaveCSS("font-style", "italic");
  const copyBtn = tsBlock.locator(".markdown-code-copy");
  await expect(copyBtn).toHaveText("复制");
  await copyBtn.click();
  await expect(copyBtn).toHaveText("已复制");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("formatDelta");

  const diffBlock = md.locator(".markdown-code").nth(1);
  await expect(diffBlock.locator(".hljs-addition")).toBeVisible();
  await expect(diffBlock.locator(".hljs-deletion")).toBeVisible();

  const unknownBlock = md.locator(".markdown-code").nth(2);
  await expect(unknownBlock.locator(".markdown-code-lang")).toHaveText("unknownlang");
  await expect(unknownBlock.locator("code.hljs")).toHaveCount(0);
  await expect(unknownBlock.locator("code")).toContainText("<script>window.__xss = true;</script>");
  expect(await page.evaluate(() => (window as unknown as { __xss?: boolean }).__xss)).toBeUndefined();

  const plainBlock = md.locator(".markdown-code").nth(3);
  await expect(plainBlock.locator(".markdown-code-lang")).toHaveText("text");
  await expect(plainBlock.locator("code.hljs")).toHaveCount(0);

  const largeBlock = md.locator(".markdown-code").nth(4);
  await expect(largeBlock.locator(".markdown-code-lang")).toHaveText("python");
  await expect(largeBlock.locator("code.hljs")).toHaveCount(0);

  // Source preview highlighting, multi-line block comment splitting, line range & auto-scroll.
  await workerLink.click();
  const dialog = page.locator(".artifact-dialog");
  await expect(dialog.locator(".preview-line-badge")).toHaveText("L10–L20");
  await expect(dialog.locator(".preview-code code.hljs")).toBeVisible();
  await expect(dialog.locator('.preview-line[data-line="2"] .hljs-comment')).toContainText("block comment");
  await expect(dialog.locator('.preview-line-highlighted[data-line="10"]')).toBeVisible();
  await expect(dialog.locator('.preview-line-highlighted[data-line="20"]')).toBeVisible();
  await expect.poll(() => dialog.locator("pre.preview-code").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: resolve(screenshotDir, "source-preview-lines.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // #L10 single-line anchor preview (Main.kt).
  await md.getByRole("button", { name: "Main.kt", exact: true }).click();
  await expect(dialog.locator(".preview-line-badge")).toHaveText("L10");
  await expect(dialog.locator(".preview-line-highlighted")).toHaveCount(1);
  await expect(dialog.locator('.preview-line-highlighted[data-line="10"]')).toBeVisible();
  await expect.poll(() => dialog.locator("pre.preview-code").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // #L10-20 shorthand range anchor preview (lib.rs).
  await md.getByRole("button", { name: "lib.rs", exact: true }).click();
  await expect(dialog.locator(".preview-line-badge")).toHaveText("L10–L20");
  await expect(dialog.locator(".preview-line-highlighted")).toHaveCount(11);
  await expect(dialog.locator('.preview-line-highlighted[data-line="10"]')).toBeVisible();
  await expect(dialog.locator('.preview-line-highlighted[data-line="20"]')).toBeVisible();
  await expect.poll(() => dialog.locator("pre.preview-code").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Large source preview (>20 KB) falls back to plain text while keeping line numbering/highlighting.
  await md.getByRole("button", { name: "Makefile", exact: true }).click();
  await expect(dialog.locator(".preview-code code.hljs")).toHaveCount(0);
  await expect(dialog.locator('.preview-line[data-line="1"]')).toContainText("value_1");
  await page.keyboard.press("Escape");

  // 403 and 404 preview error panels with one-click copy path.
  await md.getByRole("button", { name: "index.ts", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("File access denied");
  await expect(dialog.locator(".preview-error-reason")).toContainText("预览范围");
  await dialog.getByRole("button", { name: "复制路径" }).click();
  await expect(dialog.getByRole("button", { name: "已复制" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("/workspace/src/index.ts");
  await page.screenshot({ path: resolve(screenshotDir, "preview-error-copy-path.png") });
  await page.keyboard.press("Escape");

  await md.getByRole("button", { name: "app.js", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("File not found");
  await expect(dialog.locator(".preview-error-reason")).toContainText("未找到该文件");
  await dialog.getByRole("button", { name: "复制路径" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("/workspace/src/app.js");
  await page.keyboard.press("Escape");

  // 404 from /api/artifacts/:id also renders copy path panel.
  await md.getByRole("button", { name: "archive.bin", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Artifact missing");
  await expect(dialog.getByRole("button", { name: "复制路径" })).toBeVisible();
  await dialog.getByRole("button", { name: "复制路径" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("/workspace/archive.bin");
  await page.keyboard.press("Escape");
});
