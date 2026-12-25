import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { deliverOnce } from "../src/tool-delivery.js";

it("replays the transport receipt, separates requests from calls and keeps identical messages independent", async () => {
  const db = new DatabaseSync(":memory:");
  const scope = { conversation: "main", run: "run", call: 1 };
  const data = ["bot", "normal", "hello"];
  const send = vi.fn(async (requestId: string) => ({
    requestId,
    status: "delivered",
  }));
  const [one, two] = await Promise.all(
    [1, 2].map(() => deliverOnce(db, scope, undefined, data, send)),
  );
  expect(one).toEqual(two);
  expect(send).toHaveBeenCalledTimes(1);
  const request = one.requestId;
  expect(request).toBeTruthy();
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, request, data, send),
  ).rejects.toThrow("DUPLICATE_DELIVERY");
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, request, ["other", ...data], send),
  ).rejects.toThrow("REQUEST_ID_CONFLICT");
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, "other", data, send),
  ).resolves.toMatchObject({ requestId: "other" });
  await expect(
    deliverOnce(db, { ...scope, call: undefined }, undefined, data, send),
  ).rejects.toThrow("MISSING_DELIVERY_ID");
  expect(send).toHaveBeenCalledTimes(2);
  db.close();
});

it.each(["message_workspace", "update_task"])(
  "persists keys and rejects duplicate calls for %s",
  async (name) => {
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } =
      await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createRunToolServer } = await import("../src/local-run-tools.js");
    const { EntraDatabase } = await import("@entra/storage");
    const db = new EntraDatabase();
    const send = vi.fn(() => ({ taskId: "task", threadId: "thread" }));
    const mcp = createRunToolServer(
      {
        run: {
          id: "run",
          taskId: "root",
          agentId: "agent",
          conversationId: "chat",
        },
        userId: "user",
        historyAfterSeq: 0,
        authorize: () => true,
        assistantTools: { messageWorkspace: send, updateTask: send },
      } as never,
      db,
      { authorizedOwners: () => [] } as never,
      {} as never,
    );
    const client = new Client({ name: "test", version: "1" });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(local);
      await client.connect(peer);
      const call = async (message: string, requestId?: string) => {
        const res = await client.callTool({
          name,
          arguments: {
            message,
            requestId,
            ...(name === "update_task"
              ? { taskId: "task" }
              : { threadId: "thread" }),
          },
        });
        return (res.content as { text: string }[])[0].text;
      };
      const first = JSON.parse(await call("hello"));
      expect(first.requestId).toBeTruthy();
      expect(await call("hello", first.requestId)).toContain(
        "DUPLICATE_DELIVERY",
      );
      expect(await call("changed", first.requestId)).toContain(
        "REQUEST_ID_CONFLICT",
      );
      expect(JSON.parse(await call("hello")).requestId).not.toBe(
        first.requestId,
      );
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await mcp.close();
      db.close();
    }
  },
);
