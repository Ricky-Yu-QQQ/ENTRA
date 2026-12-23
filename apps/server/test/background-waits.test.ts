import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessaging, UserInputs } from "@entra/core";
import { CodexAppServerDriver } from "@entra/providers";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { createEntraServer } from "../src/app.js";
import { LocalRunMcp } from "../src/local-mcp.js";

it.each(["automatic", "wait_for all", "cancel wait"] as const)(
  "delivers workspace reports together during active output (%s) and restores timers once", async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "entra-background-"));
    const fixture = await nativeRunnerFixture(root);
    let app = createEntraServer(fixture.options);
    const mounts = vi.spyOn(LocalRunMcp.prototype, "mount");
    const inputs = new Map<string, string>();
    const allowedWrites:boolean[]=[];
    const side = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Force a final response before the provider's input acknowledgement is recorded.
    const record = AssistantMessaging.prototype.recordInput;
    const delayed: Array<() => void> = [];
    const receiptsSpy = vi.spyOn(AssistantMessaging.prototype, "recordInput").mockImplementation(function (run, request, ids) {
      const apply = () => record.call(this, run, request, ids);
      if (mode === "cancel wait" && ids && ids.size > 1) delayed.push(apply);
      else apply();
    });
    const prompt = CodexAppServerDriver.prototype.prompt;
    const stub = vi.spyOn(CodexAppServerDriver.prototype, "prompt").mockImplementation(async function (session, input) {
      inputs.set(input.runId, input.text);
      if (input.text.includes("Recovered after reboot")) {
        const context=mounts.mock.calls.find(([ctx])=>ctx.run.id===input.runId)?.[0];
        if (context?.connectorFence) allowedWrites.push(context.connectorFence()());
      }
      if (mode === "cancel wait" && input.text.includes('"body":"Parallel check Beta"')) await second.promise;
      if (input.text.includes('"body":"Parallel check ')) await release.promise;
      if (input.text.includes('"body":"Verify inventory"')) await side.promise;
      if (input.text.endsWith("Hold while working")) await hold.promise;
      await Reflect.apply(prompt, this, [session, input]);
    });
    async function api(method: "GET" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
      const response = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.authToken}` } });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    }
    async function callTool(runId: string, name: string, args: object, schemas = false, checkDelivery = false) {
      const index = mounts.mock.calls.findIndex(([context]) => context.run.id === runId);
      const server = mounts.mock.results[index]?.value?.server;
      if (!server || !("url" in server)) throw new Error("Missing run MCP listener");
      const response = await fetch(server.url, { method: "POST", headers: {
        ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        "content-type": "application/json", accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : {} }) });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      if (checkDelivery) {
        for (const name of ["update_task","message_workspace"]) {
          const tool=result.tools.find((item:{name:string})=>item.name===name);
          expect(tool?.description).toMatch(/deliveryMode.*normal.*immediate.*requestId.*retr/i);
        }
      }
      if (schemas) return Object.fromEntries(result.tools.map((t: { name: string; inputSchema: object }) => [t.name, t.inputSchema]));
      if (!name) return result.tools.map((tool: { name: string }) => tool.name);
      return result.isError ? result : JSON.parse(result.content[0].text);
    }
    async function send(id: string, content: string) {
      const { runId } = await api("POST", `/api/conversations/${id}/prompt`, { content }, 202);
      await vi.waitFor(() => expect(inputs.has(runId)).toBe(true));
      return runId as string;
    }

    try {
      await fixture.install("codex");
      const home = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      const { agent } = await api("POST", "/api/agents", { name: "Wait Bot", providerId: "codex-app-server" }, 201);
      const { conversation: main } = await api("POST", "/api/conversations", { agentId: agent.id, title: "Main" }, 201);
      const history = async () => (await api("GET", "/api/conversations/" + main.id + "/messages")).messages;
      const idle = () => vi.waitFor(async () => {
        const { conversations } = await api("GET", "/api/conversations");
        expect(conversations.find((c: { id: string }) => c.id === main.id)?.activeRunId).toBeNull();
      }, { timeout: 6000 });
      const metered = async (inputTokens: number, outputTokens: number) => {
        await send(main.id, "Fixture metered reply: " + JSON.stringify({ reply: "done", inputTokens, outputTokens, cachedInputTokens: 3, modelContextWindow: 1000 }));
        await idle();
        return api("GET", "/api/conversations/" + main.id + "/usage");
      };
      expect(await metered(800, 10)).toMatchObject({ contextWindow: 1000, contextUsed: 810, inputTokens: 800 });
      expect(await metered(100, 20)).toMatchObject({ contextUsed: 120, inputTokens: 900, cachedInputTokens: 6, outputTokens: 30 });
      const origin = await send(main.id, "Hold while working");
      const tool = (name: string, args: object) => callTool(origin, name, args);
      expect(await tool("task_result", { taskId: "foreign" })).toMatchObject({ isError: true });
      expect(await tool("wait_for", { condition: "message", requestId: "foreign" })).toMatchObject({ isError: true });
      expect(await tool("wait_for", { condition: "all", taskIds: ["foreign"] })).toMatchObject({ isError: true });
      expect.soft(await tool("wait_for",{condition:"timer",timeout:10})).toMatchObject({isError:true});
      expect.soft(await tool("remember",{title:"inventory",content:"user preference"})).toMatchObject({isError:true});
      if (mode === "automatic") {
        const tools = await callTool(origin, "", {}, true, true);
        expect(Object.keys(tools.start_task.properties).sort()).toEqual(
          ["artifactIds", "dependsOn", "description", "key", "newWorkspace", "outcomeId", "sourceTaskId", "taskId", "threadId", "title"]);
        expect(tools.start_task.additionalProperties).toBe(false);
        expect(tools.history_search.properties.limit).toMatchObject({ minimum: 1, maximum: 12, default: 5, type: "integer" });
        for (const args of [{}, { title: "x", description: "y", channelSummary: "z" }, { taskId: "draft" },
          { taskId: "draft", threadId: "thread", newWorkspace: "other" }])
          expect(await tool("start_task", args)).toMatchObject({ isError: true });
      }
      expect(await tool("start_task", { title: "Inventory", description: "Verify inventory", newWorkspace: "Inventory" })).toMatchObject({ isError: true });
      expect(await tool("send_to_user", { kind: "ack", content: "I will verify inventory." })).toHaveProperty("messageId");
      const { taskId, threadId } = await tool("start_task", { title: "Inventory", description: "Verify inventory", newWorkspace: "Inventory" });
      const sideRun = () => [...inputs].find(([, text]) => text.includes('"body":"Verify inventory"'))?.[0];
      await vi.waitFor(() => expect(sideRun()).toBeTruthy(), { timeout: 5000 });
      if (mode === "automatic") {
        const tools = await callTool(sideRun()!, "", {}, true);
        expect(tools.report_workspace_progress).toBeUndefined();
        expect(tools.wake_parent).toMatchObject({ additionalProperties:false,properties:{
          message:{minLength:1,maxLength:2000},reason:{enum:["needs_decision","blocked","contact_agent"]}}});
        for (const args of [{message:"ordinary update"},{reason:"progress",message:"x"}])
          expect(await callTool(sideRun()!, "wake_parent", args)).toMatchObject({isError:true});
      }
      const stage = await callTool(sideRun()!, "wait_for", { condition: "timer", timeout: 1, instruction: "Resume inventory" });
      expect(stage.waitId).toBeTruthy();
      side.resolve();
      await vi.waitFor(async () => expect(await history()).toContainEqual(expect.objectContaining({
        assistantInteraction: expect.objectContaining({ workspaceDelivery: "queued", workspaceActivity: "completed", taskId, peerConversationId: threadId }),
      })), { timeout: 6000 });
      expect([...inputs.values()].filter(text => text.includes("Resume inventory"))).toHaveLength(1);
      expect(await tool("task_result", { taskId })).toMatchObject({ status: "COMPLETED", threadId, summary: expect.any(String) });
      const parallel = await Promise.all(["Alpha", "Beta"].map(label => tool("start_task", {
        title: label, description: "Parallel check " + label, newWorkspace: label,
      })));
      const reports = () => [...inputs.values()].filter(text => text.includes("<workspace_results>"));
      const receipts = async () => (await history()).filter((message: { assistantInteraction?: { workspaceActivity?: string } }) =>
        message.assistantInteraction?.workspaceActivity === "completed");
      await vi.waitFor(() => expect([...inputs.values()].filter(input => input.includes('"body":"Parallel check '))).toHaveLength(2));
      const fanIn = mode !== "automatic" && await tool("wait_for", { condition: "all",
        taskIds: parallel.map(item => item.taskId), instruction: "Combine parallel evidence" });
      if (fanIn) expect(fanIn.waitId).toBeTruthy();
      release.resolve();
      if (mode === "cancel wait") {
        await vi.waitFor(async () => expect(await receipts()).toHaveLength(2), { timeout: 6000 });
        expect(await tool("background_waits", { cancel: fanIn.waitId })).toEqual({ cancelled: true });
        second.resolve();
      }
      await vi.waitFor(async () => expect(await receipts()).toHaveLength(3), { timeout: 6000 });
      if (mode === "wait_for all") await vi.waitFor(async () => expect(await tool("background_waits", {}))
        .toContainEqual(expect.objectContaining({ id: fanIn.waitId, state: "finished" })), { timeout: 6000 });
      expect(reports()).toHaveLength(0);
      const pendingReview = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
      try {
        const receipt = pendingReview.sqlite.prepare(`SELECT state,attempts,accepted_at,first_action_at FROM first_receipts
          WHERE id='ack:'||(SELECT task_id FROM task_runs WHERE id=?)`).get(origin);
        expect(receipt).toMatchObject({state:"accepted",attempts:1});
        expect(Number(receipt!.first_action_at)).toBeGreaterThanOrEqual(Number(receipt!.accepted_at));
        const pendingTasks = (await api("GET","/api/tasks?status=FOR_REVIEW")).tasks;
        const completedTasks = (await api("GET","/api/tasks?status=COMPLETED")).tasks;
        for (const item of parallel) {
          expect(await tool("task_status",{taskId:item.taskId})).toMatchObject({task:{reviewPending:true}});
          expect(pendingTasks).toContainEqual(expect.objectContaining({id:item.taskId, reviewPending:true}));
          expect(completedTasks).not.toContainEqual(expect.objectContaining({id:item.taskId}));
          expect((await api("GET","/api/tasks/"+item.taskId)).task.reviewPending).toBe(true);
          expect(pendingReview.getThread(item.threadId)?.archivedAt).toBeFalsy();
          expect(pendingReview.sqlite.prepare(`SELECT b.status,i.handled FROM business_tasks b
            JOIN review_inbox i ON i.task_id=b.id AND i.revision=b.revision WHERE b.id=?`).get(item.taskId))
            .toEqual({status:"FOR_REVIEW",handled:0});
        }
      } finally { pendingReview.close(); }
      expect((await receipts()).map((item: { content: string }) => item.content).join("")).not.toContain("evidence");
      const approval = async (approved: boolean, count: number) => {
        const taskId = mounts.mock.calls.find(([ctx]) => ctx.run.id === origin)![0].run.taskId;
        await vi.waitFor(async () => {
          const { events } = await api("GET", "/api/tasks/" + taskId + "/events");
          const found = events.filter((event: { type: string }) => event.type === "approval_requested");
          expect(found).toHaveLength(count);
          await api("POST", "/api/approvals/" + found.at(-1).payload.approval.id + "/resolve", { approved });
        }, { timeout: 5000 });
      };
      const command = { job: { type: "shell", command: '"'+process.execPath+'" -e "setTimeout(()=>console.log(1234),1250)"' }, onComplete: "notify" };
      const rejected = tool("start_background", command);
      await approval(false, 1);
      expect(await rejected).toMatchObject({ isError: true });
      const accepted = tool("start_background", command);
      await approval(true, 2);
      const background = await accepted;
      expect(background).toMatchObject({ state: "waiting" });
      const group = await tool("wait_for", { condition: "all", taskIds: [taskId], onComplete: "notify" });
      const success = await tool("wait_for", { condition:"success", taskIds:parallel.map(item=>item.taskId), onComplete:"silent" });
      expect(success.waitId).toBeTruthy();
      const timer = { condition: "timer", timeout: 1, instruction: "Wake exactly once" };
      const first = await tool("wait_for", timer);
      expect(await tool("wait_for", timer)).toMatchObject({ waitId: first.waitId, duplicate: true });
      const cancelled = await tool("wait_for", { ...timer, key: "cancel" });
      expect(await tool("background_waits", { cancel: cancelled.waitId })).toEqual({ cancelled: true });
      await vi.waitFor(async () => {
        const rows = await tool("background_waits", {});
        expect(rows).toContainEqual(expect.objectContaining({ id: first.waitId, state: "finished" }));
        expect(rows).toContainEqual(expect.objectContaining({ id: background.waitId, state: "finished", result: "COMPLETED · 1234" }));
        expect(rows).toContainEqual(expect.objectContaining({ id: group.waitId, state: "finished" }));
        expect(rows).toContainEqual(expect.objectContaining({ id: success.waitId, state:"waiting" }));
      }, { timeout: 5000 });
      const wakes = () => [...inputs.values()].filter(text => text.includes("Wake exactly once"));
      expect(wakes()).toHaveLength(0);
      const pending = await tool("wait_for", { condition: "timer", timeout: 3600, instruction: "Recovered after reboot" });
      hold.resolve();
      await vi.waitFor(() => expect(wakes()).toHaveLength(1), { timeout: 6000 });
      await idle();
      if (mode === "cancel wait") {
        expect(delayed).toHaveLength(1);
        delayed[0]();
      }
      await vi.waitFor(async () => {
        expect(reports()).toHaveLength(mode === "wait_for all" ? 2 : 1);
        const rows = await receipts();
        const links = rows.map((row: { assistantInteraction: { reportMessageId?: string } }) => row.assistantInteraction.reportMessageId);
        expect(links[0]).toBeTruthy();
        expect(new Set(links).size).toBe(mode === "wait_for all" ? 2 : 1);
        expect(links[1]).toBeTruthy();
        expect(links[1]).toBe(links[2]);
      });
      const combined = reports().find(report => report.includes("Parallel check Alpha"))!;
      if (mode === "wait_for all") expect(combined).toContain("Combine parallel evidence");
      for (const { taskId } of parallel) expect(combined).toContain(taskId);
      expect(Buffer.byteLength(combined)).toBeLessThan(32000);
      expect(combined).not.toContain("evidence END");
      const results = JSON.parse(combined.split("<workspace_results>\n")[1].split("\n</workspace_results>")[0]);
      for (const label of ["Alpha","Beta"]) {
        const item = results.find((row: {title:string}) => row.title === label);
        const expected = "Result\n\n" + "详".repeat(32000 - 8 - label.length - 14) + label + " evidence END\n";
        expect(expected.length).toBe(32000);
        const original = (await api("GET", "/api/conversations/" + item.threadId + "/messages")).messages.find((row: {id:string}) => row.id===item.messageId);
        expect(original?.content.length).toBe(32000);
        expect(original.content).toBe(expected);
        expect(item.body).toBeUndefined();
        expect(item.fullAnswerBytes).toBe(Buffer.byteLength(expected));
        expect(item.request).toBe("Parallel check " + label);
        expect(item.messageId).toBeTruthy();
      }
      expect(combined).not.toContain("internal process only");
      await app.close();
      const db = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
      try {
        for (const item of parallel) {
          expect(db.sqlite.prepare(`SELECT b.status,i.handled,length(w.body) units,d.state
            FROM business_tasks b JOIN review_inbox i ON i.task_id=b.id JOIN work_results w ON w.task_id=b.id
            JOIN delivery_items l ON l.message_id=w.message_id JOIN deliveries d ON d.id=l.delivery_id WHERE b.id=?`).get(item.taskId))
            .toMatchObject({status:"COMPLETED",handled:1,units:32000,state:"closed"});
        }
        expect(db.getTask(cancelled.waitId)).toBeUndefined();
        expect(db.getTask(group.waitId)).toBeUndefined();
        if (mode!=="automatic") {
          const wait=db.sqlite.prepare("SELECT conversation_id FROM background_waits WHERE id=?").get(pending.waitId)!;
          new UserInputs(db.sqlite).record(String(wait.conversation_id),"later-user-correction");
          if (mode==="cancel wait") {
            // A pre-upgrade timer carries no authorization snapshot.
            db.sqlite.prepare("DELETE FROM write_authorizations WHERE task=?").run(pending.waitId);
          }
        }
        db.sqlite.prepare("UPDATE background_waits SET deadline=0,next_check=0 WHERE id=?").run(pending.waitId);
      } finally { db.close(); }
      app = createEntraServer(fixture.options);
      await app.ready();
      await vi.waitFor(() => expect([...inputs.values()].filter(text => text.includes("Recovered after reboot"))).toHaveLength(1), { timeout: 6000 });
      await idle();
      expect(allowedWrites).toEqual([mode==="automatic"]);
      expect(wakes()).toHaveLength(1);
    } finally {
      second.resolve();
      release.resolve();
      side.resolve();
      hold.resolve();
      await app.close();
      receiptsSpy.mockRestore();
      stub.mockRestore();
      mounts.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
}, 30000);
