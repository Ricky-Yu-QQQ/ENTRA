import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { TaskRun } from "@entra/contracts";
import { EntraDatabase, runMigrations } from "@entra/storage";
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
      sqlite: sql, conversationArtifactIds:()=>new Set(["file"]), transaction: (fn:()=>unknown) => fn(),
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
      assistants as never, {read:()=>({artifact:{id:"file",name:"note.txt",kind:"file"},content:Buffer.from("data")})} as never, {call,connectorDirectory:()=>({peers:[{id:hostId}]})} as never, {queue:call} as never);
    const run = (id:string) => ({id:id+"-run",agentId:"bot",conversationId:id,taskId:id} as TaskRun);
    const reply = (id:string) => service.reply(run(id),"request","Checked",target,["file"]);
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
    expect(call.mock.calls[1][3].attachments).toEqual([{name:"note.txt",kind:"file",bytes:"ZGF0YQ=="}]);
    expect(service.inbox(run("main"),0).request).toBeUndefined();
    expect(service.readChat("main","message").messages.map(m=>m.deliveryStatus)).toEqual([undefined,"original_chat","delivered"]);
  } finally { sql.close(); }
});

it.each([3999,4000,4001,5622])("pins legacy reply pages across followups (%i units)", length=>{
 const sqlite=new DatabaseSync(":memory:");
 try {
 runMigrations(sqlite);
 const id="12345678-1234-4123-8123-123456789abc",host="a".repeat(64);
 const entry={id,conversationId:"main",agentId:"a",targetHostId:host,targetAgentId:"b",targetName:"B",message:"hi",status:"COMPLETED",attemptCount:1,cancellationPending:false,updatedAt:"now",replyMessageId:"one"};
 sqlite.exec("PRAGMA foreign_keys=OFF");
 const save=()=>sqlite.prepare("INSERT OR REPLACE INTO workspace_outgoing VALUES(?,'main','a','key',?)").run(id,JSON.stringify(entry));
 save();
 sqlite.prepare("INSERT INTO messages(seq,id,conversation_id,role,content,created_at,assistant_interaction) VALUES(1,'sent','main','system','hi','now',?)").run(JSON.stringify({requestId:id,kind:"sent"}));
 const content=length<=4000?"中".repeat(length):"中".repeat(3999)+"😀"+("é".repeat(811)).slice(0,length-4001);
 const db={sqlite,transaction:(fn:()=>unknown)=>fn(),getAgent:()=>undefined,getTask:()=>undefined,
 getMessage:(key:string)=>({id:key,conversationId:"main",seq:2,content:key==="one"?content:"next",artifacts:[],
 assistantInteraction:{kind:key==="bad"?"sent":"reply",workspaceDelegationId:id,requestId:id,peerAgentId:host+"~b"}})};
 const service=new WorkspaceDelegations(db as never,{} as never,{} as never,{} as never,{workspaceNoticeForTask:()=>undefined} as never,{} as never,{} as never,{} as never);
 const run={conversationId:"main",agentId:"a",taskId:"t",id:"r"} as TaskRun;
 const first=service.taskStatus(run,id,0)!;
 expect(first.page).toMatchObject({messageId:"one",total:length,nextOffset:length<=4000?null:3999});
 expect(service.inbox(run,0).replies[0]).toMatchObject({body:first.result,page:first.page});
 entry.replyMessageId="two";save();
 expect(service.taskStatus(run,id,0)?.result).toBe("next");
 const page=(key:string,offset=0,floor=0)=>service.taskStatus(run,id,floor,key,offset);
 expect(page("bad")).toBeUndefined();
 expect(page("one",0,1)).toBeUndefined();
 expect(service.taskStatus({...run,agentId:"b"},id,0,"one")).toBeUndefined();
 if(length>4000){
 expect(page("one",4000)).toBeUndefined();
 const tail=page("one",3999)!;
 expect(tail.page?.nextOffset).toBeNull();
 expect(first.result!+tail.result).toBe(content);
 }
 }finally{sqlite.close()}
});

