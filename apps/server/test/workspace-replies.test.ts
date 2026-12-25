import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import type { Task, TaskRun } from "@entra/contracts";
import { AssistantMessaging, EventJournal, interactionMessageId, RunArtifacts } from "@entra/core";
import { EntraDatabase, LocalFileStore, runMigrations } from "@entra/storage";
import { createRunToolServer } from "../src/local-run-tools.js";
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

function createCrossHostDmHarness() {
  const dir = mkdtempSync(join(tmpdir(), "entra-dm-diag-"));
  const db = new EntraDatabase();
  const files = new LocalFileStore(dir);
  const artifacts = new RunArtifacts(files);
  const journal = new EventJournal(db);
  const assistants = new AssistantMessaging(db, journal, files);
  const hostId = "c".repeat(64);
  const peerAgentId = "mac-bot";
  const target = `${hostId}~${peerAgentId}`;
  const workspace = "shared-ws";
  const now = "2026-12-24T02:40:40.000Z";

  let paired = true;
  let cachedPeerOnline = true;
  let livePeerStatus: "online" | "offline" | "rejected" = "online";
  let queueImpl: (host: string, action: string, id: string, payload: unknown) => Promise<string> = async () => "delivered";
  let callImpl: (host: string, action: string, data: unknown) => Promise<unknown> = async (_h, action) => {
    if (action === "bot_presence") return livePeerStatus;
    return null;
  };
  const queueSpy = vi.fn((host: string, action: string, id: string, payload: unknown) => queueImpl(host, action, id, payload));

  db.upsertProvider({
    id: "simulated",
    name: "Simulated",
    kind: "simulated",
    command: "",
    args: [],
    isolatedHomeDir: "",
    isolationMode: "l1-home",
    status: "ready",
    updatedAt: now,
    capabilities: {
      nativeSystemPrompt: true,
      projectInstructions: false,
      supportsResume: false,
      supportsSteer: false,
      supportsMcp: false,
      supportsMediaInput: false,
      reportsCacheMetrics: false,
    },
  });
  const localAgent = db.upsertAgent({
    id: "linux-bot",
    name: "Linux Bot",
    providerId: "simulated",
    description: "",
    role: "",
    workspacePath: "/linux-ws",
    projectId: null,
    memoryScopes: [],
    skillScopes: [],
    toolPermissions: [],
    status: "idle",
    createdAt: now,
    updatedAt: now,
  });
  const otherAgent = db.upsertAgent({
    id: "other-bot",
    name: "Other Bot",
    providerId: "simulated",
    description: "",
    role: "",
    workspacePath: "/linux-ws",
    projectId: null,
    memoryScopes: [],
    skillScopes: [],
    toolPermissions: [],
    status: "idle",
    createdAt: now,
    updatedAt: now,
  });
  const mainConv = db.upsertConversation({
    id: "linux-main",
    agentId: localAgent.id,
    title: "Linux Main",
    workspacePath: localAgent.workspacePath,
    projectId: localAgent.projectId,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });
  const otherConv = db.upsertConversation({
    id: "other-main",
    agentId: otherAgent.id,
    title: "Other Main",
    workspacePath: otherAgent.workspacePath,
    projectId: otherAgent.projectId,
    compactionEpoch: 0,
    createdAt: now,
    updatedAt: now,
  });

  const makeRun = (agentId: string, conversationId: string, status: Task["status"] = "RUNNING") => {
    const taskId = randomUUID();
    const runId = randomUUID();
    const task = db.upsertTask({
      id: taskId,
      conversationId,
      agentId,
      title: "Turn",
      description: "Turn",
      status,
      priority: "medium",
      attemptCount: 1,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    const run = db.upsertTaskRun({
      id: runId,
      taskId,
      conversationId,
      agentId,
      providerId: "simulated",
      attempt: 1,
      status: status === "COMPLETED" ? "COMPLETED" : "RUNNING",
      traceMetrics: null,
      traceSteps: [],
      artifacts: [],
      startedAt: now,
    });
    if (status === "RUNNING") {
      const conv = db.getConversation(conversationId)!;
      db.upsertConversation({ ...conv, activeRunId: runId });
    }
    return { task, run };
  };

  const seedManualIncoming = (expectsReply = true, status: Task["status"] = "COMPLETED") => {
    const requestId = randomUUID();
    const incomingTurn = makeRun(localAgent.id, mainConv.id, status);
    const incoming = {
      id: requestId,
      hostId,
      sourceAgentId: peerAgentId,
      sourceConversationId: "mac-main",
      sourceName: "Mac Bot",
      message: "Check deployment",
      ancestors: [target],
      manual: true,
      expectsReply,
      artifactIds: [],
      workspacePath: localAgent.workspacePath,
      projectId: localAgent.projectId ?? null,
    };
    db.sqlite.prepare("INSERT INTO workspace_incoming VALUES (?,?,?,?)").run(
      hostId,
      requestId,
      incomingTurn.task.id,
      JSON.stringify(incoming),
    );
    const received = db.upsertMessage({
      id: interactionMessageId(mainConv.id, requestId, "received", hostId),
      conversationId: mainConv.id,
      role: "system",
      content: "← Mac Bot\nCheck deployment",
      createdAt: now,
      assistantInteraction: {
        requestId,
        workspaceDelegationId: requestId,
        kind: "received",
        peerAgentId: target,
        peerName: "Mac Bot",
        peerConversationId: `${hostId}~mac-main`,
      },
    });
    return { requestId, incomingTurn, received };
  };

  const attachArtifact = (conversationId: string, name: string, bytes = "evidence") => {
    const ref = artifacts.importArtifact(name, "file", Buffer.from(bytes), "text/plain", 1024);
    db.upsertMessage({
      id: randomUUID(),
      conversationId,
      role: "user",
      content: `attached ${name}`,
      createdAt: now,
      artifacts: [ref],
    });
    return ref;
  };

  const hosts = {
    id: "linux-host",
    connectorDirectory: () => ({
      workspace,
      self: "linux-host",
      peers: paired ? [{ id: hostId, name: "Mac", online: cachedPeerOnline }] : [],
    }),
    overview: async () => ({
      hosts: [
        {
          id: hostId,
          name: "Mac",
          platform: "macos" as const,
          online: cachedPeerOnline,
          agents: [{ id: peerAgentId, name: "Mac Bot", role: "", status: "idle" }],
        },
      ],
    }),
    call: (h: string, action: string, data: unknown) => callImpl(h, action, data),
  };

  const delegations = new WorkspaceDelegations(
    db,
    journal,
    {} as never,
    {} as never,
    assistants,
    artifacts,
    hosts as never,
    { queue: queueSpy } as never,
  );

  let calls = 0;
  const callTool = async (
    run: TaskRun,
    name: string,
    args: Record<string, unknown>,
    options: { historyAfterSeq?: number; authorize?: () => boolean } = {},
  ) => {
    const mcp = createRunToolServer(
      {
        run,
        userId: "user",
        historyAfterSeq: options.historyAfterSeq ?? 0,
        authorize: options.authorize ?? (() => true),
        requestForgetMemory: async () => false,
        workspace: delegations,
        assistantTools: {
          search: () => ({ agents: [] }),
          send: () => {
            throw new Error("unexpected local send");
          },
          listTasks: () => ({ tasks: [], nextOffset: null }),
          taskStatus: () => {
            throw new Error("unexpected taskStatus");
          },
        },
      } as never,
      db,
      { authorizedOwners: () => [] } as never,
      {} as never,
    );
    const client = new Client({ name: "test", version: "1" });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(local);
      await client.connect(peer);
      // Each fixture client starts at RPC 1. Model distinct calls in a single run.
      for (let i=0; i<calls; i++) await client.ping();
      calls++;
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { type: string; text: string }[])[0].text;
      if (res.isError && text.startsWith("{")) return {isError:true,...JSON.parse(text)};
      return res.isError ? { isError: true, text } : JSON.parse(text);
    } finally {
      await Promise.allSettled([client.close(), mcp.close()]);
    }
  };

  const cleanup = () => {
    delegations.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    db,
    delegations,
    assistants,
    localAgent,
    otherAgent,
    mainConv,
    otherConv,
    hostId,
    target,
    workspace,
    queueSpy,
    makeRun,
    seedManualIncoming,
    attachArtifact,
    callTool,
    setPaired: (v: boolean) => {
      paired = v;
    },
    setCachedPeerOnline: (v: boolean) => {
      cachedPeerOnline = v;
    },
    setLivePeerStatus: (v: "online" | "offline" | "rejected") => {
      livePeerStatus = v;
    },
    setQueueImpl: (fn: typeof queueImpl) => {
      queueImpl = fn;
    },
    setCallImpl: (fn: typeof callImpl) => {
      callImpl = fn;
    },
    cleanup,
  };
}

