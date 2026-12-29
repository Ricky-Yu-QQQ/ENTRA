import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "./fixtures.js";

const desktopDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const screenshotDir = resolve(desktopDir, "build/ui-review/issue-376");

// Valid 3-frame 16x16 VP8 WebM clip and 10ms mono PCM WAV for codec-safe local Range streaming tests.
const sampleWebm = Buffer.from([
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAH9EU2bdLlNu4tTq4QVSalmU6yBbk27i1OrhBZUrmtTrIGT",
  "TbuLU6uEH0O2dVOsgdRNu4xTq4QcU7trU6yCAevsrgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCr",
  "XsYMPQkBEiYRDODMzTYCGQ2hyb21lV0GGQ2hyb21lFlSua7yuuteBAXPFh0tb8T/I2mmDgQFV7oEBhoVWX1ZQOOCdsIEQuoEQU8CBAVWwkF",
  "WxgQFVuYECVbqBDVW7gQEfQ7Z1AQAAAAAAAQvngQCg6KG9gQAAAPACAJ0BKhAAEAAABwiFhYiZhIgBJBATrVAfwB/QEGpvcP7Xlf/6/mxHM",
  "9L/6/n//oWQYLocf+g3AHWhpqak7oEBpZ8QAgCdASoQABAAAAcIhYWImYSIASQQAGBrAP7/uoMAoM2hrIEAXACxAQAAEAkgAMABgf+gYAYQ/",
  "vkqb/+U9jivo/8p+//xDtjUH3n/4fwAdaGZppfugQGlktEBAAAQCSAAwADCwX+gAEAAAPuBAKDNoayBALgAsQEAABAJIADAAYH/oGAHeP7e1j",
  "/80F4SW6//zQb/+7Aiypev//dWAHWhmaaX7oEBpZLRAQAAEAkgAMAAwsF/oABAAAD7gVwcU7trjbuLs4EAt4b3gQHxgdQ=",
].join(""), "base64");

const sampleWav = Buffer.concat([
  Buffer.from("UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAA=", "base64"),
  Buffer.alloc(160),
]);

function buildTwoPagePdf(): Buffer {
  const page1Stream = "BT /F1 18 Tf 48 700 Td (ENTRA Alpha Page One) Tj 0 -30 Td (SearchTarget) Tj ET";
  const page2Stream = "BT /F1 18 Tf 48 700 Td (ENTRA Beta Page Two) Tj 0 -30 Td (SearchTarget) Tj ET";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(page1Stream)} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents 6 0 R >>\nendobj\n",
    `6 0 obj\n<< /Length ${Buffer.byteLength(page2Stream)} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
    "7 0 obj\n<< /Type /Outlines /First 8 0 R /Last 9 0 R /Count 2 >>\nendobj\n",
    "8 0 obj\n<< /Title (Chapter 1 Alpha) /Parent 7 0 R /Next 9 0 R /First 11 0 R /Last 11 0 R /Count 1 /Dest [3 0 R /Fit] >>\nendobj\n",
    "9 0 obj\n<< /Title (Chapter 2 Beta) /Parent 7 0 R /Prev 8 0 R /Dest [5 0 R /Fit] >>\nendobj\n",
    "10 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "11 0 obj\n<< /Title (Section 1.1 Intro) /Parent 8 0 R /Dest [3 0 R /Fit] >>\nendobj\n",
  ];
  let output = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(output, "latin1"));
    output += obj;
  }
  const xrefPos = Buffer.byteLength(output, "latin1");
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    output += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}

function buildSinglePagePdf(): Buffer {
  const stream = "BT /F1 16 Tf 48 700 Td (Single Page No Outline) Tj ET";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let output = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(output, "latin1"));
    output += obj;
  }
  const xrefPos = Buffer.byteLength(output, "latin1");
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    output += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}

test("code viewer supports wrap, isolated Cmd+F search, selection quote to chat & channel drafts, chunking, truncation, and binary fallback", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const { agent, conversation } = await (await request.post("/api/agents", {
    data: { name: "代码预览助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  const { channel } = await (await request.post("/api/channels", {
    data: { title: "代码引用群", memberIds: [agent.id], leadAgentId: agent.id },
  })).json();

  const longLines = Array.from({ length: 620 }, (_, i) =>
    `export const item_${i + 1} = "${i === 11 ? "NEEDLE_FIRST" : i === 29 ? "NEEDLE_SECOND" : "value_" + (i + 1)}";`,
  ).join("\n");
  const hugeContent = Array.from({ length: 20000 }, (_, i) => `const row_${i} = "payload_${String(i).padStart(6, "0")}_xxxxxxxxxxxxxxxxxxxx";`).join("\n");
  const binaryBytes = Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]);

  const msgId = crypto.randomUUID();
  await page.route("**/api/conversations/*/messages?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (route.request().url().includes(conversation.id)) {
      data.messages.push({
        id: msgId,
        role: "assistant",
        conversationId: conversation.id,
        content: [
          "[long.ts](file:///workspace/src/long.ts#L10-L14)",
          "[huge.ts](file:///workspace/src/huge.ts)",
          "[fake.ts](file:///workspace/src/fake.ts)",
        ].join(" "),
        artifacts: [],
        createdAt: new Date().toISOString(),
      });
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/message-files*", async (route) => {
    const { url } = route.request().postDataJSON();
    if (url.includes("huge.ts")) return route.fulfill({ json: { id: "huge-ts", name: "huge.ts", mimeType: "text/plain" } });
    if (url.includes("fake.ts")) return route.fulfill({ json: { id: "fake-ts", name: "fake.ts", mimeType: "text/plain" } });
    return route.fulfill({ json: { id: "long-ts", name: "long.ts", mimeType: "text/plain" } });
  });
  await page.route("**/api/artifacts/*?encoding=base64", async (route) => {
    const url = route.request().url();
    if (url.includes("huge-ts")) return route.fulfill({ json: { content: Buffer.from(hugeContent).toString("base64") } });
    if (url.includes("fake-ts")) return route.fulfill({ json: { content: binaryBytes.toString("base64") } });
    return route.fulfill({ json: { content: Buffer.from(longLines).toString("base64") } });
  });

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "long.ts" }).click();
  const pane = page.getByRole("region", { name: "long.ts" });
  await expect(pane.locator(".preview-line-badge")).toHaveText("L10–L14");
  await expect(pane.locator(".preview-chunk-footer")).toContainText("500 / 620");

  // Load more chunking & Show all.
  await pane.getByRole("button", { name: "加载更多" }).click();
  await expect(pane.locator(".preview-chunk-footer")).toHaveCount(0);
  await expect(pane.locator('.preview-line[data-line="620"]')).toBeAttached();
  // Top header copy + keyboard resizer coverage.
  await pane.getByRole("button", { name: "复制代码" }).click();
  const resizer = page.locator(".right-pane-resizer");
  await resizer.focus();
  await resizer.press("ArrowLeft");
  await resizer.press("ArrowRight");
  await resizer.press("Enter");

  // Soft wrap toggle.
  const wrapBtn = pane.getByRole("button", { name: "自动换行" });
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
  await expect(pane.locator("pre.preview-code")).toHaveClass(/preview-code-wrap/u);

  // Cmd/Ctrl+F isolated when composer is focused.
  const composer = page.locator(".composer textarea");
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(pane.locator(".preview-code-search")).toHaveCount(0);

  // Cmd/Ctrl+F works inside preview pane; Enter steps, Esc closes search only.
  await pane.locator("pre.preview-code").click();
  await page.keyboard.press("ControlOrMeta+f");
  const searchInput = pane.getByRole("searchbox", { name: "搜索代码" });
  await expect(searchInput).toBeVisible();
  await searchInput.fill("NEEDLE_");
  await expect(pane.locator(".preview-search-count")).toHaveText("1 / 2");
  await page.screenshot({ path: resolve(screenshotDir, "code-viewer-dark.png") });
  await searchInput.press("Enter");
  await expect(pane.locator(".preview-search-count")).toHaveText("2 / 2");
  await searchInput.press("Shift+Enter");
  await expect(pane.locator(".preview-search-count")).toHaveText("1 / 2");
  await pane.getByRole("button", { name: "下一个匹配" }).click();
  await expect(pane.locator(".preview-search-count")).toHaveText("2 / 2");
  await pane.getByRole("button", { name: "上一个匹配" }).click();
  await expect(pane.locator(".preview-search-count")).toHaveText("1 / 2");
  await searchInput.fill("NO_MATCH_XYZ");
  await expect(pane.locator(".preview-search-count")).toHaveText("0 / 0");
  await searchInput.fill("export");
  await expect(pane.locator(".preview-search-count")).not.toHaveText("0 / 0");
  await pane.getByRole("button", { name: "页内搜索" }).click();
  await expect(pane.locator(".preview-code-search")).toHaveCount(0);
  await expect(pane).toBeVisible();

  // Outside and whitespace-only selections clear quote button.
  await pane.locator(".right-pane-title").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expect(pane.getByRole("button", { name: "引用到输入框" })).toHaveCount(0);
  await pane.locator("pre.preview-code code").evaluate((code) => {
    const text = code.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 0);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });

  // Select lines and click Quote to input.
  await pane.locator("pre.preview-code code").evaluate((code) => {
    const start = code.querySelector('[data-line="12"]')!;
    const end = code.querySelector('[data-line="13"]')!;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.childNodes.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await pane.getByRole("button", { name: "引用到输入框" }).click();
  await expect(composer).toHaveValue(/`long\.ts` \(L12–L13\)/u);
  await expect(composer).toHaveValue(/NEEDLE_FIRST/u);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "code-viewer-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.keyboard.press("Escape");

  // Truncation banner on >512 KB file.
  await page.getByRole("button", { name: "huge.ts" }).click();
  await expect(page.getByRole("region", { name: "huge.ts" }).locator(".preview-notice-banner")).toContainText("512 KB");
  await page.keyboard.press("Escape");

  // Binary payload disguised as text/plain degrades safely.
  await page.getByRole("button", { name: "fake.ts" }).click();
  const fakePane = page.getByRole("region", { name: "fake.ts" });
  await expect(fakePane.getByText("保存后可打开此文件。")).toBeVisible();
  await fakePane.getByRole("button", { name: "复制", exact: true }).click();
  await page.keyboard.press("Escape");

  // Quote to channel draft works too.
  await (await request.post(`/api/channels/${channel.id}/messages`, {
    data: {
      content: "渠道代码引用",
      attachments: [{ name: "snippet.ts", mimeType: "text/plain", bytes: Buffer.from("export const ok = true;\nexport const two = 2;").toString("base64") }],
    },
  })).json();
  await page.goto(`/#channels/${channel.id}`);
  await page.locator(".message-artifacts button", { hasText: "snippet.ts" }).click();
  const chanPane = page.getByRole("region", { name: "snippet.ts" });
  await chanPane.locator("pre.preview-code code").evaluate((code) => {
    const start = code.querySelector('[data-line="1"]')!;
    const range = document.createRange();
    range.selectNodeContents(start);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await chanPane.getByRole("button", { name: "引用到输入框" }).click();
  await expect(page.locator(".channel-compose textarea")).toHaveValue(/`snippet\.ts` \(L1\)/u);
});

