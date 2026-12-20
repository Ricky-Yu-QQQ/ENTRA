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
