import { expect, it } from "vitest";
import { fieldSchema, checkField, loadResult } from "../src/index.js";

const limits = {
  agentMessage: 8000,
  description: 4000,
  update: 4000,
  workspaceMessage: 4000,
  wake: 2000,
  title: 160,
  newWorkspace: 160,
  userContent: 16000,
  channelInput: 16000,
  privateInput: 1048576,
};
it.each(Object.entries(limits))("validates raw UTF-16 for %s", (key, n) => {
  const field = key as keyof typeof limits;
  const schema = fieldSchema(field);
  expect(schema.maxLength).toBe(n);
  expect(() => checkField(field, "   ")).toThrow();
  for (const sample of ["中", "🙂", "e\u0301"]) {
    const value = sample.repeat(Math.floor(n / sample.length));
    for (const input of [
      value.slice(0, n - sample.length) + "a".repeat(sample.length - 1),
      value,
    ]) {
      expect(schema.parse(input)).toBe(input);
      expect(checkField(field, input)).toBe(input);
    }
    const oversized = value + " ";
    expect(schema.safeParse(oversized).success).toBe(false);
    expect(() => checkField(field, oversized)).toThrow(
      expect.objectContaining({
        code: "INPUT_TOO_LONG",
        field: field === "agentMessage" ? "message" : expect.any(String),
        accepted: false,
        actual: n + 1,
        limit: n,
      }),
    );
  }
});
it("rejects a partial result before delivery and keeps the original available", () => {
  const value = {
    messageId: "id",
    runId: "run",
    body: "中".repeat(32000) + "\n",
    artifacts: [{ id: "f", name: "file" }],
  };
  expect(() => loadResult(value, () => false, Infinity)).toThrow(/attachment/);
  expect(() => loadResult(value, () => true, 32000)).toThrow(/capacity/);
  expect(loadResult(value, () => true, Infinity)).toEqual(value);
});

it("negotiates before accepting a v2 message and exposes only asynchronous fields", async () => {
  const { executionInputs, parseAgentSend } = await import("../src/index.js");
  const peer = {
    version: 2,
    turns: true,
    completeResults: true,
    messageUnits: 8000,
  };
  const arg = {
    target: { type: "agent", id: "a" },
    message: "🙂".repeat(4000),
    priority: true,
  };
  expect(() => parseAgentSend({}, arg)).toThrow(/upgrade/i);
  expect(() => parseAgentSend(peer, { ...arg, response: "result" })).toThrow();
  expect(parseAgentSend(peer, arg)).toEqual(arg);
  expect(() =>
    parseAgentSend(peer, { ...arg, message: arg.message + " " }),
  ).toThrow(
    expect.objectContaining({
      code: "INPUT_TOO_LONG",
      field: "message",
      accepted: false,
      actual: 8001,
      limit: 8000,
    }),
  );
  expect(executionInputs.send_to_agent.shape.message.maxLength).toBe(8000);
  expect(executionInputs.wake_parent.shape.message.maxLength).toBe(2000);
});