it("handles resumed main-chat cross-host DM delivery, duplicate retries, content conflicts, and confirmed metadata", async () => {
  const h = createCrossHostDmHarness();
  try {
    const { requestId, incomingTurn } = h.seedManualIncoming(true, "COMPLETED");
    const resumed1 = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    const fileA = h.attachArtifact(h.mainConv.id, "a.txt", "alpha");
    const fileB = h.attachArtifact(h.mainConv.id, "b.txt", "beta");

    // 1. No prior reply -> delivered with real deliveryId.
    const first = await h.callTool(resumed1.run, "send_to_agent", {
      target: { type: "agent", id: h.target },
      replyTo: requestId,
      requestId: randomUUID(),
      priority: true,
      message: "Original verified reply",
      artifactIds: [fileB.id, fileA.id],
    });
    expect(first).toMatchObject({
      status: "delivered",
      delivered: true,
      retryable: false,
      canWatchPresence: false,
      requestId,
      botId: h.target,
      deliveryId: expect.any(String),
    });
    expect(await h.callTool(resumed1.run, "get_delivery", { deliveryId: first.deliveryId })).toMatchObject({
      deliveryId: first.deliveryId,
      requestId,
      status: "delivered",
    });

    // Mark mail_entry confirmed to mirror the #349 production state.
    h.db.sqlite.prepare(
      "INSERT INTO mail_stream(key,workspace,peer,direction,scope,target) VALUES ('s',?,?,'in','chat:mac-main',?)",
    ).run(h.workspace, h.hostId, h.localAgent.id);
    h.db.sqlite.prepare(
      "INSERT INTO mail_entry(stream,position,id,body,result) VALUES ('s',1,?,'{}','confirmed')",
    ).run(requestId);
    h.db.sqlite.prepare("INSERT INTO mail_execution(task,stream,request) VALUES (?,'s',?)").run(
      incomingTurn.task.id,
      requestId,
    );

    // 2. Duplicate resume with fresh requestId UUID and reordered attachments -> duplicate, no resend.
    const resumed2 = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    const duplicate = await h.callTool(resumed2.run, "send_to_agent", {
      target: { type: "agent", id: h.target },
      replyTo: requestId,
      requestId: randomUUID(),
      priority: true,
      message: "Original verified reply",
      artifactIds: [fileA.id, fileB.id],
    });
    expect(duplicate).toMatchObject({
      status: "rejected", isError:true, code:"ALREADY_REPLIED",
      delivered: false,
      retryable: false,
      reason: "duplicate_reply",
      requestId,
      botId: h.target,
      deliveryId: first.deliveryId,
    });
    expect(h.queueSpy).toHaveBeenCalledTimes(1);

    // 3. Conflict resume with different content (Issue #349 exact shape) -> rejected with diagnostics.
    const conflict = await h.callTool(resumed2.run, "send_to_agent", {
      target: { type: "agent", id: h.target },
      replyTo: requestId,
      requestId: randomUUID(),
      priority: true,
      message: "Updated reply body",
      artifactIds: [fileA.id, fileB.id],
    });
    expect(conflict).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      canWatchPresence: false,
      reason: "reply_content_conflict",
      requestId,
      botId: h.target,
      existingStatus: "delivered",
      existingDeliveryId: first.deliveryId,
      existingReceipt: "confirmed",
    });
    expect(conflict.deliveryId).toBeUndefined();
    expect(conflict.nextStep).toContain(first.deliveryId);
    expect(conflict.nextStep).toMatch(/without replyTo/u);
    expect(h.queueSpy).toHaveBeenCalledTimes(1);

    // Unauthorized caller cannot inspect existing delivery receipt.
    const bystander = h.makeRun(h.otherAgent.id, h.otherConv.id, "RUNNING");
    expect(await h.callTool(bystander.run, "get_delivery", { deliveryId: first.deliveryId })).toMatchObject({
      isError: true,
    });

    // 4. Pre-existing DB conflict without any bot_receipts row -> never fabricates existingDeliveryId.
    const legacy = h.seedManualIncoming(true, "COMPLETED");
    const legacyTurn = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    expect(h.assistants.claimReply(legacy.incomingTurn.task.id, legacy.requestId, "Earlier answer")).toBe(true);
    h.db.sqlite.prepare("INSERT INTO workspace_reply_log VALUES (?,?,?,'delivered','now',?)").run(
      legacy.incomingTurn.task.id,
      legacy.incomingTurn.task.id,
      "Earlier answer",
      Date.now() + 60_000,
    );
    h.db.sqlite.prepare(
      "INSERT INTO mail_entry(stream,position,id,body,result) VALUES ('s',2,?,'{}','confirmed')",
    ).run(legacy.requestId);
    h.db.sqlite.prepare("INSERT INTO mail_execution(task,stream,request) VALUES (?,'s',?)").run(
      legacy.incomingTurn.task.id,
      legacy.requestId,
    );
    const legacyConflict = await h.callTool(legacyTurn.run, "send_to_agent", {
      target: { type: "agent", id: h.target },
      replyTo: legacy.requestId,
      requestId: randomUUID(),
      priority: true,
      message: "Different later answer",
    });
    expect(legacyConflict).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      reason: "reply_content_conflict",
      existingStatus: "delivered",
      existingReceipt: "confirmed",
    });
    expect(legacyConflict.existingDeliveryId).toBeUndefined();
    expect(legacyConflict.deliveryId).toBeUndefined();

    // 5. Offline and unknown (timeout) conflict states are reported accurately.
    for (const status of ["offline", "unknown"] as const) {
      const seeded = h.seedManualIncoming(true, "COMPLETED");
      const active = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
      h.setQueueImpl(async () => {
        if (status === "offline") return "offline";
        throw new Error("connection lost");
      });
      const initial = await h.delegations.reply(active.run, seeded.requestId, "First attempt", h.target);
      expect(initial).toMatchObject({
        status: status === "offline" ? "offline" : "timeout",
        delivered: false,
        retryable: true,
        reason: status === "offline" ? "peer_offline" : "delivery_timeout",
      });
      expect(initial.deliveryId).toBeUndefined();
      const conflictRes = await h.delegations.reply(active.run, seeded.requestId, "Second attempt", h.target);
      expect(conflictRes).toMatchObject({
        status: "rejected",
        delivered: false,
        retryable: false,
        reason: "reply_content_conflict",
        existingStatus: status,
      });
      expect(conflictRes.existingDeliveryId).toBeUndefined();
      expect(conflictRes.deliveryId).toBeUndefined();
    }
  } finally {
    h.cleanup();
  }
});

