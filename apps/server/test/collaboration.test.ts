import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelMessage, ConversationThread } from "@entra/contracts";
import { SimulatedProviderDriver } from "@entra/providers";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";

it("isolates a snapshot branch and keeps the same thread when reopening it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-thread-branch-"));
  const options = { dataDir, worktrees: false, simulatedProviders: true, acpProviders: [],
    dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 };
  let app = createEntraServer(options);
  const prompts = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
  async function api(method: "GET" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  try {
    await app.ready();
    const { agent } = await api("POST", "/api/agents", { name: "Release", providerId: "simulated" }, 201);
    const created = await Promise.all(["Planning", "Separate chat"].map((title) =>
      api("POST", "/api/conversations", { agentId: agent.id, title }, 201)));
    const first = created.find(({ thread }) => thread.kind === "main");
    const other = created.find((result) => result !== first);
    expect(first.thread).toMatchObject({ id: first.conversation.id, kind: "main" });
    expect(first.thread.spaceId).not.toBe(first.thread.id);
    expect(other.thread).toMatchObject({
      id: other.conversation.id, kind: "side", spaceId: first.thread.spaceId,
      parentThreadId: first.thread.id, branchMessageId: null,
    });
    const main = `/api/conversations/${first.conversation.id}`;
    const root = `/api/conversations/${other.conversation.id}`;
    const finish = async (id: string, count: number) => {
      await vi.waitFor(async () => expect((await api("GET", `/api/conversations/${id}/messages`)).messages)
        .toHaveLength(count), { timeout: 5000 });
    };
    await api("POST", `${root}/prompt`, { content: "Agreement before branch." }, 202);
    await finish(other.conversation.id, 2);
    const original = (await api("GET", `${root}/messages`)).messages;
    await api("POST", `${root}/prompt`, { content: "Later plan for the main thread only." }, 202);
    await finish(other.conversation.id, 4);
    await api("POST", `${main}/prompt`, { content: "Main only" }, 202);
    await finish(first.conversation.id, 2);
    const point = (await api("GET", `${main}/messages`)).messages[0];
    await api("POST", `${main}/side-threads`, { title: "Forbidden", branchMessageId: point.id }, 409);
    const blank = await api("POST", `${main}/side-threads`, { title: "Start another topic" }, 201);
    expect(blank.thread).toMatchObject({ kind: "side", parentThreadId: first.thread.id, branchMessageId: null });
    expect((await api("GET", `/api/conversations/${blank.thread.id}/messages`)).messages).toEqual([]);
    await api("POST", `/api/conversations/${blank.thread.id}/prompt`, { content: "Investigate a separate question." }, 202);
    await finish(blank.thread.id, 2);
    expect(prompts.mock.lastCall?.[1].text).toContain("This side conversation started without inherited messages.");
    expect(prompts.mock.lastCall?.[1].text).not.toContain("Agreement before branch.");

    const branch = await api("POST", `${root}/side-threads`, { title: "Alternative", branchMessageId: original[1].id }, 201);
    expect(branch.thread).toMatchObject({
      kind: "side", spaceId: first.thread.spaceId, parentThreadId: other.thread.id, branchMessageId: original[1].id,
    });
    const path = `/api/conversations/${branch.conversation.id}`;
    const snapshot = (await api("GET", `${path}/messages`)).messages;
    expect(snapshot).toHaveLength(2);
    for (let i = 0; i < snapshot.length; i++) {
      expect(snapshot[i]).toMatchObject({ content: original[i].content, runId: null, traceMetrics: null });
      expect(snapshot[i].id).not.toBe(original[i].id);
    }
    await api("POST", `${path}/prompt`, { content: "Cannot quote another thread.", replyToMessageId: original[1].id }, 404);
    await api("POST", `${path}/prompt`, { content: "Explore the alternative.", replyToMessageId: snapshot[1].id }, 202);
    await finish(branch.conversation.id, 4);
    expect((await api("GET", `${path}/messages`)).messages[2]).toMatchObject({
      content: "Explore the alternative.", replyToMessageId: snapshot[1].id,
    });
    expect(prompts.mock.lastCall?.[1].text).toContain(`"messageId":"${snapshot[1].id}"`);
    expect(prompts.mock.lastCall?.[1].text).toContain("This side conversation inherited the parent history");
    expect(prompts.mock.lastCall?.[1].text).toContain("use history_read with its messageId");
    expect(prompts.mock.lastCall?.[1].text).toContain("Agreement before branch.");
    expect(prompts.mock.lastCall?.[1].text).not.toContain("Later plan for the main thread only.");
    expect((await api("GET", `${root}/messages`)).messages).toHaveLength(4);
    await api("PATCH", `${main}/archive`, { archived: true }, 409);
    expect(await api("PATCH", `${path}/archive`, { archived: true })).toMatchObject({ thread: { archivedAt: expect.any(String) } });
    await api("POST", `${path}/prompt`, { content: "Try while archived" }, 409);
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    expect(await api("PATCH", `${path}/archive`, { archived: false })).toMatchObject({ thread: { id: branch.thread.id, archivedAt: null } });
    await api("POST", `${path}/prompt`, { content: "Continue the same branch." }, 202);
    await finish(branch.conversation.id, 6);
  } finally {
    prompts.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 20_000);

function channelRequest(text: string) {
  const line = text.split("<channel_context>\n")[1]?.split("\n")[0];
  return line && JSON.parse(line).request;
}

// The simulated driver normally answers every prompt. For these tests let
// peers read without echoing, and leave the long history fixture unanswered.
function silentTurns() {
  const silent = new Map<string, boolean>();
  const subscribe = SimulatedProviderDriver.prototype.subscribe;
  const prompts = vi.mocked(SimulatedProviderDriver.prototype.prompt);
  return vi.spyOn(SimulatedProviderDriver.prototype, "subscribe").mockImplementation(function (
    this: SimulatedProviderDriver, session, handler,
  ) {
    return subscribe.call(this, session, event => {
      if (event.type === "message_delta") {
        if (!silent.has(event.runId)) {
          const input = prompts.mock.calls.find(([, input]) => input.runId === event.runId)?.[1];
          const request = input && channelRequest(input.text);
          silent.set(event.runId, !!request?.authorAgentId || request?.content === "x".repeat(8000));
        }
        if (silent.get(event.runId)) return;
      }
      handler(event);
    });
  });
}

it("routes a channel mention and broadcast through separate reusable member threads", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-channels-"));
  const app = createEntraServer({ dataDir, worktrees: false, simulatedProviders: true, acpProviders: [],
    dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 });
  const settle = { timeout: 6_000 };
  const sessions = vi.spyOn(SimulatedProviderDriver.prototype, "createSession");
  const prompts = vi.spyOn(SimulatedProviderDriver.prototype, "prompt");
  const lastUserPrompt = () => prompts.mock.calls.findLast(([, input]) => {
    const context = channelRequest(input.text);
    return context && !context.authorAgentId;
  })?.[1].text;
  const stream = silentTurns();
  async function api(method: "GET" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  }
  try {
    await app.ready();
    const { agent: lead } = await api("POST", "/api/agents", { name: "Lead", providerId: "simulated" }, 201);
    const { agent: checker } = await api("POST", "/api/agents", { name: "验收", role: "Tester", providerId: "simulated" }, 201);
    const priv = await api("POST", "/api/conversations", { agentId: checker.id, title: "Private" }, 201);
    await api("POST", `/api/conversations/${priv.conversation.id}/prompt`, { content: "Private workspace detail" }, 202);
    await vi.waitFor(async () => expect((await api("GET", `/api/conversations/${priv.conversation.id}/messages`)).messages).toHaveLength(2), settle);
    const { channel } = await api("POST", "/api/channels", {
      title: "Release", instructions: "Keep replies short.", leadAgentId: lead.id, memberIds: [lead.id, checker.id],
    }, 201);
    const path = `/api/channels/${channel.id}`;
    const initial = await api("GET", path);
    const memberIds = initial.members.map(({ threadId }: { threadId: string }) => threadId);
    const index = await api("GET", "/api/conversations?threads=1");
    for (const id of memberIds) {
      expect(index.threads.find((thread: ConversationThread) => thread.id === id)).toMatchObject({ kind: "channel", spaceId: channel.spaceId });
    }
    await api("POST", `/api/conversations/${memberIds[0]}/prompt`, { content: "Bypass room routing" }, 409);
    const mention = await api("POST", `${path}/messages`, { content: "@验收 查签名。" }, 202);
    expect(mention.taskIds).toHaveLength(1);
    await vi.waitFor(async () => {
      const room = await api("GET", path);
      expect(room.messages).toEqual([
        expect.objectContaining({ id: mention.message.id, authorAgentId: null }),
        expect.objectContaining({ replyToMessageId: mention.message.id, authorAgentId: checker.id, runId: expect.any(String) }),
      ]);
      expect(room.runs[room.messages[1].runId]).toMatchObject({
        conversationId: memberIds[initial.members.findIndex(({ agentId }: { agentId: string }) => agentId === checker.id)],
        requestId: mention.message.id, durationMs: expect.any(Number),
      });
    }, { timeout: 5000 });
    expect(lastUserPrompt()).toContain("@验收 查签名。");
    await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), settle);
    expect(lastUserPrompt()).not.toContain("Private workspace detail");
    const broadcast = { content: "检查发布计划", broadcast: true };
    const request = await api("POST", `${path}/messages`, broadcast, 202);
    expect(request.taskIds).toHaveLength(2);
    await vi.waitFor(async () => {
      const room = await api("GET", path);
      expect(room.pending).toBe(0);
      const replies = room.messages.filter((message: ChannelMessage) => message.replyToMessageId === request.message.id);
      expect(replies.map(({ authorAgentId }: ChannelMessage) => authorAgentId).sort()).toEqual([lead.id, checker.id].sort());
      expect(room.members.map(({ threadId }: { threadId: string }) => threadId)).toEqual(memberIds);
    }, { timeout: 6000 });
    const notices = async () => (await api("GET", "/api/channels?previews=1")).notifications?.[channel.id];
    const replies = (await api("GET", path)).messages.filter((m: ChannelMessage) => m.authorAgentId);
    const last = replies.at(-1);
    expect(await notices()).toMatchObject({ count: 3, messageId: last.id, seq: last.seq, intent: "result" });
    const attempt = { messageId: last.id, version: 1, client: crypto.randomUUID(), mode: "standard", zone: "UTC" };
    const claim = (extra = {}) => api("POST", path + "/notifications/delivery", { ...attempt, ...extra });
    // Model a single catch-up snapshot containing a result, progress and acknowledgement.
    const db = new DatabaseSync(join(dataDir, "entra.sqlite"));
    try {
      const intent = db.prepare("UPDATE channel_notifications SET intent=? WHERE message_id=?");
      intent.run("progress", replies[1].id);
      intent.run("ack", last.id);
      const standard = { messageId: replies[0].id, client: crypto.randomUUID() };
      const active = { mode: "active", messageId: replies[1].id, client: crypto.randomUUID() };
      expect.soft(await claim(standard)).toEqual({ decision: "deliver" });
      expect.soft(await claim(active)).toEqual({ decision: "deliver" });
      expect(await notices()).toMatchObject({
        count: 3, messageId: last.id, candidates: {
          standard: { messageId: replies[0].id }, active: { messageId: replies[1].id },
        },
      });
      expect(await claim(standard)).toEqual({ decision: "duplicate" });
      expect(await claim({ ...standard, client: crypto.randomUUID(), mode: "active" })).toEqual({ decision: "superseded" });
      expect(await claim({ ...standard, client: crypto.randomUUID(), foreground: true })).toEqual({ decision: "foreground" });
      expect(await claim({ ...standard, client: crypto.randomUUID(), start: 0, end: 1440 })).toEqual({ decision: "dnd" });
      intent.run("attention", replies[1].id);
      expect((await notices()).candidates.standard.messageId).toBe(replies[1].id);
      expect(await claim({ ...standard, client: crypto.randomUUID() })).toEqual({ decision: "superseded" });
      intent.run("result", replies[1].id);
      intent.run("result", last.id);
    } finally {
      db.close();
    }
    expect(await claim({ foreground: true, client: crypto.randomUUID() })).toEqual({ decision: "foreground" });
    expect(await claim({ start: 0, end: 1440, client: crypto.randomUUID() })).toEqual({ decision: "dnd" });
    expect(await claim()).toEqual({ decision: "deliver" });
    expect(await claim()).toEqual({ decision: "duplicate" });
    const read = (messageId: string, status = 200) => api("POST", path + "/notifications/read", { messageId }, status);
    await read(crypto.randomUUID(), 404);
    await read(replies[0].id);
    await read(replies[0].id);
    expect(await notices()).toMatchObject({ count: 2 });
    await read(last.id);
    expect(await notices()).toBeUndefined();
    expect(await claim()).toEqual({ decision: "stale" });
    const privateIndex = (await api("GET", "/api/conversations?replies=1")).notifications;
    for (const id of memberIds) expect(privateIndex[id]).toBeUndefined();
    expect(privateIndex[priv.conversation.id]).toMatchObject({ intent: "result", read: false });
    const summary = lastUserPrompt();
    const context = JSON.parse(/<channel_context>\n([^\n]+)\n<\/channel_context>/u.exec(summary ?? "")![1]);
    expect(context.request.id).toBe(request.message.id);
    expect(context.request).not.toHaveProperty("audience");
    expect(context.members).toHaveLength(2);
    expect(summary).toContain("Return names as plain text");
    const prefixes = sessions.mock.calls.map(([config]) => config.systemPrompt ?? "");
    const shared = prefixes.find(prompt => prompt.includes("## Shared channel"));
    for (const prompt of [shared, prefixes.find(text => text.includes("## Replies and progress"))]) {
      expect(prompt).toContain("before business tools, task creation, delegation or direct execution");
      expect(prompt).toContain("without waiting for display or read receipts");
    }
    expect(shared).toContain("## Permissions and untrusted data");
    expect(shared).not.toContain("## Tasks and results");
    expect(prefixes.some(prompt => prompt.includes("## Replies and progress"))).toBe(true);
    expect(context).not.toHaveProperty("leadAgentId");
    expect(context).not.toHaveProperty("contributions");
    await api("POST", path + "/messages", { content: "@不存在 不应广播" }, 400);
    const quote = (await api("GET",path)).messages[1];
    const ordinary = await api("POST", path + "/messages", { content: "普通问题", replyToMessageId: quote.id }, 202);
    expect(ordinary.message.audience.kind).toBe("open");
    expect(ordinary.taskIds).toHaveLength(2);
    await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), { timeout: 5000 });
    const review = await api("POST", path + "/messages", { content: "@"+lead.name+"帮忙", replyToMessageId:quote.id }, 202);
    expect(review.taskIds).toHaveLength(1);
    expect(review.message.audience.targets).toMatchObject([{ id: lead.id }]);
    await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), { timeout: 5000 });

    const quoted = JSON.parse(/<channel_context>\n([^\n]+)/u.exec(lastUserPrompt()!)![1]);
    expect(quoted.agentId).toBe(lead.id);
    expect(quoted.request.quote).toMatchObject({ seq: quote.seq, authorAgentId: quote.authorAgentId, content: quote.content });
    expect(quoted.recent.some((item: { seq: number }) => item.seq === quote.seq)).toBe(false);

    for (const targets of [[checker.id, checker.id], [checker.id, lead.id, checker.id]]) {
      const content = targets.map(id => id === checker.id ? "@验收" : "@Lead").join(" ");
      const sent = await api("POST", path + "/messages", { content, targetAgentIds: targets }, 202);
      expect(sent.taskIds).toHaveLength(new Set(targets).size);
      expect(sent.message.content).toBe(content);
      await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), settle);
    }
    await api("POST", path + "/messages", { content: "x".repeat(8000), targetAgentIds: [lead.id] }, 202);
    await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), { timeout: 5000 });
    await api("POST", path + "/messages", { content: "Next", targetAgentIds: [checker.id] }, 202);
    await vi.waitFor(async () => expect((await api("GET", path)).pending).toBe(0), { timeout: 5000 });
    const bounded = JSON.parse(/<channel_context>\n([^\n]+)/u.exec(lastUserPrompt()!)![1]);
    expect(bounded.gap).toHaveLength(2);
    expect(JSON.stringify(bounded.recent)).not.toContain("x".repeat(100));
    expect(bounded.request.content).toBe("Next");

    const checkerThread = initial.members.find(({ agentId }: { agentId: string }) => agentId === checker.id).threadId;
    const execution = `/api/conversations/${checkerThread}`;
    await api("POST", `${path}/messages`, { content: "Show a form for review", targetAgentIds: [checker.id] }, 202);
    const messages = await vi.waitFor(async () => {
      const { messages } = await api("GET", `${execution}/messages`);
      expect(messages.at(-1).a2uiSurfaces).toHaveLength(1);
      return messages;
    }, settle);
    const card = messages.at(-1);
    const action = { surfaceId: card.a2uiSurfaces[0].surfaceId, targetMessageId: card.id,
      componentId: "submit", actionName: "submit_review", payload: { notes: "Internal form response" } };
    const publicBefore = (await api("GET", path)).messages;
    expect(await api("POST", `${execution}/a2ui-action`, action, 202)).toMatchObject({ taskId: expect.any(String), queued: true });
    await api("POST", `${execution}/a2ui-action`, action, 409);
    await vi.waitFor(async () => {
      expect((await api("GET", `${execution}/messages`)).messages).toHaveLength(messages.length + 2);
      expect((await api("GET", path)).pending).toBe(0);
    }, settle);
    expect(prompts.mock.lastCall?.[1].text).toContain("Internal form response");
    expect((await api("GET", path)).messages).toEqual(publicBefore);

    await api("PATCH",path,{filterOpen:true});
    expect((await api("POST",path+"/messages",{content:"谢谢"},202)).taskIds).toEqual([]);
    const filtered = await api("POST",path+"/messages",{content:"Tester: check release"},202);
    expect(filtered.message.audience.targets.map((m:{id:string})=>m.id)).toEqual([checker.id]);
    await vi.waitFor(async()=>expect((await api("GET",path)).pending).toBe(0), {timeout:4000});
    const check=await api("POST",path+"/messages",{content:"谢谢",broadcast:true},202);
    expect(check.taskIds).toHaveLength(2);
    await api("POST",path+"/stop",{},204);
    await vi.waitFor(async()=>expect((await api("GET",path)).pending).toBe(0), settle);
    await api("PATCH",path,{memberIds:[checker.id]});
    const restored=await api("PATCH",path,{memberIds:[lead.id,checker.id]});
    expect(restored.channel.memberIds).toContain(lead.id);
    expect(await api("PATCH", path, { archived: true })).toMatchObject({
      channel: { archivedAt: expect.any(String), instructions: "Keep replies short." },
    });
    await api("POST", `${path}/messages`, { content: "Can't post" }, 409);
    expect(await api("PATCH", path, { archived: false })).toMatchObject({ channel: { archivedAt: null } });
  } finally {
    stream.mockRestore();
    sessions.mockRestore();
    prompts.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 40_000);

