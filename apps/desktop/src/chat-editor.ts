export function continueOrderedList(editor: HTMLTextAreaElement, write: (value: string) => void): boolean {
  const { value, selectionStart: cursor, selectionEnd } = editor;
  if (cursor !== selectionEnd || (cursor < value.length && value[cursor] !== "\n")) return false;
  const start = cursor === 0 ? 0 : value.lastIndexOf("\n", cursor - 1) + 1;
  const item = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(.*)$/u.exec(value.slice(start, cursor));
  if (!item) return false;

  // A fenced code block may contain text that looks like a list marker.
  let fence = "";
  for (const line of value.slice(0, start).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!marker) continue;
    if (!fence) fence = marker[1];
    else if (fence[0] === marker[1][0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
  }
  if (fence) return false;

  const [, indent, number, delimiter, spacing, text] = item;
  if (!text.trim()) editor.setRangeText("", start, cursor, "end");
  else {
    const next = String(Number(number) + 1);
    if (next.length > 9) return false;
    editor.setRangeText(`\n${indent}${next.padStart(number.length, "0")}${delimiter}${spacing}`, cursor, cursor, "end");
  }
  write(editor.value);
  return true;
}
