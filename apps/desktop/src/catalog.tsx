import { For, Show, createMemo, createSignal } from "solid-js";
import { Select } from "./select";
import {
  A2uiComponentTypeSchema,
  type A2uiComponent,
  type A2uiComponentType,
  type A2uiSurface,
} from "@entra/contracts";
import { RotateCcw } from "./icons";
import { t } from "./preferences";
import { StructuredMessage } from "./structured-message";

type Group = "content" | "actions" | "data";
const examples = {
  Text: ["content", "纯文本", "Text block"],
  Markdown: ["content", "富文本", "Formatted text"],
  Card: ["content", "卡片", "Card"],
  Input: ["actions", "输入框", "Text field"],
  Select: ["actions", "选择器", "Choice field"],
  Button: ["actions", "按钮", "Button"],
  Form: ["actions", "表单", "Form"],
  Approval: ["actions", "审批", "Approval"],
  Progress: ["data", "进度", "Progress"],
  Table: ["data", "表格", "Table"],
  Chart: ["data", "图表", "Chart"],
  FileList: ["data", "文件列表", "File list"],
} as const satisfies Record<A2uiComponentType, readonly [Group, string, string]>;
const types = Object.keys(examples) as A2uiComponentType[];
const groups = ["all", "content", "actions", "data"] as const;
const groupLabel = (id: (typeof groups)[number]) =>
  ({
    all: t("全部", "All"),
    content: t("内容与布局", "Content and layout"),
    actions: t("输入与操作", "Inputs and actions"),
    data: t("数据展示", "Data display"),
  })[id];

function sample(type: A2uiComponentType, line: boolean): A2uiSurface {
  const node = (
    id: string,
    type: A2uiComponentType,
    props: A2uiComponent["props"],
    children?: string[],
  ): A2uiComponent => ({ id, type, props, children });
  const choose = {
    name: "channel",
    label: t("发布渠道", "Release channel"),
    options: [
      { value: "preview", label: t("预览版", "Preview") },
      { value: "stable", label: t("稳定版", "Stable") },
    ],
  };
  let nodes: A2uiComponent[];
  switch (type) {
    case "Text":
      nodes = [
        node("root", type, {
          text: t(
            "已完成工作区检查，剩余两项需要跟进。",
            "The workspace check is complete. Two items need follow-up.",
          ),
        }),
      ];
      break;
    case "Markdown":
      nodes = [
        node("root", type, {
          text: t(
            "**检查结果**\n\n已更新 `README.md`，并补齐了首次连接的说明。",
            "**Review results**\n\nUpdated `README.md` with the first-connection steps.",
          ),
        }),
      ];
      break;
    case "Card":
      nodes = [
        node(
          "root",
          type,
          { title: t("发布清单", "Release checklist"), subtitle: t("工作台 · 桌面端", "Workspace · Desktop") },
          ["body"],
        ),
        node("body", "Text", {
          text: t("打包完成后核对版本号和变更记录。", "Check the version and release notes after packaging."),
        }),
      ];
      break;
    case "Button":
      nodes = [node("root", type, { label: t("确认已核对", "Mark reviewed"), actionName: "mark_reviewed" })];
      break;
    case "Input":
      nodes = [
        node("root", type, {
          name: "note",
          label: t("备注", "Note"),
          placeholder: t("填写需要跟进的事项", "Add a follow-up item"),
        }),
      ];
      break;
    case "Select":
      nodes = [node("root", type, { ...choose, initialValue: "preview" })];
      break;
    case "Form":
      nodes = [
        node("root", type, { actionName: "submit_release" }, ["note", "channel", "send"]),
        node("note", "Input", {
          label: t("发布说明", "Release note"),
          name: "note",
          placeholder: t("本次改动…", "What changed?"),
        }),
        node("channel", "Select", choose),
        node("send", "Button", { label: t("提交记录", "Submit record") }),
      ];
      break;
    case "Approval":
      nodes = [
        node("root", type, {
          summary: t(
            "允许助手将检查结果写入本次发布记录？",
            "Allow the assistant to add the results to this release record?",
          ),
        }),
      ];
      break;
    case "Progress":
      nodes = [
        node("root", type, {
          label: t("回归检查", "Regression checks"),
          value: 0.75,
          status: t("已完成 6 / 8 项", "6 of 8 complete"),
        }),
      ];
      break;
    case "Table":
      nodes = [
        node("root", type, {
          columns: [t("检查项", "Check"), t("结果", "Result")],
          rows: [
            [t("启动与连接", "Startup and connection"), t("通过", "Passed")],
            [t("离线恢复", "Offline recovery"), t("待复核", "In review")],
          ],
        }),
      ];
      break;
    case "Chart":
      nodes = [
        node("root", type, {
          chartType: line ? "line" : "bar",
          data: [
            { label: t("周一", "Mon"), value: 4 },
            { label: t("周二", "Tue"), value: 7 },
            { label: t("周三", "Wed"), value: 5 },
          ],
        }),
      ];
      break;
    case "FileList":
      nodes = [
        node("root", type, {
          files: [
            { name: "README.md", path: "docs/README.md", sizeBytes: 4096 },
            { name: "release.json", path: "build/release.json", sizeBytes: 768 },
          ],
        }),
      ];
      break;
  }
  return { surfaceId: "catalog-" + type, rootId: "root", version: "0.9.1", submitted: false, components: nodes };
}