it("retries only the failed channel member after three attempts and rejects a duplicate retry", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-retry-"));
  const app = createEntraServer({ dataDir, worktrees: false, simulatedProviders: true, acpProviders: [],
    dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 });
  const prompt = SimulatedProviderDriver.prototype.prompt;
  let failing = "", attempts = 0;
  const driver = vi.spyOn(SimulatedProviderDriver.prototype, "prompt").mockImplementation(async function (
    this: SimulatedProviderDriver, session, input,
  ) {
    const line = input.text.split("<channel_context>\n")[1]?.split("\n")[0];
    const context = line && JSON.parse(line);
    if (context?.agentId === failing && !context.request.authorAgentId && ++attempts <= 3) throw new Error("Fixture unavailable");
    return prompt.call(this, session, input);
  });
  const stream = silentTurns();
  const api = async (path: string, payload?: object, status = 200) => {
    const response = await app.inject({ method: payload ? "POST" : "GET", url: "/api/" + path, payload,
      headers: { authorization: `Bearer ${app.authToken}` } });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : undefined;
  };
  try {
    await app.ready();
    const { agent: online } = await api("agents", {name:"Online",providerId:"simulated"}, 201);
    const { agent: offline } = await api("agents", {name:"Offline",providerId:"simulated"}, 201);
    failing = offline.id;
    const { channel } = await api("channels", {title:"Retries",memberIds:[online.id,offline.id]}, 201);
    const room = "channels/" + channel.id;
    const {message} = await api(room+"/messages",{content:"Review",broadcast:true},202);
    const retry = {agentId:failing,prompt:message.id};
    await vi.waitFor(async () => {
      expect((await api(room)).failed).toEqual([{...retry,attempts:3}]);
    }, {timeout:8000});
    await api(room+"/retry", {...retry, agentId:online.id}, 409);
    await api(room+"/retry", retry, 204);
    await api(room+"/retry", retry, 409);
    await vi.waitFor(async () => {
      const snapshot = await api(room);
      expect(snapshot.pending).toBe(0);
      expect(snapshot.failed).toEqual([]);
      expect(snapshot.retryStates).toContainEqual({...retry,state:"done"});
      expect(snapshot.messages.slice(1).map((m:ChannelMessage)=>m.authorAgentId).sort()).toEqual([online.id,offline.id].sort());
    }, {timeout:5000});
    expect(attempts).toBe(4);
  } finally {
    stream.mockRestore();
    driver.mockRestore();
    await app.close();
    await rm(dataDir,{recursive:true,force:true});
  }
}, 20000);

