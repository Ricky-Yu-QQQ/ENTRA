import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Check, ChevronDown, ChevronRight, Code, Copy, FoldVertical, List } from "../icons";
import { t } from "../preferences";
import { copyText } from "../ui";
import { CodeViewerView } from "./code-viewer";
import { isJsonFile, type PreviewViewerContext, type PreviewViewerPlugin } from "./types";

const MAX_JSON_CHILDREN = 200;

export type ParsedJsonDocument =
  | { ok: true; value: unknown; formatted: string; isLines: boolean }
  | { ok: false; error: string };

export function parseJsonDocument(source: string, name: string): ParsedJsonDocument {
  const isLines = /\.(?:jsonl|ndjson)$/iu.test(name);
  try {
    const value = isLines
      ? source.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line))
      : JSON.parse(source);
    return { ok: true, value, formatted: JSON.stringify(value, null, 2), isLines };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatJsonPath(segments: (string | number)[]): string {
  let out = "$";
  for (const seg of segments) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

function serializeJsonValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  return JSON.stringify(value, null, 2);
}

interface ExpandCommand {
  state: "default" | "expand" | "collapse";
  seq: number;
}

const PRIMITIVE_CLASSES: Record<string, string> = {
  string: "json-string",
  number: "json-number",
  boolean: "json-boolean",
};

