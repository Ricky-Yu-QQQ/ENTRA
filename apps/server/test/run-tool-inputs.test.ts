import { expect, it } from "vitest";
import { conditionalInputs, runSchemas } from "../src/local-run-tools.js";

it("keeps conditional checks separate from the MCP object definitions", () => {
  const { start_task: task } = conditionalInputs;
  const report = runSchemas.wake_parent;
  expect(runSchemas.start_task.safeParse({}).success).toBe(true);
  for (const input of [{}, { taskId: "1" }, { taskId: "1", newWorkspace: "x", title: "x" },
    { title: "x", description: "y", threadId: "1", newWorkspace: "z" }, { title: "x", description: "y", channelSummary: "x" }])
    expect(task.safeParse(input).success).toBe(false);
  for (const input of [{ title: "x", description: "y" }, { taskId: "1", newWorkspace: "x" }, { taskId: "1", threadId: "t" }])
    expect(task.safeParse(input).success).toBe(true);
  expect(report.parse({ message: " done ", reason: "blocked" }).message).toBe(" done ");
  for (const input of [{ summary: "x" }, { message: " " }, { message: "x".repeat(2001) },
    { message: "x", channelSummary: "x".repeat(161) }, { message: "x", needsCoordination: true, needsUserInput: true }])
    expect(report.safeParse({reason:"blocked",...input}).success).toBe(false);
});

it("checks query, pagination, scope and task status before execution", () => {
  for (const label of ["history_search", "history_threads", "list_tasks"] as const) {
    const base = label === "history_search" ? { query: "x" } : {};
    expect(runSchemas[label].parse(base).limit).toBe(5);
    for (const limit of [0, 1, 12, 13, 1.5, "2"])
      expect(runSchemas[label].safeParse({ ...base, limit }).success).toBe(limit === 1 || limit === 12);
  }
  for (const query of [" ", "a", "a".repeat(300), "a".repeat(301)])
    expect(runSchemas.history_search.safeParse({ query }).success).toBe([1, 300].includes(query.trim().length));
  for (const key of ["before", "after"]) for (const n of [-1, 0, 4, 5])
    expect(runSchemas.history_read.safeParse({ messageId: "a", [key]: n }).success).toBe(n === 0 || n === 4);
  expect(runSchemas.history_search.safeParse({ query: "a", scope: "nope" }).success).toBe(false);
  expect(runSchemas.list_tasks.safeParse({ status: "nope" }).success).toBe(false);
});

it("counts schema errors and successful corrections without logging request content", async () => {
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { RunToolMetrics } = await import("../src/run-tool-metrics.js");
  const metrics = new RunToolMetrics();
  const respond = async (body: unknown, result: Record<string, unknown>) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    transport.send = async () => {};
    metrics.observe(transport, body);
    await transport.send({ jsonrpc: "2.0", id: 1, result });
  };
  const name = "wake_parent";
  await respond({ method: "tools/list" }, { tools: [{ name, inputSchema: { properties: {} } }] });
  const call = (args: object, isError: boolean) => respond({
    method: "tools/call", params: { name, arguments: args },
  }, { isError, content: [] });
  await call({ summary: "private" }, true);
  await call({}, true);
  await call({ reason:"blocked", message: "private" }, true);
  expect(metrics.summary("fixture")[0].corrected).toBe(0);
  await call({ reason:"blocked", message: "private" }, false);
  const summary = metrics.summary("fixture");
  expect(summary).toMatchObject([{ tool: name, first: 1, invalid: 1, repeated: 1, corrected: 1,
    empty: 1, hash: expect.stringMatching(/^[a-f0-9]{16}$/) }]);
  expect(JSON.stringify(summary)).not.toContain("private");
});

it("limits wake_parent to explicit handoffs in both workspace kinds", async () => {
  const { sessionPromptSections } = await import("../../../packages/core/src/run-prompt.js");
  const { wakeExample } = await import("../src/local-run-tools.js");
  const agent = { memoryScopes: [], skillScopes: [] } as unknown as Parameters<typeof sessionPromptSections>[0];
  for (const kind of ["side", "task"] as const) {
    const instruction = sessionPromptSections(agent, true, kind)[0].text;
    expect(instruction).toContain("only the final reply");
    expect(instruction).toContain("blocked");
    expect(instruction).toContain("needs_decision");
  }
  expect(wakeExample).toContain("blockers");
  expect(wakeExample).toContain("ends the turn");
});

it("rejects an overlong brief before trimming in MCP",()=>{
 const input={title:"ok",description:"中".repeat(4000)+" "}
 expect(conditionalInputs.start_task.safeParse(input).success).toBe(false)
 expect(conditionalInputs.start_task.safeParse({...input,description:input.description.trim()}).success).toBe(true)
})

it("versions only stable tool definitions and freezes each mounted inventory", async ()=>{
 const {RunToolMetrics}=await import("../src/run-tool-metrics.js");
 const tools=[{name:"alpha",description:"One",inputSchema:{type:"object"}},{name:"beta",description:"Two",inputSchema:{}}];
 const m=new RunToolMetrics();
 const first=m.catalog(tools);
 const second=m.catalog([...tools].reverse());
 expect(second).toEqual(first);
 expect(first.toolCatalogVersion).toMatch(/^[0-9a-f]{64}$/);
 expect(new RunToolMetrics().catalog([...tools].reverse()).toolCatalogVersion).toBe(first.toolCatalogVersion);
 expect(new RunToolMetrics().catalog([{...tools[0],description:"Changed"}]).toolCatalogVersion).not.toBe(first.toolCatalogVersion);
 expect(m.catalog([]).tools).toEqual(tools);
});
