import { describe, expect, it } from "vitest";
import {
  artifactStreamPath,
  openFileWithSystem,
  resolveMediaStreamUrl,
  revealFileInManager,
} from "../src/api";
import { formatCodeQuote, truncateDisplayText } from "../src/preview/code-viewer";
import { parseDelimitedTable } from "../src/preview/csv-viewer";
import { pairSplitDiffRows, parseUnifiedDiff } from "../src/preview/diff-viewer";
import { formatJsonPath, parseJsonDocument } from "../src/preview/json-viewer";
import {
  clampPreviewWidth,
  defaultPreviewWidth,
  isDrawerViewport,
  shouldIgnorePreviewShortcut,
} from "../src/preview/layout";
import { extractMarkdownHeadings } from "../src/preview/markdown-viewer";
import { formatMediaTime } from "../src/preview/media-viewer";
import { sanitizeMermaidSvg } from "../src/preview/mermaid-renderer";
import {
  detectPreviewMode,
  isMediaFileUrl,
  registerPreviewViewer,
  resolvePreviewViewer,
  unregisterPreviewViewer,
  widthGroupForMode,
  type PreviewEntry,
} from "../src/preview/types";
import "../src/preview/index";
import { webReaderErrorCopy } from "../src/preview/web-reader-viewer";
import {
  isLocalSandboxUrl,
  isSafeHttpUrl,
  looksLikeBinary,
  sanitizeSvgMarkup,
  webPreviewTriggerHtml,
} from "../src/preview/web-utils";

const sampleUuid = "123e4567-e89b-42d3-a456-426614174000";

describe("preview API media URL resolution and browser fallbacks", () => {
  it("validates UUID stream paths and selects platform-appropriate Tauri origins", () => {
    const artifactPath = artifactStreamPath(sampleUuid.toUpperCase());
    expect(artifactPath).toBe(`/api/artifacts/${sampleUuid}`);
    expect(artifactStreamPath("not-a-uuid")).toBeNull();
    expect(artifactStreamPath(`${"a".repeat(64)}~${sampleUuid}`)).toBeNull();

    expect(resolveMediaStreamUrl(artifactPath!, { native: false })).toBe(artifactPath);
    expect(resolveMediaStreamUrl(artifactPath!, { native: true, platform: "MacIntel" })).toBe(
      `entra-media://localhost${artifactPath}`,
    );
    expect(resolveMediaStreamUrl(artifactPath!, { native: true, platform: "Linux x86_64" })).toBe(
      `entra-media://localhost${artifactPath}`,
    );
    expect(resolveMediaStreamUrl(artifactPath!, { native: true, platform: "Win32" })).toBe(
      `http://entra-media.localhost${artifactPath}`,
    );

    const streamPath = `/api/message-files/streams/${sampleUuid}`;
    expect(resolveMediaStreamUrl(streamPath, { native: true, platform: "MacIntel" })).toBe(
      `entra-media://localhost${streamPath}`,
    );

    for (const invalid of [
      `${artifactPath}?token=secret`,
      `${artifactPath}#frag`,
      "/api/artifacts/../secret",
      "/api/artifacts\\test",
      "/api/other/123e4567-e89b-42d3-a456-426614174000",
      "https://evil.example/api/artifacts/123e4567-e89b-42d3-a456-426614174000",
    ]) {
      expect(resolveMediaStreamUrl(invalid, { native: true, platform: "MacIntel" }), invalid).toBeNull();
    }
  });

  it("gracefully rejects local shell actions in browser environment", async () => {
    await expect(openFileWithSystem("/tmp/demo.txt")).rejects.toThrow();
    await expect(revealFileInManager("/tmp/demo.txt")).rejects.toThrow();
  });
});

