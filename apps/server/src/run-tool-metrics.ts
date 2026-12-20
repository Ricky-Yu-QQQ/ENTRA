import { createHash } from "node:crypto";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import serverPackage from "../package.json" with { type: "json" };
import { conditionalInputs, runSchemas, taskExample, progressExample } from "./local-run-tools.js";

type Tool = keyof typeof runSchemas;
type Counts = { first: number; invalid: number; repeated: number; corrected: number; empty: number; hash?: string };
export class RunToolMetrics {
  private readonly totals = new Map<Tool, Counts>();
  private readonly failures = new Map<Tool, number>();
  private counts(tool: Tool) {
    const value = this.totals.get(tool) ?? { first: 0, invalid: 0, repeated: 0, corrected: 0, empty: 0 };
    this.totals.set(tool, value);
    return value;
  }

  // Per-run, same-tool correlation only. Never retain arguments, MCP IDs or error messages.
  observe(transport: StreamableHTTPServerTransport, body: unknown) {
    if (!body || typeof body !== "object" || !("method" in body)) return;
    const send = transport.send.bind(transport);
    if (body.method === "tools/list") {
      transport.send = (out, options) => {
        if ("result" in out && Array.isArray(out.result.tools)) for (const item of out.result.tools) {
          if (!Object.hasOwn(runSchemas, item.name)) continue;
          const total = this.counts(item.name);
          total.hash = createHash("sha256").update(JSON.stringify(item.inputSchema)).digest("hex").slice(0, 16);
          if (!Object.keys(item.inputSchema.properties ?? {}).length) total.empty++;
        }
        return send(out, options);
      };
      return;
    }
    if (body.method !== "tools/call" || !("params" in body)) return;
    const params = body.params;
    if (!params || typeof params !== "object" || !("name" in params) ||
        typeof params.name !== "string" || !Object.hasOwn(runSchemas, params.name)) return;
    const tool = params.name as Tool;
    const schema = tool === "start_task" || tool === "report_workspace_progress" ? conditionalInputs[tool] : runSchemas[tool];
    const valid = schema.safeParse("arguments" in params ? params.arguments : {}).success;
    const now = performance.now();
    const previous = this.failures.get(tool);
    const retry = previous !== undefined && now - previous <= 60000;
    const total = this.counts(tool);
    if (!retry) total.first++;
    if (!valid) {
      if (retry) total.repeated++;
      else { total.invalid++; this.failures.set(tool, now); }
    }
    transport.send = (out, options) => {
      if ("result" in out && !out.result.isError && valid && retry && this.failures.get(tool) === previous) {
        total.corrected++;
        this.failures.delete(tool);
      }
      if (!valid && "result" in out && out.result.isError && Array.isArray(out.result.content)) {
        const example = tool === "start_task" ? taskExample : tool === "report_workspace_progress" ? progressExample : "";
        if (example && !out.result.content.some(part => part.text?.includes(example)))
          out.result.content.push({ type: "text", text: example });
      }
      return send(out, options);
    };
  }

  summary(client: string) {
    return [...this.totals].map(([tool, counts]) => ({ version: serverPackage.version, client, tool, ...counts }));
  }
}
