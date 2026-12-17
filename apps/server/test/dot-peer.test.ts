import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantChatSchema, type Message } from "@entra/contracts";
import { CodexAppServerDriver } from "@entra/providers";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";
import { DotBridge } from "../src/dot-mcp/bridge.js";
import { deliver } from "../src/dot-mcp/webhook.js";
import { nativeRunnerFixture } from "./native-runner-fixture.js";

// Only an explicit opt-in contacts a real Dot. Normal test runs use an in-process webhook.
const issuer = process.env.ENTRA_DOT_PEER_TEST_ORIGIN;

it(
  "routes a Bot send_to_agent to Dot and wakes the sender exactly once",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "entra-dot-peer-"));
    const fixture = await nativeRunnerFixture(root);
    const key = randomBytes(32).toString("hex");
    const receipts: { deliveryId: string; status: string }[] = [];
    const received: { scope: string; messageId: string; text: string; botId:string }[] = [];
    const pin = randomBytes(24).toString("hex");
    const deadline = Date.now() + 12 * 60_000;
    const makeBridge = () =>
      new DotBridge(
        key,
        async (sub, id, body) => {
          const event = JSON.parse(body);
          if (event.name === "entra.delivery") receipts.push(event.data);
          else if (event.data) received.push(event.data);
          if (issuer) return deliver(sub, id, body);
          return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
        },
        issuer ? { issuer, pin } : undefined,
        deadline,
        issuer
          ? undefined
          : async () => {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              return Buffer.from("851");
            },
      );
    let bridge = makeBridge();
    const start = () => createEntraServer({ ...fixture.options, externalChat: bridge });
    let app = start();
    const db = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
    const prompts = vi.spyOn(CodexAppServerDriver.prototype, "prompt");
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
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
      await app.ready();
      const { agent } = await api("/api/agents", { name: "Peer", providerId: "codex-app-server" });
      const { conversation } = await api("/api/conversations", { agentId: agent.id, title: "MCP test" });
      const path = "/api/conversations/" + conversation.id;
      const question = "【P731 MCP 测试】仅本次测试，请计算 37×23，格式为 P731=数字，不要影响其他任务。";
      const subscription = {
        name: "entra.message",
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://test.invalid/callback",
          secret: "whsec_" + randomBytes(32).toString("base64"),
        },
      };
      if (issuer) {
        const approval = join(root, "approval-code.txt");
        await writeFile(approval, pin, { mode: 0o600, flag: "wx" });
        await bridge.mcp.listen({ host: "127.0.0.1", port: 3293 });
        console.log("Waiting for Dot subscription", approval, "deadline", new Date(deadline).toISOString());
        await vi.waitFor(() => expect(db.sqlite.prepare("SELECT subscription IS NOT NULL AS ok FROM dot_binding").get()?.ok).toBe(1), {
          timeout: 480000,
          interval: 500,
        });
      } else expect((await rpc("events/subscribe", subscription)).result).toBeTruthy();
      if (!issuer) {
        await api(path + "/prompt", {content:"请让「OpenAI Dot」Fixture private note"});
        await vi.waitFor(()=>expect(db.sqlite.prepare("SELECT count(*) n FROM dot_notes").get()?.n).toBe(1),{timeout:5000});
        await vi.waitFor(()=>expect(db.getConversation(conversation.id)?.activeRunId).toBeNull());
        expect(received).toHaveLength(0);
      }
      await api(path + "/prompt", { content: "请让「OpenAI Dot」" + question });
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 8000 });
      const requestId = received[0].messageId;
      expect(received[0]).toMatchObject({
        threadKey: expect.any(String),
        senderKey: expect.any(String),
        scope: "assistant",
        text: question,
        messageId: requestId,
      });
      if (!issuer) expect(received[0]).toMatchObject({notes:[{from:"Peer",text:"Fixture private note"}]});
      const taskId = db.getAssistantMessage(requestId)!.taskId!;
      expect(db.getTask(taskId)?.status).toBe("WAITING_EXTERNAL");
      await vi.waitFor(() => expect(db.getTask(taskId)?.leaseExpiresAt).toBeNull());
      const respond = (text: string) => rpc("tools/call", { name: "entra_reply", arguments: { messageId: requestId, text } });
      if (issuer) {
        console.log("send_to_agent accepted", new Date().toISOString());
        await vi.waitFor(() => expect(db.getTask(taskId)?.status).toBe("COMPLETED"), { timeout: 160000, interval: 500 });
        console.log("External reply received", new Date().toISOString());
      } else {
        await vi.waitFor(() => expect(db.getConversation(conversation.id)?.activeRunId).toBeNull());
        await app.close();
        bridge = makeBridge();
        app = start();
        await app.ready();
        expect(db.getTask(taskId)?.status).toBe("WAITING_EXTERNAL");
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60000 });
        try {
          const listener = {
            ...subscription,
            name: "entra.delivery",
            delivery: { ...subscription.delivery, url: "https://test.invalid/delivery" },
          };
          expect((await rpc("events/subscribe", listener)).result.id).toBeTruthy();
          for (let i = 0; i < 2; i++) {
            const result = await rpc("tools/call", {
              name: "entra_reply_files",
              arguments: {
                messageId: requestId,
                text: "P731=851",
                files: [
                  {
                    file_id: "sample",
                    file_name: "answer.txt",
                    mime_type: "text/plain",
                    download_url: "https://test.invalid/file",
                  },
                ],
              },
            });
            if (!i) {
              const pending = result.result.structuredContent;
              expect(pending).toMatchObject({ status: "pending", requestId });
              const query = () => rpc("tools/call", { name: "entra_get_delivery", arguments: { deliveryId: pending.deliveryId } });
              await vi.waitFor(
                () => expect(receipts).toEqual([expect.objectContaining({ deliveryId: pending.deliveryId, status: "delivered" })]),
                { timeout: 6000 },
              );
              expect((await query()).result.structuredContent).toMatchObject({ status: "delivered", requestId });
            } else expect(result.result.structuredContent.status).toBe("duplicate");
          }
          await rpc("events/unsubscribe", listener);
          expect((await respond("conflict")).error).toBeTruthy();
        } finally {
          vi.useRealTimers();
        }
      }
      expect(db.getTask(taskId)?.status).toBe("COMPLETED");
      expect(db.listTaskRuns(taskId)).toHaveLength(0);
      await vi.waitFor(() => expect(prompts.mock.calls.filter(([, input]) => input.text.includes("P731=851"))).toHaveLength(1), {
        timeout: 8000,
      });
      const messages: Message[] = (await api(path + "/messages")).messages;
      const replies = messages.filter((m) => m.assistantInteraction?.kind === "reply");
      expect(replies).toHaveLength(1);
      if (!issuer) {
        expect(replies[0].artifacts[0].name).toBe("answer.txt");
        expect(prompts.mock.calls.some(([, input]) => input.text.includes("answer.txt"))).toBe(true);
        expect(await api("/api/artifacts/" + replies[0].artifacts[0].id + "?encoding=base64")).toEqual({ content: "ODUx" });
      }
      const chat = AssistantChatSchema.parse(await api(path + "/messages/" + replies[0].id + "/assistant-chat"));
      expect(chat.messages.map((m) => [m.kind, m.requestId, m.content])).toEqual([
        ...(!issuer ? [["sent",expect.any(String),"Fixture private note"]] : []),
        ["sent", requestId, question],
        ["reply", requestId, "P731=851"],
      ]);
      expect(received).toHaveLength(1);
      if (issuer) {
        console.log("P731=851 verified in the sender prompt and assistant-chat");
        await vi.waitFor(() => expect(db.sqlite.prepare("SELECT subscription IS NULL AS ok FROM dot_binding").get()?.ok).toBe(1), {
          timeout: 60000,
          interval: 500,
        });
        return;
      }
      await vi.waitFor(() => expect(db.getConversation(conversation.id)?.activeRunId).toBeNull(), { timeout: 5000 });
      const note = {botId:received[0].botId,requestId:crypto.randomUUID(),priority:false,text:"preview-note-371"};
      const leaveNote = () => rpc("tools/call",{name:"entra_send_message",arguments:note});
      expect((await leaveNote()).result.structuredContent.status).toBe("delivered");
      expect((await leaveNote()).result.structuredContent.status).toBe("duplicate");
      expect(db.getConversation(conversation.id)?.activeRunId).toBeNull();
      const artifactId = replies[0].artifacts[0].id;
      expect(chat.messages.at(-1)!.artifacts[0].id).toBe(artifactId);
      await api(path + "/prompt", { content: "请让「OpenAI Dot」取消测试\nFixture peer artifact: " + artifactId });
      await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 5000 });
      expect(prompts.mock.calls.some(([,input])=>input.text.includes("preview-note-371"))).toBe(true);
      const cancelled = received[1].messageId;
      expect(received[1]).toMatchObject({ attachments: [{ name: "answer.txt", artifactId }] });
      const getFile = () => rpc("tools/call", { name: "entra_read_attachment", arguments: { messageId: cancelled, artifactId } });
      expect(JSON.parse((await getFile()).result.content[0].text).base64).toBe("ODUx");
      const cancelledTask = db.getAssistantMessage(cancelled)!.taskId!;
      await api("/api/tasks/" + cancelledTask + "/cancel", {});
      const late = await rpc("tools/call", { name: "entra_reply", arguments: { messageId: cancelled, text: "late" } });
      expect(late.error.data.status).toBe("cancelled");
      expect((await getFile()).error).toBeTruthy();
      expect((await api("/api/dot/activities")).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: cancelled, status: "CANCELLED" }),
          expect.objectContaining({ id: requestId, status: "COMPLETED" }),
        ]),
      );
      expect(db.getTask(cancelledTask)?.status).toBe("CANCELLED");
      expect(db.listMessages(conversation.id).some((m) => m.content.includes("← OpenAI Dot\nlate"))).toBe(false);
    } finally {
      await app.close();
      await bridge.mcp.close();
      prompts.mockRestore();
      db.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  issuer ? 750000 : 20000,
);
