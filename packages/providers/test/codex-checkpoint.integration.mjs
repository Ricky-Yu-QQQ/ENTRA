// Opt in with ENTRA_TEST_CODEX=/absolute/path/to/codex node --test packages/providers/test/codex-checkpoint.integration.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const binary = process.env.ENTRA_TEST_CODEX;
const input = (text) => [{ type: "text", text }];

for (const mode of ["plan", "default"]) {
  test(
    "Codex exposes acknowledgement and execution tools in " + mode,
    { skip: !binary, timeout: 20000 },
    async (t) => {
      assert.ok(isAbsolute(binary));
      const home = await mkdtemp(join(tmpdir(), "entra-codex-checkpoint-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const command = join(home, "codex");
      await symlink(binary, command);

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
          res.write(
            `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
          );
        }
        event("created", { response: { id, status: "in_progress" } });
        const item =
          index <= 2
            ? {
                type: "function_call",
                id: "fc_" + index,
                name: index === 1 ? "send_to_user" : "inspect_fixture",
                arguments:
                  index === 1
                    ? JSON.stringify({
                        kind: "ack",
                        content: "I will inspect the fixture",
                      })
                    : "{}",
                call_id: "call_" + index,
              }
            : {
                type: "message",
                role: "assistant",
                phase: "final_answer",
                id: "msg_" + index,
                content: [],
              };
        event("output_item.added", { output_index: 0, item });
        if (item.type === "message") {
          const delta = (text) =>
            event("output_text.delta", {
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta: text,
            });
          delta("Done");
          item.content.push({
            type: "output_text",
            text: "Done",
            annotations: [],
          });
        }
        event("output_item.done", { output_index: 0, item });
        event("completed", {
          response: { id, status: "completed", output: [item] },
        });
        res.end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      const url = "http://127.0.0.1:" + server.address().port + "/v1";
      const child = spawn(
        command,
        [
          "-c",
          'model_provider="fixture"',
          "-c",
          `model_providers.fixture={name="fixture",base_url="${url}",wire_api="responses"}`,
          "-c",
          'model="gpt-5.4"',
          "app-server",
        ],
        {
          cwd: home,
          env: { HOME: home, CODEX_HOME: home, PATH: home },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      t.after(() => child.kill());
      const write = (data) => child.stdin.write(JSON.stringify(data) + "\n");
      const rpc = (id, method, params) => write({ id, method, params });
      rpc(1, "initialize", {
        clientInfo: { name: "entra", version: "1.0" },
        capabilities: { experimentalApi: true },
      });
      let threadId;
      const completed = [];
      let accepted = false;
      for await (const line of createInterface({ input: child.stdout })) {
        const { id, method, params, result, error } = JSON.parse(line);
        assert.equal(error, undefined);
        if (id === 1)
          rpc(2, "thread/start", {
            ephemeral: true,
            cwd: home,
            approvalPolicy: "never",
            config: { features: { instant_interrupt: false } },
            dynamicTools: ["send_to_user", "inspect_fixture"].map((name) => ({
              type: "function",
              name,
              description: "Controlled tool",
              inputSchema: {
                type: "object",
                properties:
                  name === "send_to_user"
                    ? { kind: { type: "string" }, content: { type: "string" } }
                    : {},
              },
            })),
          });
        if (id === 2) {
          threadId = result.thread.id;
          rpc(3, "turn/start", {
            threadId,
            collaborationMode: {
              mode,
              settings: {
                model: "gpt-5.4",
                reasoning_effort: "medium",
                developer_instructions: null,
              },
            },
            input: input("initial request"),
          });
        }

        if (method === "item/tool/call") {
          assert.equal(
            params.tool,
            accepted ? "inspect_fixture" : "send_to_user",
          );
          assert.ok(requests[requests.length - 1].includes(params.tool));
          completed.push(params.tool);
          accepted = true;
          write({
            id,
            result: {
              success: true,
              contentItems: [{ type: "inputText", text: "accepted" }],
            },
          });
        }
        if (method === "turn/completed") {
          assert.deepEqual(completed, ["send_to_user", "inspect_fixture"]);
          return;
        }
      }
      assert.fail("Turn interrupted");
    },
  );
}
