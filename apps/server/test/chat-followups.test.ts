import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimulatedProviderDriver, SteerUnavailableError, type AgentProvider } from "@entra/providers";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";

it.each([true, false])("prioritizes main chat and preserves pending approval, order, images and quotes across a stop (steer=%s)", async supportsSteer => {
  const dir = await mkdtemp(join(tmpdir(), "entra-chat-followups-"));
  const app = createEntraServer({ dataDir: dir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0 });
  const prompt = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
  const prototype: AgentProvider = SimulatedProviderDriver.prototype;
  const steer = vi.fn<NonNullable<AgentProvider["steer"]>>();
  if (supportsSteer) prototype.steer = steer;
  async function api(resource: string, payload?: object, status = 200) {
    const response = await app.inject({ url: "/api/" + resource, method: payload ? "POST" : "GET", payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { conversation } = await api("agents", { name: "Follow-up fixture", providerId: "simulated", greetingLanguage: "en" }, 201);
    const resource = `conversations/${conversation.id}`;
    const warmup = await api(resource + "/prompt", { content: "Inspect this fixture" }, 202);
    await vi.waitFor(async () => expect((await api(`runs/${warmup.runId}/trace`)).run.status).toBe("COMPLETED"), { timeout: 5000 });
    const sync = resource + "/messages?replyParts=1&historyVersion=";
    const { messages, historyVersion } = await api(sync + "0");
    expect(await api(sync + historyVersion)).toMatchObject({ from: messages.length, messages: [], historyVersion });
    expect(await api(sync + "1-invalid")).toMatchObject({ from: 0, messages });
    const quoted = messages.at(-1);
    const active = await api(resource + "/prompt", { content: "Request approval for the fixture inspection" }, 202);
    await vi.waitFor(async () => expect((await api(`runs/${active.runId}/trace`)).run.status).toBe("WAITING_APPROVAL"));
    const delta = await api(sync + historyVersion);
    expect(delta.from).toBe(messages.length);
    expect(delta.messages[0]).toMatchObject({ role: "user", runId: active.runId });
    expect([...messages, ...delta.messages]).toEqual((await api(resource + "/messages?replyParts=1")).messages);
    const background = { agentId: conversation.agentId, conversationId: conversation.id, title: "Background",
      description: "Process pending background work", autoStart: true };
    await api("tasks", background, 201);
    const first = { runId: randomUUID(), content: "First queued message", allowFollowUp: true, replyToMessageId: quoted.id,
      attachments: [{ name: "fixture.png", mimeType: "image/png", bytes: "iVBORw0KGgo=" }] };
    const second = { runId: randomUUID(), content: "Second queued message", allowFollowUp: true, followUpMode: "steer" };
    const [one, two] = await Promise.all([
      api(resource + "/prompt", first, 202),
      api(resource + "/prompt", second, 202),
    ]);
    const extra = { ...second, runId: randomUUID(), content: "Withdraw only this" };
    await api(resource + "/prompt", extra, 202);
    const withdraw = resource + "/withdraw-queued";
    const removal = { requestId: extra.runId };
    await api(withdraw, { requestId: randomUUID() }, 404);
    expect(await api(withdraw, removal)).toEqual({ withdrawn: true });
    expect(await api(withdraw, removal)).toEqual({ withdrawn: true });
    expect(one).toMatchObject({ delivery: "queued", requestId: first.runId });
    expect(two).toMatchObject({ delivery: "queued", requestId: second.runId });
    expect(await api(resource + "/prompt", first, 202)).toEqual(one);
    await api(`tasks/${extra.runId}/retry`, {}, 409);
    const waiting = await api(resource + "/messages?replyParts=1");
    expect(waiting.queuedPrompts.map(({ content }: { content: string }) => content)).toEqual([first.content, second.content]);
    expect(waiting.queuedPrompts[0]).not.toHaveProperty("steerUnsupported");
    expect(waiting.queuedPrompts[0]).not.toHaveProperty("steerRunId");
    await api(resource + "/steer-queued", { runId: active.runId, requestId: second.runId }, 409);
    expect(steer).not.toHaveBeenCalled();
    expect((await api(`runs/${active.runId}/trace`)).run.status).toBe("WAITING_APPROVAL");
    expect(waiting.messages.map(({ content }: { content: string }) => content)).not.toContain(second.content);
    const third = { runId: randomUUID(), content: "Third queued message", allowFollowUp: true };
    await Promise.all([
      api(resource + "/cancel", { runId: active.runId }),
      api(resource + "/prompt", third, 202),
    ]);
    await vi.waitFor(async () => {
      const result = await api(resource + "/messages?replyParts=1");
      expect(result.queuedPrompts).toEqual([]);
      expect(result.messages.filter(({ role }: { role: string }) => role === "user").map(({ content }: { content: string }) => content))
        .toEqual(["Inspect this fixture", "Request approval for the fixture inspection", first.content, second.content, third.content, background.description]);
      expect(result.messages.find(({ content }: { content: string }) => content === first.content))
        .toMatchObject({ replyToMessageId: quoted.id, artifacts: [{ name: "fixture.png" }] });
    }, { timeout: 8000 });
    expect(prompt.mock.calls.findIndex(([, input]) => input.text.includes(second.content)))
      .toBeGreaterThan(prompt.mock.calls.findIndex(([, input]) => input.text.includes(first.content)));
  } finally {
    await app.close();
    delete prototype.steer;
    prompt.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("records an acknowledged steer in the active turn and leaves rejected submissions retryable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entra-chat-steer-"));
  const app = createEntraServer({ dataDir: dir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0 });
  const prototype: AgentProvider = SimulatedProviderDriver.prototype;
  const steer = vi.fn<NonNullable<AgentProvider["steer"]>>()
    .mockRejectedValueOnce(new Error("Steer acknowledgement unavailable"))
    .mockResolvedValue(undefined);
  prototype.steer = steer;
  async function api(resource: string, payload?: object, status = 200) {
    const response = await app.inject({ url: "/api/" + resource, method: payload ? "POST" : "GET", payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { conversation: main } = await api("agents", { name: "Live fixture", providerId: "simulated", greetingLanguage: "en" }, 201);
    const { conversation } = await api("conversations/" + main.id + "/side-threads", { title: "Workspace" }, 201);
    const resource = `conversations/${conversation.id}`;
    const active = await api(resource + "/prompt", { content: "Request approval for the fixture inspection" }, 202);
    await vi.waitFor(async () => expect((await api(`runs/${active.runId}/trace`)).run.status).toBe("WAITING_APPROVAL"));
    const followUp = { runId: randomUUID(), content: "Keep this in the current turn", allowFollowUp: true };
    const uncertain = { ...followUp, runId:randomUUID(), content:"Do not replay" };
    expect(await api(resource + "/prompt", uncertain, 202)).toMatchObject({delivery:"unconfirmed"});
    await api(resource + "/prompt", uncertain, 202);
    expect(steer).toHaveBeenCalledTimes(1);
    expect((await api(resource+"/messages?replyParts=1")).queuedPrompts).toMatchObject([{id:uncertain.runId,deliveryUnknown:true}]);
    await api(resource+"/resolve-steer",{requestId:uncertain.runId,received:true});
    const accepted = await api(resource + "/prompt", followUp, 202);
    expect(accepted).toMatchObject({ delivery: "steered", requestId: followUp.runId, runId: active.runId });
    expect(await api(resource + "/prompt", followUp, 202)).toEqual(accepted);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[1][1]).toMatchObject({ runId: active.runId, text: followUp.content });
    const { messages, queuedPrompts } = await api(resource + "/messages?replyParts=1");
    expect(queuedPrompts).toEqual([]);
    expect(messages.filter(({ content }: { content: string }) => content === followUp.content))
      .toEqual([expect.objectContaining({ role: "user", runId: active.runId })]);
    const steering = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    steer.mockImplementationOnce(async () => {
      steering.resolve();
      await release.promise;
      throw new SteerUnavailableError("The turn already ended");
    });
    const late = { ...followUp, runId: randomUUID(), content: "Send this after the turn stops" };
    const submit = api(resource + "/prompt", late, 202);
    await steering.promise;
    try {
      await api(resource + "/cancel", { runId: active.runId });
    } finally {
      release.resolve();
    }
    expect(await submit).toMatchObject({ delivery: "queued", requestId: late.runId });
    await vi.waitFor(async () => {
      const { messages } = await api(resource + "/messages?replyParts=1");
      expect(messages.filter(({ content }: { content: string }) => content === late.content))
        .toEqual([expect.objectContaining({ role: "user", runId: expect.not.stringMatching(active.runId) })]);
    });
  } finally {
    delete prototype.steer;
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("promotes only the selected queued workspace prompt, after acknowledgement, in the expected turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entra-chat-promote-"));
  const app = createEntraServer({ dataDir: dir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0 });
  const prototype: AgentProvider = SimulatedProviderDriver.prototype;
  const steer = vi.fn<NonNullable<AgentProvider["steer"]>>()
    .mockRejectedValueOnce(new SteerUnavailableError("Not accepting input"))
    .mockResolvedValue(undefined);
  prototype.steer = steer;
  async function api(resource: string, payload?: object, status = 200) {
    const response = await app.inject({ url: "/api/" + resource, method: payload ? "POST" : "GET", payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { conversation } = await api("agents", { name: "Queue", providerId: "simulated", greetingLanguage: "en" }, 201);
    const main = "conversations/" + conversation.id;
    const { conversation: side } = await api(main + "/side-threads", { title: "Queue" }, 201);
    const resource = "conversations/" + side.id;
    const history = () => api(resource + "/messages?replyParts=1");
    const { runId } = await api(resource + "/prompt", { content: "Request approval for the fixture inspection" }, 202);
    await vi.waitFor(async () => expect((await api(`runs/${runId}/trace`)).run.status).toBe("WAITING_APPROVAL"));
    const quote = (await history()).messages.find((entry: { role: string }) => entry.role === "user");
    const first = { runId: randomUUID(), content: "Later", allowFollowUp: true, followUpMode: "queue" };
    const second = { ...first, runId: randomUUID(), content: "Actually now", replyToMessageId: quote.id };
    await api(resource + "/prompt", { ...first, followUpMode: "invalid" }, 400);
    for (const message of [first, second])
      expect(await api(resource + "/prompt", message, 202)).toMatchObject({ delivery: "queued" });
    const promote = { runId, requestId: second.runId };
    const path = resource + "/steer-queued";
    await api(main + "/steer-queued", promote, 404);
    await api(main + "/withdraw-queued", { requestId: second.runId }, 404);
    await api(path, { ...promote, runId: randomUUID() }, 409);
    expect(steer).not.toHaveBeenCalled();
    expect(await api(path, promote)).toMatchObject({delivery:"queued"});
    expect((await history()).queuedPrompts).toMatchObject([
      { id: first.runId, steerRunId: runId }, { id: second.runId, steerRunId: runId, steerUnsupported:true },
    ]);
    const [receipt] = await Promise.all([api(path, promote), api(path, promote, 409)]);
    expect(receipt).toMatchObject({ delivery: "steered", runId, requestId: second.runId });
    await api(resource + "/withdraw-queued", { requestId: second.runId }, 409);
    expect((await api(`runs/${runId}/trace`)).run.status).toBe("WAITING_APPROVAL");
    expect(await api(resource + "/prompt", second, 202)).toEqual(receipt);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[1][1].text).toContain(quote.content);
    const updated = await history();
    expect(updated.queuedPrompts).toMatchObject([{ id: first.runId }]);
    expect(updated.messages.filter((entry: { id: string }) => entry.id === second.runId))
      .toMatchObject([{ runId, replyToMessageId: quote.id }]);
    await api(resource + "/cancel", { runId });
    await vi.waitFor(async () => expect((await history()).queuedPrompts).toEqual([]));
  } finally {
    delete prototype.steer;
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("never drains an uncertain promotion until verified, including after restart", async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),"entra-steer-restart-"));
  const create=()=>createEntraServer({dataDir,simulatedProviders:true,worktrees:false,dreamIntervalMs:0});
  let app=create();
  const prototype:AgentProvider=SimulatedProviderDriver.prototype;
  prototype.steer=vi.fn().mockRejectedValue(new Error("lost receipt"));
  async function api(resource:string,payload?:object,status=200){
    const response=await app.inject({url:"/api/"+resource,method:payload?"POST":"GET",payload,
      headers:{authorization:"Bearer "+app.authToken}});
    expect(response.statusCode,response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const main=(await api("agents",{name:"Receipt fixture",providerId:"simulated",greetingLanguage:"en"},201)).conversation;
    const side=(await api("conversations/"+main.id+"/side-threads",{title:"Verify"},201)).conversation;
    const path="conversations/"+side.id;
    const {runId}=await api(path+"/prompt",{content:"Request approval for the fixture inspection"},202);
    await vi.waitFor(async()=>expect((await api("runs/"+runId+"/trace")).run.status).toBe("WAITING_APPROVAL"));
    const requestId=randomUUID();
    const message={content:"Hold this for verification",runId:requestId,allowFollowUp:true,followUpMode:"queue"};
    await api(path+"/prompt",message,202);
    await api(path+"/steer-queued",{requestId,runId});
    await api(path+"/steer-queued",{requestId,runId},409);
    await api("tasks/"+requestId+"/retry",{},409);
    await api(path+"/cancel",{runId});
    await app.close();
    app=create();
    await app.ready();
    const history=()=>api(path+"/messages?replyParts=1");
    expect((await history()).queuedPrompts).toMatchObject([{id:requestId,deliveryUnknown:true}]);
    await api(path+"/prompt",message,202);
    expect(prototype.steer).toHaveBeenCalledTimes(1);
    const resolution={requestId,received:false};
    await api("conversations/"+main.id+"/resolve-steer",resolution,404);
    await api(path+"/resolve-steer",resolution);
    await api(path+"/resolve-steer",resolution,409);
    await vi.waitFor(async()=>expect((await history()).messages.filter((row:{content:string})=>row.content===message.content)).toHaveLength(1));
  } finally {
    delete prototype.steer;
    await app.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});

it.each(["main","side"])("preempts direct %s work without steer and consumes the correction once", async kind=>{
 const dir=await mkdtemp(join(tmpdir(),"entra-preempt-"));
 const prompt=vi.spyOn(SimulatedProviderDriver.prototype,"prompt");
 const cancel=vi.spyOn(SimulatedProviderDriver.prototype,"cancel");
 const app=createEntraServer({dataDir:dir,simulatedProviders:true,worktrees:false,dreamIntervalMs:0});
 async function api(path:string,payload?:object) {
  const result=await app.inject({url:"/api/"+path,method:payload?"POST":"GET",payload,headers:{authorization:"Bearer "+app.authToken}});
  expect(result.statusCode,result.body).toBeLessThan(300);
  return result.json();
 }
 try{
  await app.ready();
  const main=(await api("agents",{name:"Preemption",providerId:"simulated",greetingLanguage:"en"})).conversation;
  const chat=kind==="main"?main:(await api("conversations/"+main.id+"/side-threads",{title:"Side"})).conversation;
  const path="conversations/"+chat.id;
  const active=await api(path+"/prompt",{content:"Inspect this workspace"});
  const trace=()=>api("runs/"+active.runId+"/trace");
  await vi.waitFor(()=>expect(prompt.mock.calls.some(([,input])=>input.runId===active.runId)).toBe(true));
  expect((await trace()).run.status).toBe("RUNNING");
  const input={runId:randomUUID(),content:"Review first",allowFollowUp:true};
  const reserved=await api(path+"/prompt",input);
  await vi.waitFor(async()=>expect((await trace()).run.status).toBe("CANCELLED"));
  await vi.waitFor(async()=>expect((await api(path+"/messages")).messages.filter((m:{content:string})=>m.content===input.content)).toHaveLength(1),{timeout:4000});
  expect(await api(path+"/prompt",input)).toEqual(reserved);
  expect(cancel).toHaveBeenCalled();
 }finally{prompt.mockRestore();cancel.mockRestore();await app.close();await rm(dir,{recursive:true,force:true})}
});