it("separates automatic return from local reports and audits an extra attempt without its payload", async()=>{
 const sqlite=new DatabaseSync(":memory:");
 try{
 runMigrations(sqlite);
 sqlite.exec(`PRAGMA foreign_keys=OFF;
 INSERT INTO tasks(id,conversation_id,agent_id,title,description,status,attempt_count,created_at,updated_at)
 VALUES ('in','main','a','test','test','COMPLETED',1,'now','now'),('summary','main','a','test','test','RUNNING',1,'now','now');`);
 const hostId="b".repeat(64);
 sqlite.prepare("INSERT INTO workspace_incoming VALUES(?,?,?,?)").run(hostId,"req","in",JSON.stringify({hostId,id:"req",sourceAgentId:"b",workspacePath:"w",projectId:null,expectsReply:true}));
 const db=Object.assign(Object.create(EntraDatabase.prototype),{sqlite,getAssistantMessage:()=>undefined,getAgent:()=>({workspacePath:"w"}),getConversation:()=>({activeRunId:"r"}),getThread:()=>({kind:"main"})});
 expect.soft(db.shouldSummarizeWorkspace({taskId:"in",conversationId:"main",id:"r"})).toBe(false);
 const service=new WorkspaceDelegations(db,{} as never,{} as never,{} as never,{} as never,{} as never,{connectorDirectory:()=>({peers:[{id:hostId}]})} as never,{} as never);
 const run={id:"r",agentId:"a",conversationId:"main",taskId:"summary"} as TaskRun;
 expect(await service.reply(run,"req","sensitive",hostId+"~b")).toMatchObject({reason:"automatic_return",receipt:"unknown",retryable:false});
 expect(sqlite.prepare("SELECT body,status FROM workspace_reply_log WHERE task='in' AND origin='summary'").get()).toEqual({body:"automatic_return:unknown",status:"rejected"});
 }finally{sqlite.close()}
});

it("retrieves long delegated answers intact and refuses mixed revisions or revoked pairing", async () => {
  const answer = "远".repeat(15999) + "🌱".repeat(10000) + "末尾证据";
  let content = answer;
  let paired = true;
  let manual = false;
  const db = {sqlite:{exec:()=>{},prepare:()=>({get:()=>undefined})}};
  const assistants = {taskOutcome:()=>({content,status:"COMPLETED",artifacts:[]}),explicitReply:()=>manual};
  const hosts = {id:"worker",connectorDirectory:()=>({workspace:"ws",peers:paired?[{id:"worker"}]:[]}),
    call:vi.fn(async (_peer,action,data):Promise<unknown>=>service.handle({action,data},"sender"))};
  const service: WorkspaceDelegations = new WorkspaceDelegations(db as never, {} as never, {} as never, {} as never,
    assistants as never, {} as never, hosts as never, {} as never);
  const task={id:"task",agentId:"worker"};
  const link=Object.assign(service,{incomingTask:()=>task,incomingForRun:()=>undefined,usageSamples:()=>[],requirePeer:()=>"ws"}) as unknown as {
    state(task:object):object;
    localResult(entry:object,id:string,state:object):Promise<{content:string}>;
  };
  const snapshot=link.state(task);
  const fetchAnswer=()=>link.localResult({targetHostId:"worker"},"8ef15b16-a120-46e3-8927-574853af28ab",snapshot);
  expect((await fetchAnswer()).content===answer).toBe(true);
  expect(hosts.call.mock.calls.length).toBeGreaterThan(1);
  content+="updated";
  await expect(fetchAnswer()).rejects.toThrow();
  content=answer;
  manual=true;
  await expect(fetchAnswer()).rejects.toThrow();
  manual=false;
  content="🌱".repeat(1048576);
  expect(link.state(task)).toMatchObject({answer:{size:4194304}});
  content="远".repeat(15999)+"🌱"+content;
  const oversized=link.state(task) as {answer?:unknown;content:string};
  expect(oversized.answer).toBeUndefined();
  expect(oversized.content.length).toBeLessThanOrEqual(16000);
  expect(oversized.content).toContain("truncated");
  expect(oversized.content).not.toContain("\ud83c");
  manual=true;
  expect(link.state(task)).toMatchObject({answer:undefined,content:undefined});
  manual=false;
  content=answer;
  paired=false;
  await expect(fetchAnswer()).rejects.toThrow("Pairing revoked");
});
