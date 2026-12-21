import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi } from "vitest";
import { candidate } from "../../../packages/core/test/turn-runtime-fixture.js";
import { startExecutionCopy } from "../src/execution-daemon.js";

const transport = vi.hoisted(() => vi.fn());
vi.mock("../src/dot-mcp/webhook.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dot-mcp/webhook.js")>()),
  deliver: transport,
}));

test("Dot accepts only its own v2 private queued input, persists one reply and fences stale authority", async () => {
  const events: string[] = [];
  let verified = false;
  transport.mockImplementation(async (_sub, id, body) => {
    const event = JSON.parse(body);
    if (event.type === "verification")
      return {
        status: 200,
        body: JSON.stringify({
          challenge: verified ? event.challenge : "wrong",
        }),
      };
    events.push(body);
    return { status: events.length === 1 ? 503 : 204, body: "" };
  });
  const params = {
    name: "entra.pending",
    delivery: {
      mode: "webhook",
      url: "https://test.invalid/callback",
      secret: "whsec_" + randomBytes(32).toString("base64"),
    },
  };
  const root = mkdtempSync(join(tmpdir(), "dot-v2-"));
  const key = randomUUID(),
    messageId = randomUUID();
  mkdirSync(join(root, "dot-mcp"));
  writeFileSync(join(root, "dot-mcp/local-token"), key, { mode: 0o600 });
  const db = candidate(join(root, "execution.sqlite"));
  db.exec(`DELETE FROM conversations WHERE id!='main';
 INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at) VALUES ('external-dot-mcp','Dot MCP','simulated','','[]','','l1-home','{}','disabled','now');
 UPDATE agents SET provider_id='external-dot-mcp';
 INSERT INTO conversation_spaces VALUES('space');
 INSERT INTO conversation_threads(id,space_id,kind) VALUES('main','space','main');
 CREATE TABLE dot_binding(slot INTEGER PRIMARY KEY,thread TEXT,owner TEXT,subscription TEXT);`);
  db.prepare("INSERT INTO dot_binding VALUES(1,'main',?,NULL)").run(
    createHash("sha256")
      .update(JSON.stringify([key, null]))
      .digest("hex"),
  );
  db.close();
  expect(() => startExecutionCopy(root, "127.0.0.1")).toThrow();
  vi.stubEnv("ENTRA_EXECUTION_DOT_PORT", "0");
  try {
    for (const phase of ["enqueue", "answer", "restart"]) {
      const app = startExecutionCopy(root, "127.0.0.1");
      try {
        await app.ready();
        const headers = { authorization: "Bearer " + app.authToken };
        const dot = app.executionDot!;
        const address = dot.mcp.server.address();
        if (
          !address ||
          typeof address === "string" ||
          address.address !== "127.0.0.1"
        )
          throw Error("unexpected listener");
        const rpc = async (method: string, params: unknown, token = key) => {
          const response = await fetch(
            "http://127.0.0.1:" + address.port + "/mcp",
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + token,
                "content-type": "application/json",
              },
              body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
            },
          );
          const body = await response.text();
          return { statusCode: response.status, json: () => JSON.parse(body) };
        };
        const call = async (name: string, args: unknown, v = 2) =>
          (
            await rpc("tools/call", {
              name,
              arguments: args,
              _meta: { "entra/execution": { version: v } },
            })
          ).json();
        const reply = (id = messageId, text = "done", v = 2) =>
          call("entra_reply", { messageId: id, text }, v);
        expect((await rpc("initialize", {}, app.authToken)).statusCode).toBe(
          401,
        );
        expect(
          (await rpc("initialize", { protocolVersion: "2025-03-26" })).json()
            .result.capabilities.experimental["entra/execution"].version,
        ).toBe(2);
        if (phase === "enqueue") {
          expect(
            (
              await app.inject({
                url: "/api/conversations/main/prompt",
                method: "POST",
                headers,
                payload: { content: "hello", runId: messageId },
              })
            ).statusCode,
          ).toBe(202);
          expect((await reply(messageId, "bad", 1)).error).toBeTruthy();
          expect((await reply(randomUUID())).error).toBeTruthy();
          expect(
            (await call("entra_pending", {})).result.structuredContent,
          ).toMatchObject({ messageId, text: "hello" });
          expect(
            (await rpc("events/subscribe", params)).json().error,
          ).toBeTruthy();
          expect(events).toEqual([]);
          verified = true;
          expect(
            (await rpc("events/subscribe", params)).json().result.id,
          ).toBeTruthy();
          await vi.waitFor(() => expect(events).toHaveLength(1));
          expect(JSON.parse(events[0]).data).toEqual({ messageId });
          expect(events[0]).not.toContain("hello");
          continue;
        }
        if (phase === "answer") {
          await vi.waitFor(() => expect(events).toHaveLength(2), {
            timeout: 3500,
          });
          expect(JSON.parse(events[1]).eventId).toBe(
            JSON.parse(events[0]).eventId,
          );
          expect(
            (await rpc("events/unsubscribe", params)).json().result,
          ).toEqual({});
          const results = await Promise.all([reply(), reply()]);
          expect(
            results.map((r) => r.result.structuredContent.status).sort(),
          ).toEqual(["delivered", "duplicate"]);
        }
        expect((await reply()).result.structuredContent.status).toBe(
          "duplicate",
        );
        expect((await reply(messageId, "changed")).error).toBeTruthy();
        const history = await app.inject({
          url: "/api/conversations/main/messages",
          headers,
        });
        expect(
          history.json().messages.map((m: { content: string }) => m.content),
        ).toEqual(["hello", "done"]);
        if (phase === "restart") {
          const local = new DatabaseSync(join(root, "execution.sqlite"));
          local.exec(
            "UPDATE conversation_threads SET archived_at='now' WHERE id='main'",
          );
          local.close();
          expect((await call("entra_pending", {})).error).toBeTruthy();
          expect((await reply()).error).toBeTruthy();
        }
      } finally {
        await app.close();
      }
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
