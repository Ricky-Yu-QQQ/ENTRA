import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { api } from "./api";
import { t } from "./preferences";

const label = (pair: readonly [string, string]) => t(pair[0], pair[1]);
const labels = {
  PENDING_DELIVERY: ["待投递", "Queued"],
  DELIVERED: ["已送达", "Delivered"],
  IN_PROGRESS: ["处理中", "In progress"],
  COMPLETED: ["已回复", "Replied"],
  FAILED: ["失败", "Failed"],
  CANCELLED: ["已取消", "Cancelled"],
  EXPIRED: ["已失效", "Expired"],
} as const;
type Entry = {
  id: string;
  target: string;
  scope: "group" | "handoff" | "direct" | "assistant";
  status: keyof typeof labels;
  retryable?: boolean;
  failure?: string;
};
type State = { agentId: string; conversationId: string; connected: boolean; subscribed: boolean; entries: Entry[] };
export function createDotActivity(agent: () => string | undefined) {
  const [state, setState] = createSignal<State>();
  createEffect(() => {
    const id = agent();
    setState(undefined);
    if (!id) return;
    let stopped = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const data = await api<State>("dot/activities");
        if (!stopped && data.agentId === id) setState(data);
      } catch {
        if (!stopped) setState({agentId:id!,conversationId:"",connected:false,subscribed:false,entries:[]});
      } finally {
        if (!stopped) timer = setTimeout(poll, document.hidden ? 15000 : 3000);
      }
    }
    void poll();
    onCleanup(() => {
      stopped = true;
      clearTimeout(timer);
    });
  });
  return state;
}

export function DotConnection(p: { state?: State }) {
  return <Show when={p.state && (!p.state.connected || !p.state.subscribed)}>
    <p class="dot-receipt error" role="status">{p.state?.connected
      ? t("Dot 尚未订阅，暂时无法收发消息。", "Dot is not subscribed. Messaging is unavailable.")
      : t("Dot 未连接，请检查连接。", "Dot is disconnected. Check the connection.")}</p>
  </Show>;
}

function failureHint(code?: string) {
  if (code === "fake_ip") return t("本地回调地址校验失败，疑似代理 Fake-IP。请检查本地 HTTPS 代理或排除回调域名。", "Callback blocked locally (possible Fake-IP). Check the local HTTPS proxy or exclude the callback host.");
  if (code === "restricted") return t("本地回调地址校验失败", "Callback address blocked locally");
  if (code === "dns") return t("回调域名解析失败", "Callback DNS lookup failed");
  if (code === "timeout") return t("等待回执超时", "Receipt timed out");
  if (code?.startsWith("http_")) return t("回调返回 HTTP ", "Callback HTTP ") + code.slice(5);
  return t("未确认接收", "Receipt unconfirmed");
}

export function DotReceipt(p: { state?: State; target: string; id: string; group?: boolean }) {
  const entry = () => p.state?.entries.find(row => row.id === p.id && row.target === p.target &&
    (p.group ? row.scope === "group" || row.scope === "handoff" : row.scope === "direct"));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [pending, setPending] = createSignal<Entry>();
  async function retry() {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const current = entry();
      await api("dot/activities/" + encodeURIComponent(p.id) + "/retry", "POST");
      setPending(current);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }
  return <Show when={entry()}>{row =>
    <Show when={row().status !== "COMPLETED"}>
      <div class="dot-receipt" role="status">
        <span>Dot · {busy() ? t("重试中", "Retrying") : pending() === row()
          ? t("等待回执", "Awaiting receipt") : label(labels[row().status])}</span>
        <Show when={!busy() && pending() !== row() && (row().status === "FAILED" || row().failure)}>
          <span>{failureHint(row().failure)}</span>
        </Show>
        <Show when={row().status === "FAILED" && row().retryable && pending() !== row()}>
          <button type="button" class="compact" disabled={busy() || !p.state?.subscribed} onClick={() => void retry()}>
            {t("重试", "Retry")}
          </button>
          <Show when={error()}><span class="error">{error()}</span></Show>
        </Show>
      </div>
    </Show>
  }</Show>;
}