describe("RightPane layout, clamping, and shortcut isolation", () => {
  it("computes default width and enforces 360px min, 65% max, and >=420px chat floor", () => {
    expect(defaultPreviewWidth(1000)).toBe(480);
    expect(defaultPreviewWidth(1200)).toBe(504);
    expect(defaultPreviewWidth(1600)).toBe(560);

    expect(clampPreviewWidth(200, 1200, 944)).toBe(360);
    expect(clampPreviewWidth(900, 1200, 944)).toBe(524);
    expect(clampPreviewWidth(2000, 1440, 1184)).toBe(764);
    expect(clampPreviewWidth(2000, 1200, 2000)).toBe(780);

    expect(isDrawerViewport(959)).toBe(true);
    expect(isDrawerViewport(960)).toBe(false);
  });

  it("ignores preview shortcuts when composing, defaultPrevented, inside inputs, or with an open dialog", () => {
    const fakeDoc = (hasDialog: boolean, activeClosest: boolean) => ({
      querySelector: (selector: string) => (selector === "dialog[open]" && hasDialog ? {} : null),
      activeElement: { closest: () => (activeClosest ? {} : null) },
    }) as unknown as Document;

    const base = {
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      target: { closest: () => null },
    } as unknown as KeyboardEvent;

    expect(shouldIgnorePreviewShortcut(base, fakeDoc(false, false))).toBe(false);
    expect(shouldIgnorePreviewShortcut({ ...base, defaultPrevented: true } as KeyboardEvent, fakeDoc(false, false))).toBe(true);
    expect(shouldIgnorePreviewShortcut({ ...base, isComposing: true } as KeyboardEvent, fakeDoc(false, false))).toBe(true);
    expect(shouldIgnorePreviewShortcut({ ...base, keyCode: 229 } as KeyboardEvent, fakeDoc(false, false))).toBe(true);
    expect(shouldIgnorePreviewShortcut(base, fakeDoc(true, false))).toBe(true);
    expect(shouldIgnorePreviewShortcut(base, fakeDoc(false, true))).toBe(true);
    expect(shouldIgnorePreviewShortcut({ ...base, target: { closest: () => ({}) } } as unknown as KeyboardEvent, fakeDoc(false, false))).toBe(true);
  });
});

describe("preview viewer detection and plugin registry", () => {
  it("classifies file modes and width groups consistently", () => {
    expect(detectPreviewMode("photo.png", "image/png")).toBe("image");
    expect(detectPreviewMode("guide.md", "text/markdown")).toBe("markdown");
    expect(detectPreviewMode("patch.diff", "text/plain")).toBe("diff");
    expect(detectPreviewMode("data.json", "application/json")).toBe("json");
    expect(detectPreviewMode("rows.csv", "text/csv")).toBe("csv");
    expect(detectPreviewMode("icon.svg", "image/svg+xml")).toBe("svg");
    expect(detectPreviewMode("paper.pdf", "application/pdf")).toBe("pdf");
    expect(detectPreviewMode("clip.mp4", "video/mp4")).toBe("video");
    expect(detectPreviewMode("movie.mkv", "video/x-matroska")).toBe("video");
    expect(detectPreviewMode("voice.wav", "audio/wav")).toBe("audio");
    expect(detectPreviewMode("page.html", "text/html")).toBe("html");
    expect(detectPreviewMode("worker.ts", "text/plain")).toBe("code");
    expect(detectPreviewMode("blob.bin", "application/octet-stream")).toBe("binary");

    expect(isMediaFileUrl("file:///tmp/demo.mp4")).toBe(true);
    expect(isMediaFileUrl("file:///tmp/demo.mp3")).toBe(true);
    expect(isMediaFileUrl("file:///tmp/demo.mkv")).toBe(true);
    expect(isMediaFileUrl("file:///tmp/demo.md")).toBe(false);

    expect(widthGroupForMode("image")).toBe("image");
    expect(widthGroupForMode("video")).toBe("media");
    expect(widthGroupForMode("audio")).toBe("media");
    expect(widthGroupForMode("html")).toBe("web");
    expect(widthGroupForMode("web")).toBe("web");
    expect(widthGroupForMode("markdown")).toBe("document");
    expect(widthGroupForMode("code")).toBe("document");
  });

  it("resolves all built-in Phase 1-3 viewer plugins cleanly", () => {
    const cases: [PreviewEntry, Parameters<typeof resolvePreviewViewer>[1], string][] = [
      [{ key: "1", source: "artifact", name: "a.png", mimeType: "image/png" }, { filename: "a.png", mimeType: "image/png" }, "builtin-image"],
      [{ key: "2", source: "artifact", name: "a.svg", mimeType: "image/svg+xml" }, { filename: "a.svg", mimeType: "image/svg+xml", text: "<svg/>" }, "builtin-svg"],
      [{ key: "3", source: "artifact", name: "a.pdf", mimeType: "application/pdf" }, { filename: "a.pdf", mimeType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) }, "builtin-pdf"],
      [{ key: "4", source: "artifact", name: "a.mp4", mimeType: "video/mp4" }, { filename: "a.mp4", mimeType: "video/mp4", mediaUrl: "/api/artifacts/1" }, "builtin-video"],
      [{ key: "5", source: "artifact", name: "a.wav", mimeType: "audio/wav" }, { filename: "a.wav", mimeType: "audio/wav", mediaUrl: "/api/artifacts/2" }, "builtin-audio"],
      [{ key: "6", source: "web", webKind: "reader", name: "example.com", mimeType: "text/markdown", sourceUrl: "https://example.com" }, { filename: "Doc", mimeType: "text/markdown", article: { url: "https://example.com", finalUrl: "https://example.com", title: "Doc", siteName: null, byline: null, markdown: "# Hi", excerpt: "Hi", truncated: false } }, "builtin-web-reader"],
      [{ key: "7", source: "web", webKind: "sandbox", name: "localhost", mimeType: "text/html", sourceUrl: "http://127.0.0.1:5173/" }, { filename: "localhost", mimeType: "text/html" }, "builtin-html"],
      [{ key: "8", source: "artifact", name: "a.html", mimeType: "text/html" }, { filename: "a.html", mimeType: "text/html", text: "<h1>Hi</h1>" }, "builtin-html"],
      [{ key: "9", source: "artifact", name: "a.diff", mimeType: "text/x-diff" }, { filename: "a.diff", mimeType: "text/x-diff", text: "@@ -1 +1 @@\n-a\n+b" }, "builtin-diff"],
      [{ key: "10", source: "artifact", name: "a.json", mimeType: "application/json" }, { filename: "a.json", mimeType: "application/json", text: "{}" }, "builtin-json"],
      [{ key: "11", source: "artifact", name: "a.csv", mimeType: "text/csv" }, { filename: "a.csv", mimeType: "text/csv", text: "a,b\n1,2" }, "builtin-csv"],
      [{ key: "12", source: "artifact", name: "a.md", mimeType: "text/markdown" }, { filename: "a.md", mimeType: "text/markdown", text: "# Hi" }, "builtin-markdown"],
      [{ key: "13", source: "artifact", name: "a.ts", mimeType: "text/plain" }, { filename: "a.ts", mimeType: "text/plain", text: "const x = 1;" }, "builtin-code"],
      [{ key: "14", source: "artifact", name: "a.bin", mimeType: "application/octet-stream" }, { filename: "a.bin", mimeType: "application/octet-stream", bytes: new Uint8Array([0, 1]) }, "builtin-fallback"],
    ];
    for (const [entry, loaded, expectedId] of cases) {
      expect(resolvePreviewViewer(entry, loaded)?.id, entry.name).toBe(expectedId);
    }
  });

  it("allows higher-priority plugins to override built-in viewers", () => {
    const entry: PreviewEntry = {
      key: "test-diff",
      source: "artifact",
      name: "changes.diff",
      mimeType: "text/x-diff",
    };
    const pluginId = "test-phase2-diff-override";
    registerPreviewViewer({
      id: pluginId,
      mode: "diff",
      widthGroup: "document",
      priority: 500,
      matches: (item) => item.name.endsWith(".diff"),
      render: () => null,
    });
    try {
      expect(resolvePreviewViewer(entry)?.id).toBe(pluginId);
    } finally {
      expect(unregisterPreviewViewer(pluginId)).toBe(true);
    }
  });
});

