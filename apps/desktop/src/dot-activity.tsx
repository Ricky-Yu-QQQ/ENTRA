import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { ArtifactRef } from "@entra/contracts";
import { ArtifactPreview, ArtifactTile } from "./artifact-preview";
import { api } from "./api";
import { Activity } from "./icons";
import { t, stamp } from "./preferences";
import { Modal } from "./ui";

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
const scopes = {
  group: ["群聊", "Channel"],
  handoff: ["群内转交", "Handoff"],
  direct: ["私聊", "Chat"],
  assistant: ["Bot 协作", "Bot request"],
} as const;
type Entry = {
  id: string;
  target: string;
  scope: keyof typeof scopes;
  status: keyof typeof labels;
  updated: string;
  deliveryMs?: number;
  replyMs?: number;
  backedUp?: boolean;
  returned?: boolean;
  replica?: boolean;
  reply?: string;
  attachments?: ArtifactRef[];
  progress?: string;
  fileTools?: string[];
  summary?: string;
};
type State = { agentId: string; conversationId: string; connected: boolean; subscribed: boolean; entries: Entry[] };
const active = (row: Entry) => ["PENDING_DELIVERY", "DELIVERED", "IN_PROGRESS"].includes(row.status);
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
        if (!stopped) setState(undefined);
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

export function DotActivity(p: { state?: State; channel?: string }) {
  const [preview, setPreview] = createSignal<ArtifactRef>();
  const [open, setOpen] = createSignal(false);
  const entries = () => p.state?.entries.filter((row) => !p.channel || row.target === p.channel) ?? [];
  const pending = () => entries().filter(active);
  const connection = () =>
    !p.state
      ? t("状态不可用", "Unavailable")
      : p.state.subscribed
        ? t("已订阅", "Subscribed")
        : p.state.connected
          ? t("待订阅", "Awaiting subscription")
          : t("未连接", "Disconnected");
  const caption = () => (pending().length ? label(labels[pending()[0].status]) + " · " + pending().length : connection());
  return (
    <>
      <button
        type="button"
        class="dot-activity-toggle"
        aria-haspopup="dialog"
        aria-expanded={open()}
        aria-label={t("Dot 活动", "Dot activity") + " · " + caption()}
        onClick={() => setOpen(true)}
      >
        <Activity size={15} />
        <span>{caption()}</span>
      </button>
      <Show when={open()}>
        <Modal
          title={t("Dot 活动", "Dot activity")}
          close={() => {
            setPreview(undefined);
            setOpen(false);
          }}
          class="dot-activity-dialog"
        >
          <div class="dot-connection">
            <span>OpenAI Dot</span>
            <strong>{connection()}</strong>
          </div>
          <div class="dot-events">
            <For each={entries()} fallback={<p class="muted">{t("暂无活动", "No recent activity")}</p>}>
              {(row) => (
                <div class="dot-event">
                  <div>
                    <strong>{label(scopes[row.scope])}</strong>
                    <time>{stamp(row.updated)}</time>
                    <span classList={{ "dot-pending": active(row) }}>{label(labels[row.status])}</span>
                  </div>
                  <Show when={row.deliveryMs !== undefined}>
                    <small>{t("接口确认", "Webhook accepted")} {((row.deliveryMs ?? 0) / 1000).toFixed(2)} s
                      <Show when={row.replyMs !== undefined}> · {t("等待回复", "Reply wait")} {((row.replyMs ?? 0) / 1000).toFixed(2)} s</Show>
                    </small>
                  </Show>
                  <Show when={active(row) && row.backedUp !== undefined}>
                    <small>
                      {row.backedUp ? t("其他主机已备份", "Backed up on another host") : t("尚未确认备份", "Backup unconfirmed")}
                    </small>
                  </Show>
                  <Show when={row.returned === false}>
                    <small>{t("待原主机同步", "Waiting for original host")}</small>
                  </Show>
                  <Show when={row.replica}>
                    <small>{t("来自其他主机", "From another host")}</small>
                  </Show>
                  <Show when={row.summary}>
                    <p>{row.summary}</p>
                  </Show>
                  <Show when={row.reply}>
                    <p>Dot · {row.reply}</p>
                  </Show>
                  <For each={row.attachments}>{(item) => <ArtifactTile item={item} open={() => setPreview(item)} />}</For>
                  <Show when={row.progress}>
                    <small>{row.progress}</small>
                  </Show>
                  <Show when={row.fileTools?.includes("entra_read_attachment")}>
                    <small>{t("已读取附件", "Attachment read")}</small>
                  </Show>
                  <Show when={row.fileTools?.some((name) => name.startsWith("entra_reply_"))}>
                    <small>{t("已回传文件", "File returned")}</small>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Modal>
        <Show when={preview()}>{(item) => <ArtifactPreview item={item()} close={() => setPreview(undefined)} />}</Show>
      </Show>
    </>
  );
}
