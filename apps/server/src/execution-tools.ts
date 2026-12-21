import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executionInputs, fieldSchema } from "@entra/contracts";
import { z } from "zod";
import { start, type ExecutionContext } from "./execution-runtime.js";

// One server per authenticated v2 attempt. No legacy tool registration here.
export function executionServer(ctx: ExecutionContext) {
  const server = new McpServer({ name: "entra-execution", version: "2" });
  const reply = (value: unknown) => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value ?? { accepted: true }),
      },
    ],
  });
  if (ctx.wake_parent) {
    server.registerTool(
      "wake_parent",
      {
        description:
          "End this turn only when your parent must decide, remove a blocker or contact another agent. Include evidence and the next step. Use normal approval, waits and final answers otherwise.",
        inputSchema: executionInputs.wake_parent,
      },
      (args) => reply({ receipt: ctx.wake_parent!(args) }),
    );
    return server;
  }
  if (ctx.acknowledge)
    server.registerTool(
      "send_to_user",
      {
        description:
          "Acknowledge your scope and next step in the original conversation before work. Wait for acceptance.",
        inputSchema: z
          .object({
            kind: z.literal("ack"),
            content: fieldSchema("userContent"),
          })
          .strict(),
      },
      (args) => reply({ status: ctx.acknowledge!(args.content) }),
    );
  if (ctx.send_to_agent)
    server.registerTool(
      "send_to_agent",
      {
        description:
          "Send an independent message. Priority wakes the agent. Use replyTo for a private answer. Acceptance confirms delivery only. Do not wait or resend automatically.",
        inputSchema: executionInputs.send_to_agent,
      },
      async (args) => reply(await ctx.send_to_agent!(args)),
    );
  server.registerTool(
    "start_task",
    {
      description:
        "Start your own work in an authorized workspace. Identify the original request if ambiguous.",
      inputSchema: start,
    },
    (args) => reply({ taskId: ctx.startTask(args) }),
  );
  const id = z.string().min(1).max(193),
    revision = z.number().int().positive();
  server.registerTool(
    "task_status",
    {
      description: "Check an authorized task in this conversation.",
      inputSchema: z.object({ taskId: id }).strict(),
    },
    (args) => reply(ctx.status(args.taskId)),
  );
  server.registerTool(
    "update_task",
    {
      description:
        "Revise or resume with message, taskId and revision. Resume also needs the handoff runId. Cancel by taskId and revision. Complete reviewed results with body and, for a peer, the accepted reply receipt.",
      inputSchema: z
        .object({
          action: z.enum(["revise", "resume", "cancel", "complete"]),
          taskId: id.optional(),
          revision: revision.optional(),
          message: fieldSchema("update").optional(),
          runId: id.optional(),
          body: fieldSchema("userContent").optional(),
          receipt: z.string().uuid().optional(),
          results: z
            .array(z.object({ taskId: id, revision, messageId: id }).strict())
            .optional(),
        })
        .strict(),
    },
    (args) => reply(ctx.updateTask(args)),
  );
  return server;
}
