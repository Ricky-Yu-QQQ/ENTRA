import { createEffect, onCleanup } from "solid-js";

export function continueOrderedList(editor: HTMLTextAreaElement, write: (value: string) => void): boolean {
  const { value, selectionStart: cursor, selectionEnd } = editor;
  if (cursor !== selectionEnd) return false;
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
  if (!text.trim()) {
    if (cursor < value.length && value[cursor] !== "\n") return false;
    editor.setRangeText("", start, cursor, "end");
  } else {
    const next = String(Number(number) + 1);
    if (next.length > 9) return false;
    editor.setRangeText(`\n${indent}${next.padStart(number.length, "0")}${delimiter}${spacing}`, cursor, cursor, "end");
  }
  write(editor.value);
  return true;
}

// WebKitGTK can omit historyUndo on Ctrl+Z or group a deletion with the preceding typing.
// Keep only the deleted spans of the current plain-text edit sequence, never a persisted history.
export function trackDraftDeletions(field: HTMLTextAreaElement, key: () => string, draft: () => string) {
  const history: { start: number; removed: string; backward: boolean }[] = [];
  let owner = key();
  let expected = draft();
  createEffect(() => {
    const next = key();
    const value = draft();
    if (owner !== next || expected !== value) history.length = 0;
    owner = next;
    expected = value;
  });

  // Capture before the composer's input handler updates the canonical draft.
  function record(event: Event) {
    const input = event as InputEvent;
    if (input.inputType === "historyUndo") return;
    const before = draft();
    const start = field.selectionStart;
    const end = start + before.length - field.value.length;
    if (input.isComposing || !/^deleteContent(Backward|Forward)$/u.test(input.inputType) ||
        end <= start || before.slice(0, start) + before.slice(end) !== field.value) {
      history.length = 0;
      return;
    }
    history.push({ start, removed: before.slice(start, end), backward: input.inputType === "deleteContentBackward" });
    if (history.length > 100) history.shift();
    expected = field.value;
  }

  function undo(event: KeyboardEvent) {
    if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== "z" ||
        event.isComposing || event.keyCode === 229 || event.defaultPrevented || field.hidden ||
        owner !== key() || expected !== field.value || expected !== draft()) return;
    const edit = history.pop();
    if (!edit) return;
    event.preventDefault();
    field.setRangeText(edit.removed, edit.start, edit.start, edit.backward ? "end" : "start");
    expected = field.value;
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "historyUndo" }));
  }

  field.addEventListener("input", record, true);
  field.addEventListener("keydown", undo);
  onCleanup(() => {
    field.removeEventListener("input", record, true);
    field.removeEventListener("keydown", undo);
  });
}