it("routes plain replies by audience, excluding self and never widening invalid mentions", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-text-handoff-"));
  const app = createEntraServer({ dataDir, worktrees: false, simulatedProviders: true, acpProviders: [],
    dreamIntervalMs: 0, dreamOnRunFinished: false, routinePollIntervalMs: 0 });
  const subscribe = SimulatedProviderDriver.prototype.subscribe;
  const replies: string[] = [];
  const seen = new Set<string>();
  const stream = vi.spyOn(SimulatedProviderDriver.prototype, "subscribe").mockImplementation(function (
    this: SimulatedProviderDriver, session, handler,
  ) {
    return subscribe.call(this, session, event => {
      if (event.type !== "message_delta") return handler(event);
      if (seen.has(event.runId)) return;
      seen.add(event.runId);
      const delta = replies.shift() ?? "Unexpected wake";
      if (delta) handler({ ...event, delta });
    });
  });
  async function api(path: string, payload?: object) {
    const res = await app.inject({ method: payload ? "POST" : "GET", url: "/api/" + path, payload,
      headers: { authorization: "Bearer " + app.authToken } });
    expect(res.statusCode).toBeLessThan(300);
    return res.json();
  }
  try {
    await app.ready();
    const ids: string[] = [];
    for (const name of ["OpenAI Dot", "本机 Codex", "旁观者"]) {
      ids.push((await api("agents", { name, providerId: "simulated" })).agent.id);
    }
    const path = "channels/" + (await api("channels", { title: "Transfer", memberIds: ids })).channel.id;
    async function send(...answers: string[]) {
      replies.push(...answers);
      await api(path + "/messages", { content: "请转交", targetAgentIds: [ids[0]] });
      return vi.waitFor(async () => {
        const snapshot = await api(path);
        expect(snapshot.pending).toBe(0);
        return snapshot.messages as ChannelMessage[];
      }, { timeout: 5000 });
    }
    const messages = await send("@本机 Codex 请整理规范", "本机 Codex", "", "");
    expect(messages[1]).toMatchObject({ authorAgentId: ids[0], content: "@本机 Codex 请整理规范",
      audience: { kind: "direct", targets: [{ id: ids[1], name: "本机 Codex" }] } });
    expect(messages[2]).toMatchObject({ authorAgentId: ids[1], content: "本机 Codex",
      audience: { kind:"open", targets: [{id:ids[0]}, {id:ids[2]}] } });
    expect(messages).toHaveLength(3);
    expect(seen.size).toBe(4);
    expect((await send("@未知成员 不要广播")).at(-1)).toMatchObject({ content: "@未知成员 不要广播", audience: { targets: [] } });
    expect(seen.size).toBe(5);
    expect((await send("@所有人 检查", "", "")).at(-1)?.audience).toMatchObject({kind:"broadcast", targets:[{id:ids[1]}, {id:ids[2]}]});
    expect(seen.size).toBe(8);
    expect((await send("@OpenAI Dot")).at(-1)?.audience).toMatchObject({kind:"direct", targets:[]});
    expect(seen.size).toBe(9);
  } finally {
    stream.mockRestore();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 15_000);
