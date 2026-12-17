import { classifyCommand } from "@entra/providers";
import type { TaskEvent, TraceStep } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import { z } from "zod";

const index = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const processQuery = z.object({
  page: index.optional(), step: index.optional(), offset: index.optional(),
}).refine(q => (q.page === undefined || q.step === undefined) && (q.offset === undefined || q.step !== undefined));

// Classify known executables without sending a command, its flags or arguments.
function operation(step: TraceStep) {
  if (step.actions?.length) return step.actions[0].kind;
  if (step.label !== "commandExecution" || !step.detail) return step.label;
  // Legacy completed calls may store only stdout. Never treat that output as a command.
  if (step.status !== "running" && !step.detail.startsWith("$ ")) return step.label;
  return classifyCommand(step.detail.split("\n", 1)[0]);
}

function summary(step: TraceStep) {
  const { detail, ...rest } = step;
  return step.kind === "commentary" ? step : { ...rest, label: operation(step), hasDetail: !!detail };
}

export function processView(steps: TraceStep[], query: z.infer<typeof processQuery>) {
  if (query.step !== undefined) {
    const step = steps[query.step];
    if (!step) throw new ServiceError(404, "Step not found");
    const text = step.detail ?? "";
    const start = query.offset ?? 0;
    let end = Math.min(text.length, start + 8192);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
    return { detail: text.slice(start, end), next: end < text.length ? end : null };
  }
  if (query.page === undefined) return { traceSteps: steps };
  const start = query.page * 50;
  return { steps: steps.slice(start, start + 50).map(summary), total: steps.length };
}

// Project only desktop subscriptions. The durable journal and legacy clients retain full payloads.
export function processEvent(event: TaskEvent): TaskEvent {
  const { type, payload } = event;
  if (type === "tool_call" || type === "tool_update" || type === "plan_updated") {
    const { step, traceSteps } = payload;
    return { ...event, payload: {
      ...(!!step && typeof step === "object" && { step: summary(step as TraceStep) }),
      ...(Array.isArray(traceSteps) && { traceSteps: traceSteps.map(summary) }),
    } };
  }
  if (payload.message && typeof payload.message === "object" && "traceSteps" in payload.message) {
    return { ...event, payload: { ...payload, message: { ...payload.message, traceSteps: [] } } };
  }
  return event;
}
