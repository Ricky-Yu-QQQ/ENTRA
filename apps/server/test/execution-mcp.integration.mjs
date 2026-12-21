// Real app-server with synthetic loopback Responses and a provisioned execution copy.
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { realpathSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { candidate } from "../../../packages/core/test/turn-runtime-fixture.ts";
import { EntraDatabase } from "@entra/storage";
import { ExecutionDirectory } from "../src/execution-directory.ts";
import { startExecutionCopy } from "../src/execution-daemon.ts";
const binary = process.env.ENTRA_TEST_CODEX;
for (const mode of ["plan", "default", "unmodified"])
  for (const scenario of [
    "host accepted",
    "host duplicate",
    "host invalid target",
    "host refused",
    "host revoked",
    "host wrong thread",
    "host wrong turn",
    "declined then host",
    "accepted",
    "declined",
    "dispatch refused",
    "not received",
  ]) {
    const host = scenario.startsWith("host");
    const fallback = scenario === "declined then host";
    const allow = !host && !fallback && scenario !== "declined";
    const received = (allow && scenario !== "not received") ||
      scenario === "host accepted" || scenario === "host duplicate";
    const dispatch = scenario !== "dispatch refused";
    test(
      "private MCP " + mode + " acknowledgement " + scenario,
      { skip: !binary, timeout: 30000 },
      async (t) => {
        assert(isAbsolute(binary));
        const d = realpathSync(mkdtempSync(join(tmpdir(), "entra-mcp-"))),
          path = join(d, "execution.sqlite");
        t.after(() => rmSync(d, { recursive: true, force: true }));
        let registered = false, round = 0,
          deniedByPolicy = false;
        const revokedRead = Promise.withResolvers();
        const server = createServer(async (req, res) => {
          const chunks = [];
          for await (const x of req) chunks.push(x);
          const buf = Buffer.concat(chunks);
          if (!req.url.endsWith("/responses")) {
            res.writeHead(404);
            res.end();
            return;
          }
          const data = JSON.parse(
            (req.headers["content-encoding"] === "zstd"
              ? zstdDecompressSync(buf)
              : buf
            ).toString(),
          );
          const main = data.tools.some(
            (t) =>
              t.name === "mcp__entra" &&
              t.tools?.some((tool) => tool.name === "send_to_user"),
          );
          if (JSON.stringify(data.input).includes("approval policy is never"))
            deniedByPolicy = true;
          const i = main ? ++round : 10,
            id = "resp_" + i;
          if (main && data.tools.some(t => t.name === "acknowledge_request")) registered = true;
          if (scenario === "host revoked" && (i === 1 || i === 2)) {
            if (i === 2) await revokedRead.promise;
            const admin = new DatabaseSync(path);
            admin.prepare("UPDATE providers SET command=? WHERE id='codex-app-server'").run(i === 1 ? "/revoked" : bin);
            admin.close();
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          function emit(name, obj) {
            const type = "response." + name;
            res.write(
              "event: " +
                type +
                "\ndata: " +
                JSON.stringify({ type, ...obj }) +
                "\n\n",
            );
          }
          emit("created", { response: { id, status: "in_progress" } });
          const hosted = (i === 1 && host) || (i === 2 && (fallback || scenario === "host duplicate"));
          const item = hosted ? {
            type: "function_call", name: "acknowledge_request", id: "fc_" + i,
            call_id: "call_" + i, arguments: JSON.stringify({
              scope: "Synthetic", nextStep: "receipt",
              ...(scenario === "host invalid target" && { conversationId: other.id }),
            }),
          } :
            i <= (fallback || scenario === "host duplicate" ? 3 : 2)
              ? {
                  type: "function_call",
                  name: i === 1 ? "send_to_user" : "start_task",
                  namespace: "mcp__entra",
                  id: "fc_" + i,
                  call_id: "call_" + i,
                  arguments: JSON.stringify(
                    i === 1
                      ? { kind: "ack", content: "Synthetic receipt" }
                      : {
                          title: "check",
                          description: "inspect fixture",
                          newWorkspace: "check",
                        },
                  ),
                }
              : {
                  type: "message",
                  role: "assistant",
                  phase: "final_answer",
                  id: "msg_" + i,
                  content: [],
                };
          emit("output_item.added", { output_index: 0, item });
          if (item.type === "message") {
            emit("output_text.delta", {
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta: "Done",
            });
            item.content.push({
              type: "output_text",
              text: "Done",
              annotations: [],
            });
          }
          emit("output_item.done", { output_index: 0, item });
          emit("completed", {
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
        const bin = join(d, "codex"),
          port = server.address().port;
        // Forward the actual protocol. Negative controls substitute a stale native identity.
        writeFileSync(
          bin,
          `#!${process.execPath}
const cp=require('node:child_process').spawn(${JSON.stringify(binary)},${JSON.stringify(["-c", 'model_provider="fixture"', "-c", `model_providers.fixture={name="fixture",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}`, "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false", "app-server"])},{env:{HOME:__dirname,CODEX_HOME:__dirname,PATH:'/usr/bin:/bin',TMPDIR:__dirname},stdio:['pipe','pipe','ignore']});
require('node:readline').createInterface({input:cp.stdout}).on('line',line=>{
 const msg=JSON.parse(line);
 if(msg.method==='item/tool/call'){
   if(${scenario === "host wrong thread"})msg.params.threadId='other';
   if(${scenario === "host wrong turn"})msg.params.turnId='other';
 }
 console.log(JSON.stringify(msg));
});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line);
 if(msg.method==='thread/start'&&msg.params.sandbox!=='read-only')process.exit(2);
 if(${mode !== "unmodified"} && msg.method==='turn/start')msg.params.collaborationMode={mode:'${mode}',settings:{model:'gpt-5.4',reasoning_effort:'medium',developer_instructions:null}};
 cp.stdin.write(JSON.stringify(msg)+'\\n')
}).on('close',()=>cp.stdin.end());
`,
          { mode: 0o700 },
        );
        candidate(path).close();
        const storage = new EntraDatabase(path, { execution: true });
        const directory = new ExecutionDirectory(storage, d, bin);
        const { conversation } = directory.create({
          name: "synthetic",
          providerId: "codex-app-server",
          modelName: "gpt-5.4",
        });
        const other = directory.create({
          name: "other",
          providerId: "codex-app-server",
          modelName: "gpt-5.4",
        }).conversation;
        if (scenario === "host refused") storage.sqlite.exec(`
          CREATE TRIGGER reject_ack BEFORE INSERT ON messages WHEN NEW.content='Synthetic receipt'
          BEGIN SELECT RAISE(ABORT, 'refused'); END`);
        storage.close();
        const env = process.env;
        process.env = {
          HOME: d,
          PATH: "/usr/bin:/bin",
          TMPDIR: d,
          ENTRA_EXECUTION_RUNNER: bin,
          ENTRA_EXECUTION_MAIN: conversation.id,
          ENTRA_ROUTINE_INTERVAL_MS: "0",
        };
        t.after(() => {
          process.env = env;
        });
        const app = startExecutionCopy(d, "127.0.0.1");
        const calls = [];
        app.addHook("preHandler", async (req, reply) => {
          if (
            req.url === "/api/execution/tools" &&
            req.body?.method === "tools/call"
          ) {
            calls.push(req.body.params.name);
            // Approval alone does not prove that the service accepted the write.
            if (
              scenario === "not received" &&
              req.body.params.name === "send_to_user"
            )
              return reply.code(503).send();
          }
        });
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          const base = await app.listen({ host: "127.0.0.1", port: 0 }),
            url = base + "/api/conversations/" + conversation.id;
          const headers = {
            authorization: "Bearer " + app.authToken,
            "content-type": "application/json",
          };
          const r = await fetch(url + "/prompt", {
            method: "POST",
            headers,
            body: JSON.stringify({ content: "initial request" }),
          });
          assert.equal(r.status, 202);
          const decisions = [];
          const count = () =>
            db
              .prepare(
                "SELECT count(*) n FROM first_receipts WHERE state='accepted'",
              )
              .get().n;
          for (let j = 0; j < 250; j++) {
            await delay(40);
            const history = await fetch(url + "/messages", { headers });
            if (scenario === "host revoked" && history.status === 403) {
              assert.equal(count(), 0);
              revokedRead.resolve();
              continue;
            }
            assert.equal(history.status, 200);
            const data = await history.json();
            const approval = data.approvals[0];
            if (approval) {
              const name = approval.toolName;
              assert.equal(
                name,
                !host && decisions.length === 0 ? "send_to_user" : "start_task",
              );
              assert.equal(count(), (host || decisions.length) && received ? 1 : 0);
              assert.equal(
                (
                  await (
                    await fetch(
                      base + "/api/conversations/" + other.id + "/messages",
                      { headers },
                    )
                  ).json()
                ).approvals.length,
                0,
              );
              const resolve =
                base + "/api/approvals/" + approval.id + "/resolve";
              const decision = {
                method: "POST",
                headers,
                body: JSON.stringify({
                  approved: name === "send_to_user" ? allow : dispatch,
                }),
              };
              assert.equal(
                (
                  await fetch(resolve, {
                    ...decision,
                    headers: { ...headers, authorization: "Bearer invalid" },
                  })
                ).status,
                401,
              );
              const admin = new DatabaseSync(path);
              try {
                const bind = admin.prepare(
                  "UPDATE providers SET command=? WHERE id='codex-app-server'",
                );
                assert.equal(bind.run("/revoked").changes, 1);
                assert.equal((await fetch(resolve, decision)).status, 403);
                assert.equal(bind.run(bin).changes, 1);
              } finally {
                admin.close();
              }
              assert.equal((await fetch(resolve, decision)).status, 200);
              assert.equal((await fetch(resolve, decision)).status, 409);
              decisions.push(name);
            }
            if (data.executionPaused || !data.executionPending) break;
          }
          assert.equal(deniedByPolicy, false, "MCP approval policy is never");
          if (host || fallback) assert.ok(registered, "missing host acknowledgement on the private thread");
          assert.deepEqual(decisions, host ? ["start_task"] : ["send_to_user", "start_task"]);
          assert.deepEqual(calls, [
            ...(allow ? ["send_to_user"] : []),
            ...(dispatch ? ["start_task"] : []),
          ]);
          assert.equal(count(), Number(received));
          assert.equal(db.prepare(
            "SELECT count(*) n FROM messages WHERE conversation_id=? AND role='assistant' AND content='Synthetic receipt'",
          ).get(conversation.id).n, Number(received));
          assert.equal(
            db
              .prepare(
                "SELECT count(*) n FROM messages WHERE role='assistant' AND content='Synthetic receipt'",
              )
              .get().n,
            Number(received),
          );
          assert.equal(
            db.prepare("SELECT count(*) n FROM business_tasks").get().n,
            Number(received && dispatch),
          );
          if (received && dispatch)
            assert.equal(
              db
                .prepare(
                  "SELECT count(*) n FROM first_receipts WHERE first_action_at>=accepted_at AND attempts=1",
                )
                .get().n,
              1,
            );
        } finally {
          db.close();
          await app.close();
        }
      },
    );
  }
