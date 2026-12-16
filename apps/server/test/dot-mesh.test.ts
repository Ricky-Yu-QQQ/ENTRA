import { randomUUID, createHmac } from "node:crypto";
import type { DotBridge } from "../src/dot-mcp/bridge.js";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createEntraServer } from "../src/app.js";
import { loadWorker } from "../src/dot-mcp/personal-worker.js";

const bridges: DotBridge[] = [];
const events: {
  botId: string;
  name: string;
  messageId: string;
  attachments: { artifactId: string }[];
  threadKey: string;
  copied: boolean;
}[] = [];
vi.mock("../src/dot-mcp/webhook.js", async (original) => ({
  ...(await original<typeof import("../src/dot-mcp/webhook.js")>()),
  deliver: async (_sub: unknown, id: string, body: string) => {
    events.push({ name: JSON.parse(body).name, ...JSON.parse(body).data, copied: bridges[1].isReplica(id) });
    return { status: 204, body: "" };
  },
}));
vi.mock("../src/dot-mcp/personal-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dot-mcp/personal-worker.js")>()),
  linkWorker: (bridge: DotBridge) => {
    bridges.push(bridge);
    return { online: () => true, stop() {} };
  },
  deployWorker: async () => ({
    issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
    key: "K".repeat(43),
    enabled: true,
  }),
}));

