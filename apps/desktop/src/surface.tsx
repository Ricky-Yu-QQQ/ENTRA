import { For, Show, createMemo, createSignal, type JSX } from "solid-js";
import { Select } from "./select";
import type { A2uiAction, A2uiComponent, A2uiSurface } from "@entra/contracts";
import { Check, FileText, ShieldCheck, X } from "./icons";
import { api } from "./api";
import { t } from "./preferences";
import { Markdown } from "./markdown";

type SurfaceAction = Pick<A2uiAction, "componentId" | "actionName" | "payload">;

export function ConversationSurface(p: {
  value: A2uiSurface;
  conversationId: string;
  runId?: string | null;
  messageId?: string;
  updated(): void;
}) {
  return (
    <Surface
      value={p.value}
      onAction={async (action) => {
        await api(`conversations/${encodeURIComponent(p.conversationId)}/a2ui-action`, "POST", {
          ...action,
          surfaceId: p.value.surfaceId,
          instanceKey: p.value.instanceKey,
          targetMessageId: p.messageId,
          targetRunId: p.runId || undefined,
        });
        p.updated();
      }}
    />
  );
}

type ChartPoint = { label?: string; value: number };
function SurfaceChart(p: { points: ChartPoint[]; line: boolean }) {
  const low = () => Math.min(0, ...p.points.map((point) => point.value));
  const high = () => Math.max(0, ...p.points.map((point) => point.value));
  const fraction = (value: number) => (value - low()) / (high() - low() || 1);
  const x = (index: number) => (p.points.length === 1 ? 160 : 8 + (index * 304) / (p.points.length - 1));
  const y = (value: number) => 82 - fraction(value) * 70;
  return (
    <Show when={p.points.length} fallback={<small>{t("暂无图表数据", "No chart data")}</small>}>
      <Show
        when={p.line}
        fallback={
          <div class="surface-bars">
            <For each={p.points}>
              {(point) => (
                <div>
                  <span>{point.label}</span>
                  <span class="bar-track" aria-hidden="true">
                    <i
                      style={{
                        left: Math.min(fraction(0), fraction(point.value)) * 100 + "%",
                        width: Math.abs(fraction(point.value) - fraction(0)) * 100 + "%",
                      }}
                    />
                  </span>
                  <b>{point.value}</b>
                </div>
              )}
            </For>
          </div>
        }
      >
        <div class="surface-line-chart">
          <svg viewBox="0 0 320 94" aria-hidden="true" preserveAspectRatio="none">
            <line x1="6" x2="314" y1={y(0)} y2={y(0)} class="chart-axis" />
            <polyline points={p.points.map((point, i) => x(i) + "," + y(point.value)).join(" ")} />
            <For each={p.points}>{(point, i) => <circle cx={x(i())} cy={y(point.value)} r="2.7" />}</For>
          </svg>
          <ul>
            <For each={p.points}>
              {(point) => (
                <li>
                  {point.label} <b>{point.value}</b>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </Show>
  );
}

export function Surface(p: { value: A2uiSurface; onAction(action: SurfaceAction): void | Promise<void> }) {
  const [sent, setSent] = createSignal(false),
    [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("");
  const locked = () => p.value.submitted || sent() || busy();
  const tree = createMemo(() => {
    const nodes = new Map(p.value.components.slice(0, 128).map((c) => [c.id, c]));
    let budget = 256;
    type Node = { component: A2uiComponent; children: Node[] };
    function visit(id: string, seen: Set<string>): Node[] {
      const component = nodes.get(id);
      if (!component || --budget < 0 || seen.size >= 16 || seen.has(id)) return [];
      const path = new Set(seen).add(id);
      return [
        { component, children: (component.children || []).slice(0, 64).flatMap((child) => visit(child, path)) },
      ];
    }
    return visit(p.value.rootId, new Set());
  });
  async function submit(component: A2uiComponent, actionName: string, fields?: HTMLFormElement | null) {
    if (locked()) return;
    // Disabled inputs are excluded from FormData. Capture the fields before locking the surface.
    const values = fields ? Object.fromEntries(new FormData(fields)) : {};
    setBusy(true);
    setError("");
    try {
      const extra = component.props.payload;
      const payload = {
        ...(extra && typeof extra === "object" ? extra : {}),
        ...values,
      };
      await p.onAction({ componentId: component.id, actionName, payload });
      setSent(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function render(node: ReturnType<typeof tree>[number], formAction?: string): JSX.Element {
    const c = node.component,
      v = c.props,
      s = (key: string, fallback = "") => (typeof v[key] === "string" ? (v[key] as string) : fallback);
    const kids = () =>
      node.children.map((child) => render(child, c.type === "Form" ? s("actionName") : formAction));
    switch (c.type) {
      case "Text":
        return <p>{s("text", s("content"))}</p>;
      case "Markdown":
        return <Markdown text={s("text", s("content"))} report={(e) => setError(String(e))} />;
      case "Card":
        return (
          <section class="surface-card">
            <Show when={s("title")}>
              <strong>{s("title")}</strong>
            </Show>
            <Show when={s("subtitle")}>
              <p class="muted">{s("subtitle")}</p>
            </Show>
            {kids()}
          </section>
        );
      case "Form":
        return (
          <form
            class="surface-form"
            onSubmit={(e) => {
              e.preventDefault();
              const sourceId =
                e.submitter instanceof HTMLButtonElement ? e.submitter.dataset.componentId : undefined;
              const source = sourceId ? p.value.components.find((item) => item.id === sourceId) : c;
              const action = source?.props.actionName ?? s("actionName");
              if (source && typeof action === "string" && action) void submit(source, action, e.currentTarget);
            }}
          >
            {kids()}
            <Show when={s("actionName") && !hasButton(node)}>
              <button class="primary" disabled={locked()}>
                {s("submitLabel", t("提交", "Submit"))}
              </button>
            </Show>
          </form>
        );
      case "Input":
        return (
          <label class="field">
            {s("label")}
            <input
              name={s("name", c.id)}
              value={s("initialValue")}
              placeholder={s("placeholder")}
              disabled={locked()}
            />
          </label>
        );
      case "Select":
        return (
          <div class="field">
            {s("label")}
            <Select label={s("label") || s("name", c.id)} name={s("name", c.id)} disabled={locked()}
              initial={s("initialValue") || undefined}
              options={(Array.isArray(v.options) ? v.options : []).map((option) => {
                const value = typeof option === "string" ? option : String(option?.value ?? "");
                return { value, label: typeof option === "string" ? option : String(option?.label || value) };
              })} />
          </div>
        );
      case "Button":
        return (
          <button
            class="surface-button"
            type={formAction === undefined ? "button" : "submit"}
            data-component-id={c.id}
            disabled={locked() || !s("actionName", formAction || "")}
            onClick={formAction === undefined ? () => void submit(c, s("actionName")) : undefined}
          >
            {s("label", t("确认", "Confirm"))}
          </button>
        );
      case "Approval":
        return (
          <section class="surface-approval">
            <div>
              <ShieldCheck size={17} />
              <strong>{t("审批请求", "Approval request")}</strong>
              <Show when={s("riskLevel")}>
                {(risk) => (
                  <small>
                    {t("风险", "Risk")} · {risk()}
                  </small>
                )}
              </Show>
            </div>
            <p>{s("summary")}</p>
            <div class="surface-actions">
              <For each={s("actionName") ? [s("actionName")] : ["approve", "reject"]}>
                {(a) => (
                  <button
                    type="button"
                    classList={{ "surface-button": a !== "reject" }}
                    disabled={locked()}
                    onClick={() => void submit(c, a)}
                  >
                    {a === "reject" ? <X size={13} /> : <Check size={13} />}
                    {a === "approve"
                      ? t("批准", "Approve")
                      : a === "reject"
                        ? t("拒绝", "Reject")
                        : t("确认", "Confirm")}
                  </button>
                )}
              </For>
            </div>
          </section>
        );
      case "Progress":
        return (
          <label class="surface-progress">
            <span>
              {s("label", t("进度", "Progress"))}
              <b>
                {typeof v.value === "number"
                  ? Math.round(Math.max(0, Math.min(1, v.value)) * 100) + "%"
                  : s("status")}
              </b>
            </span>
            <progress max={1} value={typeof v.value === "number" ? v.value : undefined} />
            <Show when={s("status") && typeof v.value === "number"}>
              <small>{s("status")}</small>
            </Show>
          </label>
        );
      case "Table": {
        const cols = Array.isArray(v.columns) ? v.columns.map(String) : [];
        return (
          <div class="table-scroll">
            <table>
              <thead>
                <tr>
                  {cols.map((col) => (
                    <th scope="col">{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <For each={Array.isArray(v.rows) ? v.rows : []}>
                  {(row) => (
                    <tr>
                      {(Array.isArray(row) ? row : cols.map((k) => row?.[k])).map((x) => (
                        <td>{String(x ?? "")}</td>
                      ))}
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        );
      }
      case "Chart": {
        const points = Array.isArray(v.data) ? v.data.filter((item) => item && Number.isFinite(item.value)) : [];
        return <SurfaceChart points={points} line={s("chartType") === "line"} />;
      }
      case "FileList":
        return (
          <ul class="surface-files">
            <For each={Array.isArray(v.files) ? v.files.filter((file) => file && typeof file === "object") : []}>
              {(file) => (
                <li>
                  <FileText size={16} />
                  <div>
                    <strong>{String(file.name || file.path || "")}</strong>
                    <Show when={file.path && file.path !== file.name}>
                      <small>{String(file.path)}</small>
                    </Show>
                  </div>
                  <span>
                    {[
                      file.status,
                      typeof file.sizeBytes === "number"
                        ? file.sizeBytes < 1024
                          ? file.sizeBytes + " B"
                          : Math.round(file.sizeBytes / 1024) + " KiB"
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </li>
              )}
            </For>
          </ul>
        );
      default:
        return (
          <span>
            {t("不支持的组件", "Unsupported component")} · {c.type}
          </span>
        );
    }
  }
  function hasButton(node: ReturnType<typeof tree>[number]): boolean {
    return node.children.some(
      (child) => child.component.type === "Button" || (child.component.type === "Card" && hasButton(child)),
    );
  }
  return (
    <div class="surface">
      <Show when={p.value.title}>
        <strong>{p.value.title}</strong>
      </Show>
      {tree().map((n) => render(n))}
      <Show when={sent() || p.value.submitted}>
        <small class="surface-sent" role="status">
          <Check size={13} />
          {t("已提交", "Submitted")}
        </small>
      </Show>
      <Show when={error()}>
        <p class="error">{error()}</p>
      </Show>
    </div>
  );
}