test("renders Diff, JSON, CSV/TSV, XSS-isolated SVG, and local PDF viewers with dark and light screenshots", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const externalRequests: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (/^https?:\/\//iu.test(url) && !url.startsWith("http://127.0.0.1") && !url.startsWith("http://localhost")) {
      externalRequests.push(url);
    }
  });

  const { agent } = await (await request.post("/api/agents", {
    data: { name: "结构化文档助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  const { channel } = await (await request.post("/api/channels", {
    data: { title: "文档预览群", memberIds: [agent.id], leadAgentId: agent.id },
  })).json();

  const patch = [
    "diff --git a/src/old.ts b/src/config.ts",
    "--- a/src/old.ts",
    "+++ b/src/config.ts",
    "@@ -1,4 +1,5 @@",
    " export const config = {",
    "-  timeout: 3000,",
    "+  timeout: 12000,",
    "+  retries: 2,",
    " };",
    "\\ No newline at end of file",
  ].join("\n");
  const jsonDoc = JSON.stringify({
    service: "entra-preview",
    config: { retries: 3, enabled: true, note: null },
    items: [{ id: 1, label: "first" }, { id: 2, label: "second" }],
  });
  const bigCsv = [
    "id,name,notes",
    ...Array.from({ length: 505 }, (_, i) => `${i + 1},"Row ${i + 1}","quoted, ""note"" #${i + 1} with extended description for tooltip"`),
  ].join("\r\n");
  const tsvDoc = "key\tvalue\nmode\tsplit\ntheme\tdark";
  const maliciousSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120" onload="window.__svgOnload=true">',
    '<script>window.__svgXss=true;</script>',
    '<rect width="240" height="120" rx="14" fill="#1d8cff" onclick="window.__svgClick=true"/>',
    '<a href="javascript:window.__svgHref=true"><text x="120" y="68" fill="#ffffff" font-size="20" text-anchor="middle">ENTRA SVG</text></a>',
    "</svg>",
  ].join("");
  const pdfBytes = buildTwoPagePdf();

  const batches = [
    [
      { name: "change.diff", mimeType: "text/x-diff", bytes: Buffer.from(patch).toString("base64") },
      { name: "settings.json", mimeType: "application/json", bytes: Buffer.from(jsonDoc).toString("base64") },
      { name: "broken.json", mimeType: "application/json", bytes: Buffer.from("{bad json").toString("base64") },
    ],
    [
      { name: "events.jsonl", mimeType: "application/x-ndjson", bytes: Buffer.from('{"n":1}\n{"n":2}').toString("base64") },
      { name: "report.csv", mimeType: "text/csv", bytes: Buffer.from(bigCsv).toString("base64") },
      { name: "meta.tsv", mimeType: "text/tab-separated-values", bytes: Buffer.from(tsvDoc).toString("base64") },
    ],
    [
      { name: "unsafe.svg", mimeType: "image/svg+xml", bytes: Buffer.from(maliciousSvg).toString("base64") },
      { name: "guide.pdf", mimeType: "application/pdf", bytes: pdfBytes.toString("base64") },
      { name: "corrupt.pdf", mimeType: "application/pdf", bytes: Buffer.from("not-a-pdf").toString("base64") },
    ],
  ];
  for (let i = 0; i < batches.length; i++) {
    const res = await request.post(`/api/channels/${channel.id}/messages`, {
      data: { content: `结构化文档附件 ${i + 1}`, attachments: batches[i] },
    });
    await expect(res).toBeOK();
  }

  await page.goto(`/#channels/${channel.id}`);

  // 1. Diff Viewer
  await page.locator(".message-artifacts button", { hasText: "change.diff" }).click();
  const diffPane = page.getByRole("region", { name: "change.diff" });
  await expect(diffPane.locator(".diff-add").first()).toBeVisible();
  await expect(diffPane.locator(".diff-del").first()).toBeVisible();
  await diffPane.getByRole("button", { name: "复制 Diff" }).click();
  await diffPane.getByRole("button", { name: "双栏" }).click();
  await expect(diffPane.locator("table.is-split")).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "diff-split-dark.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "diff-split-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await diffPane.getByRole("button", { name: "对照", exact: true }).click();
  await expect(diffPane.locator("table.is-unified")).toBeVisible();
  await diffPane.getByRole("button", { name: "源码", exact: true }).click();
  await expect(diffPane.locator("pre.preview-code")).toBeVisible();
  // Step between artifact siblings with ArrowRight / ArrowLeft.
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("region", { name: "settings.json" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("region", { name: "change.diff" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 2. JSON Viewer (valid, invalid fallback, jsonl)
  await page.locator(".message-artifacts button", { hasText: "settings.json" }).click();
  const jsonPane = page.getByRole("region", { name: "settings.json" });
  await expect(jsonPane.locator(".json-key", { hasText: "retries" })).toBeVisible();
  await jsonPane.getByRole("button", { name: "复制 JSON" }).click();
  const configToggle = jsonPane.locator('[data-json-path="$.config"] > .json-row .json-toggle');
  await configToggle.click();
  await expect(jsonPane.locator(".json-key", { hasText: "retries" })).toHaveCount(0);
  await configToggle.click();
  await expect(jsonPane.locator(".json-key", { hasText: "retries" })).toBeVisible();
  await jsonPane.getByRole("button", { name: "全部折叠" }).click();
  await expect(jsonPane.locator(".json-key", { hasText: "retries" })).toHaveCount(0);
  await jsonPane.getByRole("button", { name: "全部展开" }).click();
  await expect(jsonPane.locator(".json-key", { hasText: "retries" })).toBeVisible();
  await jsonPane.getByRole("button", { name: "复制路径 $.config.retries" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("$.config.retries");
  await jsonPane.getByRole("button", { name: "复制值 $.config.retries" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("3");
  await page.screenshot({ path: resolve(screenshotDir, "json-tree-dark.png") });
  await jsonPane.getByRole("button", { name: "源码", exact: true }).click();
  await expect(jsonPane.locator("pre.preview-code")).toContainText('"retries": 3');
  await jsonPane.getByRole("button", { name: "树视图", exact: true }).click();
  await expect(jsonPane.locator(".preview-json-tree")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.locator(".message-artifacts button", { hasText: "broken.json" }).click();
  await expect(page.getByRole("region", { name: "broken.json" }).getByRole("alert")).toContainText("JSON 解析失败");
  await page.keyboard.press("Escape");

  await page.locator(".message-artifacts button", { hasText: "events.jsonl" }).click();
  await expect(page.getByRole("region", { name: "events.jsonl" }).getByRole("heading", { name: "events.jsonl" })).toHaveAttribute("title", /JSON Lines/u);
  await page.keyboard.press("Escape");

  // 3. CSV & TSV Viewers
  await page.locator(".message-artifacts button", { hasText: "report.csv" }).click();
  const csvPane = page.getByRole("region", { name: "report.csv" });
  await expect(csvPane.locator(".preview-notice-banner")).toContainText("500 行");
  await expect(csvPane.locator("thead th").nth(1)).toHaveCSS("position", "sticky");
  await expect(csvPane.locator("tbody tr")).toHaveCount(500);
  await expect(csvPane.locator("tbody tr").first()).toContainText('quoted, "note" #1');
  await csvPane.getByRole("button", { name: "复制表格源码" }).click();
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "csv-table-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await csvPane.getByRole("button", { name: "源码", exact: true }).click();
  await expect(csvPane.locator("pre.preview-code")).toBeVisible();
  await csvPane.getByRole("button", { name: "表格", exact: true }).click();
  await expect(csvPane.locator("table.preview-csv-table")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.locator(".message-artifacts button", { hasText: "meta.tsv" }).click();
  await expect(page.getByRole("region", { name: "meta.tsv" }).locator("tbody tr").first()).toContainText("split");
  await page.keyboard.press("Escape");

  // 4. SVG Viewer + XSS isolation proof
  await page.locator(".message-artifacts button", { hasText: "unsafe.svg" }).click();
  const svgPane = page.getByRole("region", { name: "unsafe.svg" });
  await expect(svgPane.locator(".preview-svg-stage svg")).toHaveCount(0);
  const svgImg = svgPane.locator("img.preview-svg-img");
  await expect(svgImg).toHaveAttribute("src", /^blob:/u);
  await expect(svgImg).toHaveJSProperty("naturalWidth", 240);
  await svgImg.click();
  const svgFlags = await page.evaluate(() => ({
    xss: (window as unknown as { __svgXss?: boolean }).__svgXss,
    onload: (window as unknown as { __svgOnload?: boolean }).__svgOnload,
    click: (window as unknown as { __svgClick?: boolean }).__svgClick,
    href: (window as unknown as { __svgHref?: boolean }).__svgHref,
  }));
  expect(svgFlags).toEqual({ xss: undefined, onload: undefined, click: undefined, href: undefined });
  await svgPane.getByRole("button", { name: "复制 SVG 源码" }).click();
  await svgPane.getByRole("button", { name: "深底" }).click();
  await svgPane.getByRole("button", { name: "放大" }).click();
  await page.screenshot({ path: resolve(screenshotDir, "svg-viewer-dark.png") });
  await svgPane.getByRole("button", { name: "浅底" }).click();
  await svgPane.getByRole("button", { name: "棋盘" }).click();
  await svgPane.getByRole("button", { name: "缩小" }).click();
  await svgPane.getByRole("button", { name: "重置缩放" }).click();
  await svgPane.getByRole("button", { name: "还原" }).click();
  await svgPane.getByRole("button", { name: "源码", exact: true }).click();
  await expect(svgPane.locator("pre.preview-code")).toContainText("<script>");
  await svgPane.getByRole("button", { name: "图形", exact: true }).click();
  await expect(svgPane.locator("img.preview-svg-img")).toBeVisible();
  await page.keyboard.press("Escape");

  // 5. Local PDF Viewer (zero external requests, page jump, zoom, outline, search, corrupt fallback)
  await page.locator(".message-artifacts button", { hasText: "guide.pdf" }).click();
  const pdfPane = page.getByRole("region", { name: "guide.pdf" });
  const pdfCanvas = pdfPane.locator("canvas.preview-pdf-canvas");
  await expect.poll(async () => (await pdfCanvas.boundingBox())?.width ?? 0, { timeout: 15000 }).toBeGreaterThan(100);
  expect(externalRequests).toEqual([]);
  await pdfPane.getByRole("button", { name: "复制", exact: true }).click();
  await pdfPane.getByRole("button", { name: "目录" }).click();
  const outlineNav = pdfPane.getByRole("navigation", { name: "PDF 目录" });
  await expect(outlineNav).toBeVisible();
  await expect(outlineNav.getByRole("button", { name: "Section 1.1 Intro" })).toBeVisible();
  await outlineNav.getByRole("button", { name: "Chapter 2 Beta" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("2");
  await outlineNav.getByRole("button", { name: "Section 1.1 Intro" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await outlineNav.getByRole("button", { name: "Chapter 2 Beta" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("2");
  await pdfPane.getByRole("button", { name: "放大" }).click();
  await expect(pdfPane.locator(".preview-pdf-zoom")).toHaveText("125%");
  await pdfPane.getByRole("button", { name: "缩小" }).click();
  await expect(pdfPane.locator(".preview-pdf-zoom")).toHaveText("100%");
  await pdfPane.getByRole("button", { name: "放大" }).click();
  await pdfPane.getByRole("button", { name: "重置缩放" }).click();
  await expect(pdfPane.locator(".preview-pdf-zoom")).toHaveText("100%");
  await pdfPane.getByRole("button", { name: "上一页" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await pdfPane.getByLabel("页码").fill("");
  await pdfPane.getByLabel("页码").dispatchEvent("change");
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await pdfPane.getByLabel("页码").fill("");
  await pdfPane.getByLabel("页码").press("Enter");
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await pdfPane.getByRole("button", { name: "下一页" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("2");
  await pdfPane.getByLabel("页码").fill("1");
  await pdfPane.getByLabel("页码").press("Enter");
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await pdfPane.getByRole("button", { name: "页内搜索" }).click();
  await pdfPane.getByRole("searchbox", { name: "搜索 PDF" }).fill("SearchTarget");
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("1 / 2");
  await expect(pdfPane.locator(".pdf-search-rect").first()).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "pdf-viewer-dark.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "pdf-viewer-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await pdfPane.getByRole("button", { name: "下一个匹配页" }).click();
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("2 / 2");
  await pdfPane.getByRole("button", { name: "上一个匹配页" }).click();
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("1 / 2");
  await pdfPane.getByRole("searchbox", { name: "搜索 PDF" }).press("Enter");
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("2 / 2");
  await pdfPane.getByRole("searchbox", { name: "搜索 PDF" }).press("Shift+Enter");
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("1 / 2");
  await pdfPane.getByRole("button", { name: "关闭搜索" }).click();
  await expect(pdfPane.locator(".preview-code-search")).toHaveCount(0);
  // While on page 2, search "Alpha" (only on page 1) -> auto-jumps to page 1.
  await outlineNav.getByRole("button", { name: "Chapter 2 Beta" }).click();
  await expect(pdfPane.getByLabel("页码")).toHaveValue("2");
  await pdfPane.getByRole("button", { name: "页内搜索" }).click();
  const pdfSearch = pdfPane.getByRole("searchbox", { name: "搜索 PDF" });
  await pdfSearch.fill("Alpha");
  await expect(pdfPane.getByLabel("页码")).toHaveValue("1");
  await pdfSearch.fill("NoSuchTerm");
  await expect(pdfPane.locator(".preview-search-count")).toHaveText("0 / 0");
  await pdfSearch.press("Escape");
  await expect(pdfPane.locator(".preview-code-search")).toHaveCount(0);
  await page.locator(".channel-compose textarea").focus();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(pdfPane.locator(".preview-code-search")).toHaveCount(0);
  await pdfPane.getByRole("button", { name: "页内搜索" }).click();
  await expect(pdfPane.getByRole("searchbox", { name: "搜索 PDF" })).toBeVisible();
  await pdfPane.getByRole("button", { name: "页内搜索" }).click();
  await expect(pdfPane.locator(".preview-code-search")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+f");
  await expect(pdfPane.getByRole("searchbox", { name: "搜索 PDF" })).toBeVisible();
  await page.keyboard.press("Escape"); // closes search bar first
  await expect(pdfPane.locator(".preview-code-search")).toHaveCount(0);
  await expect(pdfPane).toBeVisible();
  await page.keyboard.press("Escape"); // closes RightPane

  await page.locator(".message-artifacts button", { hasText: "corrupt.pdf" }).click();
  await expect(page.getByRole("region", { name: "corrupt.pdf" }).getByRole("alert")).toContainText("无法解析该 PDF");
});

test("streams video/audio via Range endpoints without base64, handles codec fallback, and revokes handles on teardown", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const tempMediaDir = await mkdtemp(join(tmpdir(), "entra-stream-e2e-"));
  const mediaFilePath = join(tempMediaDir, "stream-clip.webm");
  await writeFile(mediaFilePath, sampleWebm);

  try {
    const { agent } = await (await request.post("/api/agents", {
      data: { name: "流式媒体助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
    })).json();
    const { channel } = await (await request.post("/api/channels", {
      data: { title: "媒体验收群", memberIds: [agent.id], leadAgentId: agent.id },
    })).json();

    const uploaded = await (await request.post(`/api/channels/${channel.id}/messages`, {
      data: {
        content: "流式附件测试",
        attachments: [
          { name: "clip.webm", mimeType: "video/webm", bytes: sampleWebm.toString("base64") },
          { name: "voice.wav", mimeType: "audio/wav", bytes: sampleWav.toString("base64") },
          { name: "unsupported.mkv", mimeType: "video/x-matroska", bytes: Buffer.from("fake mkv").toString("base64") },
        ],
      },
    })).json();
    const clipId = uploaded.message.artifacts.find((a: { name: string }) => a.name === "clip.webm").id;

    const base64MediaRequests: string[] = [];
    const rangeStatuses: number[] = [];
    const deletedStreams: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes(clipId) && req.url().includes("encoding=base64")) {
        base64MediaRequests.push(req.url());
      }
      if (req.method() === "DELETE" && req.url().includes("/api/message-files/streams/")) {
        deletedStreams.push(req.url());
      }
    });
    page.on("response", (res) => {
      if (res.url().includes(`/api/artifacts/${clipId}`) || res.url().includes("/api/message-files/streams/")) {
        if (res.request().method() === "GET") rangeStatuses.push(res.status());
      }
    });

    await page.goto(`/#channels/${channel.id}`);
    await page.evaluate(() => {
      Object.defineProperty(document, "pictureInPictureEnabled", { value: true, configurable: true });
      let pipEl: Element | null = null;
      Object.defineProperty(document, "pictureInPictureElement", { get: () => pipEl, configurable: true });
      HTMLVideoElement.prototype.requestPictureInPicture = async function () {
        pipEl = this;
        this.dispatchEvent(new Event("enterpictureinpicture"));
        return {} as PictureInPictureWindow;
      };
      document.exitPictureInPicture = async () => {
        const prev = pipEl;
        pipEl = null;
        prev?.dispatchEvent(new Event("leavepictureinpicture"));
      };
      let fsEl: Element | null = null;
      Object.defineProperty(document, "fullscreenElement", { get: () => fsEl, configurable: true });
      HTMLElement.prototype.requestFullscreen = async function () {
        fsEl = this;
      };
      document.exitFullscreen = async () => {
        fsEl = null;
      };
    });
    await page.locator(".message-artifacts button", { hasText: "clip.webm" }).click();
    const videoPane = page.getByRole("region", { name: "clip.webm" });
    const video = videoPane.locator("video");
    await expect(video).toHaveAttribute("src", `/api/artifacts/${clipId}`);
    await expect(video).toHaveJSProperty("videoWidth", 16);
    expect(base64MediaRequests).toEqual([]);
    expect(rangeStatuses.some((status) => status === 200 || status === 206)).toBe(true);

    // Control bar: copy, play/pause, seek, speed, mute, volume, PiP, fullscreen
    await videoPane.getByRole("button", { name: "复制", exact: true }).click();
    await videoPane.getByRole("button", { name: "播放", exact: true }).click();
    await video.dispatchEvent("play");
    await videoPane.getByRole("button", { name: "暂停" }).click();
    await videoPane.getByLabel("播放进度").fill("0.01");
    await videoPane.getByLabel("播放进度").dispatchEvent("input");
    await videoPane.getByLabel("播放倍速").selectOption("1.5");
    await expect(video).toHaveJSProperty("playbackRate", 1.5);
    await videoPane.getByLabel("音量").fill("0.5");
    await videoPane.getByLabel("音量").dispatchEvent("input");
    await expect(video).toHaveJSProperty("volume", 0.5);
    await videoPane.getByRole("button", { name: "静音" }).click();
    await expect(video).toHaveJSProperty("muted", true);
    await videoPane.getByRole("button", { name: "取消静音" }).click();
    await expect(video).toHaveJSProperty("muted", false);
    await videoPane.getByRole("button", { name: "画中画" }).click();
    await expect(videoPane.getByRole("button", { name: "画中画" })).toHaveAttribute("aria-pressed", "true");
    await videoPane.getByRole("button", { name: "画中画" }).click();
    await expect(videoPane.getByRole("button", { name: "画中画" })).toHaveAttribute("aria-pressed", "false");
    await videoPane.getByRole("button", { name: "视频全屏" }).click();
    await videoPane.getByRole("button", { name: "视频全屏" }).click();
    await page.screenshot({ path: resolve(screenshotDir, "media-player-dark.png") });
    // Re-enter PiP right before Escape so onCleanup exercises exitPictureInPicture().
    await videoPane.getByRole("button", { name: "画中画" }).click();
    await expect(videoPane.getByRole("button", { name: "画中画" })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");

    // Audio streaming + controls + network error fallback on audio
    await page.locator(".message-artifacts button", { hasText: "voice.wav" }).click();
    const audioPane = page.getByRole("region", { name: "voice.wav" });
    await expect(audioPane.locator("audio")).toHaveAttribute("src", /^\/api\/artifacts\/[0-9a-f-]{36}$/u);
    await expect(audioPane.locator("audio")).toHaveJSProperty("duration", 0.01);
    await audioPane.getByLabel("播放倍速").selectOption("1.25");
    await audioPane.getByLabel("音量").fill("0.4");
    await audioPane.getByLabel("音量").dispatchEvent("input");
    await audioPane.locator("audio").dispatchEvent("play");
    await audioPane.locator("audio").dispatchEvent("timeupdate");
    await audioPane.locator("audio").dispatchEvent("pause");
    await audioPane.locator("audio").dispatchEvent("ended");
    await audioPane.locator("audio").evaluate((el) => {
      Object.defineProperty(el, "error", { value: { code: MediaError.MEDIA_ERR_NETWORK }, configurable: true });
    });
    await audioPane.locator("audio").dispatchEvent("error");
    await expect(audioPane.locator(".preview-media-fallback")).toContainText("媒体流加载失败");
    await page.keyboard.press("Escape");

    // Reopen audio and verify NotSupportedError from play() degrades to codec fallback.
    await page.locator(".message-artifacts button", { hasText: "voice.wav" }).click();
    const audioRetryPane = page.getByRole("region", { name: "voice.wav" });
    await audioRetryPane.locator("audio").evaluate((el: HTMLAudioElement) => {
      el.play = () => Promise.reject(new DOMException("No codec", "NotSupportedError"));
    });
    await audioRetryPane.getByRole("button", { name: "播放", exact: true }).click();
    await expect(audioRetryPane.locator(".preview-media-fallback")).toContainText("不支持该媒体编码");
    await page.keyboard.press("Escape");

    // Unsupported codec degradation
    await page.locator(".message-artifacts button", { hasText: "unsupported.mkv" }).click();
    const mkvPane = page.getByRole("region", { name: "unsupported.mkv" });
    await expect(mkvPane.locator(".preview-media-fallback")).toBeVisible();
    await expect(mkvPane.locator(".preview-media-fallback")).toContainText("不支持该媒体编码");
    await page.keyboard.press("Escape");

    // Local file:/// message-file Range stream + DELETE revocation on close
    const { conversation } = await (await request.post("/api/conversations", {
      data: { agentId: agent.id, title: "本地视频流会话" },
    })).json();
    const localMessageId = crypto.randomUUID();
    await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.messages.push({
        id: localMessageId,
        conversationId: conversation.id,
        role: "assistant",
        content: `[local-stream.webm](${pathToFileURL(mediaFilePath).href})`,
        artifacts: [],
        createdAt: new Date().toISOString(),
      });
      await route.fulfill({ response, json: data });
    });
    const streamId = "11111111-2222-4333-8444-555555555555";
    await page.route("**/api/message-files/streams**", async (route) => {
      if (route.request().method() === "POST") {
        return route.fulfill({
          json: {
            id: streamId,
            name: "stream-clip.webm",
            mimeType: "video/webm",
            sizeBytes: sampleWebm.byteLength,
            privatePreview: true,
            streamPath: `/api/message-files/streams/${streamId}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
      }
      if (route.request().method() === "DELETE") {
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({
        status: 206,
        headers: {
          "Content-Type": "video/webm",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes 0-${sampleWebm.byteLength - 1}/${sampleWebm.byteLength}`,
        },
        body: sampleWebm,
      });
    });

    // Session-switch teardown: pause(), removeAttribute("src"), and DELETE stream handle.
    const { agent: otherAgent } = await (await request.post("/api/agents", {
      data: { name: "切换目标助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
    })).json();
    await page.goto(`/#chat/${conversation.id}`);
    await page.reload();
    await page.getByRole("button", { name: "local-stream.webm" }).click();
    const localPane = page.getByRole("region", { name: "stream-clip.webm" });
    await expect(localPane.locator("video")).toHaveAttribute("src", `/api/message-files/streams/${streamId}`);
    await page.evaluate(() => {
      const log: string[] = [];
      (window as unknown as { __mediaTeardown: string[] }).__mediaTeardown = log;
      const el = document.querySelector(".preview-media-shell video") as HTMLVideoElement | null;
      if (!el) return;
      const origPause = el.pause.bind(el);
      const origRemove = el.removeAttribute.bind(el);
      el.pause = () => { log.push("pause"); origPause(); };
      el.removeAttribute = (name: string) => { if (name === "src") log.push("remove-src"); origRemove(name); };
    });
    deletedStreams.length = 0;
    await page.keyboard.press("Escape");
    await expect.poll(() => deletedStreams.some((url) => url.endsWith(streamId))).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __mediaTeardown: string[] }).__mediaTeardown)).toEqual(
      expect.arrayContaining(["pause", "remove-src"]),
    );

    // Reopen and switch agent session -> also pauses, unloads src, and revokes handle.
    await page.getByRole("button", { name: "local-stream.webm" }).click();
    await expect(localPane.locator("video")).toHaveAttribute("src", `/api/message-files/streams/${streamId}`);
    await page.evaluate(() => {
      const log: string[] = [];
      (window as unknown as { __mediaTeardown: string[] }).__mediaTeardown = log;
      const el = document.querySelector(".preview-media-shell video") as HTMLVideoElement | null;
      if (!el) return;
      const origPause = el.pause.bind(el);
      const origRemove = el.removeAttribute.bind(el);
      el.pause = () => { log.push("pause"); origPause(); };
      el.removeAttribute = (name: string) => { if (name === "src") log.push("remove-src"); origRemove(name); };
    });
    deletedStreams.length = 0;
    await page.getByRole("button", { name: otherAgent.name }).click();
    await expect(page.locator(".right-pane-preview")).toHaveCount(0);
    await expect.poll(() => deletedStreams.some((url) => url.endsWith(streamId))).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __mediaTeardown: string[] }).__mediaTeardown)).toEqual(
      expect.arrayContaining(["pause", "remove-src"]),
    );
  } finally {
    await rm(tempMediaDir, { recursive: true, force: true });
  }
});

test("isolates local HTML and localhost sandbox iframes from cookies, localStorage, parent DOM, and Tauri IPC", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const probeHtml = `<!doctype html>
<html><body style="font-family:sans-serif;padding:24px;">
  <h1>Sandbox Probe</h1>
  <p>Isolated local preview running.</p>
  <script>
    const result = {
      cookieBlocked: false,
      localStorageBlocked: false,
      parentDocBlocked: false,
      tauriUndefined: typeof window.__TAURI_INTERNALS__ === "undefined",
      topTauriUndefined: true,
    };
    try { result.cookieBlocked = !document.cookie.includes("entra_canary=1"); } catch { result.cookieBlocked = true; }
    try { result.localStorageBlocked = window.localStorage.getItem("entra_canary") !== "secret"; } catch { result.localStorageBlocked = true; }
    try { void window.parent.document.title; } catch { result.parentDocBlocked = true; }
    try { result.topTauriUndefined = typeof window.top.__TAURI_INTERNALS__ === "undefined"; } catch { result.topTauriUndefined = true; }
    window.parent.postMessage({ type: "entra-sandbox-probe", result }, "*");
  </script>
</body></html>`;

  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(probeHtml);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const localUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/probe`;

  try {
    await page.addInitScript(() => {
      document.cookie = "entra_canary=1; path=/";
      localStorage.setItem("entra_canary", "secret");
      (window as unknown as { __probeMessages: unknown[] }).__probeMessages = [];
      window.open = (() => null) as typeof window.open;
      window.addEventListener("message", (event) => {
        if (event.data?.type === "entra-sandbox-probe") {
          (window as unknown as { __probeMessages: unknown[] }).__probeMessages.push(event.data.result);
        }
      });
    });

    const { agent, conversation } = await (await request.post("/api/agents", {
      data: { name: "沙箱验收助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
    })).json();
    await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.messages.push({
        id: crypto.randomUUID(),
        conversationId: conversation.id,
        role: "assistant",
        content: `本地服务：[本地演示](${localUrl})`,
        artifacts: [{
          id: "local-html-1",
          name: "demo.html",
          mimeType: "text/html",
          sizeBytes: Buffer.byteLength(probeHtml),
        }],
        createdAt: new Date().toISOString(),
      });
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/artifacts/local-html-1?encoding=base64", (route) =>
      route.fulfill({ json: { content: Buffer.from(probeHtml).toString("base64") } }),
    );

    await page.goto(`/#chat/${conversation.id}`);

    // Test local .html file sandbox + Render/Source toggle
    await page.locator(".message-artifacts button", { hasText: "demo.html" }).click();
    const htmlPane = page.getByRole("region", { name: "demo.html" });
    const frame = htmlPane.locator("iframe.preview-sandbox-frame");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __probeMessages: Record<string, boolean>[] }).__probeMessages.at(-1)),
    ).toEqual({
      cookieBlocked: true,
      localStorageBlocked: true,
      parentDocBlocked: true,
      tauriUndefined: true,
      topTauriUndefined: true,
    });
    await htmlPane.getByRole("button", { name: "复制源码" }).click();
    await htmlPane.getByRole("button", { name: "手机视口" }).click();
    await expect(htmlPane.locator(".preview-sandbox-stage")).toHaveClass(/is-mobile-viewport/u);
    await page.screenshot({ path: resolve(screenshotDir, "html-sandbox-mobile-dark.png") });
    await htmlPane.getByRole("button", { name: "桌面视口" }).click();
    await htmlPane.getByRole("button", { name: "刷新预览" }).click();
    await expect(frame).toHaveAttribute("data-reload-seq", "1");
    await htmlPane.getByRole("button", { name: "源码", exact: true }).click();
    await expect(htmlPane.locator("pre.preview-code")).toContainText("Sandbox Probe");
    await page.keyboard.press("Escape");

    // Test localhost HTTP URL sandbox via inline trigger button
    await page.evaluate(() => { (window as unknown as { __probeMessages: unknown[] }).__probeMessages = []; });
    await page.getByRole("button", { name: /在沙箱预览打开: 本地演示/u }).click();
    const localPane = page.getByRole("region", { name: "本地演示" });
    await localPane.getByRole("button", { name: "复制地址" }).click();
    await expect(localPane.locator("iframe.preview-sandbox-frame")).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    await expect(localPane.locator("iframe.preview-sandbox-frame")).toHaveAttribute("src", localUrl);
    await localPane.getByRole("link", { name: "在外部浏览器打开" }).first().click({ force: true }).catch(() => {});
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __probeMessages: Record<string, boolean>[] }).__probeMessages.at(-1)),
    ).toEqual({
      cookieBlocked: true,
      localStorageBlocked: true,
      parentDocBlocked: true,
      tauriUndefined: true,
      topTauriUndefined: true,
    });
    expect(agent.id).toBeTruthy();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("opens external links in reader mode with metadata, truncation banner, XSS safety, and structured error states", async ({ page, request }) => {
  await mkdir(screenshotDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });

  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "阅读模式助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();

  await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: crypto.randomUUID(),
      conversationId: conversation.id,
      role: "assistant",
      content: [
        "[技术文章](https://example.org/post)",
        "[登录墙](https://example.org/login)",
        "[反爬拦截](https://example.org/cf)",
        "[无法抽取](https://example.org/spa)",
        "[内网拦截](https://example.org/private)",
        "[超时重试](https://example.org/slow)",
      ].join(" · "),
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });

  let slowAttempts = 0;
  await page.route("**/api/web-reader", async (route) => {
    const { url } = route.request().postDataJSON();
    if (url.endsWith("/login")) {
      return route.fulfill({ status: 422, json: { code: "login_required", message: "Sign in required", finalUrl: url } });
    }
    if (url.endsWith("/cf")) {
      return route.fulfill({ status: 422, json: { code: "anti_bot_blocked", message: "Challenge page", finalUrl: url } });
    }
    if (url.endsWith("/spa")) {
      return route.fulfill({ status: 422, json: { code: "unextractable_content", message: "No article", finalUrl: url } });
    }
    if (url.endsWith("/private")) {
      return route.fulfill({ status: 403, json: { code: "blocked_address", message: "Blocked address" } });
    }
    if (url.endsWith("/slow") && ++slowAttempts === 1) {
      return route.fulfill({ status: 504, json: { code: "timeout", message: "Timed out" } });
    }
    if (url.endsWith("/slow")) {
      return route.fulfill({
        json: {
          url,
          finalUrl: url,
          title: "重试后成功加载",
          siteName: "Example Docs",
          byline: null,
          excerpt: "Recovered",
          truncated: false,
          markdown: "## 恢复成功\n正文已加载。",
        },
      });
    }
    return route.fulfill({
      json: {
        url,
        finalUrl: "https://example.org/post?clean=1",
        title: "流式架构实践指南",
        siteName: "Example Engineering",
        byline: "林开发者",
        excerpt: "摘要内容",
        truncated: true,
        markdown: [
          "## 核心思路",
          "正文保持 `html: false` 渲染并复用 **#374** 排版，参考 [延伸阅读](https://example.org/slow)。",
          "<script>window.__readerXss = true;</script>",
          "```ts",
          "export const streamReady = true;",
          "```",
          "### 总结",
          "支持目录跳转与源码视图。",
        ].join("\n\n"),
      },
    });
  });

  await page.addInitScript(() => {
    (window as unknown as { __openedUrls: string[] }).__openedUrls = [];
    window.open = ((url?: string | URL) => {
      (window as unknown as { __openedUrls: string[] }).__openedUrls.push(String(url));
      return null;
    }) as typeof window.open;
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: /阅读模式打开: 技术文章/u }).click();
  const pane = page.getByRole("region", { name: "流式架构实践指南" });
  await expect(pane.locator(".preview-web-title")).toHaveText("流式架构实践指南");
  await expect(pane.locator(".preview-web-meta")).toContainText("Example Engineering");
  await expect(pane.locator(".preview-web-meta")).toContainText("林开发者");
  await expect(pane.locator(".preview-web-truncated")).toBeVisible();
  await pane.getByRole("button", { name: "复制正文" }).click();
  expect(await page.evaluate(() => (window as unknown as { __readerXss?: boolean }).__readerXss)).toBeUndefined();
  await pane.locator(".markdown-code-copy").click();
  await expect(pane.locator(".markdown-code-copy")).toHaveText("已复制");
  await pane.getByRole("link", { name: "查看原文" }).click();
  expect(await page.evaluate(() => (window as unknown as { __openedUrls: string[] }).__openedUrls)).toContain("https://example.org/post?clean=1");
  await pane.getByRole("button", { name: "目录" }).click();
  const articleToc = pane.getByRole("navigation", { name: "文章目录" });
  await expect(articleToc).toBeVisible();
  await articleToc.getByRole("button", { name: "总结" }).click();
  await page.screenshot({ path: resolve(screenshotDir, "web-reader-dark.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: resolve(screenshotDir, "web-reader-light.png") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await pane.getByRole("button", { name: "源码", exact: true }).click();
  await expect(pane.locator("pre.preview-code")).toContainText("streamReady");
  await pane.getByRole("button", { name: "阅读", exact: true }).click();
  // In-article reader link opens on the history stack; first hit returns timeout -> copy link + retry recovers.
  await pane.getByRole("button", { name: /阅读模式打开: 延伸阅读/u }).click();
  const timeoutBox = page.locator('.preview-web-error[data-web-reader-error="timeout"]');
  await expect(timeoutBox).toContainText("网页读取超时");
  await timeoutBox.getByRole("button", { name: "复制链接" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("https://example.org/slow");
  await timeoutBox.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("region", { name: "重试后成功加载" }).locator(".preview-web-title")).toHaveText("重试后成功加载");
  await page.keyboard.press("Escape");

  const errorCases: [string, string, string][] = [
    ["登录墙", "login_required", "需要登录才能阅读"],
    ["反爬拦截", "anti_bot_blocked", "站点拦截了自动读取"],
    ["无法抽取", "unextractable_content", "无法提取正文内容"],
    ["内网拦截", "blocked_address", "已阻止访问该地址"],
  ];
  for (const [label, code, expectedTitle] of errorCases) {
    await page.getByRole("button", { name: new RegExp(`阅读模式打开: ${label}`, "u") }).click();
    const errBox = page.locator(`.preview-web-error[data-web-reader-error="${code}"]`);
    await expect(errBox).toContainText(expectedTitle);
    await errBox.getByRole("link", { name: "在外部浏览器打开" }).click();
    await page.keyboard.press("Escape");
  }
});

test("uses entra-media:// stream URLs in Tauri mock and invokes open_file_with_system on codec fallback", async ({ page, request }) => {
  const invoked: { command: string; path?: string }[] = [];
  await page.exposeFunction("recordTauriMedia", (command: string, path?: string) => {
    invoked.push({ command, path });
  });
  await page.addInitScript(() => {
    const record = Reflect.get(window, "recordTauriMedia") as (command: string, path?: string) => Promise<void>;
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
          if (command === "open_file_with_system") {
            await record(command, args.path);
            return null;
          }
          return null;
        },
      },
    });
  });

  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "Tauri 媒体助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();
  const streamId = "22222222-3333-4444-8555-666666666666";
  await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: crypto.randomUUID(),
      conversationId: conversation.id,
      role: "assistant",
      content: "[movie.mkv](file:///workspace/movie.mkv)",
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/message-files/streams**", (route) => {
    if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
    return route.fulfill({
      json: {
        id: streamId,
        name: "movie.mkv",
        mimeType: "video/x-matroska",
        sizeBytes: 1234,
        privatePreview: true,
        streamPath: `/api/message-files/streams/${streamId}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
  });

  await page.goto(`/#chat/${conversation.id}`);
  await page.getByRole("button", { name: "movie.mkv" }).click();
  const pane = page.getByRole("region", { name: "movie.mkv" });
  const expectedStreamUrl = `entra-media://localhost/api/message-files/streams/${streamId}`;
  await expect(pane.locator(".preview-media-fallback")).toBeVisible();
  await expect(pane.locator('a.preview-action-link')).toHaveAttribute("href", expectedStreamUrl);
  await pane.locator(".preview-media-fallback").getByRole("button", { name: "用系统播放器打开" }).click();
  expect(invoked).toEqual([{ command: "open_file_with_system", path: "/workspace/movie.mkv" }]);
});

test("covers edge cases: large diff truncation, diff without hunks, JSON pagination, invalid Mermaid, Markdown links, local media errors, and corrupt PDF sourcePath", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.addInitScript(() => {
    window.open = (() => null) as typeof window.open;
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const { conversation } = await (await request.post("/api/agents", {
    data: { name: "边界回归助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN" },
  })).json();

  const hugeDiff = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2050 +1,2050 @@",
    ...Array.from({ length: 2050 }, (_, i) => `+line ${i + 1}`),
  ].join("\n");
  const plainDiff = "just notes without hunks\n";
  const bigJson = JSON.stringify(Array.from({ length: 210 }, (_, i) => ({ id: i })));
  const edgeMd = [
    "# 边界文档",
    "",
    "## 带 `code` 的标题",
    "",
    "##### Level 5 Heading",
    "",
    "相对引用：[规范](./docs/spec.md#L3) · [/workspace/root.ts](/workspace/root.ts) · [尖括号](<file:///workspace/all.ts>)",
    "",
    "外链：[外部文档](https://example.org/docs) · [`代码外链`](https://example.org/code) · [本地服务](http://127.0.0.1:4173/)",
    "",
    "```",
    "plain fence without lang",
    "```",
    "",
    "```mermaid",
    "not valid mermaid %%%",
    "```",
  ].join("\n");
  const longCode = Array.from({ length: 580 }, (_, i) => `const c${i} = ${i};`).join("\n");
  const singlePdf = buildSinglePagePdf();

  await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.messages.push({
      id: crypto.randomUUID(),
      conversationId: conversation.id,
      role: "assistant",
      content: [
        "[huge.diff](file:///workspace/huge.diff)",
        "[plain.diff](file:///workspace/plain.diff)",
        "[big.json](file:///workspace/big.json)",
        "[empty.csv](file:///workspace/empty.csv)",
        "[edge.md](file:///workspace/edge.md)",
        "[edge-src](file:///workspace/edge.md#L2)",
        "[all.ts](file:///workspace/all.ts)",
        "[bad.pdf](file:///workspace/bad.pdf)",
        "[single.pdf](file:///workspace/single.pdf)",
        "[broken.svg](file:///workspace/broken.svg)",
        "[no-xmlns.svg](file:///workspace/no-xmlns.svg)",
        "[bad.html](file:///workspace/bad.html)",
        "[server-err.ts](file:///workspace/server-err.ts)",
        "[denied.mp4](file:///workspace/denied.mp4)",
        "[missing.mp4](file:///workspace/missing.mp4)",
      ].join(" · "),
      artifacts: [],
      createdAt: new Date().toISOString(),
    });
    await route.fulfill({ response, json: data });
  });

  await page.route("**/api/message-files/streams**", (route) => {
    const body = route.request().postDataJSON() as { url?: string } | null;
    if (body?.url?.includes("denied.mp4")) {
      return route.fulfill({ status: 403, json: { message: "Stream access denied" } });
    }
    return route.fulfill({ status: 404, json: { message: "Stream missing" } });
  });

  await page.route("**/api/message-files*", (route) => {
    const { url } = route.request().postDataJSON() as { url: string };
    if (url.includes("server-err.ts")) {
      return route.fulfill({ status: 500, json: { message: "Internal preview error" } });
    }
    const name = url.split("/").at(-1)!.split("#")[0];
    const mimeType = name.endsWith(".pdf") ? "application/pdf"
      : name.endsWith(".svg") ? "image/svg+xml"
      : name.endsWith(".html") ? "text/html"
      : name.endsWith(".json") ? "application/json"
      : name.endsWith(".csv") ? "text/csv"
      : name.endsWith(".diff") ? "text/x-diff"
      : name.endsWith(".md") ? "text/markdown"
      : "text/plain";
    return route.fulfill({ json: { id: `edge-${name}`, name, mimeType } });
  });

  await page.route("**/api/artifacts/edge-*?encoding=base64", (route) => {
    const url = route.request().url();
    if (url.includes("single.pdf")) {
      return route.fulfill({ json: { content: singlePdf.toString("base64") } });
    }
    const text = url.includes("huge.diff") ? hugeDiff
      : url.includes("plain.diff") ? plainDiff
      : url.includes("big.json") ? bigJson
      : url.includes("empty.csv") ? ""
      : url.includes("edge.md") ? edgeMd
      : url.includes("all.ts") ? longCode
      : url.includes("broken.svg") ? "<svg><unclosed"
      : url.includes("no-xmlns.svg") ? '<svg width="40" height="40"><rect width="40" height="40" fill="#1d8cff"/></svg>'
      : url.includes("bad.html") ? "<h1>Edge HTML</h1>"
      : "corrupt-pdf-bytes";
    return route.fulfill({ json: { content: Buffer.from(text).toString("base64") } });
  });

  await page.goto(`/#chat/${conversation.id}`);

  // 1. Huge diff truncation notice
  await page.getByRole("button", { name: "huge.diff" }).click();
  await expect(page.getByRole("region", { name: "huge.diff" }).locator(".preview-notice-banner")).toContainText("2000 行");
  await page.keyboard.press("Escape");

  // 2. Plain diff without hunks defaults to source
  await page.getByRole("button", { name: "plain.diff" }).click();
  await expect(page.getByRole("region", { name: "plain.diff" }).locator("pre.preview-code")).toContainText("without hunks");
  await page.keyboard.press("Escape");

  // 3. JSON array pagination (>200 items -> Show more) & empty CSV
  await page.getByRole("button", { name: "big.json" }).click();
  const bigJsonPane = page.getByRole("region", { name: "big.json" });
  await bigJsonPane.getByRole("button", { name: /显示更多/u }).click();
  await expect(bigJsonPane.locator(".json-node")).toHaveCount(421);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "empty.csv" }).click();
  await expect(page.getByRole("region", { name: "empty.csv" }).locator("tbody tr")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // 4. Markdown edge cases: relative chip keyboard copy, external link click, invalid Mermaid fallback, inline web trigger
  await page.getByRole("button", { name: "edge.md" }).click();
  const mdPane = page.getByRole("region", { name: "edge.md" });
  await expect(mdPane.locator(".mermaid-error-box")).toBeVisible({ timeout: 15000 });
  const relChip = mdPane.locator("span.markdown-file-reference", { hasText: "规范" });
  await relChip.focus();
  await relChip.press("Enter");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("./docs/spec.md#L3");
  await relChip.press(" ");
  await mdPane.getByRole("link", { name: "外部文档" }).click();
  await mdPane.getByRole("button", { name: /在沙箱预览打开: 本地服务/u }).click();
  await expect(page.getByRole("region", { name: "本地服务" }).locator("iframe.preview-sandbox-frame")).toBeVisible();
  await page.getByRole("region", { name: "本地服务" }).getByRole("button", { name: "后退" }).click();
  await expect(page.getByRole("region", { name: "edge.md" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 4b. Markdown with line anchor opens directly in source mode.
  await page.getByRole("button", { name: "edge-src" }).click();
  await expect(page.getByRole("region", { name: "edge.md" }).locator("pre.preview-code")).toBeVisible();
  await page.keyboard.press("Escape");

  // 4c. Broken SVG fallback, SVG missing xmlns, single-page PDF without outline, HTTP 500 message-file error.
  await page.getByRole("button", { name: "broken.svg" }).click();
  await expect(page.getByRole("region", { name: "broken.svg" }).getByRole("alert")).toContainText("无法渲染该 SVG");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "no-xmlns.svg" }).click();
  await expect(page.getByRole("region", { name: "no-xmlns.svg" }).locator("img.preview-svg-img")).toHaveJSProperty("naturalWidth", 40);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "single.pdf" }).click();
  const singlePdfPane = page.getByRole("region", { name: "single.pdf" });
  await expect.poll(async () => (await singlePdfPane.locator("canvas.preview-pdf-canvas").boundingBox())?.width ?? 0, { timeout: 15000 }).toBeGreaterThan(100);
  await expect(singlePdfPane.getByRole("button", { name: "目录" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "server-err.ts" }).click();
  await expect(page.getByText("Internal preview error")).toBeVisible();

  // 5. Code viewer Show all + search input Cmd+F + close button
  await page.getByRole("button", { name: "all.ts" }).click();
  const codePane = page.getByRole("region", { name: "all.ts" });
  await codePane.getByRole("button", { name: "显示全部" }).click();
  await expect(codePane.locator(".preview-chunk-footer")).toHaveCount(0);
  await codePane.getByRole("button", { name: "页内搜索" }).click();
  const box = codePane.getByRole("searchbox", { name: "搜索代码" });
  await box.fill("c10");
  await page.keyboard.press("ControlOrMeta+f");
  await codePane.getByRole("button", { name: "关闭搜索" }).click();
  await page.keyboard.press("Escape");

  // 6. Corrupt PDF with sourcePath shows system-open action button (disabled in browser)
  await page.getByRole("button", { name: "bad.pdf" }).click();
  await expect(page.getByRole("region", { name: "bad.pdf" }).getByRole("button", { name: "用系统默认应用打开" })).toBeDisabled();
  await page.keyboard.press("Escape");

  // 7. Local HTML with sourcePath shows external browser button (disabled in browser)
  await page.getByRole("button", { name: "bad.html" }).click();
  await expect(page.getByRole("region", { name: "bad.html" }).getByRole("button", { name: "在外部浏览器打开" })).toBeDisabled();
  await page.keyboard.press("Escape");

  // 8. Local media stream 403 / 404 error panels with copy path
  await page.getByRole("button", { name: "denied.mp4" }).click();
  await expect(page.getByRole("region", { name: "denied.mp4" }).getByRole("alert")).toHaveText("无权预览此文件");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "missing.mp4" }).click();
  await expect(page.getByRole("region", { name: "missing.mp4" }).getByRole("alert")).toHaveText("未找到文件");
  await page.keyboard.press("Escape");
});
