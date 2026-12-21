import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ExecutionContext } from "./execution-runtime.js";
import type { ExecutionDirectory } from "./execution-directory.js";

const call = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.literal("tools/call"),
  params: z.object({ name: z.string(), arguments: z.unknown() }),
});
const brief = z
  .object({
    title: z.string().trim().min(1),
    description: z.string().min(1),
    newWorkspace: z.string().trim().min(1),
  })
  .strict();
export const toolPath = "/api/execution/tools";
export function executionTools(
  app: FastifyInstance,
  directory: ExecutionDirectory,
  dispatch: (ctx: ExecutionContext, input: z.infer<typeof brief>) => string,
) {
  const grants = new Map<string, ExecutionContext>();
  directory.mount = (ctx) => {
    const address = app.server.address();
    if (
      !address ||
      typeof address === "string" ||
      address.address !== "127.0.0.1"
    )
      throw Error("No isolated listener");
    const token = "Bearer " + randomUUID();
    grants.set(token, ctx);
    return {
      server: {
        name: "entra",
        type: "http" as const,
        url: "http://127.0.0.1:" + address.port + toolPath,
        headers: [
          { name: "authorization", value: token },
          { name: "x-entra-execution", value: "2" },
        ],
      },
      close: () => grants.delete(token),
    };
  };
  app.post(toolPath, async (req, reply) => {
    const ctx = grants.get(req.headers.authorization ?? "");
    if (!ctx || ctx.signal.aborted || !directory.allows(ctx.wakes[0]))
      return reply.code(401).send();
    const input = call.safeParse(req.body);
    if (!input.success) return reply.code(400).send();
    const { name, arguments: args } = input.data.params;
    const base = { jsonrpc: "2.0", id: input.data.id };
    try {
      let value: unknown;
      if (
        ctx.wakes[0].source === "chat" &&
        name === "send_to_user" &&
        ctx.acknowledge
      ) {
        const ack = z
          .object({ kind: z.literal("ack"), content: z.string().min(1) })
          .strict()
          .parse(args);
        value = ctx.acknowledge(ack.content);
      } else if (
        ctx.wakes[0].source === "chat" &&
        name === "start_task" &&
        ctx.beforeBusiness
      ) {
        ctx.beforeBusiness();
        value = dispatch(ctx, brief.parse(args));
      } else if (
        ctx.wakes[0].source === "resume" &&
        name === "update_task" &&
        ctx.results.length &&
        z.object({ action: z.literal("complete") }).safeParse(args).success
      ) {
        value = ctx.updateTask(args);
      } else return reply.code(403).send();
      return {
        ...base,
        result: { content: [{ type: "text", text: JSON.stringify(value) }] },
      };
    } catch {
      return {
        ...base,
        error: { code: -32000, message: "Task operation declined" },
      };
    }
  });
}
