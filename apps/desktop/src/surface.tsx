import { For, Show, createMemo, createSignal, type JSX } from "solid-js";
import { type A2uiComponent, type A2uiSurface } from "@entra/contracts";
import { api } from "./api";
import { t } from "./preferences";
import { Markdown } from "./markdown";

export function Surface(p: {
  value: A2uiSurface;
  conversationId: string;
  runId?: string | null;
  messageId?: string;
  updated(): void;
}) {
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
      await api(`conversations/${encodeURIComponent(p.conversationId)}/a2ui-action`, "POST", {
        surfaceId: p.value.surfaceId,
        instanceKey: p.value.instanceKey,
        targetMessageId: p.messageId,
        targetRunId: p.runId || undefined,
        componentId: component.id,
        actionName,
        payload,
      });
      setSent(true);
      p.updated();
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
      node.children.map((child) => render(child, c.type === "Form" ? s("actionName", "submit") : formAction));
    switch (c.type) {
      case "Text":
        return <p>{s("text", s("content"))}</p>;
      case "Markdown":
        return <Markdown text={s("text", s("content"))} report={(e) => setError(String(e))} />;
      case "Card":
        return (
          <section>
            <Show when={s("title")}>
              <strong>{s("title")}</strong>
            </Show>
            <p>{s("subtitle")}</p>
            {kids()}
          </section>
        );
      case "Form":
        return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit(c, s("actionName", "submit"), e.currentTarget);
            }}
          >
            {kids()}
            <Show when={!node.children.some((n) => n.component.type === "Button")}>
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
          <label class="field">
            {s("label")}
            <select name={s("name", c.id)} disabled={locked()}>
              <For each={Array.isArray(v.options) ? v.options : []}>
                {(o) => {
                  const value = typeof o === "string" ? o : String(o?.value || "");
                  return (
                    <option value={value} selected={value === s("initialValue")}>
                      {typeof o === "string" ? o : String(o?.label || value)}
                    </option>
                  );
                }}
              </For>
            </select>
          </label>
        );
      case "Button":
        return (
          <button
            type="button"
            disabled={locked() || !s("actionName", formAction || "")}
            onClick={(e) => void submit(c, s("actionName", formAction || "click"), e.currentTarget.form)}
          >
            {s("label", t("确认", "Confirm"))}
          </button>
        );
      case "Approval":
        return (
          <section>
            <p>{s("summary")}</p>
            <For each={["approve", "reject"]}>
              {(a) => (
                <button disabled={locked()} onClick={() => void submit(c, a)}>
                  {a === "approve" ? t("批准", "Approve") : t("拒绝", "Reject")}
                </button>
              )}
            </For>
          </section>
        );
      case "Progress":
        return (
          <label>
            {s("label")} <progress max={1} value={typeof v.value === "number" ? v.value : undefined} />{" "}
            {s("status")}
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
                    <th>{col}</th>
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
        const data = Array.isArray(v.data) ? v.data : [];
        const max = Math.max(1, ...data.map((item) => Math.abs(Number(item.value) || 0)));
        return (
          <div class="chart">
            <For each={data}>
              {(item) => (
                <div>
                  <span>{String(item.label || "")}</span>
                  <meter min="0" max={max} value={Math.abs(Number(item.value))} />
                  <small>{String(item.value)}</small>
                </div>
              )}
            </For>
          </div>
        );
      }
      case "FileList":
        return (
          <ul>
            <For each={Array.isArray(v.files) ? v.files : []}>
              {(file) => <li>{String(file.name || file.path || "")}</li>}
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
  return (
    <div class="surface">
      <Show when={p.value.title}>
        <strong>{p.value.title}</strong>
      </Show>
      {tree().map((n) => render(n))}
      <Show when={sent() || p.value.submitted}>
        <small>{t("已提交", "Submitted")}</small>
      </Show>
      <Show when={error()}>
        <p class="error">{error()}</p>
      </Show>
    </div>
  );
}
