import type { AssistantInteraction } from "@entra/contracts";
import { t } from "./preferences";

export type TaskActivity = Pick<AssistantInteraction, "workspaceActivity" | "taskUpdateByUser" | "workspaceDelivery" | "reportMessageId" | "taskId" | "workspaceDelegationId"> & {
  resultReceived?: boolean;
  taskStatus?: "WAITING_USER" | "WAITING_EXTERNAL" | "FOR_REVIEW" | "COMPLETED" | "FAILED" | "CANCELLED" | "IN_PROGRESS" | "DRAFT" | "QUEUED";
};
export function taskActivityLabel(interaction: TaskActivity) {
  switch (interaction.taskStatus) {
    case "WAITING_USER": return t("等待用户决定", "Awaiting decision");
    case "WAITING_EXTERNAL": return t("等待外部处理", "Waiting externally");
    case "FOR_REVIEW": return t("待验收", "Awaiting review");
    case "COMPLETED": return t("已交付", "Delivered");
    case "FAILED": return t("任务失败", "Task failed");
    case "CANCELLED": return t("任务已取消", "Task cancelled");
  }
  if (interaction.taskId && !interaction.workspaceDelegationId && interaction.workspaceActivity === "completed") {
    if (interaction.workspaceDelivery === "reported" && interaction.reportMessageId) return t("已交付", "Delivered");
    if (interaction.workspaceDelivery === "queued" || interaction.workspaceDelivery === "context")
      return t("已收到结果", "Result received");
  }
  if (interaction.resultReceived) return t("已收到结果", "Result received");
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
