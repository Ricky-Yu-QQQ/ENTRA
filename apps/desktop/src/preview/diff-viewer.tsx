import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { Code, Columns2, List } from "../icons";
import { t } from "../preferences";
import { CodeViewerView } from "./code-viewer";
import { isDiffFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

export const MAX_DIFF_ROWS = 2000;

export interface DiffLine {
  kind: "context" | "add" | "del" | "meta";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  header: string;
  oldPath: string;
  newPath: string;
  hunks: DiffHunk[];
}

export interface SplitDiffRow {
  left?: DiffLine;
  right?: DiffLine;
  meta?: DiffLine;
}

export function parseUnifiedDiff(source: string): {
  files: DiffFile[];
  additions: number;
  deletions: number;
  hasHunks: boolean;
} {
  const rawLines = source.replace(/\r\n?/gu, "\n").split("\n");
  const files: DiffFile[] = [];
  let currentFile: DiffFile | undefined;
  let currentHunk: DiffHunk | undefined;
  let oldNum = 0;
  let newNum = 0;
  let additions = 0;
  let deletions = 0;
  let hasHunks = false;

  const ensureFile = () => {
    if (!currentFile) {
      currentFile = { header: "", oldPath: "", newPath: "", hunks: [] };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      currentFile = { header: line, oldPath: "", newPath: "", hunks: [] };
      currentHunk = undefined;
      files.push(currentFile);
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
      if (match) {
        currentFile.oldPath = match[1];
        currentFile.newPath = match[2];
      }
      continue;
    }
    if (line.startsWith("--- ") && !currentHunk) {
      ensureFile().oldPath = line.slice(4).replace(/^a\//u, "");
      continue;
    }
    if (line.startsWith("+++ ") && !currentHunk) {
      ensureFile().newPath = line.slice(4).replace(/^b\//u, "");
      continue;
    }
    const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/u.exec(line);
    if (hunkMatch) {
      hasHunks = true;
      oldNum = Number.parseInt(hunkMatch[1], 10);
      newNum = Number.parseInt(hunkMatch[2], 10);
      currentHunk = { header: line, lines: [] };
      ensureFile().hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith("+")) {
      additions++;
      currentHunk.lines.push({ kind: "add", newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      deletions++;
      currentHunk.lines.push({ kind: "del", oldLine: oldNum++, text: line.slice(1) });
    } else if (line.startsWith("\\")) {
      currentHunk.lines.push({ kind: "meta", text: line });
    } else {
      currentHunk.lines.push({
        kind: "context",
        oldLine: oldNum++,
        newLine: newNum++,
        text: line.startsWith(" ") ? line.slice(1) : line,
      });
    }
  }
  return { files, additions, deletions, hasHunks };
}

export function pairSplitDiffRows(lines: DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }
    if (line.kind === "meta") {
      rows.push({ meta: line });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++]);
    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k++) {
      rows.push({ left: dels[k], right: adds[k] });
    }
  }
  return rows;
}

function DiffViewerContent(p: { ctx: PreviewViewerContext }) {
  const text = () => p.ctx.loaded.text ?? "";
  const parsed = createMemo(() => parseUnifiedDiff(text()));
  const [viewMode, setViewMode] = createSignal<"unified" | "split" | "source">(
    p.ctx.entry.lineRange || !parsed().hasHunks ? "source" : "unified",
  );

  const limitedFiles = createMemo(() => {
    let remaining = MAX_DIFF_ROWS;
    let truncated = false;
    const files = parsed().files.map((file) => {
      const hunks = file.hunks.map((hunk) => {
        if (remaining <= 0) {
          truncated = true;
          return { ...hunk, lines: [] };
        }
        if (hunk.lines.length > remaining) {
          truncated = true;
          const lines = hunk.lines.slice(0, remaining);
          remaining = 0;
          return { ...hunk, lines };
        }
        remaining -= hunk.lines.length;
        return hunk;
      }).filter((hunk) => hunk.lines.length > 0);
      return { ...file, hunks };
    }).filter((file) => file.hunks.length > 0);
    return { files, truncated };
  });

  createEffect(() => {
    const mode = viewMode();
    const { additions, deletions, hasHunks } = parsed();
    p.ctx.setHeaderControls({
      extraMeta: `+${additions} -${deletions}`,
      copyText: () => text(),
      copyLabel: t("复制 Diff", "Copy diff"),
      modeSwitch: (
        <div class="right-pane-segmented" role="group" aria-label={t("Diff 视图", "Diff view")}>
          <button
            type="button"
            disabled={!hasHunks}
            aria-pressed={mode === "unified"}
            onClick={() => setViewMode("unified")}
          >
            <List size={13} aria-hidden="true" />
            <span>{t("对照", "Unified")}</span>
          </button>
          <button
            type="button"
            disabled={!hasHunks}
            aria-pressed={mode === "split"}
            onClick={() => setViewMode("split")}
          >
            <Columns2 size={13} aria-hidden="true" />
            <span>{t("双栏", "Split")}</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === "source"}
            onClick={() => setViewMode("source")}
          >
            <Code size={13} aria-hidden="true" />
            <span>{t("源码", "Source")}</span>
          </button>
        </div>
      ),
    });
  });

  const fileLabel = (file: DiffFile) =>
    file.newPath && file.oldPath && file.newPath !== file.oldPath
      ? `${file.oldPath} → ${file.newPath}`
      : file.newPath || file.oldPath || file.header || p.ctx.entry.name;

  return (
    <Show
      when={viewMode() !== "source"}
      fallback={
        <CodeViewerView
          text={text()}
          name={p.ctx.entry.name}
          language="diff"
          lineRange={p.ctx.entry.lineRange}
          insertToDraft={p.ctx.insertToDraft}
          report={p.ctx.report}
        />
      }
    >
      <div class="preview-diff-shell">
        <Show when={limitedFiles().truncated}>
          <div class="preview-notice-banner" role="status">
            {t(`差异内容超过 ${MAX_DIFF_ROWS} 行，已截断显示。完整补丁请切换源码或下载查看。`, `Diff exceeds ${MAX_DIFF_ROWS} rows and is truncated.`)}
          </div>
        </Show>
        <div class="preview-diff-scroller">
          <For each={limitedFiles().files}>
            {(file) => (
              <section class="preview-diff-file">
                <header class="preview-diff-file-header">
                  <span>{fileLabel(file)}</span>
                </header>
                <For each={file.hunks}>
                  {(hunk) => (
                    <div class="preview-diff-hunk">
                      <div class="preview-diff-hunk-header">{hunk.header}</div>
                      <Show
                        when={viewMode() === "split"}
                        fallback={
                          <table class="preview-diff-table is-unified">
                            <tbody>
                              <For each={hunk.lines}>
                                {(line) => (
                                  <tr class={`diff-row diff-${line.kind}`}>
                                    <td class="diff-gutter">{line.oldLine ?? ""}</td>
                                    <td class="diff-gutter">{line.newLine ?? ""}</td>
                                    <td class="diff-sign">
                                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                    </td>
                                    <td class="diff-code"><code>{line.text}</code></td>
                                  </tr>
                                )}
                              </For>
                            </tbody>
                          </table>
                        }
                      >
                        <table class="preview-diff-table is-split">
                          <tbody>
                            <For each={pairSplitDiffRows(hunk.lines)}>
                              {(row) => (
                                <Show
                                  when={!row.meta}
                                  fallback={
                                    <tr class="diff-row diff-meta">
                                      <td colSpan={4} class="diff-code"><code>{row.meta!.text}</code></td>
                                    </tr>
                                  }
                                >
                                  <tr class="diff-split-row">
                                    <td class={`diff-gutter diff-${row.left?.kind ?? "empty"}`}>{row.left?.oldLine ?? ""}</td>
                                    <td class={`diff-code diff-${row.left?.kind ?? "empty"}`}><code>{row.left?.text ?? ""}</code></td>
                                    <td class={`diff-gutter diff-${row.right?.kind ?? "empty"}`}>{row.right?.newLine ?? ""}</td>
                                    <td class={`diff-code diff-${row.right?.kind ?? "empty"}`}><code>{row.right?.text ?? ""}</code></td>
                                  </tr>
                                </Show>
                              )}
                            </For>
                          </tbody>
                        </table>
                      </Show>
                    </div>
                  )}
                </For>
              </section>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}

export const diffViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-diff",
  mode: "diff",
  widthGroup: "document",
  priority: 110,
  matches: (entry, loaded) => isDiffFile(entry.name, entry.mimeType) && loaded?.text !== undefined,
  render: (ctx) => <DiffViewerContent ctx={ctx} />,
};
