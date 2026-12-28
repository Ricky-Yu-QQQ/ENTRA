import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { Code, Table } from "../icons";
import { t } from "../preferences";
import { CodeViewerView } from "./code-viewer";
import { isCsvFile, mimeBase, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

export const MAX_CSV_ROWS = 500;

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  columnWidths: number[];
  totalRows: number;
  truncated: boolean;
}

export function parseDelimitedTable(
  source: string,
  delimiter: "," | "\t",
  maxRows = MAX_CSV_ROWS,
): ParsedTable {
  const allRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell.length > 0) || row.length > 1) allRows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.length > 0) || (row.length > 1 && source.length > 0)) {
    allRows.push(row);
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], columnWidths: [], totalRows: 0, truncated: false };
  }
  const headers = allRows[0];
  const dataRows = allRows.slice(1);
  const colCount = Math.max(headers.length, ...dataRows.slice(0, 50).map((r) => r.length));
  const paddedHeaders = Array.from({ length: colCount }, (_, i) => headers[i] ?? `Col ${i + 1}`);
  const sampleRows = dataRows.slice(0, 50);
  const columnWidths = paddedHeaders.map((header, colIdx) => {
    let maxLen = header.length;
    for (const r of sampleRows) {
      const len = (r[colIdx] ?? "").length;
      if (len > maxLen) maxLen = len;
    }
    return Math.max(8, Math.min(34, maxLen + 2));
  });
  const truncated = dataRows.length > maxRows;
  const rows = dataRows.slice(0, maxRows).map((r) =>
    Array.from({ length: colCount }, (_, i) => r[i] ?? ""),
  );
  return {
    headers: paddedHeaders,
    rows,
    columnWidths,
    totalRows: dataRows.length,
    truncated,
  };
}

function CsvViewerContent(p: { ctx: PreviewViewerContext }) {
  const raw = () => p.ctx.loaded.text ?? "";
  const isTsv = () =>
    mimeBase(p.ctx.entry.mimeType) === "text/tab-separated-values" || /\.tsv$/iu.test(p.ctx.entry.name);
  const table = createMemo(() => parseDelimitedTable(raw(), isTsv() ? "\t" : ","));
  const [viewMode, setViewMode] = createSignal<"table" | "source">(p.ctx.entry.lineRange ? "source" : "table");

  createEffect(() => {
    const data = table();
    const mode = viewMode();
    p.ctx.setHeaderControls({
      extraMeta: `${data.totalRows} ${t("行", "rows")} × ${data.headers.length} ${t("列", "cols")}`,
      copyText: () => raw(),
      copyLabel: t("复制表格源码", "Copy table source"),
      modeSwitch: (
        <div class="right-pane-segmented" role="group" aria-label={t("表格视图", "Table view")}>
          <button type="button" aria-pressed={mode === "table"} onClick={() => setViewMode("table")}>
            <Table size={13} aria-hidden="true" />
            <span>{t("表格", "Table")}</span>
          </button>
          <button type="button" aria-pressed={mode === "source"} onClick={() => setViewMode("source")}>
            <Code size={13} aria-hidden="true" />
            <span>{t("源码", "Source")}</span>
          </button>
        </div>
      ),
    });
  });

  return (
    <Show
      when={viewMode() === "table"}
      fallback={
        <CodeViewerView
          text={raw()}
          name={p.ctx.entry.name}
          lineRange={p.ctx.entry.lineRange}
          insertToDraft={p.ctx.insertToDraft}
          report={p.ctx.report}
        />
      }
    >
      <div class="preview-csv-shell">
        <Show when={table().truncated}>
          <div class="preview-notice-banner" role="status">
            {t(
              `已显示前 ${MAX_CSV_ROWS} 行（共 ${table().totalRows} 行），完整数据请下载查看。`,
              `Showing first ${MAX_CSV_ROWS} of ${table().totalRows} rows. Download the file for full data.`,
            )}
          </div>
        </Show>
        <div class="preview-csv-scroller">
          <table class="preview-csv-table">
            <thead>
              <tr>
                <th class="preview-csv-gutter">#</th>
                <For each={table().headers}>
                  {(header, idx) => (
                    <th style={{ "min-width": `${table().columnWidths[idx()] ?? 10}ch` }}>
                      {header}
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <For each={table().rows}>
                {(row, rowIdx) => (
                  <tr>
                    <td class="preview-csv-gutter">{rowIdx() + 1}</td>
                    <For each={row}>
                      {(cell) => <td title={cell.length > 40 ? cell : undefined}>{cell}</td>}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </div>
    </Show>
  );
}

export const csvViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-csv",
  mode: "csv",
  widthGroup: "document",
  priority: 110,
  matches: (entry, loaded) => isCsvFile(entry.name, entry.mimeType) && loaded?.text !== undefined,
  render: (ctx) => <CsvViewerContent ctx={ctx} />,
};
