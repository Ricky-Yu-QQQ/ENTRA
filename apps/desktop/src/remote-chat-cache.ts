import {
  ConversationSchema, ConversationThreadSchema, MessageSchema, ReplyPositionSchema, ReplyTargetSchema, parseWorkspaceItemId,
  type Conversation, type ConversationApproval, type ConversationThread, type Message, type QueuedChatPrompt, type ReplyPosition, type ReplyTarget,
} from "@entra/contracts";
import { read, save } from "./preferences";
import { stripInteractionPrefix } from "./reply-preview";
import type { WorkspaceDirectory } from "./workspace-address";

export type ChatHistory = {
  historyVersion?: string;
  pageStart?: number;
  traceRefs?: Record<string, { version: string; count: number }>;
  messages: Message[];
  approvals?: ConversationApproval[];
  queuedPrompts?: QueuedChatPrompt[];
  executionVersion?: 2;
  taskRows?: {messageId: string; taskTitle: string; stage: "received" | "delivered" | "failed"}[];
  editableMessageId?: string;
  promptFailures?: Record<string, "routing" | "failed" | "internal" | "grok_quota" | "agy_config" | "agy_missing">;
  replyParts?: Record<string, string[]>;
  replyPositions?: Record<string, ReplyPosition>;
  replyTargets?: Record<string, ReplyTarget>;
  canReplyToParts?: boolean;
};

type CachedChat = { conversation: Conversation; thread?: ConversationThread; history: ChatHistory };
const maxChats = 24;
const maxCharacters = 2_000_000;

function load(key: string, workspaceId: string): CachedChat[] {
  try {
    const saved = JSON.parse(read(key) ?? "null") as { workspaceId?: unknown; chats?: unknown } | null;
    if (saved?.workspaceId !== workspaceId || !Array.isArray(saved.chats)) return [];
    return saved.chats.flatMap((value: unknown) => {
      const item = value as Partial<CachedChat> | null;
      const conversation = ConversationSchema.safeParse(item?.conversation);
      const history = MessageSchema.array().safeParse(item?.history?.messages);
      if (!conversation.success || !history.success ||
        history.data.some((message) => message.conversationId !== conversation.data.id)) return [];
      const thread = ConversationThreadSchema.safeParse(item?.thread);
      const parts = Object.entries(item?.history?.replyParts ?? {}).filter((entry): entry is [string, string[]] =>
        Array.isArray(entry[1]) && entry[1].every((part) => typeof part === "string"));
      const positions = Object.entries(item?.history?.replyPositions ?? {}).flatMap(([id, value]) => {
        const position = ReplyPositionSchema.safeParse(value);
        return position.success ? [[id, position.data] as const] : [];
      });
      const replyTargets = Object.entries(item?.history?.replyTargets ?? {}).flatMap(([id, value]) => {
        const target = ReplyTargetSchema.safeParse(value);
        return target.success ? [[id, target.data] as const] : [];
      });
      return [{
        conversation: { ...conversation.data, activeRunId: null },
        thread: thread.success && thread.data.id === conversation.data.id ? thread.data : undefined,
        history: {
          promptFailures: Object.fromEntries(Object.entries(item?.history?.promptFailures ?? {})
            .filter(([, value]) => value === "routing" || value === "failed" || value === "internal" || value === "grok_quota" || value === "agy_config" || value === "agy_missing")),
          historyVersion: item?.history?.historyVersion, messages: history.data,
          pageStart: item?.history?.pageStart, traceRefs: item?.history?.traceRefs,
          replyParts: Object.fromEntries(parts), replyPositions: Object.fromEntries(positions),
          ...(replyTargets.length && { replyTargets: Object.fromEntries(replyTargets) }),
        },
      }];
    });
  } catch { return []; }
}