it("deduplicates concurrent resumes and reports pending conflict with winner deliveryId", async () => {
  const h = createCrossHostDmHarness();
  try {
    // Case A: identical content concurrently -> transport invoked once, second returns pending with same deliveryId.
    const sameReq = h.seedManualIncoming(true, "COMPLETED");
    const runSame = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    const gateA = Promise.withResolvers<string>();
    h.setQueueImpl(() => gateA.promise);

    const p1 = h.delegations.reply(runSame.run, sameReq.requestId, "Concurrent answer", h.target);
    const p2 = h.delegations.reply(runSame.run, sameReq.requestId, "Concurrent answer", h.target);
    const r2 = await p2;
    expect(r2).toMatchObject({ status: "pending", delivered: false, botId: h.target, deliveryId: expect.any(String) });
    expect(h.queueSpy).toHaveBeenCalledTimes(1);
    gateA.resolve("delivered");
    const r1 = await p1;
    expect(r1).toMatchObject({ status: "delivered", delivered: true, deliveryId: r2.deliveryId });
    expect(await h.callTool(runSame.run, "get_delivery", { deliveryId: r2.deliveryId })).toMatchObject({
      status: "delivered",
      deliveryId: r2.deliveryId,
    });

    // Case B: different content concurrently -> transport invoked once, loser gets pending conflict with winner deliveryId.
    const diffReq = h.seedManualIncoming(true, "COMPLETED");
    const runDiff = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    const gateB = Promise.withResolvers<string>();
    h.setQueueImpl(() => gateB.promise);

    const w1 = h.delegations.reply(runDiff.run, diffReq.requestId, "Winner reply", h.target);
    const l2 = await h.delegations.reply(runDiff.run, diffReq.requestId, "Loser reply", h.target);
    expect(l2).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      reason: "reply_content_conflict",
      existingStatus: "pending",
      existingDeliveryId: expect.any(String),
    });
    expect(l2.deliveryId).toBeUndefined();
    expect(h.queueSpy).toHaveBeenCalledTimes(2);
    gateB.resolve("delivered");
    const winner = await w1;
    expect(winner).toMatchObject({ status: "delivered", deliveryId: l2.existingDeliveryId });
    expect(await h.callTool(runDiff.run, "get_delivery", { deliveryId: l2.existingDeliveryId })).toMatchObject({
      status: "delivered",
      deliveryId: l2.existingDeliveryId,
    });
  } finally {
    h.cleanup();
  }
});

