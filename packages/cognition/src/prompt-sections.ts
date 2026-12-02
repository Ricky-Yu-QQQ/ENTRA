export interface PromptSection {
  text?: string;
  /** Required sections have no priority. Smaller numbers give optional sections first claim on the budget. */
  optionalPriority?: number;
}

export function renderPromptSections(sections: readonly PromptSection[], maxBytes = Infinity): string {
  const separator = "\n\n";
  const entries = sections.flatMap(({ text, optionalPriority }) =>
    text ? [{ text, optionalPriority, bytes: Buffer.byteLength(text) + separator.length }] : []);
  const selected = new Set(entries.filter(({ optionalPriority }) => optionalPriority === undefined));
  let bytes = [...selected].reduce((total, entry) => total + entry.bytes, -separator.length);
  for (const entry of entries.filter(({ optionalPriority }) => optionalPriority !== undefined)
    .sort((a, b) => a.optionalPriority! - b.optionalPriority!)) {
    if (bytes + entry.bytes > maxBytes) continue;
    selected.add(entry);
    bytes += entry.bytes;
  }
  return entries.filter((entry) => selected.has(entry)).map(({ text }) => text).join(separator);
}
