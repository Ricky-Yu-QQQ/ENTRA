import { it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Fastify from "fastify";
import { executionInputs, parseAgentSend } from "@entra/contracts";

const peer = {
  version: 2,
  turns: true,
  completeResults: true,
  messageUnits: 8000,
};
const args = {
  target: { type: "agent", id: "a" },
  message: "🙂".repeat(4000),
  priority: true,
};
it("lists isolated v2 MCP fields and allows a corrected send exactly once", async () => {
  const mcp = new McpServer({ name: "test", version: "2" });
  const seen: string[] = [];
  mcp.registerTool(
    "send_to_agent",
    { inputSchema: executionInputs.send_to_agent },
    (input) => {
      seen.push(parseAgentSend(peer, input).message);
      return { content: [] };
    },
  );
  const client = new Client({ name: "test", version: "2" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await mcp.connect(a);
    await client.connect(b);
    const [tool] = (await client.listTools()).tools;
    expect(tool.inputSchema.properties).toMatchObject({
      message: { maxLength: 8000 },
    });
    expect(tool.inputSchema.properties).not.toHaveProperty("response");
    expect(
      (
        await client.callTool({
          name: tool.name,
          arguments: { ...args, message: args.message + " " },
        })
      ).isError,
    ).toBe(true);
    expect(seen).toEqual([]);
    await client.callTool({ name: tool.name, arguments: args });
    expect(seen).toEqual([args.message]);
  } finally {
    await client.close();
    await mcp.close();
  }
});
it("uses the negotiated v2 decoder across HTTP without accepting a partial request", async () => {
  const http = Fastify();
  let accepted = 0;
  http.post("/send", async (req, res) => {
    try {
      const message = parseAgentSend(peer, req.body);
      accepted++;
      return message;
    } catch (error) {
      if (error instanceof RangeError) return res.code(400).send({ ...error });
      throw error;
    }
  });
  try {
    const post = (message: string) =>
      http.inject({
        url: "/send",
        method: "POST",
        payload: { ...args, message },
      });
    expect((await post(args.message + " ")).json()).toEqual({
      code: "INPUT_TOO_LONG",
      field: "message",
      actual: 8001,
      limit: 8000,
      accepted: false,
    });
    expect(accepted).toBe(0);
    expect((await post(args.message)).json()).toEqual(args);
    expect(accepted).toBe(1);
  } finally {
    await http.close();
  }
});

import {
  candidate,
  scope,
  input,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { ExecutionRuntime } from "../src/execution-runtime.js";
import { executionServer } from "../src/execution-tools.js";
it("limits the v2 workspace bridge to a terminal wake and lists no progress tools", async () => {
  const db = candidate(),
    side = { ...scope, conversationId: "side" };
  const host = new ExecutionRuntime(
    db,
    () => true,
    () => side,
  );
  host.queue.enqueue(input);
  await host.runNext(scope, "p", async (c) => {
    c.startTask({
      key: "x",
      threadId: "side",
      title: "work",
      description: "check",
    });
    return { type: "silent" };
  });
  const session = Promise.withResolvers<void>();
  await host.runNext(side, "p", async (c) => {
    const mcp = executionServer(c);
    const client = new Client({ name: "test", version: "2" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(a);
      await client.connect(b);
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name)).toEqual(["wake_parent"]);
      expect(tools[0].inputSchema.properties).toMatchObject({
        message: { maxLength: 2000 },
      });
      const call = (message: string) =>
        client.callTool({
          name: "wake_parent",
          arguments: { reason: "needs_decision", message },
        });
      const rejected = await call("x".repeat(2001));
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain("INPUT_TOO_LONG");
      expect(JSON.stringify(rejected.content)).toContain("2001");
      expect((await call("choose")).isError).not.toBe(true);
      session.resolve();
    } catch (e) {
      session.reject(e);
      throw e;
    } finally {
      await client.close();
      await mcp.close();
    }
    return { type: "silent" };
  });
  await session.promise;
  expect(db.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
    "WAITING_USER",
  );
  db.close();
});