export function createRemoteChatCache(scope: string) {
  const key = `${scope}.remoteChats.v1`;
  let workspaceId: string | undefined;
  let peers = new Set<string>();
  const chats = new Map<string, CachedChat>();

  function persist() {
    const kept: CachedChat[] = [];
    let size = 0;
    for (const [id, chat] of [...chats].reverse()) {
      const length = JSON.stringify(chat).length;
      if (kept.length >= maxChats || size + length > maxCharacters) chats.delete(id);
      else {
        kept.push(chat);
        size += length;
      }
    }
    save(key, kept.length ? JSON.stringify({ workspaceId, chats: kept.reverse() }) : null);
  }

  function sync(directory: WorkspaceDirectory) {
    peers = new Set(directory.hosts.filter(({ id }) => id !== directory.hostId).map(({ id }) => id));
    const changed = workspaceId !== directory.workspaceId;
    if (changed) {
      workspaceId = directory.workspaceId;
      chats.clear();
      for (const chat of load(key, workspaceId)) chats.set(chat.conversation.id, chat);
    }
    let pruned = false;
    for (const id of chats.keys()) {
      const host = parseWorkspaceItemId(id)?.hostId;
      if (!host || !peers.has(host)) {
        chats.delete(id);
        pruned = true;
      }
    }
    if (changed || pruned) persist();
  }

  function remember(conversation: Conversation, thread: ConversationThread | undefined, history: ChatHistory) {
    const host = parseWorkspaceItemId(conversation.id)?.hostId;
    if (!host || !peers.has(host)) return;
    const rows = history.pageStart === undefined ? history.messages : history.messages.slice(-30);
    const ids = new Set(rows.map(row => row.id));
    const neededTargets = new Set<string>();
    for (const row of rows) {
      if (row.replyToMessageId && !ids.has(row.replyToMessageId)) neededTargets.add(row.replyToMessageId);
    }
    const targetMap: Record<string, ReplyTarget> = { ...history.replyTargets };
    if (rows.length < history.messages.length) {
      for (const row of history.messages.slice(0, history.messages.length - rows.length)) {
        if (!neededTargets.has(row.id)) continue;
        targetMap[row.id] = {
          role: row.role,
          content: Array.from(stripInteractionPrefix(row.content, row.assistantInteraction)).slice(0, 240).join(""),
          ...(row.artifacts.length && { attachmentCount: row.artifacts.length, firstAttachmentName: row.artifacts[0]?.name }),
          ...(row.assistantInteraction && { assistantInteraction: row.assistantInteraction }),
        };
      }
    }
    const replyTargets = Object.fromEntries(Object.entries(targetMap).filter(([id]) => neededTargets.has(id)));
    const visible = <T>(map?: Record<string, T>) =>
      map && Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
    const saved = { conversation: { ...conversation, activeRunId: null }, thread,
      history: { promptFailures: history.promptFailures, historyVersion: history.historyVersion, messages: rows,
        pageStart: history.pageStart === undefined ? undefined : history.pageStart + history.messages.length - rows.length,
        traceRefs: visible(history.traceRefs), replyParts: visible(history.replyParts), replyPositions: visible(history.replyPositions),
        ...(Object.keys(replyTargets).length && { replyTargets }) } };
    if (JSON.stringify(chats.get(conversation.id)) === JSON.stringify(saved)) return;
    chats.delete(conversation.id);
    chats.set(conversation.id, saved);
    persist();
  }

  function reconcile(host: string, conversations: Conversation[], threads: ConversationThread[]) {
    const next = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    const nextThreads = new Map(threads.map((thread) => [thread.id, thread]));
    let changed = false;
    for (const [id, chat] of chats) {
      if (parseWorkspaceItemId(id)?.hostId !== host) continue;
      const conversation = next.get(id);
      if (!conversation) {
        chats.delete(id);
        changed = true;
      } else {
        const updated = { conversation: { ...conversation, activeRunId: null }, thread: nextThreads.get(id) };
        if (JSON.stringify(updated.conversation) !== JSON.stringify(chat.conversation) ||
          JSON.stringify(updated.thread) !== JSON.stringify(chat.thread)) {
          chats.set(id, { ...updated, history: chat.history });
          changed = true;
        }
      }
    }
    if (changed) persist();
  }

  return {
    sync, remember, reconcile,
    read: (id: string) => chats.get(id)?.history,
    index(host: string) {
      const cached = [...chats.values()].filter(({ conversation }) => parseWorkspaceItemId(conversation.id)?.hostId === host);
      const previews = Object.fromEntries(cached.flatMap(({ conversation, history }) => {
        const latest = history.messages.findLast(({ role, assistantInteraction, content, artifacts }) =>
          !assistantInteraction && (role === "user" || role === "assistant") && (content.trim() || artifacts.length));
        return latest ? [[conversation.id, {
          seq: latest.seq,
          content: Array.from(latest.content.trimStart()).slice(0, 240).join(""),
          attachmentCount: latest.artifacts.length,
        }]] : [];
      }));
      return {
        conversations: cached.map(({ conversation }) => conversation),
        threads: cached.flatMap(({ thread }) => thread ?? []),
        previews,
      };
    },
  };
}
