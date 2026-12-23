import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { IdleJobScheduler } from "../src/idle-jobs.js";
import { continuationGate } from "@entra/core";

it("applies all holds together, and rejects stale work before allowing a retry", () => {
  const facts = { pendingUser: true, pendingApproval: true };
  expect(continuationGate(facts)).toEqual({
    decision: "hold",
    reasons: ["input", "approval"],
  });
  expect(continuationGate({ ...facts, pendingUser: false }).decision).toBe(
    "hold",
  );
  expect(continuationGate({ ...facts, revoked: true }).decision).toBe("reject");
  expect(continuationGate({ duplicate: true }).decision).toBe("duplicate");
  expect(continuationGate({}).decision).toBe("allow");
});

it("merges idle ranges, yields to the foreground and does not inherit compaction consent", () => {
  const db = new DatabaseSync(":memory:");
  const scheduler = new IdleJobScheduler(db);
  const item = {
    conversationId: "c",
    agentId: "b",
    purpose: "memory" as const,
    throughSeq: 20,
    dueAt: 100,
  };
  scheduler.register(item);
  scheduler.register({ ...item, throughSeq: 22 });
  scheduler.register({ ...item, purpose: "compact" });
  expect(scheduler.claimDue(99)).toBeUndefined();
  const a = scheduler.claimDue(100)!;
  expect(a.throughSeq).toBe(22);
  expect(scheduler.claimDue(100)).toBeUndefined();
  scheduler.cancel("c");
  expect(a.signal.aborted).toBe(true);
  expect(scheduler.finish(a)).toBe(false);
  scheduler.register({ ...item, throughSeq: 24 });
  const b = scheduler.claimDue(110)!;
  expect(scheduler.finish(b)).toBe(true);
  scheduler.register(item);
  expect(scheduler.claimDue(120)).toBeUndefined();
  db.close();
});

it("isolates purposes and caps durable exponential retries",()=>{
 const db=new DatabaseSync(":memory:");
 const scheduler=new IdleJobScheduler(db,()=>true);
 const item={conversationId:"c",agentId:"a",throughSeq:1,dueAt:1};
 scheduler.register({...item,purpose:"compact"});
 scheduler.register({...item,purpose:"memory"});
 scheduler.cancel("c","memory");
 const compact=scheduler.claimDue(1)!;
 expect(compact.purpose).toBe("compact");
 scheduler.finish(compact);
 scheduler.register({...item,purpose:"memory"});
 let at=1;
 for(let i=0;i<5;i++){
   const job=scheduler.claimDue(at)!;
   scheduler.fail(job,at,60000);
   at+=60000*2**i;
   expect(scheduler.claimDue(at-1)).toBeUndefined();
 }
 expect(new IdleJobScheduler(db).claimDue(at+999999)).toBeUndefined();
 db.close();
});
