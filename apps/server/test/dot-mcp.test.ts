import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimulatedProviderDriver } from "@entra/providers";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { createEntraServer } from "../src/app.js";
import { download } from "../src/dot-mcp/files.js";
import { DotBridge } from "../src/dot-mcp/bridge.js";
import { deliver, sign, type Subscription } from "../src/dot-mcp/webhook.js";

const key = randomBytes(32).toString("hex");
const secret = "whsec_" + randomBytes(32).toString("base64");
const params = { name: "entra.message", arguments: {}, delivery: { mode: "webhook", url: "https://test.invalid/callback", secret } };

it("binds a single ENTRA chat, retries delivery, restores it and stops on unsubscribe", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "entra-dot-"));
  const events: string[] = [];
  let verify = false;
  const post = async (_sub: Subscription, id: string, body: string) => {
    const event = JSON.parse(body);
    if (event.type === "verification") return { status: 200, body: JSON.stringify({ challenge: verify ? event.challenge : "-" }) };
    expect(id).toBe(event.data.messageId);
    events.push(body);
    return { status: events.length === 1 ? 503 : events.length === 6 ? 400 : 204, body: "" };
  };
  const deadline = Date.now() + 600000;
  let bridge = new DotBridge(key, post, undefined, deadline);
  const start = () => createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    externalChat: bridge, dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  let app = start();
  const rpc = async (method: string, params: object = {}) => (await bridge.mcp.inject({ method: "POST", url: "/mcp",
    headers: { authorization: "Bearer " + key }, payload: { jsonrpc: "2.0", id: 1, method, params } })).json();
  const api = (url: string, payload?: object) => app.inject({ method: payload ? "POST" : "GET", url,
    headers: { authorization: "Bearer " + app.authToken }, payload });
  try {
    await app.ready();
    const thread = (await api("/api/conversations")).json().conversations.find((c: { title: string }) => c.title === "OpenAI Dot");
    const path = "/api/conversations/" + thread.id;
    expect((await api(path + "/prompt", { content: "before" })).statusCode).toBe(409);
    expect((await rpc("initialize", { protocolVersion: "2025-03-26" })).result.capabilities.events).toEqual({});
    const init = await rpc("initialize", { protocolVersion: "2025-03-26" });
    expect(init.result.capabilities.experimental?.["entra/execution"]).toMatchObject({
      version: 1, turns: false, completeResults: false,
    });
    expect((await rpc("events/list")).result.events[0].name).toBe(params.name);
    expect((await rpc("events/subscribe", params)).error.code).toBe(-32015);
    verify = true;
    const sub = (await rpc("events/subscribe", params)).result;
    expect(Date.parse(sub.refreshBefore)).toBe(deadline);
    expect((await rpc("events/subscribe", params)).result.id).toBe(sub.id);
    const online={...params,name:"entra.bot_online",delivery:{...params.delivery,url:"https://test.invalid/online"}};
    expect((await rpc("events/subscribe",online)).result.id).not.toBe(sub.id);
    expect((await rpc("events/unsubscribe",online)).result).toEqual({});
    expect((await rpc("events/subscribe",params)).result.id).toBe(sub.id);
    for (const content of ["first", "second"]) {
      const runId = randomUUID();
      const send = () => api(path + "/prompt", { content, runId, allowFollowUp: true });
      expect((await send()).statusCode).toBe(202);
      expect((await send()).statusCode).toBe(202);
      const answer = (messageId: string) => rpc("tools/call", { name: "entra_reply", arguments: { messageId, text: "got " + content } });
      const incompatible = await rpc("tools/call", {
        name: "entra_reply", _meta: { "entra/execution": { version: 2 } },
        arguments: { messageId: runId, text: "must not commit" },
      });
      expect(incompatible.error?.data).toMatchObject({ code: "EXECUTION_UPGRADE_REQUIRED", accepted: false });
      expect((await answer(randomUUID())).error).toBeTruthy();
      expect((await answer(runId)).result).toBeTruthy();
      expect((await answer(runId)).result).toBeTruthy();
      if (content === "first") {
        await app.close();
        await bridge.mcp.close();
        bridge = new DotBridge(key, post);
        app = start();
        await app.ready();
      }
    }
    expect(events).toHaveLength(3);
    expect(events[0]).toBe(events[1]);
    expect((await api(path + "/messages")).json().messages.map((m: { content: string }) => m.content))
      .toEqual(["first", "got first", "second", "got second"]);
    const prior = (await api(path + "/messages")).json().messages[3];
    expect(prior.replyToMessageId).toBe(JSON.parse(events[2]).data.messageId);
    const runId = randomUUID();
    await api(path + "/prompt", { runId, content: "quoted", replyToMessageId: prior.id });
    expect(JSON.parse(events[3]).data).toMatchObject({ replyToMessageId: prior.id, quote: "got second" });
    await app.close();
    // Simulate an interrupted write after the webhook was accepted but before its receipt was saved.
    const store = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try { store.sqlite.prepare("UPDATE dot_delivery SET delivered=0 WHERE id=?").run(runId); }
    finally { store.close(); }
    bridge = new DotBridge(key, post);
    app = start();
    await app.ready();
    await vi.waitFor(() => expect(events).toHaveLength(5));
    expect(events[4]).toBe(events[3]);
    const retryId = randomUUID();
    expect((await api(path + "/prompt", { runId: retryId, content: "retry" })).statusCode).toBe(503);
    const retry = "/api/dot/activities/" + retryId + "/retry";
    expect((await api("/api/dot/activities")).json().entries[0]).toMatchObject({ id: retryId, status: "FAILED", failure: "http_400", retryable: true });
    expect((await api(retry, {})).statusCode).toBe(200);
    expect((await api(retry, {})).statusCode).toBe(200);
    expect(events).toHaveLength(7);
    expect(events[6]).toEqual(events[5]);
    expect((await rpc("events/unsubscribe", params)).result).toEqual({});
    expect((await api(path + "/prompt", { content: "after" })).statusCode).toBe(409);
  } finally {
    await bridge.mcp.close();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("requires ChatGPT redirect, one-time owner approval and PKCE before MCP access", async () => {
  const issuer = "https://test.invalid";
  const pin = randomUUID();
  const { mcp } = new DotBridge(key, undefined, { issuer, pin });
  const redirect_uri = "https://chatgpt.com/connector/oauth/demo";
  const register = (uri: string) => mcp.inject({ method: "POST", url: "/register", payload: { redirect_uris: [uri] } });
  const call = (token: string) => mcp.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer " + token },
    payload: { jsonrpc: "2.0", method: "tools/list", id: 1 } });
  try {
    expect((await call(key)).statusCode).toBe(401);
    expect((await register(issuer)).statusCode).toBe(400);
    const { client_id } = (await register(redirect_uri)).json();
    const code_verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", state: "test", redirect_uri, client_id,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(code_verifier).digest("base64url") });
    const form = (url: string, values: Record<string, string>) => mcp.inject({ method: "POST", url,
      headers: { origin: issuer, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(values).toString() });
    const page = await mcp.inject({ method: "GET", url: "/authorize?" + query });
    // A no-referrer policy strips Origin on the browser's same-origin approval POST.
    expect(page.headers["referrer-policy"]).toBe("same-origin");
    const authorize = () => form("/authorize?" + query, { pin });
    const code = new URL((await authorize()).headers.location!).searchParams.get("code")!;
    expect((await authorize()).statusCode).toBe(403);
    const exchange = () => form("/token", { grant_type: "authorization_code", code, redirect_uri, client_id, code_verifier });
    expect((await call((await exchange()).json().access_token)).json().result.tools[0].name).toBe("entra_reply");
    expect((await exchange()).statusCode).toBe(400);
  } finally { await mcp.close(); }
});