function Example(p: { type: A2uiComponentType }) {
  const [revision, setRevision] = createSignal(1);
  const [result, setResult] = createSignal("");
  const [line, setLine] = createSignal(false);
  const example = createMemo(() => sample(p.type, line()));
  return (
    <article class="catalog-example">
      <header>
        <div>
          <h2>{t(examples[p.type][1], examples[p.type][2])}</h2>
          <code>{p.type}</code>
        </div>
        <Show when={p.type === "Chart"}>
          <Select label={t("图表样式", "Chart style")} value={line() ? "line" : "bar"}
            options={[{ value: "bar", label: t("条形", "Bar") }, { value: "line", label: t("折线", "Line") }]}
            change={(value) => setLine(value === "line")} />
        </Show>
      </header>
      <Show when={revision()} keyed>
        {(_generation) => (
          <StructuredMessage
            value={example()}
            onAction={(action) => {
              const values = Object.values(action.payload).map(String).filter(Boolean);
              setResult([action.actionName, ...values].join(" · "));
            }}
          />
        )}
      </Show>
      <Show when={result()}>
        <div class="catalog-result">
          <output>{result()}</output>
          <button
            onClick={() => {
              setResult("");
              setRevision((n) => n + 1);
            }}
          >
            <RotateCcw size={13} />
            {t("重试示例", "Try again")}
          </button>
        </div>
      </Show>
    </article>
  );
}

export function A2uiCatalog() {
  const [group, setGroup] = createSignal<(typeof groups)[number]>("all");
  const count = (key: (typeof groups)[number]) =>
    key === "all"
      ? A2uiComponentTypeSchema.options.length
      : types.filter((type) => examples[type][0] === key).length;
  return (
    <section class="a2ui-catalog">
      <div class="page-heading">
        <h1>{t("A2UI 组件图鉴", "A2UI component catalog")}</h1>
        <span class="catalog-version">A2UI 0.9.1</span>
      </div>
      <p class="catalog-intro">
        {t(
          "这 " + count("all") + " 种组件可组合成对话中的交互卡片。在这里试用，操作结果只显示在本页。",
          "These " +
            count("all") +
            " components make up interactive cards in chat. Try them here to see the result on this page.",
        )}
      </p>
      <div class="filter-tabs" role="group" aria-label={t("组件分类", "Component categories")}>
        <For each={groups}>
          {(key) => (
            <button aria-pressed={group() === key} onClick={() => setGroup(key)}>
              {groupLabel(key)} <span>{count(key)}</span>
            </button>
          )}
        </For>
      </div>
      <div class="catalog-grid">
        <For each={types.filter((type) => group() === "all" || examples[type][0] === group())}>
          {(type) => <Example type={type} />}
        </For>
      </div>
    </section>
  );
}