function JsonTreeNode(p: {
  label?: string | number;
  value: unknown;
  path: (string | number)[];
  depth: number;
  command: () => ExpandCommand;
  report(error: unknown): void;
}) {
  const isArray = () => Array.isArray(p.value);
  const isObject = () => p.value !== null && typeof p.value === "object" && !isArray();
  const isContainer = () => isArray() || isObject();
  const entries = createMemo<[string | number, unknown][]>(() => {
    if (isArray()) return (p.value as unknown[]).map((v, i) => [i, v]);
    if (isObject()) return Object.entries(p.value as Record<string, unknown>);
    return [];
  });

  const [expanded, setExpanded] = createSignal(p.depth <= 2);
  const [limit, setLimit] = createSignal(MAX_JSON_CHILDREN);
  const [copiedKind, setCopiedKind] = createSignal<"path" | "value">();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seenSeq = 0;

  createEffect(() => {
    const cmd = p.command();
    if (cmd.seq === seenSeq) return;
    seenSeq = cmd.seq;
    if (cmd.state === "expand") setExpanded(true);
    else if (cmd.state === "collapse") setExpanded(p.depth === 0);
  });

  onCleanup(() => { if (timer) clearTimeout(timer); });

  function triggerCopy(kind: "path" | "value") {
    const text = kind === "path" ? formatJsonPath(p.path) : serializeJsonValue(p.value);
    void copyText(text).then(() => {
      if (timer) clearTimeout(timer);
      setCopiedKind(kind);
      timer = setTimeout(() => setCopiedKind(undefined), 1500);
    }, p.report);
  }

  const keyDisplay = () => {
    if (p.label === undefined) return undefined;
    return typeof p.label === "number" ? String(p.label) : p.label;
  };

  const summary = () => {
    if (isArray()) return `[${entries().length}]`;
    if (isObject()) return `{${entries().length}}`;
    return "";
  };

  const primitiveClass = () => (p.value === null ? "json-null" : PRIMITIVE_CLASSES[typeof p.value] ?? "");

  const primitiveText = () => (typeof p.value === "string" ? JSON.stringify(p.value) : String(p.value));

  return (
    <div class="json-node" data-json-path={formatJsonPath(p.path)}>
      <div class="json-row">
        <Show when={isContainer()} fallback={<span class="json-toggle-spacer" aria-hidden="true" />}>
          <button
            type="button"
            class="json-toggle"
            aria-expanded={expanded()}
            aria-label={expanded() ? t("折叠节点", "Collapse node") : t("展开节点", "Expand node")}
            onClick={() => setExpanded((v) => !v)}
          >
            <Show when={expanded()} fallback={<ChevronRight size={13} aria-hidden="true" />}>
              <ChevronDown size={13} aria-hidden="true" />
            </Show>
          </button>
        </Show>

        <Show when={keyDisplay() !== undefined}>
          <span class="json-key">{keyDisplay()}</span>
          <span class="json-colon">:</span>
        </Show>

        <Show
          when={isContainer()}
          fallback={<span class={`json-value ${primitiveClass()}`}>{primitiveText()}</span>}
        >
          <span class="json-summary">{summary()}</span>
        </Show>

        <span class="json-row-actions">
          <button
            type="button"
            class="json-action-btn"
            aria-label={t(`复制路径 ${formatJsonPath(p.path)}`, `Copy path ${formatJsonPath(p.path)}`)}
            onClick={() => triggerCopy("path")}
          >
            <Show when={copiedKind() === "path"} fallback={<Copy size={11} aria-hidden="true" />}>
              <Check size={11} aria-hidden="true" />
            </Show>
            <span>{copiedKind() === "path" ? t("已复制", "Copied") : t("路径", "Path")}</span>
          </button>
          <button
            type="button"
            class="json-action-btn"
            aria-label={t(`复制值 ${formatJsonPath(p.path)}`, `Copy value ${formatJsonPath(p.path)}`)}
            onClick={() => triggerCopy("value")}
          >
            <Show when={copiedKind() === "value"} fallback={<Copy size={11} aria-hidden="true" />}>
              <Check size={11} aria-hidden="true" />
            </Show>
            <span>{copiedKind() === "value" ? t("已复制", "Copied") : t("值", "Value")}</span>
          </button>
        </span>
      </div>

      <Show when={isContainer() && expanded()}>
        <div class="json-children">
          <For each={entries().slice(0, limit())}>
            {([childKey, childValue]) => (
              <JsonTreeNode
                label={childKey}
                value={childValue}
                path={[...p.path, childKey]}
                depth={p.depth + 1}
                command={p.command}
                report={p.report}
              />
            )}
          </For>
          <Show when={entries().length > limit()}>
            <button type="button" class="json-more-btn" onClick={() => setLimit((n) => n + MAX_JSON_CHILDREN)}>
              {t(`显示更多（剩余 ${entries().length - limit()} 项）`, `Show more (${entries().length - limit()} remaining)`)}
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function JsonViewerContent(p: { ctx: PreviewViewerContext }) {
  const raw = () => p.ctx.loaded.text ?? "";
  const parsed = createMemo(() => parseJsonDocument(raw(), p.ctx.entry.name));
  const [viewMode, setViewMode] = createSignal<"tree" | "source">(
    p.ctx.entry.lineRange || !parsed().ok ? "source" : "tree",
  );
  const [command, setCommand] = createSignal<ExpandCommand>({ state: "default", seq: 0 });

  const displaySource = () => {
    const result = parsed();
    return result.ok ? result.formatted : raw();
  };

  createEffect(() => {
    const result = parsed();
    const mode = viewMode();
    p.ctx.setHeaderControls({
      extraMeta: result.ok && result.isLines ? t("JSON Lines", "JSON Lines") : undefined,
      copyText: () => displaySource(),
      copyLabel: t("复制 JSON", "Copy JSON"),
      modeSwitch: (
        <div class="right-pane-segmented" role="group" aria-label={t("JSON 视图", "JSON view")}>
          <button
            type="button"
            disabled={!result.ok}
            aria-pressed={mode === "tree"}
            onClick={() => setViewMode("tree")}
          >
            <List size={13} aria-hidden="true" />
            <span>{t("树视图", "Tree")}</span>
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

  return (
    <Show
      when={parsed().ok && viewMode() === "tree"}
      fallback={
        <div class="preview-json-source-wrap">
          <Show when={!parsed().ok}>
            <div class="preview-notice-banner is-error" role="alert">
              {t("JSON 解析失败，已回退到源码视图：", "Invalid JSON. Falling back to source: ")}
              {(parsed() as { ok: false; error: string }).error}
            </div>
          </Show>
          <CodeViewerView
            text={displaySource()}
            name={p.ctx.entry.name}
            language="json"
            lineRange={p.ctx.entry.lineRange}
            insertToDraft={p.ctx.insertToDraft}
            report={p.ctx.report}
          />
        </div>
      }
    >
      <div class="preview-json-shell">
        <div class="preview-json-toolbar">
          <span class="preview-code-lines">
            {Array.isArray((parsed() as { ok: true; value: unknown }).value)
              ? `${((parsed() as { ok: true; value: unknown[] }).value).length} ${t("项", "items")}`
              : typeof (parsed() as { ok: true; value: unknown }).value === "object"
                && (parsed() as { ok: true; value: unknown }).value !== null
                ? `${Object.keys((parsed() as { ok: true; value: Record<string, unknown> }).value).length} ${t("个键", "keys")}`
                : typeof (parsed() as { ok: true; value: unknown }).value}
          </span>
          <div class="preview-code-toolbar-actions">
            <button
              type="button"
              class="preview-code-btn"
              onClick={() => setCommand((c) => ({ state: "expand", seq: c.seq + 1 }))}
            >
              <ChevronDown size={13} aria-hidden="true" />
              <span>{t("全部展开", "Expand all")}</span>
            </button>
            <button
              type="button"
              class="preview-code-btn"
              onClick={() => setCommand((c) => ({ state: "collapse", seq: c.seq + 1 }))}
            >
              <FoldVertical size={13} aria-hidden="true" />
              <span>{t("全部折叠", "Collapse all")}</span>
            </button>
          </div>
        </div>
        <div class="preview-json-tree">
          <JsonTreeNode
            value={(parsed() as { ok: true; value: unknown }).value}
            path={[]}
            depth={0}
            command={command}
            report={p.ctx.report}
          />
        </div>
      </div>
    </Show>
  );
}

export const jsonViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-json",
  mode: "json",
  widthGroup: "document",
  priority: 110,
  matches: (entry, loaded) => isJsonFile(entry.name, entry.mimeType) && loaded?.text !== undefined,
  render: (ctx) => <JsonViewerContent ctx={ctx} />,
};