it("signs exact bytes and refuses local callback targets", async () => {
  const sub = { id: "sub", url: "https://127.0.0.1/", secret, expires: Date.now() + 1000 };
  const headers = sign(sub, "id", "{}");
  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update("id." + headers["webhook-timestamp"] + ".{}").digest("base64");
  expect(headers["webhook-signature"]).toBe("v1," + expected);
  await expect(deliver(sub, "id", "{}")).rejects.toThrow("Invalid destination");
  await expect(download(sub.url, 100, AbortSignal.timeout(500))).rejects.toThrow("Invalid destination");
});

it("keeps notifications private, and routes group replies and a single handoff", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "entra-dot-room-"));
  const events: { messageId: string; text: string; scope: string; threadKey: string; channel?: { recipients: {key:string}[] } }[] = [];
  const binary = Buffer.from([0, 255, 16, 128]);
  const read = vi.fn(async () => binary);
  const bridge = new DotBridge(key, async (_sub, _id, body) => {
    const event = JSON.parse(body);
    if (event.data) events.push(event.data);
    return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
  }, undefined, Infinity, read);
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    externalChat: bridge, dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 });
  const rpc = async (method: string, params: object) => (await bridge.mcp.inject({ method: "POST", url: "/mcp",
    headers: { authorization: "Bearer " + key }, payload: { jsonrpc: "2.0", id: 1, method, params } })).json();
  const api = async (url: string, payload?: object, method: "POST" | "PATCH" | "GET" = payload ? "POST" : "GET") => {
    const response = await app.inject({ method, url, headers: { authorization: "Bearer " + app.authToken }, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json();
  };
  try {
    await app.ready();
    const [thread] = (await api("/api/conversations")).conversations.filter((c: { title: string }) => c.title === "OpenAI Dot");
    const path = "/api/conversations/" + thread.id;
    const notify = (text: string, notificationId = "notice-1") => rpc("tools/call", { name: "entra_notify", arguments: { notificationId, text } });
    expect((await notify("ping")).error).toBeTruthy();
    expect((await rpc("events/subscribe", params)).result).toBeTruthy();
    for (let i = 0; i < 2; i++) expect((await notify("ping")).result).toBeTruthy();
    expect((await notify("different")).error).toBeTruthy();
    expect((await notify("second", "notice-2")).result).toBeTruthy();
    expect((await api(path + "/messages")).messages).toHaveLength(2);
    expect(events).toHaveLength(0);
    await api(path + "/prompt", { content: "hello" });
    expect(events[0].text).toBe("hello");
    await api(path + "/prompt", { content: "reset" });
    expect(events[1].text).toBe("reset");
    const { agent } = await api("/api/agents", { name: "Checker", providerId: "simulated" });
    const { channel } = await api("/api/channels", { title: "Test", leadAgentId: agent.id, memberIds: [thread.agentId, agent.id] });
    const room = "/api/channels/" + channel.id;
    const answer = (messageId: string) => rpc("tools/call", { name: "entra_reply", arguments: { messageId, text: "group result" } });
    for (const prefix of ["", "/handoff "]) {
      const content = prefix + "@OpenAI Dot test";
      const { message, taskIds } = await api(room + "/messages", { content });
      expect(taskIds).toEqual([]);
      expect(events.at(-1)).toMatchObject({ scope: prefix ? "handoff" : "group", text: content, messageId: message.id });
      expect((await answer(message.id)).result).toBeTruthy();
      expect((await answer(message.id)).result).toBeTruthy();
    }
    await vi.waitFor(async () => {
      const { messages } = await api(room);
      expect(messages).toHaveLength(6);
      expect(messages[1]).toMatchObject({ authorAgentId: thread.agentId, replyToMessageId: messages[0].id });
      for (const turn of messages.filter((m: {authorAgentId:string}) => m.authorAgentId === thread.agentId)) {
        expect(messages).toContainEqual(expect.objectContaining({ authorAgentId: agent.id, replyToMessageId: turn.id }));
      }
    }, {timeout:5000});
    expect((await api(path + "/messages")).messages).toHaveLength(4);
    const send = { content: "@OpenAI Dot file", requestId: randomUUID(),
      attachments: [{ name: "sample.txt", mimeType: "text/plain", bytes: Buffer.from("group-file").toString("base64") }] };
    const { message: prompt } = await api(room + "/messages", send);
    expect((await api(room + "/messages", send)).message.id).toBe(prompt.id);
    const readFile = () => rpc("tools/call", { name: "entra_read_attachment", arguments: {
      messageId: prompt.id, artifactId: prompt.artifacts[0].id } });
    expect(JSON.parse((await readFile()).result.content[0].text).utf8).toBe("group-file");
    const fileReply = () => rpc("tools/call", { name: "entra_reply_text_file", arguments: {
      messageId: prompt.id, filename: "result.txt", content: "result", text: "verified" } });
    expect((await fileReply()).result).toBeTruthy();
    expect((await fileReply()).result).toBeTruthy();
    const result = (await api(room)).messages.filter((m: { replyToMessageId: string }) => m.replyToMessageId === prompt.id);
    expect(result).toHaveLength(1);
    expect(result[0].artifacts[0].name).toBe("result.txt");
    expect((await api("/api/artifacts/" + result[0].artifacts[0].id + "?encoding=base64")).content).toBe(Buffer.from("result").toString("base64"));
    expect((await readFile()).error).toBeTruthy();
    const { message: second } = await api(room + "/messages", { ...send, requestId: randomUUID() });
    expect((await rpc("tools/call", { name: "entra_read_attachment", arguments: {
      messageId: second.id, artifactId: prompt.artifacts[0].id } })).error).toBeTruthy();
    const upload = () => rpc("tools/call", { name: "entra_reply_files", arguments: {
      messageId: second.id, text: "", files: [{ file_id: "binary", file_name: "sample.bin",
        mime_type: "application/octet-stream", download_url: "https://example.invalid/binary" }] } });
    expect((await upload()).result).toBeTruthy();
    expect((await upload()).result).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
    const uploaded = (await api(room)).messages.filter((m: { replyToMessageId: string }) => m.replyToMessageId === second.id);
    expect(uploaded).toHaveLength(1);
    const artifact = uploaded[0].artifacts[0];
    expect(artifact.name).toBe("sample.bin");
    expect((await api("/api/artifacts/" + artifact.id + "?encoding=base64")).content).toBe(binary.toString("base64"));
    const silent = (messageId:string)=>rpc("tools/call",{name:"entra_reply",arguments:{messageId,text:"",silent:true}});
    expect((await silent(events[0].messageId)).error).toBeTruthy();
    // Dot silently acknowledges each new public reply from Checker.
    const acknowledged = new Set<string>();
    const settlePeerPosts = () => vi.waitFor(async () => {
      const snapshot = await api(room);
      for (const row of snapshot.messages) {
        if (row.authorAgentId !== agent.id || acknowledged.has(row.id)) continue;
        if (!events.some(e => e.messageId === row.id)) continue;
        expect((await silent(row.id)).result).toBeTruthy();
        acknowledged.add(row.id);
      }
      expect(snapshot.pending).toBe(0);
    }, {timeout:8000});
    const {message: everyone} = await api(room+"/messages", { content: "请每人简短回答一次" });
    expect(events.at(-1)).toMatchObject({messageId:everyone.id, channel:{audience:"open", directlyAddressed:false,
      originalTargets:[{self:true},{self:false}], recipients:[{name:"Checker"}]}});
    expect((await answer(everyone.id)).result).toBeTruthy();
    expect((await answer(everyone.id)).result).toBeTruthy();
    await settlePeerPosts();
    const replies = (await api(room)).messages.filter((m:{authorAgentId:string;replyToMessageId:string}) =>
      m.authorAgentId === thread.agentId && m.replyToMessageId === everyone.id);
    expect(replies).toHaveLength(1);
    const {message: other} = await api(room+"/messages", { content: "@Checker 单独核对" });
    await settlePeerPosts();
    expect(events.some(e => e.messageId === other.id)).toBe(false);
    const {message: open}=await api(room+"/messages",{content:"普通问题"});
    expect(events.at(-1)).toMatchObject({messageId:open.id,channel:{title:"Test",audience:"open",author:"User",
      originalTargets: [{name:"OpenAI Dot",self:true},{name:"Checker",self:false}],
      directlyAddressed:false,recipients:[{name:"Checker"}],members:["OpenAI Dot","Checker"],round:1,closing:false}});
    expect(JSON.stringify(events.at(-1))).not.toContain(thread.agentId);
    expect(JSON.stringify(events.at(-1))).not.toContain("notice-2");
    expect((await silent(open.id)).result).toBeTruthy();
    expect((await silent(open.id)).result).toBeTruthy();
    expect((await answer(open.id)).error).toBeTruthy();
    await settlePeerPosts();
    const after=(await api(room)).messages;
    expect(after.filter((m:{replyToMessageId:string})=>m.replyToMessageId===open.id)).toHaveLength(1);
    const {message: quoted}=await api(room+"/messages",{content:"@OpenAI Dot 请复核",replyToMessageId:open.id});
    // The peer post now has its own delivery. Do not replay it as unseen history.
    const checkerReply = after.find((m: {replyToMessageId:string}) => m.replyToMessageId === open.id);
    expect(acknowledged.has(checkerReply.id)).toBe(true);
    expect(events.at(-1)).toMatchObject({quote:"User: 普通问题",channel:{audience:"direct",directlyAddressed:true,
      originalTargets:[{name:"OpenAI Dot",self:true}],recent:[]} });
    await rpc("tools/call",{name:"entra_progress",arguments:{messageId:quoted.id,text:"private progress"}});
    expect(JSON.stringify((await api(room)).messages)).not.toContain("private progress");
    expect((await api(room)).pending).toBeGreaterThan(0);
    const stopped=await app.inject({method:"POST",url:room+"/stop",headers:{authorization:"Bearer "+app.authToken},payload:{}});
    expect(stopped.statusCode).toBe(204);
    expect((await answer(quoted.id)).error).toBeTruthy();
    expect((await silent(quoted.id)).error).toBeTruthy();
    const { message } = await api(room + "/messages", { content: "@OpenAI Dot pending" });
    const oldKey = events.at(-1)!.threadKey;
    await api(room, { memberIds: [agent.id] }, "PATCH");
    expect((await answer(message.id)).error).toBeTruthy();
    await api(room, { memberIds: [agent.id, thread.agentId] }, "PATCH");
    expect((await answer(message.id)).error).toBeTruthy();
    expect(bridge.activities().entries).toContainEqual(expect.objectContaining({ id: message.id, status: "CANCELLED" }));
    const { message: fresh } = await api(room + "/messages", { content: "@OpenAI Dot new turn" });
    expect(events.at(-1)!.threadKey).not.toBe(oldKey);
    expect((await notify("@Checker private", "notice-3")).result).toBeTruthy();
    const mention = () => rpc("tools/call", {
      name: "entra_reply", arguments: { messageId: fresh.id, text: "@Checker please verify" },
    });
    expect((await mention()).result).toBeTruthy();
    expect((await mention()).result).toBeTruthy();
    await settlePeerPosts();
    const history = (await api(room)).messages;
    expect(JSON.stringify(history)).not.toContain("@Checker private");
    const last = history.slice(history.findIndex((m: { id: string }) => m.id === fresh.id));
    expect(last).toHaveLength(3);
    expect(last[2]).toMatchObject({ authorAgentId: agent.id, replyToMessageId: last[1].id });
    const { message: firstQueued } = await api(room + "/messages", { content: "@OpenAI Dot one" });
    const { message: secondQueued } = await api(room + "/messages", { content: "@OpenAI Dot two" });
    expect(events.slice(-2).map(e => e.messageId)).toEqual([firstQueued.id, secondQueued.id]);
    expect((await api(room)).pending).toBe(2);
    expect((await api("/api/dot/activities")).entries).toContainEqual(expect.objectContaining({
      id: secondQueued.id, target: channel.id, status: "DELIVERED", retryable: false,
    }));
    expect((await silent(firstQueued.id)).result).toBeTruthy();
    expect(events.at(-1)).toMatchObject({
      messageId: secondQueued.id,
      channel: { recent: expect.arrayContaining([expect.objectContaining({ seq: firstQueued.seq })]) },
    });
    expect((await api(room)).pending).toBe(1);
    expect((await silent(firstQueued.id)).result).toBeTruthy();
    expect(events.filter(e => e.messageId === secondQueued.id)).toHaveLength(1);
    expect((await silent(secondQueued.id)).result).toBeTruthy();
    expect((await api(room)).pending).toBe(0);
    const post = (args: object) => rpc("tools/call",{name:"entra_send_to_user",arguments:args});
    const page = (messageId: string, beforeSeq?: number) => rpc("tools/call",{
      name:"entra_channel_history",arguments:{messageId,beforeSeq,limit:2}
    });
    const dm = { messageId:events[0].messageId,kind:"progress",content:"private update",requestId:randomUUID() };
    expect((await page(dm.messageId)).error).toBeTruthy();
    expect((await post(dm)).result).toBeTruthy();
    expect((await post(dm)).result.structuredContent.status).toBe("duplicate");
    expect((await post({...dm,content:"conflict"})).error).toBeTruthy();
    expect((await post({...dm,kind:"final",content:"private result",requestId:randomUUID()})).result).toBeTruthy();
    expect((await api(path+"/messages")).messages.slice(-2).map((m:{content:string})=>m.content))
      .toEqual(["private update","private result"]);
    const {message: turn}=await api(room+"/messages",{content:"@OpenAI Dot update"});
    const targets=events.at(-1)!.channel!.recipients.map(m=>m.key);
    expect(targets).toHaveLength(1);
    const {message: future}=await api(room+"/messages",{content:"@OpenAI Dot future"});
    const lastPage=(await page(turn.id)).result.structuredContent;
    expect(lastPage.messages.at(-1).seq).toBe(turn.seq);
    expect(JSON.stringify(lastPage)).not.toMatch(/future|private update|private result/);
    const previous=(await page(turn.id,lastPage.beforeSeq)).result.structuredContent;
    expect(previous.messages.at(-1).seq).toBeLessThan(lastPage.messages[0].seq);
    const update={messageId:turn.id,kind:"progress",content:"shared update",requestId:randomUUID()};
    expect((await post({...update,targets:["0".repeat(64)]})).error).toBeTruthy();
    expect((await post({...update,targets})).result).toBeTruthy();
    expect((await post({...update,targets})).result.structuredContent.status).toBe("duplicate");
    expect((await post({...update,to:"dm",content:"owner only",requestId:randomUUID()})).result).toBeTruthy();
    expect((await post({...update,content:"one too many",requestId:randomUUID()})).error).toBeTruthy();
    expect((await post({...update,kind:"final",content:"shared result",requestId:randomUUID()})).result).toBeTruthy();
    expect((await page(turn.id)).error).toBeTruthy();
    expect((await api(path+"/messages")).messages.at(-1).content).toBe("owner only");
    const publicRows=(await api(room)).messages;
    expect(JSON.stringify(publicRows)).not.toContain("owner only");
    expect(publicRows.filter((m:{replyToMessageId:string})=>m.replyToMessageId===turn.id)
      .map((m:{content:string})=>m.content)).toEqual(["shared update","shared result"]);
    expect(events.at(-1)!.messageId).toBe(future.id);
    const {message: next}=await api(room+"/messages",{content:"@OpenAI Dot resume"});
    const store = new EntraDatabase(join(dataDir,"entra.sqlite"));
    try {
      expect(events.at(-1)!.messageId).toBe(next.id);
      expect((await silent(future.id)).result).toBeTruthy();
      expect((await silent(next.id)).result).toBeTruthy();
      expect(store.sqlite.prepare("SELECT dispatched,settled FROM channel_wakes WHERE prompt=?").get(next.id))
        .toMatchObject({dispatched:expect.any(Number),settled:expect.any(Number)});
      const backlog = (await api("/api/channels",{title:"Backlog",memberIds:[thread.agentId]})).channel;
      const first = randomUUID();
      store.transaction(()=>{
        for (let n=1;n<=100;n++) store.appendChannelMessage({
          id:n===1 ? first : randomUUID(),channelId:backlog.id,authorAgentId:null,artifacts:[],
          content:n===98 ? "中".repeat(9000) : "item "+n,replyToMessageId:n===100 ? first : null,
          createdAt:new Date().toISOString(),
        });
      });
      const {message: catchup}=await api("/api/channels/"+backlog.id+"/messages",
        {content:"read gap",replyToMessageId:first});
      expect(events.at(-1)).toMatchObject({quote:"User: item 1",channel:{gap:[1,77],truncated:true,seq:101}});
      let cursor:number|undefined;
      const collected:number[]=[];
      do {
        const data=(await rpc("tools/call",{name:"entra_channel_history",arguments:{
          messageId:catchup.id,beforeSeq:cursor,limit:24,
        }})).result.structuredContent;
        for(const entry of data.messages) {
          collected.push(entry.seq);
          if(entry.seq===98) expect(entry).toMatchObject({text:"中".repeat(9000),truncated:false});
          if(entry.seq===100) expect(entry.quote).toMatchObject({seq:1,text:"item 1"});
        }
        cursor=data.beforeSeq;
      } while(cursor && collected.length<110);
      expect(collected.sort((a,b)=>a-b)).toEqual(Array.from({length:101},(_,i)=>i+1));
      expect((await silent(catchup.id)).result).toBeTruthy();
    } finally {store.close();}
    await rpc("events/unsubscribe", params);
    expect((await notify("ping")).error).toBeTruthy();
    // Without a subscription no Dot delivery exists yet. Retry via the channel member action.
    const postAction = (action: string, payload: object) => app.inject({
      method: "POST", url: room + action, payload, headers: { authorization: "Bearer " + app.authToken },
    });
    const { message: offline } = await api(room + "/messages", { content: "@OpenAI Dot offline" });
    const retry = { prompt: offline.id, agentId: thread.agentId };
    for (let attempts = 1; attempts <= 2; attempts++) {
      expect((await api(room)).failed).toContainEqual({ ...retry, attempts });
      expect((await postAction("/retry", retry)).statusCode).toBe(204);
    }
    const { message: cancel } = await api(room + "/messages", { content: "@OpenAI Dot cancel" });
    expect((await rpc("events/subscribe", params)).result).toBeTruthy();
    expect((await postAction("/retry", retry)).statusCode).toBe(204);
    expect((await postAction("/retry", retry)).statusCode).toBe(409);
    expect(events.filter(e => e.messageId === offline.id)).toHaveLength(1);
    expect((await api(room)).retryStates).not.toContainEqual(expect.objectContaining(retry));
    expect((await silent(offline.id)).result).toBeTruthy();
    expect((await postAction("/stop", {})).statusCode).toBe(204);
    expect((await postAction("/retry", { ...retry, prompt: cancel.id })).statusCode).toBe(409);
  } finally {
    await bridge.mcp.close();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("tracks external progress and restricts file exchange to the current request", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "entra-dot-files-"));
  const events: string[] = [];
  const read = vi.fn(async () => Buffer.from("result"));
  const bridge = new DotBridge(key, async (_sub, _id, body) => {
    if (JSON.parse(body).data) events.push(body);
    return { status: 200, body };
  }, undefined, Infinity, read);
  const app = createEntraServer({ dataDir, externalChat: bridge, simulatedProviders: true, worktrees: false,
    acpProviders: [], dreamIntervalMs: 0, routinePollIntervalMs: 0 });
  const api = (url: string, payload?: object) => app.inject({ method: payload ? "POST" : "GET", url,
    headers: { authorization: "Bearer " + app.authToken }, payload });
  const rpc = async (method: string, params: object) => (await bridge.mcp.inject({ method: "POST", url: "/mcp",
    headers: { authorization: "Bearer " + key }, payload: { jsonrpc: "2.0", id: 1, method, params } })).json();
  const messageId = randomUUID();
  const tool = (name: string, args: object) => rpc("tools/call", { name, arguments: { messageId, ...args } });
  const activity = async () => (await api("/api/dot/activities")).json().entries[0];
  try {
    await app.ready();
    expect((await rpc("events/subscribe", params)).result).toBeTruthy();
    const thread = (await api("/api/conversations")).json().conversations.find((c: { title: string }) => c.title === "OpenAI Dot");
    const path = "/api/conversations/" + thread.id;
    const bytes = Buffer.alloc(24577, 42).toString("base64");
    const send = () => api(path + "/prompt", { runId: messageId, content: "",
      attachments: [{ name: "test.bin", mimeType: "application/octet-stream", bytes }] });
    expect((await send()).statusCode).toBe(202);
    expect((await send()).statusCode).toBe(202);
    expect(events).toHaveLength(1);
    const [file] = JSON.parse(events[0]).data.attachments;
    expect(file).toEqual({ artifactId: expect.any(String), name: "test.bin", mimeType: "application/octet-stream", sizeBytes: 24577 });
    expect(await activity()).toMatchObject({ id: messageId, status: "DELIVERED", deliveryMs: expect.any(Number) });
    expect((await tool("entra_progress", { text: "reading" })).result).toBeTruthy();
    expect(await activity()).toMatchObject({ progress: "reading", status: "IN_PROGRESS" });
    const get = (offset: number, artifactId = file.artifactId) => tool("entra_read_attachment", { offset, artifactId });
    expect((await get(0, randomUUID())).error).toBeTruthy();
    const first = JSON.parse((await get(0)).result.content[0].text);
    const last = JSON.parse((await get(first.nextOffset)).result.content[0].text);
    expect(last.nextOffset).toBeNull();
    expect(first.base64 + last.base64).toBe(bytes);
    const reply = () => tool("entra_reply_files", { text: "", files: [{ file_id: "fake",
      file_name: "result.txt", mime_type: "text/plain", download_url: "https://example.invalid/test" }] });
    read.mockResolvedValueOnce(Buffer.alloc(4194305));
    expect((await reply()).error).toBeTruthy();
    expect((await reply()).result).toBeTruthy();
    expect((await reply()).result).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(await activity()).toMatchObject({ deliveryMs: expect.any(Number), replyMs: expect.any(Number) });
    expect((await get(0)).error).toBeTruthy();
    expect(await activity()).toMatchObject({ status: "COMPLETED" });
    const messages = (await api(path + "/messages")).json().messages;
    expect(messages).toHaveLength(2);
    const url = "/api/artifacts/" + messages[1].artifacts[0].id;
    expect((await api(url)).body).toBe("result");
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/dot/activities" })).statusCode).toBe(401);
    const oldId = randomUUID();
    const pending = { content: "pending", runId: oldId };
    expect((await api(path + "/prompt", pending)).statusCode).toBe(202);
    await rpc("events/unsubscribe", params);
    await rpc("events/subscribe", params);
    expect(await activity()).toMatchObject({ id: oldId, status: "EXPIRED" });
    expect((await tool("entra_reply", { messageId: oldId, text: "stale" })).error).toBeTruthy();
    expect((await api(path + "/prompt", pending)).statusCode).toBe(409);
  } finally {
    await bridge.mcp.close();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it.each([200, 503])(
  "delivers a peer post after webhook HTTP %i and accepts the original reply after two minutes",
  async (status) => {
    const root = mkdtempSync(join(tmpdir(), "entra-dot-overlap-"));
    const fixture = await nativeRunnerFixture(root);
    const events: { messageId: string; text: string; channel: { discussionKey: string; author: string } }[] = [];
    const accept = Promise.withResolvers<void>();
    const bridge = new DotBridge(key, async (_sub, _id, body) => {
      const event = JSON.parse(body);
      if (event.data) {
        events.push(event.data);
        if (events.length === 1) await accept.promise;
        if (event.data.messageId === events[0].messageId && events.length <= 5) return { status, body: "" };
      }
      return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
    });
    const app = createEntraServer({ ...fixture.options, externalChat: bridge });
    const db = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    const rpc = async (method: string, params: object) =>
      (
        await bridge.mcp.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: "Bearer " + key },
          payload: { jsonrpc: "2.0", id: 1, method, params },
        })
      ).json();
    const api = async (url: string, payload?: object) => {
      const response = await app.inject({
        method: payload ? "POST" : "GET",
        url,
        headers: { authorization: "Bearer " + app.authToken },
        payload,
      });
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json();
    };
    try {
      await fixture.install("codex");
      const home = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      expect((await rpc("events/subscribe", params)).result).toBeTruthy();
      const { agent } = await api("/api/agents", { name: "Peer", providerId: "codex-app-server" });
      const { agentId } = await api("/api/dot/activities");
      const { channel } = await api("/api/channels", { title: "Overlap", memberIds: [agentId, agent.id] });
      const room = "/api/channels/" + channel.id;
      const { message } = await api(room + "/messages", { content: "Please each confirm." });
      await vi.waitFor(async () => expect((await api(room)).messages).toHaveLength(2), { timeout: 6000 });
      const peer = (await api(room)).messages[1];
      expect(peer).toMatchObject({ authorAgentId: agent.id, replyToMessageId: message.id });
      expect(events.map((e) => e.messageId)).toEqual([message.id]);
      expect((await api("/api/dot/activities")).entries).toContainEqual(
        expect.objectContaining({
          id: peer.id,
          status: "PENDING_DELIVERY",
        }),
      );
      accept.resolve();
      const initial = Array(status === 503 ? 3 : 1).fill(message.id);
      await vi.waitFor(() => expect(events.map((e) => e.messageId)).toEqual([...initial, peer.id]), { timeout: 5000 });
      expect(events.at(-1)).toMatchObject({
        text: peer.content,
        channel: { author: "Peer", discussionKey: events[0].channel.discussionKey },
      });
      if (status === 503) {
        const url = "/api/dot/activities/" + message.id + "/retry";
        db.sqlite.prepare("UPDATE dot_activity SET updated=? WHERE id=?").run(new Date(0).toISOString(), message.id);
        const tick = vi.spyOn(bridge.receipts, "tick");
        await vi.waitFor(() => expect(tick).toHaveBeenCalled(), { timeout: 4000 });
        tick.mockRestore();
        const retry = await app.inject({ method: "POST", url, headers: { authorization: "Bearer " + app.authToken } });
        expect(retry.statusCode).toBe(503);
        expect((await api("/api/dot/activities")).entries).toContainEqual(
          expect.objectContaining({
            id: message.id,
            failure: "http_503",
            status: "FAILED",
            retryable: true,
          }),
        );
        await api(url, {});
        await api(url, {});
        expect(events.map((e) => e.messageId)).toEqual([...initial, peer.id, message.id, message.id]);
        expect((await api("/api/dot/activities")).entries).toContainEqual(
          expect.objectContaining({ id: message.id, status: "DELIVERED", retryable: false }),
        );
      }
      const reply = (messageId: string, text: string) =>
        rpc("tools/call", { name: "entra_reply", arguments: { messageId, text, silent: !text } });
      expect((await reply(peer.id, "")).result).toBeTruthy();
      expect((await reply(peer.id, "")).result.structuredContent.status).toBe("duplicate");
      expect((await api(room)).messages).toHaveLength(2);
      db.sqlite.prepare("UPDATE dot_activity SET updated=? WHERE id=?").run(new Date(Date.now() - 180000).toISOString(), message.id);
      const tick = vi.spyOn(bridge.receipts, "tick");
      await vi.waitFor(() => expect(tick).toHaveBeenCalled(), { timeout: 4000 });
      tick.mockRestore();
      expect((await reply(message.id, "ok")).result.structuredContent.status).toBe("delivered");
      expect((await reply(message.id, "ok")).result.structuredContent.status).toBe("duplicate");
      await vi.waitFor(async () => expect((await api(room)).pending).toBe(0), { timeout: 6000 });
      const messages = (await api(room)).messages;
      expect(messages).toHaveLength(3);
      expect(messages[2]).toMatchObject({ authorAgentId: agentId, replyToMessageId: message.id, content: "ok" });
    } finally {
      accept.resolve();
      await app.close();
      await bridge.mcp.close();
      db.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
  20000,
);

it.each(["plain-first", "dot-first"])("delivers both open confirmations once with %s", async (mode) => {
  const dataDir = mkdtempSync(join(tmpdir(), "entra-dot-room-"));
  const events: { messageId: string; text: string }[] = [];
  const bridge = new DotBridge(key, async (_sub, _id, body) => {
    const event = JSON.parse(body);
    if (event.data) events.push(event.data);
    return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
  });
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    externalChat: bridge, dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 });
  const rpc = async (method: string, params: object) => (await bridge.mcp.inject({ method: "POST", url: "/mcp",
    headers: { authorization: "Bearer " + key }, payload: { jsonrpc: "2.0", id: 1, method, params } })).json();
  const api = async (url: string, payload?: object) => {
    const response = await app.inject({ method: payload ? "POST" : "GET", url, headers: { authorization: "Bearer " + app.authToken }, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json();
  };
  const allowLocal = Promise.withResolvers<void>();
  const inputs: string[] = [];
  const prompt = SimulatedProviderDriver.prototype.prompt;
  const driver = vi.spyOn(SimulatedProviderDriver.prototype, "prompt").mockImplementation(async function (
    this: SimulatedProviderDriver, session, input,
  ) {
    inputs.push(input.text);
    if (mode === "dot-first" && inputs.length === 1) await allowLocal.promise;
    return prompt.call(this, session, input);
  });
  // Answer the user, name the peer on its first post, then read silently.
  const subscribe = SimulatedProviderDriver.prototype.subscribe;
  const posted = new Set<string>();
  const stream = vi.spyOn(SimulatedProviderDriver.prototype, "subscribe").mockImplementation(function (
    this: SimulatedProviderDriver, session, handler,
  ) {
    return subscribe.call(this, session, event => {
      if (event.type !== "message_delta") return handler(event);
      if (posted.has(event.runId)) return;
      posted.add(event.runId);
      if (posted.size <= 2) handler({ ...event, delta: posted.size === 1 ? "ok" : "OpenAI Dot" });
    });
  });
  try {
    await app.ready();
    expect((await rpc("events/subscribe", params)).result).toBeTruthy();
    const { agent } = await api("/api/agents", { name: "Peer", providerId: "simulated" });
    const { agentId } = await api("/api/dot/activities");
    const { channel } = await api("/api/channels", { title: "Overlap", memberIds: [agentId, agent.id], filterOpen: false });
    const room = "/api/channels/" + channel.id;
    const { message } = await api(room + "/messages", { content: "Both say ok, then give the other member’s name once." });
    const reply = (messageId: string, text: string) =>
      rpc("tools/call", { name: "entra_reply", arguments: { messageId, text, silent: !text } });
    const waitForPost = (id: string) => vi.waitFor(async () => {
      expect((await api("/api/dot/activities")).entries).toContainEqual(
        expect.objectContaining({ id, status: "DELIVERED" }));
    }, { timeout: 6000 });
    const localPost = () => vi.waitFor(async () => {
      const post = (await api(room)).messages.find((m: { authorAgentId: string }) => m.authorAgentId === agent.id);
      expect(post).toMatchObject({ content:"ok", replyToMessageId:message.id,
        audience:{kind:"open", targets:[{id:agentId, name:expect.any(String)}]} });
      return post;
    }, { timeout: 6000 });
    await waitForPost(message.id);
    if (mode === "plain-first") await waitForPost((await localPost()).id);
    else await vi.waitFor(() => expect(inputs).toHaveLength(1), {timeout:6000});
    expect((await reply(message.id, "ok")).result.structuredContent.status).toBe("delivered");
    expect((await reply(message.id, "ok")).result.structuredContent.status).toBe("duplicate");
    allowLocal.resolve();
    const peer = await localPost();
    await waitForPost(peer.id);
    expect((await reply(peer.id, "Peer")).result.structuredContent.status).toBe("delivered");
    await vi.waitFor(() => expect(events.map(e => e.text)).toEqual([
      message.content, "ok", "OpenAI Dot",
    ]), { timeout: 6000 });
    await waitForPost(events[2].messageId);
    expect((await reply(events[2].messageId, "")).result.structuredContent.status).toBe("delivered");
    await vi.waitFor(async () => expect((await api(room)).pending).toBe(0), {timeout:6000});
    const snapshot = await api(room);
    expect(snapshot.messages).toHaveLength(5);
    const dot = snapshot.messages[mode === "dot-first" ? 1 : 2];
    expect(dot).toMatchObject({authorAgentId:agentId, content:"ok", audience:{kind:"open",targets:[{id:agent.id,name:"Peer"}]}});
    const nameReply = snapshot.messages.find((m: {content:string}) => m.content === "OpenAI Dot");
    const dotNameReply = snapshot.messages.find((m: {content:string}) => m.content === "Peer");
    expect(nameReply).toMatchObject({authorAgentId:agent.id, replyToMessageId:dot.id, audience:{kind:"open",root:message.id}});
    expect(dotNameReply).toMatchObject({authorAgentId:agentId, replyToMessageId:peer.id, audience:{kind:"open",root:message.id}});
    expect(events.map(e => e.messageId)).toEqual([message.id, peer.id, nameReply.id]);
    expect(snapshot.failed).toEqual([]);
    expect(snapshot.stats[message.id]).toMatchObject({started: 3, replies: 4});
    const requests = inputs.map(text => JSON.parse(text.split("<channel_context>\n")[1].split("\n")[0]).request.id);
    expect(requests).toEqual([message.id, dot.id, dotNameReply.id]);
  } finally {
    allowLocal.resolve();
    driver.mockRestore();
    stream.mockRestore();
    await app.close();
    await bridge.mcp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 20000);
