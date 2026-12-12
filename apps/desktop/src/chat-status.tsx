import { Show } from "solid-js";
import { t } from "./preferences";

export type ChatActivity = "waiting" | "running" | "unread" | undefined;

export function activityLabel(activity: ChatActivity) {
  switch (activity) {
    case "waiting": return t("等待操作", "Needs attention");
    case "running": return t("运行中", "Running");
    case "unread": return t("未读", "Unread");
  }
}

export function ChatIndicator(p: { activity: ChatActivity }) {
  return <Show when={p.activity}>{(activity) =>
    <i class={activity() === "running" ? "chat-running-ring run-spinner" : activity() + "-dot"}
      data-hint={activityLabel(activity())} aria-hidden="true" />
  }</Show>;
}