describe("web, security, code, structured viewer, and media helpers", () => {
  it("validates external http(s) and local sandbox URLs strictly", () => {
    expect(isSafeHttpUrl("https://example.com/article")).toBe(true);
    expect(isSafeHttpUrl("http://127.0.0.1:5173/")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("https://user:pass@example.com/")).toBe(false);

    expect(isLocalSandboxUrl("http://localhost:3000/app")).toBe(true);
    expect(isLocalSandboxUrl("http://127.0.0.1:8080/")).toBe(true);
    expect(isLocalSandboxUrl("https://localhost:3000/")).toBe(false);
    expect(isLocalSandboxUrl("http://example.com/")).toBe(false);
    expect(isLocalSandboxUrl("http://user@127.0.0.1:3000/")).toBe(false);

    expect(webPreviewTriggerHtml("http://127.0.0.1:5173/", "Dev")).toContain('data-web-kind="sandbox"');
    expect(webPreviewTriggerHtml("https://example.com/a", "Docs")).toContain('data-web-kind="reader"');
    expect(webPreviewTriggerHtml("javascript:alert(1)", "Bad")).toBe("");
  });

  it("detects binary payloads safely including NUL and dense control bytes", () => {
    expect(looksLikeBinary(new TextEncoder().encode("export const x = 1;\n"))).toBe(false);
    expect(looksLikeBinary(new Uint8Array([0x61, 0x00, 0x62]))).toBe(true);
    expect(looksLikeBinary(new Uint8Array([1, 2, 3, 4, 5, 65]))).toBe(true);
    expect(looksLikeBinary(new Uint8Array())).toBe(false);
  });

  it("formats code quotes with safe fence lengths and truncates oversized text", () => {
    expect(formatCodeQuote("worker.ts", "typescript", 10, 10, "const x = 1;")).toBe(
      "`worker.ts` (L10)\n```typescript\nconst x = 1;\n```",
    );
    expect(formatCodeQuote("doc.md", "markdown", 10, 12, "```ts\nx\n```")).toContain("````markdown");
    const truncated = truncateDisplayText("line\n".repeat(30), 40);
    expect(truncated.truncated).toBe(true);
    expect(truncated.totalBytes).toBe(150);
  });

  it("parses unified diffs and pairs split rows accurately", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
    ].join("\n");
    const parsed = parseUnifiedDiff(patch);
    expect(parsed.hasHunks).toBe(true);
    expect(parsed.additions).toBe(1);
    expect(parsed.deletions).toBe(1);
    expect(parsed.files).toHaveLength(1);
    const split = pairSplitDiffRows(parsed.files[0].hunks[0].lines);
    expect(split).toHaveLength(3);
    expect(split[1].left?.kind).toBe("del");
    expect(split[1].right?.kind).toBe("add");
  });

  it("parses JSON / JSONL documents and formats JSON paths", () => {
    expect(parseJsonDocument('{"retries":3}', "cfg.json")).toMatchObject({ ok: true, isLines: false });
    expect(parseJsonDocument('{"a":1}\n{"a":2}\n', "rows.jsonl")).toMatchObject({ ok: true, isLines: true });
    expect(parseJsonDocument("{bad", "bad.json").ok).toBe(false);
    expect(formatJsonPath([])).toBe("$");
    expect(formatJsonPath(["config", "retries"])).toBe("$.config.retries");
    expect(formatJsonPath(["items", 0, "bad key"])).toBe('$.items[0]["bad key"]');
  });

  it("parses CSV/TSV with quoted fields, escaped quotes, newlines, and row truncation", () => {
    const csv = 'name,note\n"Alice","hello, ""world"""\n"Bob","line1\nline2"\n';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.headers).toEqual(["name", "note"]);
    expect(parsed.rows).toEqual([
      ["Alice", 'hello, "world"'],
      ["Bob", "line1\nline2"],
    ]);
    const tsv = parseDelimitedTable("a\tb\n1\t2", "\t");
    expect(tsv.rows).toEqual([["1", "2"]]);
    const big = ["id", ...Array.from({ length: 10 }, (_, i) => String(i))].join("\n");
    const capped = parseDelimitedTable(big, ",", 5);
    expect(capped.truncated).toBe(true);
    expect(capped.totalRows).toBe(10);
    expect(capped.rows).toHaveLength(5);
  });

  it("formats media timestamps and maps web reader error codes", () => {
    expect(formatMediaTime(NaN)).toBe("0:00");
    expect(formatMediaTime(65)).toBe("1:05");
    expect(formatMediaTime(3661)).toBe("1:01:01");

    for (const code of [
      "login_required",
      "anti_bot_blocked",
      "unextractable_content",
      "blocked_address",
      "unsupported_content_type",
      "response_too_large",
      "timeout",
      "too_many_redirects",
      "too_many_requests",
      "invalid_url",
      "fetch_failed",
    ]) {
      const copy = webReaderErrorCopy(code);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.detail.length).toBeGreaterThan(0);
    }
  });
});

