// Opt in with ENTRA_TEST_CODEX=/absolute/path/to/codex node --test packages/providers/test/codex-steer.integration.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.env.ENTRA_TEST_CODEX;
const input = text => [{ type: "text", text }];

for (const tool of [false, true]) {
  test(tool ? "Codex preserves a 12-second tool and delivers the steer with its result"
    : "Codex finishes the current message before receiving the steer", { skip: !binary, timeout: 35_000 }, async t => {
    assert.ok(isAbsolute(binary));
    const home = await mkdtemp(join(tmpdir(), "entra-codex-steer-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const command = join(home, "codex");
    await symlink(binary, command);
    const release = Promise.withResolvers();
    const requests = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(Buffer.concat(chunks).toString());
      const index = requests.length;
      const id = "resp_" + index;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      function event(name, data) {
        const type = "response." + name;
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      }
      event("created", { response: { id, status: "in_progress" } });
      const item = tool && index === 1
        ? { type: "function_call", id: "fc_test", name: "hold_test", arguments: "{}", call_id: "call_test" }
        : { type: "message", role: "assistant", phase: "final_answer", id: "msg_" + index, content: [] };
      event("output_item.added", { output_index: 0, item });
      if (item.type === "message") {
        const delta = text => event("output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: text });
        if (index === 1) {
          delta("FIRST-");
          await release.promise;
          delta("END");
        } else delta("SECOND");
        item.content.push({ type: "output_text", text: index === 1 ? "FIRST-END" : "SECOND", annotations: [] });
      }
      event("output_item.done", { output_index: 0, item });
      event("completed", { response: { id, status: "completed", output: [item] } });
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      release.resolve();
      server.close();
      server.closeAllConnections();
    });
    const url = "http://127.0.0.1:" + server.address().port + "/v1";
    const child = spawn(command, [
      "-c", 'model_provider="fixture"', "-c", `model_providers.fixture={name="fixture",base_url="${url}",wire_api="responses"}`,
      "-c", 'model="gpt-5.4"', "app-server",
    ], { cwd: home, env: { HOME: home, CODEX_HOME: home, PATH: home }, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => child.kill());
    const write = data => child.stdin.write(JSON.stringify(data) + "\n");
    const rpc = (id, method, params) => write({ id, method, params });
    rpc(1, "initialize", { clientInfo: { name: "entra", version: "1.0" }, capabilities: { experimentalApi: true } });
    let threadId, turnId, toolId;
    const completed = [];
    let accepted = false;
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, method, params, result, error } = JSON.parse(line);
      assert.equal(error, undefined);
      if (id === 1) rpc(2, "thread/start", {
        ephemeral: true, cwd: home, approvalPolicy: "never", config: { features: { instant_interrupt: false } },
        dynamicTools: [{ type: "function", name: "hold_test", description: "Controlled tool", inputSchema: { type: "object", properties: {} } }],
      });
      if (id === 2) {
        threadId = result.thread.id;
        rpc(3, "turn/start", { threadId, input: input("initial request") });
      }
      if (id === 3) turnId = result.turn.id;
      if (method === "item/tool/call" || (method === "item/agentMessage/delta" && params.delta === "FIRST-")) {
        assert.ok(turnId);
        assert.equal(toolId, undefined);
        if (tool) toolId = id;
        rpc(4, "turn/steer", { threadId, expectedTurnId: turnId, input: input("follow-up-marker") });
      }
      if (id === 4) {
        assert.equal(result.turnId, turnId);
        accepted = true;
        // Keep the stream or tool open beyond acknowledgement to detect premature sampling.
        await delay(tool ? 12_000 : 500);
        assert.equal(requests.length, 1);
        if (tool) write({ id: toolId, result: { success: true, contentItems: [{ type: "inputText", text: "tool-result-marker" }] } });
        else release.resolve();
      }
      if (method === "item/completed" && params.item.type === "agentMessage") completed.push(params.item.text);
      if (method === "turn/completed") {
        assert.equal(params.turn.status, "completed");
        assert.equal(accepted, true);
        assert.equal(requests.length, 2);
        assert.deepEqual(completed, tool ? ["SECOND"] : ["FIRST-END", "SECOND"]);
        assert.match(requests[1], /follow-up-marker/);
        if (tool) assert.match(requests[1], /tool-result-marker/);
        return;
      }
    }
    assert.fail("Codex closed before turn completion");
  });
}
