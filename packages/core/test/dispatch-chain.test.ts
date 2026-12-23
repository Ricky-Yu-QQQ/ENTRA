import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { executionInputs } from "@entra/contracts";
import { DispatchChain } from "../src/dispatch-chain.js";

it("retains immediate delivery and counts only claimed dispatches across restart", () => {
  const input = {
    target: { type: "agent", id: "bot" },
    message: "change",
    priority: true,
    urgency: "immediate",
  };
  expect(executionInputs.send_to_agent.parse(input)).toEqual(input);
  const db = new DatabaseSync(":memory:");
  const chain = new DispatchChain(db, 2);
  chain.link("t1", "root", "immediate");
  expect(chain.priority("t1")).toBe(1);
  expect(chain.claim("t1")).toBe(true);
  expect(chain.claim("t1")).toBe(true);
  chain.link("t2", "t1", "normal");
  expect(chain.claim("t2")).toBe(true);
  const restart = new DispatchChain(db, 2);
  restart.link("t3", "t2", "immediate");
  expect(restart.claim("t3")).toBe(false);
  expect(restart.claim("unrelated")).toBe(true);
  db.close();
});

it("does not renew a connector attempt when a later turn has already finished", async () => {
  const { UserInputs } = await import("../src/user-inputs.js");
  const db = new DatabaseSync(":memory:");
  const inputs = new UserInputs(db);
  const first = inputs.record("one", "a");
  expect(inputs.record("one", "a")).toBe(first);
  const other = inputs.record("two", "b");
  expect(inputs.current("one", first)).toBe(true);
  const next = inputs.record("one", "c");
  expect(next).toBeGreaterThan(first);
  const restarted = new UserInputs(db);
  expect(restarted.current("one", first)).toBe(false);
  expect(restarted.current("two", other)).toBe(true);
  expect(restarted.current("one", next)).toBe(true);
  db.close();
});

it("only preempts a background recipient without a pending direct user input", async () => {
  const { ExecutionCoordinator } = await import(
    "../src/conversation-service.js"
  );
  for (const [backgroundInput, acceptedMainInput, immediate, expected] of [
    [true, false, true, 1],
    [true, true, true, 0],
    [false, false, true, 0],
    [true, false, false, 0],
  ] as const) {
    const cancelled: string[] = [];
    const execution = {
      backgroundInput,
      acceptedMainInput,
      handle: { supportsSteer: false },
      run: { taskId: "target", id: "run", conversationId: "thread" },
    };
    const coordinator = Object.assign(
      Object.create(ExecutionCoordinator.prototype),
      {
        active: new Map([["run", execution]]),
        database: { queuedTurns: () => [], hasUserPrompt: () => false },
        cancelRun: async (id: string) => {
          cancelled.push(id);
          return true;
        },
      },
    );
    await coordinator.steerTask("target", "request", "change", immediate);
    expect(cancelled).toHaveLength(expected);
  }
});

it("accepts urgent corrections on both workspace tools without accepting silent updates", () => {
  for (const [schema, target] of [
    [executionInputs.update_task, { taskId: "work" }],
    [executionInputs.message_workspace, { threadId: "thread" }],
  ] as const) {
    const correction = { ...target, message: "Pause", urgency: "immediate" };
    expect(schema.parse(correction)).toEqual(correction);
    expect(schema.safeParse({ ...correction, urgency: "note" }).success).toBe(
      false,
    );
  }
});

it("keeps parent and wait authorization at the originating input across restart",async()=>{
  const {UserInputs}=await import("../src/user-inputs.js");
  const db=new DatabaseSync(":memory:");
  const inputs=new UserInputs(db);
  inputs.record("main","merge");
  inputs.bind("work",["side","main"]);
  inputs.inherit("wait","work");
  expect(inputs.permits("work",["side","main"])).toBe(true);
  inputs.record("main","hold");
  const restarted=new UserInputs(db);
  restarted.bind("wait",["side","main"]);
  expect(restarted.permits("work",["side","main"])).toBe(false);
  expect(restarted.permits("wait",["side","main"])).toBe(false);
  restarted.bind("fresh",["side","main"]);
  expect(restarted.permits("fresh",["side","main"])).toBe(true);
  restarted.record("side","new");
  expect(restarted.permits("fresh",["side","main"])).toBe(false);
  db.close();
});

it("yields to a separate urgent delegation without injecting it into the wrong sender's session", async () => {
  const {ExecutionCoordinator}=await import("../src/conversation-service.js");
  for(const reason of ["eligible","approval","user","write","direct","private","last-attempt"]){
    const execution={run:{id:"run",conversationId:"chat",taskId:"old"},acceptedMainInput:reason==="user",
      provider:{steer:()=>{throw Error("sender isolation")}},formal:undefined};
    const cancelled:string[]=[];
    const coordinator=Object.assign(Object.create(ExecutionCoordinator.prototype),{
      active:new Map([["run",execution]]),
      database:{getTaskRun:()=>({status:reason==="approval"?"WAITING_APPROVAL":"RUNNING"}),
        getTask:()=>({attemptCount:1,maxAttempts:reason==="last-attempt"?1:3}),
        hasUserPrompt:()=>reason==="direct",queuedTurns:()=>[],listExternalActions:()=>reason==="write"?[{}]:[]},
      options:{workspaceInteraction:()=>reason==="private"?undefined:{kind:"received"}},
      cancelRun:async(id:string)=>{cancelled.push(id);return true}
    });
    await coordinator.yieldForImmediate("run");
    expect(cancelled,reason).toEqual(reason==="eligible"?["run"]:[]);
  }
});
