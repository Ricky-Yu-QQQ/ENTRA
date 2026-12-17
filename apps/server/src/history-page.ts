import { createHash } from "node:crypto";
import type { Message, ReplyPosition, TraceStep } from "@entra/contracts";
import { ServiceError } from "@entra/core";

export function traceVersion(steps: TraceStep[]) {
  return createHash("sha256").update(JSON.stringify(steps)).digest("hex");
}

// Offsets refer to the whole authenticated prefix, never to the size of the client's window.
export function historyPage(messages: Message[], parts: Record<string, string[]>, positions: Record<string, ReplyPosition>,
  version: string | undefined, page?: { limit: number; before?: string }, compact = false) {
  let from = 0, historyVersion: string | undefined;
  if (version !== undefined || page) {
    const length = Number(version?.split("-")[0]);
    const hash = createHash("sha256");
    // A compact cursor must not acknowledge a legacy full-trace snapshot (or vice versa).
    if (page || compact) hash.update("compact-history-v1");
    for (const [index, message] of messages.entries()) {
      hash.update(JSON.stringify([message, parts[message.id], positions[message.id]]));
      if (index + 1 === length && version === length + "-" + hash.copy().digest("hex")) from = length;
    }
    historyVersion = messages.length + "-" + hash.digest("hex");
  }
  if (!page) {
    for (let i = 0; i < from; i++) {
      delete parts[messages[i].id];
      delete positions[messages[i].id];
    }
    const rows = messages.slice(from);
    const traceRefs: Record<string, { version: string; count: number }> = {};
    const visible = compact ? rows.map(message => {
      const steps = message.traceSteps;
      if (!steps.length) return message;
      traceRefs[message.id] = { version: traceVersion(steps), count: steps.length };
      return { ...message, traceSteps: [] };
    }) : rows;
    return { messages: visible, ...(compact && { traceRefs }), ...(historyVersion && { historyVersion, from }),
      replyParts: parts, replyPositions: positions };
  }
  const end = page.before ? messages.findIndex(m => m.id === page.before) : messages.length;
  if (end < 0 || (page.before && version && version !== "0" && (!from || end >= from))) {
    throw new ServiceError(409, "Conversation history changed. Refresh before reading older messages.");
  }
  const refs: Record<string, { version: string; count: number }> = {};
  let start = end, bytes = 0;
  const rows: Message[] = [];
  const lower = page.before ? 0 : from;
  while (start > lower && rows.length < page.limit) {
    const message = messages[start - 1];
    const row = { ...message, traceSteps: [] };
    const steps = message.traceSteps;
    const size = Buffer.byteLength(JSON.stringify([row, parts[row.id], positions[row.id]])) + (steps.length ? 160 : 0);
    // Always include at least one complete message, even a large paste.
    if (rows.length && bytes + size > 46_000) break;
    bytes += size;
    if (steps.length) refs[row.id] = { version: traceVersion(steps), count: steps.length };
    rows.push(row);
    start--;
  }
  const pick = <T>(map: Record<string, T>) => Object.fromEntries(rows.flatMap(({ id }) => Object.hasOwn(map, id) ? [[id, map[id]]] : []));
  return {
    messages: rows.reverse(), ...(historyVersion && { historyVersion, from: start === lower ? lower : 0 }),
    pageStart: start, traceRefs: refs,
    replyParts: pick(parts), replyPositions: pick(positions),
  };
}
