import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { fieldSchema } from "@entra/contracts";
import { completeTaskInput } from "./execution-runtime.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ExecutionContext } from "./execution-runtime.js";
import type { ExecutionDirectory } from "./execution-directory.js";

const brief = z
  .object({
    title: fieldSchema("title"),
    description: fieldSchema("description"),
    newWorkspace: fieldSchema("newWorkspace").trim().min(1),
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
    const approvalTools: string[] = [];
    if (ctx.wakes[0].source === "chat") {
      if (ctx.acknowledge) approvalTools.push("send_to_user");
      if (ctx.beforeBusiness && directory.canDispatch(ctx.wakes[0]))
        approvalTools.push("start_task");
    } else if (ctx.wakes[0].source === "resume" && ctx.results.length) {
      approvalTools.push("update_task");
    }
    return {
      approvalTools,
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

    const server = new McpServer({ name: "entra-execution", version: "2" });
    const invoke = (fn: () => unknown) => {
      if (
        grants.get(req.headers.authorization ?? "") !== ctx ||
        ctx.signal.aborted ||
        !directory.allows(ctx.wakes[0])
      )
        throw Error("Expired grant");
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(fn() ?? { accepted: true }),
          },
        ],
      };
    };
    if (ctx.wakes[0].source === "chat") {
      if (ctx.acknowledge)
        server.registerTool(
          "send_to_user",
          {
            description: "Acknowledge this request before dispatch.",
            inputSchema: z
              .object({
                kind: z.literal("ack"),
                content: fieldSchema("userContent"),
              })
              .strict(),
          },
          (args) => invoke(() => ctx.acknowledge!(args.content)),
        );
      if (ctx.beforeBusiness && directory.canDispatch(ctx.wakes[0]))
        server.registerTool(
          "start_task",
          {
            description:
              "Assign work in a new private workspace after acknowledgement.",
            inputSchema: brief,
          },
          (args) =>
            invoke(() => {
              ctx.beforeBusiness!();
              return { taskId: dispatch(ctx, args) };
            }),
        );
    } else if (ctx.wakes[0].source === "resume" && ctx.results.length) {
      server.registerTool(
        "update_task",
        {
          description:
            "Deliver reviewed results with their current revision and message identifiers.",
          inputSchema: completeTaskInput,
        },
        (args) => invoke(() => ctx.updateTask(args)),
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.hijack();
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch {
      if (!reply.raw.headersSent) reply.raw.writeHead(500);
      reply.raw.end();
    } finally {
      await server.close();
    }
  });
}
