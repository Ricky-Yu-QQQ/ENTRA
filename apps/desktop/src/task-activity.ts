import type { AssistantInteraction } from "@entra/contracts";
import { t } from "./preferences";

export function taskActivityLabel(interaction: Pick<AssistantInteraction, "workspaceActivity" | "taskUpdateByUser">) {
  if (interaction.taskUpdateByUser) return t("已补充任务信息", "Task information added");
  switch (interaction.workspaceActivity) {
    case "started": return t("派发任务", "Task assigned");
    case "updated": return t("补充任务要求", "Task requirements added");
    case "progress": return t("收到任务进度", "Task progress received");
    case "completed": return t("完成任务", "Task completed");
    case "failed": return t("任务失败", "Task failed");
    case "cancelled": return t("任务已取消", "Task cancelled");
    default: return t("查看任务", "View task");
  }
}

export function deliveryLabel(item: AssistantInteraction) {
  const incoming = item.kind === "reply";
  switch (item.workspaceDelivery) {
    case "recorded": return incoming ? t("已记录到主聊天", "Recorded in main chat") : t("已记录到工作台", "Recorded in workspace");
    case "queued": return incoming ? t("等待主 Bot 处理", "Queued for main Bot") : t("等待工作台执行", "Queued for workspace");
    case "context": return incoming ? t("已送入主 Bot 上下文", "Sent to main Bot context") : t("已送入工作台执行上下文", "Sent to workspace context");
    case "reported": return t("已向用户汇报", "Reported to user");
  }
}
