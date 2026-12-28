import { MessageSchema, ReplyPositionSchema, ReplyTargetSchema, TraceStepSchema } from "@entra/contracts";
import type { PeerChatCache } from "@entra/storage";
import { z } from "zod";
import { toReplyTarget, traceVersion } from "./history-page.js";

const latestMessageSeq = (messages: readonly { seq?: number }[]) =>
  messages.reduce((max, item) => Math.max(max, item.seq ?? 0), 0);

const pageSchema = z.object({
  messages: MessageSchema.array(), historyVersion: z.string().regex(/^\d+-[\da-f]{64}$/u),
  pageStart: z.number().int().nonnegative(), from: z.number().int().nonnegative(),
  replyParts: z.record(z.string().array()), replyPositions: z.record(ReplyPositionSchema),
  replyTargets: z.record(ReplyTargetSchema).optional(),
  traceRefs: z.record(z.object({ version: z.string().regex(/^[a-f0-9]{64}$/u), count: z.number().int().positive() })),
  promptFailures: z.record(z.enum(["failed", "routing", "internal", "grok_quota", "agy_config", "agy_missing"])),
});
const tracePath = /^conversations\/([\w.-]+)\/messages\/([\w.-]+)\/trace\?version=([\da-f]{64})$/u;

const processPath = /^conversations\/[\w.-]+\/messages\/[\w.-]+\/trace\?version=[\da-f]{64}&(?:page=\d+|step=\d+&offset=\d+)$/u;
const summaryPage = z.object({
  total: z.number().int().nonnegative(),
  steps: TraceStepSchema.extend({ hasDetail: z.boolean().optional() }).array().max(50),
});
const outputChunk = z.object({ detail: z.string().max(8192), next: z.number().int().nonnegative().nullable() });

export function cachedTrace(cache: PeerChatCache, workspace: string, host: string, resource: string) {
  if (tracePath.test(resource) || processPath.test(resource)) return cache.read(workspace, host, "trace", resource);
}

export function rememberPeerRead(cache: PeerChatCache, workspace: string, host: string, resource: string, result: unknown) {
  if (processPath.test(resource)) {
    const value = (resource.includes("&page=") ? summaryPage : outputChunk).safeParse(result);
    if (value.success) cache.write(workspace, host, "trace", resource, value.data);
    return;
  }
  const trace = tracePath.exec(resource);
  if (trace) {
    const value = z.object({ traceSteps: TraceStepSchema.array() }).safeParse(result);
    if (value.success && traceVersion(value.data.traceSteps) === trace[3]) cache.write(workspace, host, "trace", resource, value.data);
    return;
  }
  if (/^conversations\?replies=1&previews=1&threads=1(?:&cursor=1)?$/u.test(resource)) {
    cache.write(workspace, host, "index", "", result);
    return;
  }
  const match = /^conversations\/([\w.-]+)\/messages\?(.+)$/u.exec(resource);
  if (!match) return;
  const params = new URLSearchParams(match[2]);
  if (!params.has("limit")) return;
  const parsed = pageSchema.safeParse(result);
  if (!parsed.success) return;
  const page = parsed.data;
  if (!page.messages.every(message => message.conversationId === match[1])) return;
  if (params.has("before")) {
    if (params.get("historyVersion") === page.historyVersion) cache.write(workspace, host, "history", resource, page);
    return;
  }
  const previous = pageSchema.safeParse(cache.read(workspace, host, "history", match[1])).data;
  if (page.from) {
    if (!previous || previous.historyVersion !== params.get("historyVersion") ||
      previous.pageStart + previous.messages.length !== page.from) return;
    if (page.historyVersion === previous.historyVersion && !page.messages.length) return;
    const combined = previous.messages.concat(page.messages);
    const kept = combined.slice(-30);
    const evicted = combined.slice(0, Math.max(0, combined.length - kept.length));
    const keptIds = new Set(kept.map(({ id }) => id));
    const neededTargets = new Set<string>();
    for (const message of kept) {
      if (message.replyToMessageId && !keptIds.has(message.replyToMessageId)) neededTargets.add(message.replyToMessageId);
    }
    const mergedTargets = { ...previous.replyTargets, ...page.replyTargets };
    for (const message of evicted) {
      if (neededTargets.has(message.id)) mergedTargets[message.id] = toReplyTarget(message);
    }
    const replyTargets = Object.fromEntries(Object.entries(mergedTargets).filter(([id]) => neededTargets.has(id)));
    page.messages = kept;
    page.pageStart = Number(page.historyVersion.split("-")[0]) - page.messages.length;
    page.from = 0;
    const merge = <T>(a: Record<string, T>, b: Record<string, T>) =>
      Object.fromEntries(page.messages.flatMap(({ id }) => {
        const value = b[id] ?? a[id];
        return value === undefined ? [] : [[id, value]];
      }));
    page.traceRefs = merge(previous.traceRefs, page.traceRefs);
    page.replyParts = merge(previous.replyParts, page.replyParts);
    page.replyPositions = merge(previous.replyPositions, page.replyPositions);
    if (Object.keys(replyTargets).length) page.replyTargets = replyTargets;
    else delete page.replyTargets;
  }
  if (page.pageStart + page.messages.length === Number(page.historyVersion.split("-")[0])) {
    if (previous && latestMessageSeq(page.messages) < latestMessageSeq(previous.messages)) return;
    cache.write(workspace, host, "history", match[1], page);
  }
}
