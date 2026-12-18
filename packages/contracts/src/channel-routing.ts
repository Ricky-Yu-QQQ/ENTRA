export type Recipient = { id: string; name: string };

// Shared by the composer and the authoritative server. Never expand an unresolved address.
export function channelAudience(
  members: Recipient[],
  content: string,
  options: {
    targetAgentIds?: string[];
    broadcast?: boolean;
    quoted?: string | null;
    sender?: string;
    onMention?: (start: number, end: number, id: string) => void;
  } = {},
) {
  const ids = new Set<string>();
  let broadcast = !!options.broadcast;
  let invalid = false;
  if (options.targetAgentIds) {
    broadcast = false;
    for (const id of options.targetAgentIds) ids.add(id);
    if (!ids.size) invalid = true;
  } else {
    if (options.quoted) ids.add(options.quoted);
    const text = content.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^\s*>.*$/gmu, value => " ".repeat(value.length));
    const handles = members
      .flatMap(({ id, name }) => [name, id].map((value) => ({ id, value })))
      .filter((h) => h.value)
      .sort((a, b) => b.value.length - a.value.length);
    let previousEnd = -1;
    for (const hit of text.matchAll(/@/gu)) {
      const index = hit.index;
      if (index !== previousEnd && /[\w.+-]/u.test(text[index - 1] ?? "")) continue;
      const tail = text.slice(index + 1);
      const all = /^(?:everyone|all|所有人)(?![\w-])/iu.exec(tail);
      if (all) {
        broadcast = true;
        previousEnd = index + 1 + all[0].length;
        options.onMention?.(index, previousEnd, "*");
        continue;
      }
      const matches = handles.filter(
        (h) =>
          tail.slice(0, h.value.length).toLowerCase() === h.value.toLowerCase() &&
          !/[\w-]/u.test(tail[h.value.length] ?? ""),
      );
      const first = matches[0];
      if (!first || matches.some((h) => h.value.length === first.value.length && h.id !== first.id)) invalid = true;
      else {
        ids.add(first.id);
        previousEnd = index + 1 + first.value.length;
        options.onMention?.(index, previousEnd, first.id);
      }
    }
  }
  if ([...ids].some((id) => !members.some((m) => m.id === id))) invalid = true;
  const kind = broadcast ? "broadcast" : ids.size ? "direct" : "open";
  const targets = invalid ? [] : members.filter((m) => m.id !== options.sender && (kind !== "direct" || ids.has(m.id)));
  return { kind, targets, invalid } as const;
}

// Deliberately synchronous. No model call, conversation history or private context.
// Only an explicit role salutation narrows a request. Missing role data fails open.
export function filterOpenRecipients(
  targets: Recipient[], content: string, roleFor: (id: string) => string | undefined,
) {
  const text = content.trim();
  if (/^(?:谢谢(?:大家)?|多谢|收到|好的|辛苦了|thanks(?: everyone)?|thank you|ok(?:ay)?)[。!.！]*$/iu.test(text)) return [];
  const salutation = /^(?:请|麻烦|please\s+)?([^:：,，\n]{2,48})[:：,，]\s*\S/iu.exec(text);
  if (!salutation) return targets;
  try {
    const role = salutation[1].trim().toLowerCase();
    const matches: Recipient[] = [];
    for (const item of targets) {
      const candidate = roleFor(item.id)?.trim().toLowerCase();
      if (!candidate) return targets;
      if (candidate === role) matches.push(item);
    }
    return matches.length ? matches : targets;
  } catch {
    return targets;
  }
}