it.each(["config", "takeover"])(
  "shares a cloud identity across paired hosts: %s",
  async (scenario) => {
    bridges.length = events.length = 0;
    const root = mkdtempSync(join(tmpdir(), "entra-dot-mesh-"));
    const fixture = await nativeRunnerFixture(root);
    await fixture.install("codex");
    const home = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    const start = (name: string) =>
      createEntraServer({
        ...fixture.options,
        dataDir: name === "A" ? fixture.dataDir : join(root, name),
        workspaceName: name,
        dreamIntervalMs: 0,
        routinePollIntervalMs: 0,
      });
    let first = start("A");
    const second = start("B");
    const api = async (
      app: typeof first,
      path: string,
      method: "POST" | "GET" | "PATCH" | "DELETE" = "GET",
      payload?: object,
    ) => {
      const r = await app.inject({ method, url: "/api/" + path, headers: { authorization: "Bearer " + app.authToken }, payload });
      expect(r.statusCode, r.statusCode >= 300 ? r.body : "").toBeLessThan(300);
      return r.body ? r.json() : null;
    };
    const status = (app: typeof first) => api(app, "dot/worker");
    const wait = (app: typeof first, enabled: boolean) =>
      vi.waitFor(
        async () => {
          expect(await status(app)).toMatchObject({ shared: true, enabled, online: enabled });
        },
        { timeout: 8000 },
      );
    try {
      const endpoint = await first.listen({ host: "127.0.0.1", port: 0 });
      await second.listen({ host: "127.0.0.1", port: 0 });
      const credentials = { account: "a".repeat(32), token: "test-only".repeat(4) };
      await api(first, "dot/worker", "POST", credentials);
      const { invite } = await api(first, "workspace/invites", "POST", { endpoint });
      await api(second, "workspace/join", "POST", invite);
      await wait(second, true);
      const a = loadWorker(fixture.dataDir)!;
      expect(loadWorker(join(root, "B"))).toEqual(a);
      expect(JSON.stringify(a)).not.toContain(credentials.token);
      for (const app of [first, second]) {
        const directory = await api(app, "workspace");
        expect(JSON.stringify(directory)).not.toContain(a.key);
        expect(JSON.stringify(await status(app))).not.toContain(a.mesh!.authKey);
        expect((await api(app, "dot/activities")).agentId).toBe(a.mesh!.agentId);
        const agents = directory.hosts.flatMap((h: { agents: { id: string }[] }) => h.agents);
        expect(agents.filter((agent: { id: string }) => agent.id === a.mesh!.agentId)).toHaveLength(1);
      }
      if (scenario === "takeover") {
        const until = Date.now() + 600000;
        const session = JSON.stringify({ id: "demo", client: "fixture", refresh: "fixture", until });
        const sub = { id: randomUUID(), url: "https://test.invalid/cb", secret: "fixture", expires: until };
        bridges[0].restoreConnection(JSON.stringify({ session, sub }));
        const token =
          until +
          "." +
          createHmac("sha256", a.mesh!.authKey)
            .update(a.issuer + "|access:demo:" + until)
            .digest("base64url");
        const rpc = async (bridge: DotBridge, name: string, args: object) =>
          (
            await bridge.mcp.inject({
              method: "POST",
              url: "/mcp",
              headers: { authorization: "Bearer " + token },
              payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            })
          ).json();
        const thread = (await api(first, "dot/activities")).conversationId;
        const threadB = (await api(second, "dot/activities")).conversationId;
        const path = "conversations/" + thread;
        const attachments = [{ name: "sample.txt", mimeType: "text/plain", bytes: Buffer.from("group-file").toString("base64") }];
        await api(first, path + "/prompt", "POST", { content: "direct test", attachments });
        const { agent } = await api(first, "agents", "POST", { name: "Checker", providerId: "codex-app-server" });
        const { channel } = await api(first, "channels", "POST", {
          title: "Test",
          leadAgentId: agent.id,
          memberIds: [a.mesh!.agentId, agent.id],
        });
        const room = "channels/" + channel.id;
        await api(first, room + "/messages", "POST", { content: "@OpenAI Dot file", attachments });
        await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 7000 });
        expect(events.map((e) => e.copied)).toEqual([true, true]);
        const peer = (await api(first, "agents", "POST", { name: "Peer", providerId: "codex-app-server" })).agent;
        const chat = (await api(first, "conversations", "POST", { agentId: peer.id, title: "MCP test" })).conversation;
        const botPath = "conversations/" + chat.id;
        await api(first, botPath + "/prompt", "POST", {
          content: "请让「OpenAI Dot」【P731 MCP 测试】仅本次测试，请计算 37×23，格式为 P731=数字，不要影响其他任务。",
        });
        await vi.waitFor(
          async () => {
            expect(events[2]).toMatchObject({ copied: false, scope: "assistant", botId: expect.any(String) });
            expect(
              (await api(first, "conversations")).conversations.find((c: { id: string }) => c.id === chat.id).activeRunId,
            ).toBeNull();
          },
          { timeout: 8000 },
        );
        expect(
          (await api(first, "dot/activities")).entries
            .filter((e: { scope: string }) => e.scope !== "assistant")
            .every((e: { backedUp: boolean }) => e.backedUp),
        ).toBe(true);
        // The Worker connection may finish authorizing after the mesh backup.
        bridges[1].restoreConnection(JSON.stringify({ session, sub }));
        await first.close();
        const botReply = (bridge: DotBridge) => rpc(bridge, "entra_reply", { messageId: events[2].messageId, text: "P731=851" });
        expect(bridges[1].ownsMessage(events[2].messageId)).toBe(false);
        expect((await botReply(bridges[1])).error).toBeTruthy();
        const botId = events[2].botId;
        const presence = async (name: string) => (await rpc(bridges[1], name, { botId })).result.structuredContent;
        expect(await presence("entra_get_presence")).toMatchObject({
          status: "offline",
          delivered: false,
          canWatchPresence: true,
        });
        expect(await presence("entra_watch_presence")).toMatchObject({ watching: true });
        expect(await presence("entra_unwatch_presence")).toMatchObject({ watching: false });
        expect(await presence("entra_watch_presence")).toMatchObject({ watching: true });
        expect(
          (await rpc(bridges[1], "entra_send_message", { botId, requestId: randomUUID(), text: "not cached" })).result
            .structuredContent.status,
        ).toBe("offline");
        expect(JSON.stringify(await api(second, "dot/activities"))).not.toContain(events[2].messageId);
        for (const event of events.slice(0, 2)) {
          const { messageId } = event;
          expect((await rpc(bridges[1], "entra_progress", { messageId, text: "核对附件" })).result).toBeTruthy();
          const read = (artifactId: string) => rpc(bridges[1], "entra_read_attachment", { messageId, artifactId });
          expect((await read(randomUUID())).error).toBeTruthy();
          expect(JSON.parse((await read(event.attachments[0].artifactId)).result.content[0].text).utf8).toBe("group-file");
          const answer = (text: string) =>
            rpc(bridges[1], "entra_reply_text_file", { messageId, text, filename: "reply.txt", content: "result" });
          expect((await answer("done")).result).toBeTruthy();
          expect((await answer("done")).result).toBeTruthy();
          expect((await answer("other")).error).toBeTruthy();
        }
        expect((await api(second, "dot/activities")).entries.every((e: { returned: boolean }) => e.returned === false)).toBe(
          true,
        );
        const messagesB = (await api(second, "conversations/" + threadB + "/messages")).messages;
        expect(messagesB).toHaveLength(2);
        expect(messagesB[1].replyToMessageId).toBe(events[0].messageId);
        first = start("A");
        await first.listen({ host: "127.0.0.1", port: Number(new URL(endpoint).port) });
        const restored = bridges.at(-1)!;
        restored.restoreConnection(bridges[1].connection());
        expect((await rpc(restored, "entra_get_presence", { botId })).result.structuredContent.status).toBe("online");
        await vi.waitFor(() => expect(events[3]).toMatchObject({ name: "entra.bot_online", botId }), { timeout: 6000 });
        expect(
          (await api(first, botPath + "/messages")).messages.some((m: { content: string }) => m.content.includes("P731=851")),
        ).toBe(false);
        expect((await botReply(restored)).result.structuredContent.status).toBe("delivered");
        expect((await botReply(restored)).result.structuredContent.status).toBe("duplicate");
        await vi.waitFor(
          async () => {
            const messages = (await api(first, room)).messages;
            expect(messages).toHaveLength(2);
            expect(messages[1]).toMatchObject({
              content: "done",
              replyToMessageId: events[1].messageId,
              artifacts: [{ name: "reply.txt" }],
            });
          },
          { timeout: 15000 },
        );
        expect(
          (await api(first, path + "/messages")).messages
            .filter((m: { assistantInteraction?: unknown }) => !m.assistantInteraction)
            .map((m: { id: string }) => m.id),
        ).toEqual(messagesB.map((m: { id: string }) => m.id));
        const fileId = (await api(first, room)).messages[1].artifacts[0].id;
        expect((await api(first, "artifacts/" + fileId + "?encoding=base64")).content).toBe(
          Buffer.from("result").toString("base64"),
        );
        const entries = (await api(first, "dot/activities")).entries;
        expect(entries.filter((e: { scope: string }) => e.scope !== "assistant")).toEqual(
          Array(2).fill(
            expect.objectContaining({
              status: "COMPLETED",
              progress: "核对附件",
              fileTools: ["entra_read_attachment", "entra_reply_text_file"],
            }),
          ),
        );
        await vi.waitFor(
          async () => {
            const replies = (await api(first, botPath + "/messages")).messages.filter(
              (m: { assistantInteraction?: { kind: string } }) => m.assistantInteraction?.kind === "reply",
            );
            expect(replies).toHaveLength(1);
            expect(replies[0].content).toContain("P731=851");
          },
          { timeout: 8000 },
        );
        const send = { botId, requestId: randomUUID(), text: "MCP 测试，请勿影响其他任务。" };
        expect((await rpc(restored, "entra_send_message", send)).result.structuredContent.status).toBe("delivered");
        expect((await rpc(restored, "entra_send_message", send)).result.structuredContent.status).toBe("duplicate");
        expect(events).toHaveLength(4);
        return;
      }
      await api(second, "dot/worker", "PATCH", { enabled: false });
      await wait(first, false);
      await api(first, "dot/worker", "PATCH", { enabled: true });
      await wait(second, true);
      await api(second, "workspace/membership", "DELETE");
      expect((await status(second)).mode).toBe("available");
      expect(loadWorker(join(root, "B"))).toBeUndefined();
      expect((await status(first)).enabled).toBe(true);
    } finally {
      await Promise.allSettled([first.close(), second.close()]);
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