it("returns safe diagnostic codes for validation rejections and mid-await authorization revocation", async () => {
  const h = createCrossHostDmHarness();
  try {
    const { requestId, incomingTurn } = h.seedManualIncoming(true, "COMPLETED");
    const inactive = h.makeRun(h.localAgent.id, h.mainConv.id, "COMPLETED");
    expect(await h.delegations.reply(inactive.run, requestId, "x", h.target)).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "run_inactive",
    });

    const bystander = h.makeRun(h.otherAgent.id, h.otherConv.id, "RUNNING");
    const unauth = await h.delegations.reply(bystander.run, requestId, "x", h.target);
    expect(unauth).toMatchObject({ status: "rejected", retryable: false, reason: "reply_not_authorized" });
    expect(unauth.botId).toBeUndefined();
    expect(unauth.existingStatus).toBeUndefined();
    expect(unauth.deliveryId).toBeUndefined();

    const active = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");
    const mismatch = await h.delegations.reply(active.run, requestId, "x", `${h.hostId}~wrong`);
    expect(mismatch).toMatchObject({ status: "rejected", retryable: false, reason: "reply_target_mismatch" });
    expect(mismatch.botId).toBeUndefined();
    expect(mismatch.deliveryId).toBeUndefined();

    const noReply = h.seedManualIncoming(false, "COMPLETED");
    expect(await h.delegations.reply(active.run, noReply.requestId, "x", h.target)).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "reply_not_expected",
    });

    const missingFile = await h.delegations.reply(active.run, requestId, "x", h.target, [randomUUID()]);
    expect(missingFile).toMatchObject({
      status: "rejected",
      retryable: false,
      reason: "attachment_unavailable",
    });
    expect(missingFile.deliveryId).toBeUndefined();

    const rejectedSeed = h.seedManualIncoming(true, "COMPLETED");
    h.setQueueImpl(async () => "rejected");
    const remoteRejected = await h.delegations.reply(active.run, rejectedSeed.requestId, "reject me", h.target);
    expect(remoteRejected).toMatchObject({
      status: "rejected",
      delivered: false,
      retryable: false,
      reason: "peer_rejected",
    });
    expect(remoteRejected.deliveryId).toBeUndefined();

    // Cancelled task.
    h.db.upsertTask({ ...incomingTurn.task, status: "CANCELLED" });
    expect(await h.delegations.reply(active.run, requestId, "x", h.target)).toMatchObject({
      status: "cancelled",
      delivered: false,
      retryable: false,
      reason: "request_cancelled",
    });

    // Mid-await authorize() revocation on >4000-unit capacity probe.
    const longSeed = h.seedManualIncoming(true, "COMPLETED");
    let authorized = true;
    h.setCallImpl(async (_host, action) => {
      if (action === "bot_presence") {
        authorized = false;
        return { messageUnits: 8000 };
      }
      return "online";
    });
    const aborted = await h.delegations.reply(
      active.run,
      longSeed.requestId,
      "L".repeat(4001),
      h.target,
      [],
      0,
      () => authorized,
    );
    expect(aborted).toMatchObject({
      status: "cancelled",
      delivered: false,
      retryable: false,
      reason: "run_inactive",
    });
    expect(aborted.deliveryId).toBeUndefined();
    expect(h.queueSpy).toHaveBeenCalledTimes(1);
  } finally {
    h.cleanup();
  }
});

