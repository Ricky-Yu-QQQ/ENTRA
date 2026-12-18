import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { TaskRun } from "@entra/contracts";
import { runMigrations } from "@entra/storage";
import { WorkspaceDelegations } from "../src/workspace-delegations.js";

it("keeps a manual cross-host reply in its original chat and persists separate rejection and delivery records", async () => {
  const sql = new DatabaseSync(":memory:");
  try {
    runMigrations(sql);
    const hostId = "a".repeat(64);
    const target = hostId + "~peer";
    const incoming = { hostId, id:"request", manual:true, expectsReply:true, sourceAgentId:"peer",
      sourceName:"Peer", workspacePath:"/fixture", projectId:null, message:"Check this" };
    // Use minimal task records for the origin and its dispatched child.
    sql.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO tasks(id,conversation_id,agent_id,title,description,status,attempt_count,created_at,updated_at)
        VALUES ('parent','main','bot','test','test','COMPLETED',1,'now','now');
      INSERT INTO task_runs(id,task_id,conversation_id,agent_id,provider_id,attempt,status,started_at)
        VALUES ('parent-run','parent','main','bot','simulated',1,'COMPLETED','now');
      INSERT INTO task_plans(task_id,origin_run_id) VALUES ('child','parent-run');
      INSERT INTO messages(seq,id,conversation_id,role,content,created_at,assistant_interaction)
        VALUES (1,'message','main','assistant','Check this','now','{"requestId":"request"}');`);
    sql.prepare("INSERT INTO workspace_incoming VALUES (?,?,?,?)").run(hostId,"request","parent",JSON.stringify(incoming));
    const message = {id:"message", conversationId:"main", content:"Check this", createdAt:"2025-01-01", artifacts:[],
      assistantInteraction:{kind:"received", requestId:"request", workspaceDelegationId:"request", peerAgentId:target, peerName:"Peer"}};
    const db = {
      sqlite: sql, transaction: (fn:()=>unknown) => fn(),
      getThread: (id:string) => ({kind:id==="main"?"main":"side"}),
      getConversation: (id:string) => ({agentId:"bot",activeRunId:id+"-run"}),
      getAgent: () => ({workspacePath:"/fixture"}), defaultConversation:()=>({id:"main"}),
      getTask: () => ({id:"parent",conversationId:"main",status:"COMPLETED"}),
      getMessage: () => message, listMessages: () => [message], getAssistantMessage: () => undefined,
    };
    const assistants = {
      workspaceNoticeForTask: () => ({conversationId:"main",assistantInteraction:{taskId:"child"}}),
      claimReply: () => {
        sql.exec("INSERT OR IGNORE INTO bot_reply_attempts VALUES ('parent','request','hash')");
        return true;
      },
    };
    const call = vi.fn().mockResolvedValue("delivered");
    const service = new WorkspaceDelegations(db as never, {} as never, {} as never, {} as never,
      assistants as never, {} as never, {call} as never, {queue:call} as never);
    const run = (id:string) => ({id:id+"-run",agentId:"bot",conversationId:id,taskId:id} as TaskRun);
    const reply = (id:string) => service.reply(run(id),"request","Checked",target);
    expect(await reply("child")).toMatchObject({delivered:false,retryable:false,reason:"reply_from_original_chat"});
    expect(await reply("unrelated")).toEqual(expect.not.objectContaining({reason:"reply_from_original_chat"}));
    expect(call).not.toHaveBeenCalled();
    expect(() => service.retryReply("child","request")).toThrow("unavailable");
    expect(service.inbox(run("main"),0).request).toMatchObject({requestId:"request",botId:target});
    expect(service.inbox(run("main"),999).request).toBeUndefined();
    call.mockResolvedValueOnce("offline");
    expect(await reply("main")).toMatchObject({status:"offline"});
    const retry = service.retryReply("main","request");
    expect(() => service.retryReply("main","request")).toThrow("unavailable");
    expect(await retry).toMatchObject({status:"delivered"});
    expect(await reply("main")).toMatchObject({status:"duplicate"});
    expect(call).toHaveBeenCalledTimes(2);
    expect(service.inbox(run("main"),0).request).toBeUndefined();
    expect(service.readChat("main","message").messages.map(m=>m.deliveryStatus)).toEqual([undefined,"original_chat","delivered"]);
  } finally { sql.close(); }
});
