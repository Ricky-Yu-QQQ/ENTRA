import { DatabaseSync } from "node:sqlite";
import { PairingService } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  realpathSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { candidate } from "../../../packages/core/test/turn-runtime-fixture.js";

const names = ["Process Bot", "回报验证", "Queue Bot", "Workspace Queue"];
it.each([process.env.ENTRA_HISTORICAL_TESTS === "1"])(
  "authorizes native Bot setup through the daemon, execution=%s",
  async (execution) => {
    const root = mkdtempSync(join(tmpdir(), "entra-multi-"));
    const data = join(root, "workspace"),
      bin = join(root, "bin"),
      home = join(root, "codex");
    for (const dir of [data, bin, home]) mkdirSync(dir);
    writeFileSync(
      join(bin, "codex"),
      "#!" +
        process.execPath +
        "\n" +
        (execution
          ? "const fixtureExecutionRoot=" +
            JSON.stringify(realpathSync(data)) +
            ";\n"
          : "") +
        readFileSync(
          "apps/server/test/fixtures/runner-device-login.cjs",
          "utf8",
        ),
      { mode: 0o700 },
    );
    writeFileSync(join(home, "auth.json"), '{"fixture":true}');
    let deviceId = "",
      deviceToken = "";
    if (execution) {
      const db = candidate(join(data, "execution.sqlite"));
      db.exec("DELETE FROM conversations WHERE id!='main'");
      db.close();
      const storage = new EntraDatabase(join(data, "execution.sqlite"), {
        execution: true,
      });
      const identity = new PairingService(storage, data);
      const { pairing } = identity.createSession({
        tailnetEndpoint: "100.64.0.1:3192",
      });
      const grant = identity.redeemSession({
        pairCode: pairing.pairCode,
        name: "test",
        platform: "android",
        tailnetNodeName: "fixture.example.ts.net",
      });
      deviceId = grant.device.id;
      deviceToken = grant.deviceToken;
      storage.close();
    }
    let trace = "";
    let interrupted: { id: string; runId: string } | undefined;
    const ids: string[] = [];
    try {
      for (const phase of execution
        ? ["initial", "restart", "provisioned", "receipt", "reopen", "recover"]
        : ["initial"]) {
        const restart = phase !== "initial";
        const provisioned =
          phase === "provisioned" ||
          phase === "receipt" ||
          phase === "reopen" ||
          phase === "recover";
        if (phase === "provisioned") {
          const db = new DatabaseSync(join(data, "execution.sqlite"));
          db.exec("DELETE FROM conversations WHERE id='main'");
          db.prepare(
            "UPDATE routines SET agent_id=(SELECT agent_id FROM conversations WHERE id=?),prompt='Fixture unchanged schedule',next_run_at='2026-01-01T00:00:00.000Z' WHERE id='rule'",
          ).run(ids[2]);
          db.close();
        }
        if (phase === "receipt") {
          const db = new DatabaseSync(join(data, "execution.sqlite"));
          db.exec(
            "DROP TRIGGER block_dispatch; UPDATE turns SET lease_expires_at='2026-01-01T00:00:00.000Z' WHERE state='RUNNING'",
          );
          db.close();
        }
        if (phase === "reopen") {
          const db = new DatabaseSync(join(data, "execution.sqlite"));
          db.exec("DROP TRIGGER block_result");
          db.exec(
            `INSERT INTO outcomes(id,agent_id,owner_id,title,aim,status,needs,results,routine_ids,task_ids,updated_at)
             SELECT 'goal',agent_id,'user','goal','observe','active','[]','[]','["rule","other"]','[]','2026-01-01T00:00:00.000Z' FROM routines WHERE id='rule';
             UPDATE routines SET outcome_id='goal',prompt='Fixture changed schedule',next_run_at='2026-01-02T00:00:00.000Z' WHERE id='rule';
             INSERT INTO routines(id,agent_id,outcome_id,title,prompt,interval_minutes,enabled,created_at,next_run_at)
             SELECT 'other',agent_id,'goal','other','Fixture changed schedule',1,1,'now','2026-01-02T00:00:00.000Z' FROM conversations WHERE id='${ids[0]}'`,
          );
          db.close();
        }
        const socket = createServer();
        socket.listen(0, "127.0.0.1");
        await once(socket, "listening");
        const { port } = socket.address() as { port: number };
        socket.close();
        await once(socket, "close");
        const url = "http://127.0.0.1:" + port;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", execution ? "apps/server/test/v40-daemon.ts" : "apps/server/src/index.ts"],
          {
            env: {
              HOME: root,
              ENTRA_EXECUTION_DEVICE: deviceId,
              ...(provisioned
                ? {
                    ENTRA_EXECUTION_RUNNER: realpathSync(join(bin, "codex")),
                    ENTRA_EXECUTION_MAIN: ids[0],
                    ...(phase === "reopen"
                      ? { ENTRA_EXECUTION_DEVICE_MAIN: ids[0] }
                      : {}),
                    ...(phase === "provisioned"
                      ? { ENTRA_EXECUTION_ROUTINE: "rule" }
                      : {}),
                  }
                : {
                    ENTRA_NATIVE_UI_TESTS: "1",
                    ENTRA_EXECUTION_CODEX: realpathSync(join(bin, "codex")),
                  }),
              PATH: bin,
              TMPDIR: root,
              CODEX_HOME: home,
              ENTRA_DATA_DIR: data,

              ...(phase === "reopen"
                ? {}
                : { ENTRA_ROUTINE_INTERVAL_MS: provisioned ? "100" : "0" }),
              ENTRA_SIMULATED_PROVIDERS: "0",
              PORT: String(port),
              ...(execution && !restart
                ? { ENTRA_EXECUTION_SANDBOX: "1" }
                : {}),
            },
            stdio: "ignore",
          },
        );
        const done = once(child, "exit");
        try {
          await expect
            .poll(
              async () =>
                fetch(url + "/health")
                  .then((r) => r.json())
                  .catch(() => null),
              { timeout: 8000 },
            )
            .toMatchObject(execution ? { execution: 2 } : { ok: true });
          const token = readFileSync(join(data, "local-token"), "utf8").trim();
          const api = (path: string, body?: unknown, key = token) =>
            fetch(url + "/api/" + path, {
              method: body ? "POST" : "GET",
              headers: {
                authorization: "Bearer " + key,
                ...(key === deviceToken ? { "x-entra-execution": "2" } : {}),
                ...(body ? { "content-type": "application/json" } : {}),
              },
              body: JSON.stringify(body),
            });
          const bot = (name: string) => ({
            name,
            providerId: "codex-app-server",
            modelName: "codex-fast",
            greetingLanguage: "zh-CN",
          });
          expect((await api("agents", bot("bad"), "wrong")).status).toBe(401);
          expect((await api("agents")).status).toBe(200);
          if (provisioned) {
            const mobile = await api("conversations", undefined, deviceToken);
            if (phase === "reopen") {
              expect(mobile.status).toBe(200);
              expect(
                (await mobile.json()).conversations.map(
                  (c: { id: string }) => c.id,
                ),
              ).toEqual([ids[0]]);
              expect(
                (
                  await api(
                    "conversations/" + ids[2] + "/messages",
                    undefined,
                    deviceToken,
                  )
                ).status,
              ).toBe(403);
            } else expect(mobile.status).toBe(401);
            const index = await (await api("conversations")).json();
            expect(
              index.conversations.map((c: { id: string }) => c.id).sort(),
            ).toEqual([...ids].sort());
            const readApproval = async (id: string) =>
              await (await api("conversations/" + id + "/messages")).json();
            const changes = async (id: string) =>
              (await readApproval(id)).messages.filter(
                (m: { content: string }) => m.content === "Schedule changed",
              );
            if (phase === "recover") {
              expect(await changes(ids[2])).toHaveLength(1);
              expect(
                (await (await fetch(url + "/health")).json()).executionPaused,
              ).toBe(true);
              const state = await readApproval(ids[8]);
              expect(state.approvals).toEqual([]);
              expect(state.interruptedRuns).toEqual([
                {
                  runId: interrupted!.runId,
                  stage: "awaiting_approval",
                  attempt: 1,
                },
              ]);
              expect((await readApproval(ids[0])).interruptedRuns).toEqual([]);
              expect(state.interruptedApprovals).toEqual([
                { ...interrupted, stage: "pending" },
              ]);
              expect((await readApproval(ids[0])).interruptedApprovals).toEqual(
                [],
              );
              expect(
                (
                  await api("approvals/" + interrupted!.id + "/resolve", {
                    approved: true,
                  })
                ).status,
              ).toBe(409);
              expect(
                (
                  await api("conversations/" + ids[8] + "/prompt", {
                    content: "no replay",
                  })
                ).status,
              ).toBe(503);
              continue;
            }
            const jobs = () => {
              const db = new DatabaseSync(join(data, "execution.sqlite"), {
                readOnly: true,
              });
              try {
                return db
                  .prepare(
                    "SELECT t.conversation_id id,t.state,(SELECT count(*) FROM execution_messages x JOIN runs r ON r.id=x.run_id WHERE r.turn_id=t.id) messages FROM turns t WHERE t.source='automation' ORDER BY t.created_at",
                  )
                  .all();
              } finally {
                db.close();
              }
            };
            await expect
              .poll(jobs, { timeout: 3500 })
              .toEqual([
                { id: ids[2], state: "COMPLETED", messages: 0 },
                ...(phase === "reopen"
                  ? [{ id: ids[2], state: "COMPLETED", messages: 1 }]
                  : []),
              ]);
            if (phase === "reopen") {
              expect(await changes(ids[2])).toHaveLength(1);
              expect(await changes(ids[0])).toHaveLength(0);
              expect(await changes(ids[3])).toHaveLength(0);
            }
            if (phase === "provisioned") {
              const created = await api("agents", bot("Provisioned"));
              expect(created.status).toBe(201);
              ids.push((await created.json()).conversation.id);
              for (const id of [ids[0], ids[8]])
                expect(
                  (
                    await api("conversations/" + id + "/prompt", {
                      content: "Fixture reply: " + id,
                      runId: crypto.randomUUID(),
                    })
                  ).status,
                ).toBe(202);
            }
            for (const id of [ids[0], ids[8]])
              await expect
                .poll(
                  async () =>
                    (
                      await (
                        await api("conversations/" + id + "/messages")
                      ).json()
                    ).messages.at(-1)?.content,
                  { timeout: 4000 },
                )
                .toBe(id);
            if (phase === "provisioned") {
              const db = new DatabaseSync(join(data, "execution.sqlite"));
              db.exec("PRAGMA busy_timeout=5000");
              db.exec(
                "CREATE TRIGGER block_dispatch BEFORE DELETE ON execution_before_dispatch BEGIN SELECT RAISE(ABORT,'interrupted before dispatch'); END",
              );
              db.close();
              expect(
                (
                  await api("conversations/" + ids[4] + "/prompt", {
                    content: "Fixture reply: recovered once",
                  })
                ).status,
              ).toBe(202);
              await expect
                .poll(
                  async () =>
                    (await (await fetch(url + "/health")).json())
                      .executionPaused,
                )
                .toBe(true);
              expect(
                (await readApproval(ids[4])).messages.at(-1)?.content,
              ).not.toBe("recovered once");
            }
            if (phase === "reopen") {
              await expect
                .poll(
                  async () =>
                    (await readApproval(ids[4])).messages.filter(
                      (m: { content: string }) =>
                        m.content === "recovered once",
                    ).length,
                )
                .toBe(1);
            }
            if (phase === "receipt") {
              const db = new DatabaseSync(join(data, "execution.sqlite"));
              db.exec("PRAGMA busy_timeout=5000");
              db.exec(
                "CREATE TRIGGER block_result BEFORE INSERT ON messages WHEN NEW.content='durable answer' BEGIN SELECT RAISE(ABORT,'interrupt publication'); END",
              );
              db.close();
              expect(
                (
                  await api("conversations/" + ids[6] + "/prompt", {
                    content: "Fixture reply: durable answer",
                  })
                ).status,
              ).toBe(202);
              await expect
                .poll(
                  async () =>
                    (await (await fetch(url + "/health")).json())
                      .executionPaused,
                )
                .toBe(true);
              expect(
                (await readApproval(ids[6])).messages.at(-1)?.content,
              ).not.toBe("durable answer");
            }
            if (phase === "reopen") {
              expect(
                (await readApproval(ids[6])).messages.filter(
                  (m: { content: string }) => m.content === "durable answer",
                ),
              ).toHaveLength(1);
              const db = new DatabaseSync(join(data, "execution.sqlite"), {
                readOnly: true,
              });
              expect(
                db
                  .prepare(
                    "SELECT attempt_count FROM turns t JOIN turn_payloads p ON t.id=p.turn_id WHERE p.body='Fixture reply: durable answer'",
                  )
                  .get()?.attempt_count,
              ).toBe(1);
              db.close();
            }
            if (phase === "reopen") {
              const path = "conversations/" + ids[0] + "/";
              const runId = crypto.randomUUID();
              expect(
                (
                  await api(
                    path + "prompt",
                    { runId, content: "Fixture uninterrupted answer" },
                    deviceToken,
                  )
                ).status,
              ).toBe(202);
              await expect
                .poll(async () => (await readApproval(ids[0])).approvals.length)
                .toBe(1);
              const mobileHistory = await (
                await api(path + "messages", undefined, deviceToken)
              ).json();
              expect(mobileHistory.approvals).toBeUndefined();
              expect(mobileHistory.interruptedRuns).toBeUndefined();
              expect(mobileHistory.cancelRequestId).toBe(runId);
              expect(
                (
                  await api(
                    path + "cancel",
                    { runId: crypto.randomUUID() },
                    deviceToken,
                  )
                ).status,
              ).toBe(403);
              expect(
                (
                  await (
                    await api(path + "cancel", { runId }, deviceToken)
                  ).json()
                ).cancelled,
              ).toBe(true);
              await expect
                .poll(
                  async () =>
                    (
                      await (
                        await api(path + "messages", undefined, deviceToken)
                      ).json()
                    ).cancelRequestId,
                )
                .toBeUndefined();
            }
            if (phase === "reopen") {
              expect(
                (
                  await api("conversations/" + ids[8] + "/prompt", {
                    content: "Fixture uninterrupted answer",
                  })
                ).status,
              ).toBe(202);
              await expect
                .poll(
                  async () =>
                    (await readApproval(ids[8])).approvals[0]?.summary,
                )
                .toBe("Finish the answer");
              const { id, runId } = (await readApproval(ids[8])).approvals[0];
              interrupted = { id, runId };
            }
            continue;
          }
          if (!restart) {
            for (const name of execution ? names : names.slice(0, 1)) {
              const response = await api("agents", bot(name));
              expect(response.status).toBe(201);
              const { conversation } = await response.json();
              ids.push(conversation.id);
              const side = await api(
                "conversations/" + conversation.id + "/side-threads",
                { title: "Process workspace" },
              );
              expect(side.status).toBe(201);
              ids.push((await side.json()).conversation.id);
              if (execution)
                for (const id of ids.slice(-2)) {
                  const dir = join(
                    data,
                    "bots",
                    conversation.agentId,
                    id,
                    "home",
                  );
                  mkdirSync(dir, { recursive: true, mode: 0o700 });
                  writeFileSync(join(dir, "auth.json"), '{"fixture":true}', {
                    mode: 0o600,
                    flag: "wx",
                  });
                }
            }
          }
          if (!execution) {
            // Existing Android and Flutter clients select the ordinary receipt on 404.
            expect((await api("execution/capabilities")).status).toBe(404);
            expect((await api("runtime/capabilities",undefined,"wrong")).status).toBe(401);
            const runId = crypto.randomUUID();
            const cli = spawnSync(process.execPath, ["--import","tsx","apps/server/src/index.ts","--execution-submit"], {
              input:JSON.stringify({port,conversationId:ids[1],token,runId,content:"Fixture reply: Confirmed"}),
              env:{HOME:root,PATH:bin,TMPDIR:root},encoding:"utf8",timeout:10000,
            });
            expect(cli.status).toBe(0);
            const receipt=JSON.parse(cli.stdout);
            expect(receipt.requestId).toBe(runId);
            await expect.poll(async()=> (await (await api("runs/"+runId+"/trace")).json()).run.status,
              {timeout:8000}).toBe("COMPLETED");
            const trace = await (await api("runs/"+runId+"/trace")).json();
            expect(receipt.turnId).toBe("turn:"+trace.run.taskId);
            const history=await (await api("conversations/"+ids[1]+"/messages")).json();
            expect(history.messages.map((message:{content:string})=>message.content)).toEqual(["Fixture reply: Confirmed","Confirmed"]);
            continue;
          }
          expect(
            (await api("agents", { ...bot("bad"), workspacePath: "/tmp" }))
              .status,
          ).toBe(400);
          expect((await api("conversations/unknown/messages")).status).toBe(
            403,
          );
          const index = await (await api("conversations")).json();
          expect(
            index.conversations.map((c: { id: string }) => c.id).sort(),
          ).toEqual(["main", ...ids].sort());
          expect(index.threads).toHaveLength(8);
          if (!restart) {
            const sent = await api("conversations/" + ids[1] + "/prompt", {
              content: "Fixture process pages",
            });
            expect(sent.status).toBe(202);
            const receipt = await sent.json();
            expect(receipt.runId).toBeTruthy();
            expect(receipt.runId).not.toBe(receipt.requestId);
            trace = "runs/" + receipt.runId + "/trace";
          }
          const history = async (id: string) =>
            (
              await (await api("conversations/" + id + "/messages")).json()
            ).messages.map((m: { content: string }) => m.content);
          await expect
            .poll(() => history(ids[1]), { timeout: 4000 })
            .toEqual(["Fixture process pages", "检查完成。"]);
          expect((await api("execution/tools", {})).status).toBe(401);
          if (restart)
            expect(
              (
                await (
                  await api("conversations/" + ids[2] + "/messages")
                ).json()
              ).taskRows.map((row: { stage: string }) => row.stage),
            ).toEqual(["delivered", "delivered"]);
          const deviceChats = await (
            await api("conversations", undefined, deviceToken)
          ).json();
          expect(
            deviceChats.conversations.map((c: { id: string }) => c.id),
          ).toEqual(["main"]);
          expect(deviceChats.threads).toEqual([]);
          expect(
            (await api("agents", bot("blocked"), deviceToken)).status,
          ).toBe(403);
          expect(
            (
              await api(
                "conversations/" + ids[1] + "/messages",
                undefined,
                deviceToken,
              )
            ).status,
          ).toBe(403);
          expect((await api(trace, undefined, deviceToken)).status).toBe(403);
          const view = await api(trace);
          expect(view.status).toBe(200);
          expect((await view.json()).run).toMatchObject({
            status: "COMPLETED",
            conversationId: ids[1],
          });
          expect(
            (await api("runs/" + crypto.randomUUID() + "/trace")).status,
          ).toBe(404);
          const page = await (await api(trace + "?page=0")).json();
          expect(page.total).toBe(300);
          expect(page.steps[0].kind).toBe("commentary");
          expect(JSON.stringify(page)).not.toContain("private-output");
          expect(
            (await (await api(trace + "?step=1")).json()).detail,
          ).toContain("echo check-1");
          const compact = await (
            await api("conversations/" + ids[1] + "/messages?compact=1")
          ).json();
          const message = compact.messages[1],
            ref = compact.traceRefs[message.id];
          expect(ref.count).toBe(300);
          expect(compact.messages[0].runId).toBe(message.runId);
          expect(message.runId).toBe(trace.split("/")[1]);
          const detail = (id: string) =>
            api(
              "conversations/" +
                id +
                "/messages/" +
                message.id +
                "/trace?version=" +
                ref.version +
                "&step=1",
            );
          expect((await (await detail(ids[1])).json()).detail).toContain(
            "echo check-1",
          );
          expect((await detail(ids[3])).status).toBe(404);
          expect(await history(ids[0])).toEqual([]);
          expect(await history(ids[3])).toEqual([]);
          const frames: {
            type: string;
            conversationId: string;
            runId: string;
            payload: { delta?: string };
          }[] = [];
          const ws = new WebSocket(
            url.replace("http:", "ws:") + "/ws?token=" + token,
          );
          ws.onmessage = ({ data }) => {
            const frame = JSON.parse(data);
            if (frame.event) frames.push(frame.event);
          };
          try {
            await expect
              .poll(
                () =>
                  new Set(
                    frames
                      .filter((e) => e.type === "thread_updated")
                      .map((e) => e.conversationId),
                  ).size,
              )
              .toBe(8);
            if (!restart) {
              const reportPath = "conversations/" + ids[2] + "/";
              const reports = await api(reportPath + "prompt", {
                content: "Fixture simultaneous reports",
                runId: crypto.randomUUID(),
                allowFollowUp: true,
                followUpMode: "steer",
              });
              expect(reports.status).toBe(202);
              const stats = (pending = false) => {
                const db = new DatabaseSync(join(data, "execution.sqlite"), {
                  readOnly: true,
                });
                try {
                  return db
                    .prepare(
                      pending
                        ? "SELECT count(*) n FROM review_inbox WHERE handled=0"
                        : "SELECT status,count(*) n FROM business_tasks GROUP BY status",
                    )
                    .all();
                } finally {
                  db.close();
                }
              };
              await expect
                .poll(() => stats(true), { timeout: 5000 })
                .toEqual([{ n: 2 }]);
              const resultsDb = new DatabaseSync(
                join(data, "execution.sqlite"),
                { readOnly: true },
              );
              try {
                expect(
                  resultsDb
                    .prepare("SELECT length(body) n FROM work_results")
                    .all(),
                ).toEqual([{ n: 32000 }, { n: 32000 }]);
              } finally {
                resultsDb.close();
              }
              const reportState = await (
                await api(reportPath + "messages")
              ).json();
              expect(reportState.taskRows).toEqual(
                ["Alpha", "Beta"].map((taskTitle) => ({
                  taskTitle,
                  messageId: reportState.messages[0].id,
                  stage: "received",
                })),
              );
              expect(JSON.stringify(reportState)).not.toContain("evidence END");
              expect(
                (
                  await (
                    await api("conversations/" + ids[3] + "/messages")
                  ).json()
                ).taskRows,
              ).toEqual([]);
              expect(reportState.approvals[0].summary).toBe(
                "Finish main answer",
              );
              expect(
                (
                  await api(
                    "approvals/" + reportState.approvals[0].id + "/resolve",
                    { approved: true },
                  )
                ).status,
              ).toBe(200);
              await expect
                .poll(() => history(ids[2]), { timeout: 5000 })
                .toEqual([
                  "Fixture simultaneous reports",
                  "我会分别核对 Alpha 和 Beta，再汇报结果。",
                  "我在核对你的问题。",
                  "两个工作台的结果均已核对。",
                ]);
              expect(stats()).toEqual([{ status: "COMPLETED", n: 2 }]);
              const path = "conversations/" + ids[4] + "/";
              const state = async () =>
                (await api(path + "messages?replyParts=1")).json();
              const initial = await api(path + "prompt", {
                content: "Fixture uninterrupted answer",
                runId: crypto.randomUUID(),
                allowFollowUp: true,
                followUpMode: "steer",
              });
              expect(initial.status).toBe(202);
              await expect
                .poll(async () => (await state()).approvals?.[0]?.summary)
                .toBe("Finish the answer");
              const approval = (await state()).approvals[0];
              const pendingId = crypto.randomUUID();
              const queued = await api(path + "prompt", {
                content: "Fixture reply: Next question",
                runId: pendingId,
                allowFollowUp: true,
                followUpMode: "steer",
              });
              expect(queued.status).toBe(202);
              expect((await state()).queuedPrompts[0].id).toBe(pendingId);
              const resolve = "approvals/" + approval.id + "/resolve";
              expect(
                (await api(resolve, { approved: true }, "wrong")).status,
              ).toBe(401);
              expect((await api(resolve, { approved: true })).status).toBe(200);
              expect((await api(resolve, { approved: true })).status).toBe(409);
              await expect
                .poll(() => history(ids[4]), { timeout: 5000 })
                .toEqual([
                  "Fixture uninterrupted answer",
                  "我会核对对话上下文。",
                  "此时 Bot B 应该知道完整的上下文。",
                  "Fixture reply: Next question",
                  "Next question",
                ]);
              const enter = (content: string) =>
                api(path + "prompt", {
                  content,
                  runId: crypto.randomUUID(),
                  allowFollowUp: true,
                  followUpMode: "steer",
                });
              expect((await enter("Fixture Linux acceptance")).status).toBe(
                202,
              );
              await expect
                .poll(async () => (await state()).approvals?.[0]?.summary, {
                  timeout: 5000,
                })
                .toBe("Finish the summary");
              const reviewApproval = (await state()).approvals[0];
              expect((await enter("Review that result")).status).toBe(202);
              expect((await state()).queuedPrompts).toEqual([]);
              expect((await history(ids[4])).at(-1)).toBe("Review that result");
              expect(
                (
                  await api("approvals/" + reviewApproval.id + "/resolve", {
                    approved: true,
                  })
                ).status,
              ).toBe(200);
              await expect
                .poll(async () => (await history(ids[4])).slice(-3), {
                  timeout: 5000,
                })
                .toEqual([
                  "Review that result",
                  "正在汇总原始证据，汇总完成。",
                  "Review that result",
                ]);
              expect(stats()).toEqual([{ status: "COMPLETED", n: 3 }]);
              const res = await api("conversations/" + ids[7] + "/prompt", {
                content: "Fixture reply boundary same",
              });
              const { runId } = await res.json();
              await expect
                .poll(
                  () =>
                    frames.find((e) => e.payload.delta === "原先的半句")?.runId,
                )
                .toBe(runId);
              const side = "conversations/" + ids[7] + "/";
              const requestId = crypto.randomUUID();
              const later = await api(side + "prompt", {
                content: "Review the changes",
                runId: requestId,
                allowFollowUp: true,
                followUpMode: "queue",
              });
              expect(later.status).toBe(202);
              const read = async () =>
                (await (await api(side + "messages")).json()).queuedPrompts;
              expect((await read())[0].steerRunId).toBe(runId);
              const promote = (target: string) =>
                api(side + "steer-queued", { runId: target, requestId });
              expect((await promote(crypto.randomUUID())).status).toBe(409);
              const results = await Promise.all([
                promote(runId),
                promote(runId),
              ]);
              expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
              expect(await read()).toEqual([]);
              expect(await history(ids[7])).toEqual([
                "Fixture reply boundary same",
                "Review the changes",
              ]);
              await expect
                .poll(
                  () =>
                    frames.filter((e) => e.payload.delta === "第一次的答复")
                      .length,
                )
                .toBe(1);
              const live = await (await api("runs/" + runId + "/trace")).json();
              expect(live.run).toMatchObject({
                status: "RUNNING",
                conversationId: ids[7],
              });
              expect(
                (
                  await (
                    await api("conversations/" + ids[1] + "/cancel", { runId })
                  ).json()
                ).cancelled,
              ).toBe(false);
              expect(
                (
                  await (
                    await api("conversations/" + ids[7] + "/cancel", { runId })
                  ).json()
                ).cancelled,
              ).toBe(true);
            }
            await expect
              .poll(
                () =>
                  frames.filter(
                    (e) =>
                      e.conversationId === ids[1] && e.type === "run_finished",
                  ).length,
              )
              .toBe(1);
          } finally {
            ws.close();
          }

          for (const id of ids)
            expect(
              (await api("conversations/" + id + "/messages")).status,
            ).toBe(200);
        } finally {
          child.kill(phase === "reopen" ? "SIGKILL" : "SIGTERM");
          await done;
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