it("blocks replies and hides existing receipts when permission is revoked while peer still shows online", async () => {
  const modes = ["pairing_revoked", "workspacePath", "projectId", "paused", "archived", "floor"] as const;
  for (const mode of modes) {
    const h = createCrossHostDmHarness();
    try {
      const { requestId, received } = h.seedManualIncoming(true, "COMPLETED");
      const active = h.makeRun(h.localAgent.id, h.mainConv.id, "RUNNING");

      // Establish a real delivered reply and receipt before revoking permission.
      const delivered = await h.callTool(active.run, "send_to_agent", {
        target: { type: "agent", id: h.target },
        replyTo: requestId,
        requestId: randomUUID(),
        priority: true,
        message: "Before revocation",
      });
      expect(delivered).toMatchObject({ status: "delivered", deliveryId: expect.any(String) });

      if (mode === "pairing_revoked") {
        h.setPaired(false);
        // Simulate stale presence cache still reporting online.
        h.setCachedPeerOnline(true);
        h.setLivePeerStatus("online");
      } else {
        // Peer genuinely stays online while local reply permission is revoked.
        expect(await h.callTool(active.run, "get_presence", { botId: h.target })).toMatchObject({
          online: true,
          status: "online",
        });
        if (mode === "workspacePath") h.db.upsertAgent({ ...h.localAgent, workspacePath: "/moved-ws" });
        if (mode === "projectId") h.db.upsertAgent({ ...h.localAgent, projectId: "proj-2" });
        if (mode === "paused") h.db.upsertAgent({ ...h.localAgent, status: "paused" });
        if (mode === "archived") h.db.archiveThread(h.mainConv.id, "2026-12-24T03:00:00.000Z");
      }

      const floor = mode === "floor" ? received.seq : 0;
      const expectedReason = mode === "floor" ? "reply_not_authorized" : "reply_permission_revoked";
      const denied = await h.callTool(
        active.run,
        "send_to_agent",
        {
          target: { type: "agent", id: h.target },
          replyTo: requestId,
          requestId: randomUUID(),
          priority: true,
          message: "After revocation",
        },
        { historyAfterSeq: floor },
      );
      expect(denied, mode).toMatchObject({
        status: "rejected",
        delivered: false,
        retryable: false,
        canWatchPresence: false,
        reason: expectedReason,
      });
      expect(denied.existingStatus, mode).toBeUndefined();
      expect(denied.existingDeliveryId, mode).toBeUndefined();
      expect(denied.deliveryId, mode).toBeUndefined();
      expect(h.queueSpy, mode).toHaveBeenCalledTimes(1);

      if (mode !== "floor") {
        const probed = await h.delegations.reply(active.run, requestId, "Probe", `${h.hostId}~other`, [], floor);
        expect(probed, mode).toMatchObject({ status: "rejected", reason: "reply_not_authorized" });
        expect(probed.existingStatus, mode).toBeUndefined();
      }

      // get_delivery must also refuse to disclose the receipt once revoked/cleared.
      expect(
        await h.callTool(active.run, "get_delivery", { deliveryId: delivered.deliveryId }, { historyAfterSeq: floor }),
        mode,
      ).toMatchObject({ isError: true });
    } finally {
      h.cleanup();
    }
  }
});
