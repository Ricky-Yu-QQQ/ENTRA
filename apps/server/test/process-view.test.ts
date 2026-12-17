import { expect, it } from "vitest";
import type { TaskEvent, TraceStep } from "@entra/contracts";
import { processEvent, processQuery, processView } from "../src/process-view.js";

const step: TraceStep = {
  id: "tool", label: "commandExecution", kind: "tool", status: "running",
  startedAt: new Date().toISOString(), durationMs: 1, detail: "$ rg query secret.txt\nprivate output",
};
function event(type: TaskEvent["type"], payload: TaskEvent["payload"]): TaskEvent {
  return { id: "id", seq: 1, type, payload, createdAt: step.startedAt };
}

it("projects desktop calls, updates, plans and final events without changing journal data", () => {
  for (const type of ["tool_call", "tool_update"] as const) {
    const source = event(type, { step, args: "secret", output: "private output" });
    const result = processEvent(source);
    expect(result.payload.step).toMatchObject({ label: "searchFiles", hasDetail: true });
    expect(JSON.stringify(result)).not.toMatch(/secret|private output/);
    expect(source.payload.step).toEqual(step);
  }
  const commentary = { ...step, kind: "commentary", detail: "Running tests" };
  expect(processEvent(event("tool_update", {step: commentary})).payload.step).toEqual(commentary);
  expect(processEvent(event("plan_updated", {traceSteps:[step]})).payload.traceSteps).toEqual([expect.not.objectContaining({detail:step.detail})]);
  for (const type of ["message_added","run_failed","run_finished","run_cancelled"] as const) {
    const message = {content:"reply", traceSteps:[step]};
    expect(processEvent(event(type,{message})).payload.message).toEqual({content:"reply", traceSteps:[]});
  }
});

it("bounds pages and preserves unicode across output chunks", () => {
  const detail = "a".repeat(8191) + "🧪尾";
  const rows = Array.from({length:51}, (_,id) => ({ ...step, id: String(id), detail }));
  expect(processView(rows,{page:1})).toMatchObject({total:51,steps:[{id:"50",hasDetail:true}]});
  expect(processView(rows,{step:0})).toEqual({detail:"a".repeat(8191),next:8191});
  expect(processView(rows,{step:0,offset:8191})).toEqual({detail:"🧪尾",next:null});
  expect(() => processView(rows,{step:51})).toThrow("Step not found");
  for (const bad of [{step:-1},{page:0,step:1},{page:1.5},{offset:1}]) expect(processQuery.safeParse(bad).success).toBe(false);
});