describe("Markdown TOC extraction and SVG sanitization", () => {
  it("extracts h1-h4 headings while ignoring fenced code blocks", () => {
    const md = [
      "# Title",
      "## Section `One`",
      "```markdown",
      "# Not a heading",
      "```",
      "### Subheading",
      "#### Deep",
      "##### Ignored level 5",
    ].join("\n");
    expect(extractMarkdownHeadings(md)).toEqual([
      { id: "md-h-0", level: 1, text: "Title" },
      { id: "md-h-1", level: 2, text: "Section One" },
      { id: "md-h-2", level: 3, text: "Subheading" },
      { id: "md-h-3", level: 4, text: "Deep" },
    ]);
  });

  it("strips scripts, foreignObject, inline event handlers, and javascript URIs from SVG output", () => {
    const dirty = [
      '<svg viewBox="0 0 100 100" onclick="alert(1)">',
      '<script>alert("xss")</script>',
      "<foreignObject><div>bad</div></foreignObject>",
      '<a href="javascript:alert(2)" onload="evil()"><text>Safe</text></a>',
      '<rect width="10" height="10"/>',
      "</svg>",
    ].join("");
    for (const safe of [sanitizeMermaidSvg(dirty), sanitizeSvgMarkup(dirty)]) {
      expect(safe).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(safe).not.toMatch(/<script/iu);
      expect(safe).not.toMatch(/<foreignObject/iu);
      expect(safe).not.toMatch(/onclick=/iu);
      expect(safe).not.toMatch(/onload=/iu);
      expect(safe).not.toMatch(/javascript:/iu);
      expect(safe).toContain("<text>Safe</text>");
    }
  });
});
