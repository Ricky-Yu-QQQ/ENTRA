import type { JSX } from "solid-js";
import { Show } from "solid-js";
import { ChevronRight, ListChecks } from "./icons";
import { taskActivityLabel } from "./task-activity";

export function TaskRow(p: {
  item: Parameters<typeof taskActivityLabel>[0] & { taskTitle?: string };
  member?: JSX.Element;
  open?: () => void;
}) {
  return <button type="button" class="timeline-summary collaboration-link" disabled={!p.open}
    title={p.item.taskTitle} data-hint={p.item.taskTitle} onClick={() => p.open?.()}>
    {p.member}
    <ListChecks size={14} aria-hidden="true" />
    <span>{taskActivityLabel(p.item)}</span>
    <strong class="timeline-name timeline-task-name">{p.item.taskTitle}</strong>
    <Show when={p.open}><ChevronRight size={14} aria-hidden="true" /></Show>
  </button>;
}
