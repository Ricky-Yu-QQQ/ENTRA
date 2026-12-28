import type { AssistantInteraction, Message, ReplyTarget } from "@entra/contracts";
import { t } from "./preferences";

export function stripInteractionPrefix(content: string, peer?: AssistantInteraction | null): string {
  if (!peer) return content;
  const prefix = `${peer.kind === "sent" ? "→" : "←"} ${peer.peerName}\n`;
  return content.startsWith(prefix) ? content.slice(prefix.length) : content;
}

export function attachmentSummary(count?: number, firstName?: string): string {
  if (!count) return "";
  return firstName || t(`${count} 个附件`, `${count} attachments`);
}

function targetAuthorName(target: Pick<Message | ReplyTarget, "role" | "assistantInteraction">, agentName: string): string {
  const peer = target.assistantInteraction;
  if (peer) return peer.kind === "sent" ? agentName : peer.peerName;
  if (target.role === "user") return t("你", "You");
  return target.role === "assistant" ? agentName : t("系统", "System");
}

export type ReplyPreviewState = {
  author?: string;
  content: string;
  canJump: boolean;
  openInteraction?: AssistantInteraction;
};

export function resolveReplyPreview(
  message: Message,
  original: Message | undefined,
  replyTarget: ReplyTarget | undefined,
  options: { agentId?: string; agentName: string; hasOlder: boolean },
): ReplyPreviewState | undefined {
  if (!message.replyToMessageId) return;
  const target = original ?? replyTarget;
  const interaction = target?.assistantInteraction;
  if (interaction?.taskNeedsUserInput) return;
  const assistantReply = message.role === "assistant" && interaction?.kind === "reply";
  if (assistantReply && interaction.taskId) return;
  const author = target ? targetAuthorName(target, options.agentName) : undefined;
  if (assistantReply && (interaction.workspaceTitle || interaction.workspaceActivity || interaction.peerConversationId)) {
    const label = t("查看工作台回复", "View workspace reply");
    const content = interaction.workspaceTitle ? `${label} · ${interaction.workspaceTitle}` : label;
    const openInteraction = interaction.peerConversationId &&
      interaction.peerConversationId !== message.conversationId &&
      (!options.agentId || interaction.peerAgentId === options.agentId)
      ? interaction : undefined;
    return { author, content, canJump: Boolean(openInteraction || original || options.hasOlder), openInteraction };
  }
  const partText = message.replyToPart?.content?.trim() ?? "";
  const bodyText = target ? stripInteractionPrefix(target.content, interaction).trim() : "";
  const attachmentText = original
    ? attachmentSummary(original.artifacts?.length, original.artifacts?.[0]?.name)
    : attachmentSummary(replyTarget?.attachmentCount, replyTarget?.firstAttachmentName);
  const content = partText || bodyText || interaction?.taskTitle?.trim() || interaction?.workspaceTitle?.trim() || attachmentText;
  if (content) return { author, content, canJump: Boolean(original || options.hasOlder) };
  if (message.role === "user" && !target && options.hasOlder) {
    return { content: t("查看更早的引用消息", "View earlier quoted message"), canJump: true };
  }
}
