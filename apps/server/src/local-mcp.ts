import { randomBytes } from "node:crypto";
import type { MemoryService, SkillEngine } from "@entra/cognition";
import type { RunMcpContext } from "@entra/core";
import type { AcpMcpServer } from "@entra/providers";
import type { EntraDatabase } from "@entra/storage";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyRequest } from "fastify";
import { connectorHandledTools } from "./connector-tools.js";
import type { ConnectorService } from "./connectors.js";
import { RunToolMetrics } from "./run-tool-metrics.js";
import { createRunToolServer } from "./local-run-tools.js";
import type { PlanningRunTools } from "./local-planning-tools.js";
import type { WorkspaceDelegations } from "./workspace-delegations.js";

type RunTools = RunMcpContext & { waits?: import("./background-waits.js").BackgroundWaits; workspace?: WorkspaceDelegations; planning?: PlanningRunTools };
export type LocalRunMcpContext = RunTools & { metrics?: RunToolMetrics; connectorWrites: Map<string, Promise<unknown>> };

export class LocalRunMcp {
  private readonly listener = Fastify({ bodyLimit: 32 * 1024, requestTimeout: 15_000, forceCloseConnections: true });
  private readonly runs = new Map<string, LocalRunMcpContext>();
  private origin?: string;

  constructor(private readonly database: EntraDatabase, memories: MemoryService, skills: SkillEngine, connectors?: ConnectorService,
    private readonly report?: (rows: ReturnType<RunToolMetrics["summary"]>) => void, artifacts?: import("@entra/core").RunArtifacts) {
    database.sqlite.exec(`CREATE TABLE IF NOT EXISTS tool_catalogs(
      run_id TEXT PRIMARY KEY, version TEXT NOT NULL, bytes INTEGER NOT NULL)`);
    this.listener.route({
      method: ["GET", "POST", "DELETE"], url: "/mcp",
      onRequest: async (request, reply) => {
        const origin = request.headers.origin;
        if (!this.origin || request.headers.host !== new URL(this.origin).host || (origin && origin !== this.origin)) {
          return reply.code(403).send();
        }
        if (!this.authorize(request)) return reply.code(401).header("WWW-Authenticate", "Bearer").send();
      },
      handler: async (request, reply) => {
        // Body parsing can yield while the run is being cancelled or its authorization changes.
        const context = this.authorize(request);
        if (!context) return reply.code(401).header("WWW-Authenticate", "Bearer").send();
        if (request.method !== "POST") return reply.code(405).header("Allow", "POST").send();

        const server = createRunToolServer(context, database, memories, skills, connectors, artifacts);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        reply.hijack();
        try {
          context.metrics?.observe(transport, request.body);
          await server.connect(transport);
          await transport.handleRequest(request.raw, reply.raw, request.body);
        } catch {
          if (!reply.raw.headersSent) reply.raw.writeHead(500);
          reply.raw.end();
        } finally {
          await server.close();
        }
      },
    });
  }

  async listen(): Promise<void> {
    this.origin = await this.listener.listen({ host: "127.0.0.1", port: 0 });
  }

  mount(context: RunTools) {
    if (!this.origin) throw new Error("The ENTRA MCP listener is unavailable.");
    const token = randomBytes(32).toString("base64url");
    const metrics = new RunToolMetrics((version,bytes) => {
      this.database.sqlite.prepare("INSERT OR REPLACE INTO tool_catalogs VALUES(?,?,?)")
        .run(context.run.id,version,bytes);
    });
    this.runs.set(token, { ...context, metrics, connectorWrites: new Map(),
      authorize: (call) => this.runs.has(token) && context.authorize(call) });
    const server: AcpMcpServer = {
      name: "entra", type: "http", optional: true, url: `${this.origin}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      currentChannelReply: !!context.channelTools,
      approvalHandledTools: ["forget_memory", "start_background", ...connectorHandledTools],
    };
    return { server, revoke: () => {
      if (!this.runs.delete(token)) return;
      const rows = metrics.summary(context.run.providerId);
      if (rows.length) this.report?.(rows);
    } };
  }

  async close(): Promise<void> {
    this.runs.clear();
    this.origin = undefined;
    await this.listener.close();
  }

  private authorize(request: FastifyRequest): LocalRunMcpContext | undefined {
    const token = request.headers.authorization?.match(/^Bearer ([\w-]{43})$/u)?.[1];
    const context = token ? this.runs.get(token) : undefined;
    return context?.authorize(false) ? context : undefined;
  }
}
