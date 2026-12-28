import { describe, expect, it } from "vitest";
import {
  artifactStreamPath,
  openFileWithSystem,
  resolveMediaStreamUrl,
  revealFileInManager,
} from "../src/api";
import {
  clampPreviewWidth,
  defaultPreviewWidth,
  isDrawerViewport,
  shouldIgnorePreviewShortcut,
} from "../src/preview/layout";
import { extractMarkdownHeadings } from "../src/preview/markdown-viewer";
import { sanitizeMermaidSvg } from "../src/preview/mermaid-renderer";
import {
  detectPreviewMode,
  registerPreviewViewer,
  resolvePreviewViewer,
  unregisterPreviewViewer,
  widthGroupForMode,
  type PreviewEntry,
} from "../src/preview/types";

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
    expect(clampPreviewWidth(900, 1200, 944)).toBe(524); // 944 - 420 = 524 <= 780 (65%)
    expect(clampPreviewWidth(2000, 1440, 1184)).toBe(764); // 1184 - 420 = 764
    expect(clampPreviewWidth(2000, 1200, 2000)).toBe(780); // 1200 * 0.65 = 780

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
    expect(detectPreviewMode("voice.wav", "audio/wav")).toBe("audio");
    expect(detectPreviewMode("page.html", "text/html")).toBe("html");
    expect(detectPreviewMode("worker.ts", "text/plain")).toBe("code");
    expect(detectPreviewMode("blob.bin", "application/octet-stream")).toBe("binary");

    expect(widthGroupForMode("image")).toBe("image");
    expect(widthGroupForMode("video")).toBe("media");
    expect(widthGroupForMode("audio")).toBe("media");
    expect(widthGroupForMode("html")).toBe("web");
    expect(widthGroupForMode("web")).toBe("web");
    expect(widthGroupForMode("markdown")).toBe("document");
    expect(widthGroupForMode("code")).toBe("document");
  });

  it("allows higher-priority Phase 2 plugins to override fallback viewers", () => {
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

describe("Markdown TOC extraction and Mermaid SVG sanitization", () => {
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
      '<foreignObject><div>bad</div></foreignObject>',
      '<a href="javascript:alert(2)" onload="evil()"><text>Safe</text></a>',
      '<rect width="10" height="10"/>',
      "</svg>",
    ].join("");
    const safe = sanitizeMermaidSvg(dirty);
    expect(safe).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(safe).not.toMatch(/<script/iu);
    expect(safe).not.toMatch(/<foreignObject/iu);
    expect(safe).not.toMatch(/onclick=/iu);
    expect(safe).not.toMatch(/onload=/iu);
    expect(safe).not.toMatch(/javascript:/iu);
    expect(safe).toContain("<text>Safe</text>");
  });
});
