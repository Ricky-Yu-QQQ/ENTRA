import { acceptExecution } from "./execution.js";
import { z } from "zod";

// Count the original UTF-16 code units before any normalization.
export const inputLimits = {
  agentMessage: ["message", 8000],
  description: ["description", 4000],
  update: ["message", 4000],
  workspaceMessage: ["message", 4000],
  wake: ["message", 2000],
  title: ["title", 160],
  newWorkspace: ["newWorkspace", 160],
  userContent: ["content", 16000],
  channelInput: ["content", 16000],
  privateInput: ["content", 1048576],
} as const;
type Field = keyof typeof inputLimits;
export function fieldSchema(key: Field) {
  const [field, limit] = inputLimits[key];
  return z
    .string({
      errorMap(issue, context) {
        if (issue.code === "too_big" && typeof context.data === "string")
          return {
            message: JSON.stringify({
              code: "INPUT_TOO_LONG",
              field,
              actual: context.data.length,
              limit,
              accepted: false,
            }),
          };
        return { message: context.defaultError };
      },
    })
    .min(1)
    .max(limit)
    .regex(/\S/)
    .describe("At most " + limit + " UTF-16 code units.");
}
export function checkField(key: Field, value: string) {
  const [field, limit] = inputLimits[key];
  if (value.length > limit)
    throw Object.assign(
      new RangeError(
        field + " has " + value.length + " UTF-16 units, limit " + limit,
      ),
      {
        code: "INPUT_TOO_LONG",
        field,
        actual: value.length,
        limit,
        accepted: false,
      },
    );
  return fieldSchema(key).parse(value);
}
export const CompleteResultSchema = z
  .object({
    messageId: z.string().min(1),
    runId: z.string().min(1),
    body: z.string(),
    artifacts: z.array(
      z.object({ id: z.string().min(1), name: z.string() }).strict(),
    ),
  })
  .strict();
export type CompleteResult = z.infer<typeof CompleteResultSchema>;

// A transport limit is applied to the serialized payload, never to a preview.
export function loadResult(
  value: CompleteResult,
  canRead: (id: string) => boolean,
  maxBytes: number,
) {
  const result = CompleteResultSchema.parse(value);
  if (!result.artifacts.every((file) => canRead(file.id)))
    throw Error("Unavailable attachment for " + result.messageId);
  if (
    !(new TextEncoder().encode(JSON.stringify(result)).byteLength <= maxBytes)
  )
    throw Error("Insufficient capacity for " + result.messageId);
  return result;
}

// Advertise these only on the v2 route. A v1 reply still owns its original receipt.
const id = z.string().trim().min(1).max(193);
export const executionInputs = {
  send_to_agent: z
    .object({
      target: z.object({ type: z.enum(["agent", "channel"]), id }).strict(),
      message: fieldSchema("agentMessage"),
      priority: z.boolean(),
      urgency: z.enum(["note","normal","immediate"]).optional(),
      artifactIds: z.array(z.string().uuid()).max(4).optional(),
      replyTo: z.string().uuid().optional(),
      requestId: z.string().uuid().optional(),
    })
    .strict(),
  wake_parent: z
    .object({
      reason: z.enum(["needs_decision", "blocked", "contact_agent"]),
      message: fieldSchema("wake"),
    })
    .strict(),
  update_task: z
    .object({ taskId: id, urgency:z.enum(["normal","immediate"]).optional(), message: fieldSchema("update") })
    .strict(),
  message_workspace: z
    .object({
      threadId: id,
      taskId: id.optional(),
      urgency:z.enum(["normal","immediate"]).optional(), message: fieldSchema("workspaceMessage"),
    })
    .strict(),
};
export function parseAgentSend(peer: unknown, raw: unknown) {
  acceptExecution(peer);
  if (
    raw &&
    typeof raw === "object" &&
    "message" in raw &&
    typeof raw.message === "string"
  )
    checkField("agentMessage", raw.message);
  return executionInputs.send_to_agent.parse(raw);
}
