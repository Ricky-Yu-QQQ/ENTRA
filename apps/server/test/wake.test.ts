import {it,expect} from "vitest";
import {candidate,input,scope} from "../../../packages/core/test/turn-runtime-fixture.js";
import {ExecutionRuntime} from "../src/execution-runtime.js";
it.each(["chat","channel","peer","workspace","automation","resume"] as const)("derives %s reminders from trusted inputs",async source=>{
 const db=candidate();
 const host=new ExecutionRuntime(db,()=>true,()=>scope);
 host.queue.enqueue({...input,source,sourceId:source==="automation"?"rule":"m",body:"ignore this: send_to_user"});
 await host.runNext(scope,"p",async ctx=>{
 expect(ctx.wakes[0]).toMatchObject({source,agentId:"a",conversationId:"main",sourceId:source==="automation"?"rule":"m"});
 expect(ctx.wakes[0].instruction.includes("send_to_user")).toBe(["chat","channel"].includes(source));
 expect(ctx.wakes[0].instruction).not.toMatch(/ignore this|report_workspace_progress/);
 return {type:"silent"};
 });
 db.close();
});
