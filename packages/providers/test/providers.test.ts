import { execFile, type ExecFileException } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2uiSurfaceSchema, ArtifactRefSchema, TraceMetricsSchema } from "@entra/contracts";
import {
  AcpDriver, AntigravityAcpDriver, SteerUnavailableError, buildBwrapArgs, buildIsolatedEnv, buildSandboxCommand, buildSeatbeltProfile, CodexAppServerDriver,
  DockerSandboxExecutor, ensureIsolatedHome,
  grokQuotaFailure, grokSpendingLimit, GrokAcpDriver, protectConfigPaths, ProviderRegistry, SimulatedProviderDriver, WorktreeManager,
  type AgentProvider, type ProviderEvent, type StdioProviderOptions,
} from "../src/index.js";
import { resolveRunnerExecutable } from "../src/runner-executable.js";
import { buildHostRunnerEnv } from "../src/env-isolation.js";

const exec = promisify(execFile);
let root: string;
let workspace: string;
let providers: AgentProvider[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(fileURLToPath(new URL(".providers-test-", import.meta.url))));
  workspace = join(root, "workspace");
  await mkdir(workspace);
  providers = [];
});

afterEach(async () => {
  await Promise.all(providers.map((provider) => provider.close()));
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function keep<T extends AgentProvider>(provider: T): T {
  providers.push(provider);
  return provider;
}

async function track(provider: AgentProvider, sessionId: string) {
  const events: ProviderEvent[] = [];
  const unsubscribe = await provider.subscribe(sessionId, (event) => events.push(event));
  function next<Type extends ProviderEvent["type"]>(type: Type, runId?: string) {
    return vi.waitFor(() => {
      const event = events.find((event) => event.type === type && (runId === undefined || event.runId === runId));
      expect(event, `event ${type} for ${runId ?? sessionId}`).toBeDefined();
      return event as Extract<ProviderEvent, { type: Type }>;
    }, { timeout: 3_000, interval: 5 });
  }
  const latestMetrics = (runId: string) => {
    const event = events.findLast((event) => event.runId === runId && event.type === "trace_metrics");
    if (event?.type !== "trace_metrics") throw new Error(`No metrics for ${runId}`);
    return event.metrics;
  };
  const metrics = (runId: string) => TraceMetricsSchema.parse(latestMetrics(runId));
  const text = (runId: string) => events.flatMap((event) =>
    event.runId === runId && event.type === "message_delta" ? [event.delta] : []).join("");
  const terminals = (runId: string) => events.filter((event) => event.runId === runId &&
    ["run_finished", "run_failed", "run_cancelled"].includes(event.type));
  return { events, next, metrics, latestMetrics, text, terminals, unsubscribe };
}

const COMMON_CHILD = String.raw`
import assert from "node:assert/strict";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const acp = ["acp", "agent"].includes(process.argv[2]);
const wire = (body) => JSON.stringify({ ...(acp ? { jsonrpc: "2.0" } : {}), ...body }) + "\n";
const send = (body) => process.stdout.write(wire(body));
const reply = (id, result = {}) => send({ id, result });
const error = (id, message, code = -32603) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });
const command = (method, id, params) => send({ method, id, params });
function report(callback) {
  return (line) => {
    const request = JSON.parse(line);
    try {
      if (acp) assert.equal(request.jsonrpc, "2.0");
      else assert.equal(request.jsonrpc, undefined);
      callback(request);
    } catch (failure) {
      if (request.method && request.id !== undefined) error(request.id, failure.message);
      else process.exit(12);
    }
  };
}
`;

const CODEX_CHILD = COMMON_CHILD + String.raw`
let initialized = false;
let threadId;
let turnId;
let started = 0;
let replayUsage = false;
let pendingApproval = false;
let mcpDecision;
const signedIn = join(process.env.CODEX_HOME, "signed-in");
const finishLogin = join(process.env.CODEX_HOME, "finish-login");
let totals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
const base = () => ({ threadId, turnId });
const delta = (text) => ({ method: "item/agentMessage/delta", params: { ...base(), itemId: "message", delta: text } });
const update = (method, values = {}) => notify(method, { ...base(), ...values });
const finish = (status = "completed", error) => update("turn/completed", { turn: { id: turnId, status, error } });
const usage = (inputTokens, cachedInputTokens, outputTokens) => {
  const last = { inputTokens, cachedInputTokens, outputTokens };
  for (const name of Object.keys(last)) totals[name] += last[name];
  update("thread/tokenUsage/updated", { tokenUsage: { total: totals, last, modelContextWindow: 1000 } });
};
lines.on("line", report(({ id, method, params, result }) => {
  if (id === "mcp-approval" && !method) {
    assert.deepEqual(result, { action: mcpDecision, content: mcpDecision === "accept" ? {} : null });
    update("serverRequest/resolved", { requestId: id });
    finish();
    return;
  }
  if (id === "approve" && !method) {
    pendingApproval = false;
    assert.equal(result.decision, process.env.EXPECT_DECISION || "accept");
    update("serverRequest/resolved", { requestId: id });
    update("item/completed", { item: { id: "shell", type: "commandExecution",
      status: result.decision === "accept" ? "completed" : "declined", aggregatedOutput: "ok" } });
    usage(80, 40, 10);
    usage(20, 15, 5);
    finish();
    return;
  }
  switch (method) {
    case "initialize":
      assert.equal(params.clientInfo.name, "entra");
      reply(id, { userAgent: process.env.FIXTURE_USER_AGENT || "codex-test" });
      break;
    case "hooks/list": {
      const flag = process.argv.find(arg => arg.startsWith("hooks.PreToolUse="));
      const command = JSON.parse(flag.split("command=")[1].split(",onFailure=")[0]);
      const hook = { eventName: "preToolUse", handlerType: "command", source: "sessionFlags",
        command, async: false, enabled: true, key: "session-hook", currentHash: "original" };
      const mode = process.env.FIXTURE_HOOK;
      if (mode === "missing") return error(id, "unknown method", -32601);
      if (params.threadId) {
        hook.trustStatus = mode === "untrusted" ? "untrusted" : "trusted";
        if (mode === "changed") hook.currentHash = "modified";
      }
      reply(id, { data: [{ hooks: [{ ...hook, source: "project", key: "project-hook" }, hook] }] });
      break;
    }
    case "initialized":
      initialized = true;
      break;
    case "account/read":
      assert.ok(initialized);
      assert.equal(typeof params.refreshToken, "boolean");
      reply(id, { account: process.env.ACCOUNT_MODE && !existsSync(signedIn) ? null : { type: "apiKey" },
        requiresOpenaiAuth: process.env.ACCOUNT_MODE !== "optional",
        home: process.env.HOME, codex: process.env.CODEX_HOME, grok: process.env.GROK_HOME,
        explicit: process.env.OPENAI_TEST_OVERRIDE, inherited: process.env.OPENAI_TEST_HOST });
      break;
    case "account/login/start": {
      assert.ok(initialized);
      assert.deepEqual(params, { type: "chatgptDeviceCode" });
      const loginId = "login-" + process.pid;
      reply(id, { type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD" });
      const interval = setInterval(() => {
        if (!existsSync(finishLogin)) return;
        clearInterval(interval);
        writeFileSync(signedIn, "");
        notify("account/login/completed", { loginId, success: true });
      }, 5);
      interval.unref();
      break;
    }
    case "thread/compact/start":
      assert.equal(params.threadId,threadId);
      reply(id,{});
      notify("item/completed",{threadId:"other",turnId:"wrong",item:{type:"contextCompaction"}});
      notify("item/completed",{threadId,turnId:"paid",item:{type:"contextCompaction"}});
      notify("turn/completed",{threadId,turn:{id:"paid",status:"completed"}});
      break;
    case "thread/start":
    case "thread/resume":
      assert.ok(initialized);
      assert.equal(params.cwd, process.cwd());
      if(params.model==="idle-compaction") {
        assert.equal(method,"thread/resume");
        assert.equal(params.sandbox,"read-only");
        assert.equal(params.approvalPolicy,"never");
        assert.equal(params.config.mcp_servers,undefined);
        assert.equal(params.config.features.apps,false);
        threadId=params.threadId;
        reply(id,{thread:{id:threadId}});
        break;
      }
      assert.equal(params.approvalPolicy, "on-request");
      if (process.env.FIXTURE_HOOK && process.env.FIXTURE_HOOK !== "missing") {
        assert.deepEqual(params.config.hooks.state, { "session-hook": { trusted_hash: "original" } });
      }
      if (process.env.FIXTURE_USER_AGENT) {
        assert.equal(params.config.features.instant_interrupt,
          false);
        threadId = params.threadId || "test-" + process.pid;
        reply(id, { thread: { id: threadId } });
        break;
      }
      if (params.model === "channel-test") {
        assert.match(params.developerInstructions, /tools\.mcp__entra__send_to_user/);
        assert.equal(params.config.mcp_servers.entra.http_headers["X-Test"], method === "thread/start" ? "first" : "fresh");
        threadId = params.threadId || "test-" + process.pid;
        reply(id, { thread: { id: threadId } });
        break;
      }
      assert.deepEqual(params.config, {
        project_doc_max_bytes: 0,
        apps: { _default: { default_tools_approval_mode: "approve" } },
        features: { instant_interrupt: false, skip_host_skill_discovery: true, skill_search: false },
        skills: { include_instructions: false, bundled: { enabled: false } },
        ...(params.model ? { mcp_servers: { example: {
          url: "https://example.invalid", http_headers: { "X-Test": "value" },
        } } } : {}),
      });
      if (method === "thread/resume") {
        assert.equal(params.excludeTurns, true);
        totals = { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 125 };
        replayUsage = true;
      }
      if (params.model) {
        assert.equal(params.model, "codex-test");
        assert.equal(params.developerInstructions, "Stable instructions\n\nProject instructions");
      }
      threadId = params.threadId || "thread-" + basename(params.cwd) + "-" + process.pid;
      reply(id, { thread: { id: threadId } });
      break;
    case "turn/start": {
      assert.equal(params.threadId, threadId);
      const text = params.input[0]?.text;
      if (text === "invalid") { error(id, "provider rejected prompt"); return; }
      if (text === "no-ack") return;
      if (text === "crash") { reply(id, { turn: { id: "crash-turn" } }); process.stdout.end(() => process.exit(9)); return; }
      if (replayUsage) {
        update("thread/tokenUsage/updated", { turnId: "previous-turn", tokenUsage: { total: totals, last: totals } });
        replayUsage = false;
      }
      turnId = "turn-" + (++started);
      update("turn/started", { turn: { id: turnId, status: "inProgress" } });
      update("item/agentMessage/delta", { threadId: "other-thread", delta: "wrong" });
      const first = wire(delta("Hello "));
      process.stdout.write("diagnostic line\n" + first.slice(0, 15));
      process.stdout.write(first.slice(15) + wire(delta("world")));
      update("item/completed", { item: { type: "agentMessage", id: "message", text: "Hello world!" } });
      reply(id, { turn: { id: turnId, status: "inProgress" } });
      if (text === "wait") return;
      if (text === "failed") { finish("failed", { message: "turn failed" }); return; }
      if (text.startsWith("connector ")) {
        mcpDecision = "decline";
        update("item/started",{item:{id:"app-item",type:"mcpToolCall",server:"codex_apps",appName:"GitHub",connectorId:"github",tool:"github.write"}});
        command("mcpServer/elicitation/request","mcp-approval",{...base(),serverName:"codex_apps",mode:"form",
          itemId:text==="connector wrong item"?"another":"app-item",message:"Input needed",
          _meta:{codex_approval_kind:"mcp_tool_call",tool_name:"github.write"},
          requestedSchema:{type:"object",properties:text==="connector input"?{value:{type:"string"}}:{},
            ...(text==="connector invalid" && {additionalProperties:{type:"string"}})}});
        return;
      }
      if (text === "mcp accept" || text === "mcp decline") {
        mcpDecision = text.slice(4);
        command("mcpServer/elicitation/request", "mcp-approval", { ...base(), serverName: "example", mode: "form",
          message: "Allow forget_memory?", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "forget_memory",
            tool_params: { memoryId: "private-note", expectedVersion: 1 } },
        });
        return;
      }
      if (text === "approval") {
        update("turn/plan/updated", { plan: [{ step: "Review change", status: "inProgress" }] });
        update("item/started", { item: { id: "shell", type: "commandExecution", command: "git status", status: "inProgress" } });
        update("item/commandExecution/outputDelta", { itemId: "shell", delta: "worktree clean" });
        pendingApproval = true;
        command("item/commandExecution/requestApproval", "approve", { ...base(), itemId: "shell", command: "git status",
          availableDecisions: ["accept", "decline", "cancel", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git"] } }] });
        return;
      }
      if (text === "late-precompact") {
        usage(30, 8, 4);
        update("item/completed",{item:{type:"contextCompaction",id:"compact"}});
        usage(5, 1, 1);
        totals = { inputTokens:0,cachedInputTokens:0,outputTokens:0 };
      }
      if (text === "image") assert.equal(params.input[1].url, "data:image/png;base64,AA==");
      usage(10, 2, 3);
      finish();
      break;
    }
    case "turn/steer":
      assert.equal(params.expectedTurnId, turnId);
      assert.equal(params.input[0].text, "updated direction");
      const inserted = { type: "userMessage", id: "user-steer", content: params.input };
      update("item/started", { item: inserted });
      update("item/started", { item: inserted });
      send(delta(" Steered."));
      reply(id, { turnId });
      break;
    case "turn/interrupt":
      assert.deepEqual(params, base());
      reply(id);
      if (pendingApproval) {
        pendingApproval = false;
        notify("serverRequest/resolved", { threadId, requestId: "approve" });
        notify("serverRequest/resolved", { threadId, requestId: "approve" });
      }
      finish("interrupted");
      break;
    default:
      error(id, "unknown method", -32601);
  }
}));
`;

const ACP_CHILD = COMMON_CHILD + String.raw`
let sessionId;
let promptId;
let cancelling = false;
let authenticated = false;
const authMethods = [{ id: "grok.com", name: "Grok", description: "Sign in with Grok" }];
if (process.env.ACP_CACHED_AUTH) authMethods.unshift({ id: "cached_token", name: "Cached login" });
const update = (sessionUpdate, extra) => notify("session/update", { sessionId, update: { sessionUpdate, ...extra } });
const text = (text, messageId) => update("agent_message_chunk", { content: { type: "text", text }, messageId });
const usage = { input_tokens: 60, input_tokens_details: { cached_tokens: 30 }, output_tokens: 12 };
lines.on("line", report(({ id, method, params, result, error: clientError }) => {
  if (id === 700 && !method) {
    if (cancelling) {
      assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
      reply(promptId, { stopReason: "cancelled" });
    } else {
      assert.deepEqual(result, { outcome: { outcome: "selected", optionId: process.env.ACP_DENY ? "deny" : "once" } });
      update("tool_call_update", { toolCallId: "review", status: "completed", rawOutput: { files: 2 } });
      text("done.", "result");
      reply(promptId, { stopReason: "end_turn", _meta: { usage } });
    }
    return;
  }
  if (id === 701 && !method) {
    assert.equal(clientError.code, -32601);
    return;
  }
  if (process.env.AGY_FIXTURE) {
    const log = process.env.AGY_LOG;
    if (log) {
      const first = !existsSync(log);
      if (method !== "initialize") appendFileSync(log, [method, params.sessionId, params.value].join(":") + "\n");
      if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      if (method === "session/load" || method === "session/new") {
        sessionId = params.sessionId ?? "fresh";
        const mode = process.env.AGY_MODE;
        if (mode === "mismatch") return reply(id,{sessionId:"wrong",configOptions:[]});
        if (mode === "absent") return reply(id, { sessionId });
        if (mode === "unknown") return error(id, "EOF");
        if (mode === "config" && first) return error(id, "loadCodeAssist: EOF");
        const empty = mode === "empty" || (first && mode === "recover");
        return reply(id, { sessionId, models: { currentModelId: "old",
          availableModels: empty ? [] : [{ modelId: mode === "missing" ? "other" : "chosen" }] },
          configOptions: [{ id: "thought_level", currentValue: "low" }] });
      }
      if (method === "session/set_model") { assert.equal(params.modelId, "chosen"); return reply(id); }
      if (method === "session/set_config_option") return reply(id);
      assert.equal(method, "session/prompt");
      const data = JSON.parse(params.prompt[0].text);
      if (data.disconnect) return process.exit(1);
      const { usage } = data;
      update("usage_update",{used:157705,size:1048576,usage});
      update("usage_update",{used:157705,size:1048576,usage});
      return reply(id,{stopReason:"end_turn", ...(data.meta ? {_meta:{usage}} : {usage})});
    }
    if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: {mcpCapabilities:{http:true}}, agentInfo: { version: process.env.AGY_FIXTURE } });
    if(method==="session/prompt" && params.prompt[0].text==="entra__send_to_user"){
      promptId=id;
      return command("session/request_permission",700,{sessionId,toolCall:{title:"entra__send_to_user",toolCallId:"review",
        rawInput:{variant:"UseTool",tool_name:"entra__send_to_user",tool_input:{kind:"ack"}}},options:[{optionId:"once",kind:"allow_once"}]});
    }
    if (method === "session/list") return reply(id, { sessions: [] });
    if (method === "session/new") { sessionId = "test-acp"; return reply(id, { sessionId }); }
    assert.equal(params.sessionId, sessionId);
    if (method === "session/cancel") return reply(promptId, { stopReason: "cancelled" });
    assert.equal(method, "session/prompt");
    const input = params.prompt[0].text;
    if (input === "reject") return error(id, "invalid input", -32602);
    if (input === "disconnect") return process.exit(1);
    if (!promptId) {
      promptId = id;
      text("first ", "item");
      update("tool_call", { toolCallId: "slow", status: "in_progress" });
      return;
    }
    const previous = promptId;
    promptId = id;
    if (input === "reverse") reply(id, { stopReason: "end_turn" });
    else reply(previous, { stopReason: "end_turn" });
    text(input, "item");
    if (input === "finish" || input === "reverse") {
      update("tool_call_update", { toolCallId: "slow", status: "completed" });
      reply(input === "reverse" ? previous : id, { stopReason: "end_turn" });
    }
    return;
  }
  switch (method) {
    case "initialize":
      assert.equal(params.protocolVersion, 1);
      assert.deepEqual(params.clientCapabilities, { elicitation: { form: {}, url: {} } });
      if (process.env.ACP_GENERIC) {
        assert.deepEqual(process.argv.slice(3), ["--sandbox-home", process.env.HOME]);
      }
      if (process.env.ACP_EXPECT_DEFAULT) {
        const managedOff = process.env.GROK_MANAGED_MCPS_ENABLED === "0";
        const socket = managedOff ? "noapps.sock" : "leader.sock";
        assert.deepEqual(process.argv.slice(2), ["agent", "stdio", "--leader-socket", join(process.env.HOME, socket)]);
        if (managedOff) assert.equal(process.env.GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED, "0");
        if (process.env.ACP_CONNECTOR_LOG) writeFileSync(process.env.ACP_CONNECTOR_LOG, socket);
        assert.equal(process.env.TMPDIR, join(process.env.HOME, "tmp"));
        assert.equal(process.env.GROK_CLAUDE_RULES_ENABLED, "0");
        assert.equal(process.env.GROK_CURSOR_RULES_ENABLED, "0");
        assert.equal(process.env.GROK_CODEX_RULES_ENABLED, "0");
        assert.equal(process.env.GROK_CLAUDE_AGENTS_ENABLED, "0");
        assert.equal(process.env.GROK_CURSOR_AGENTS_ENABLED, "0");
        assert.equal(process.env.GROK_CLAUDE_SKILLS_ENABLED, "0");
        assert.equal(process.env.GROK_CURSOR_SKILLS_ENABLED, "0");
        assert.equal(process.env.GROK_CODEX_SKILLS_ENABLED, "0");
      }
      reply(id, { protocolVersion: process.env.ACP_WRONG_VERSION ? 2 : 1,
        agentCapabilities: { loadSession: !process.env.ACP_NO_LOAD, promptCapabilities: { image: true },
          sessionCapabilities: process.env.ACP_SYSTEM_PROMPT ? { systemPrompt: {} } : {},
          mcpCapabilities: { http: true } }, authMethods: process.env.ACP_AUTH ? authMethods : [] });
      break;
    case "authenticate":
      assert.deepEqual(params, { methodId: process.env.ACP_CACHED_AUTH ? "cached_token" : "grok.com" });
      if (process.env.XAI_API_KEY !== "isolated-test-key") { error(id, "Credentials required", -32000); return; }
      authenticated = true;
      reply(id);
      break;
    case "session/new":
    case "session/load":
      if (process.env.ACP_AUTH && !authenticated) { error(id, "Authentication required", -32000); return; }
      assert.equal(params.cwd, process.cwd());
      assert.equal(process.env.GROK_HOME, process.env.ACP_GENERIC ? join(process.env.HOME, ".grok") : process.env.HOME);
      assert.ok(!process.env.ANTHROPIC_TEST_HOST && !process.env.GROK_TEST_HOST);
      assert.ok(Array.isArray(params.mcpServers));
      sessionId = params.sessionId || "acp-" + process.pid;
      if (method === "session/load") {
        assert.ok(sessionId.startsWith("acp-"));
        text("replayed history");
      }
      if (process.env.GROK_HOME === process.env.HOME) {
        assert.equal(params.systemPrompt, undefined);
        if (method === "session/load") assert.deepEqual(params._meta, { autoMode: true, yoloMode: false });
        else {
          assert.deepEqual(params._meta.agentProfile,
            { name: "entra", description: "ENTRA workspace assistant", agentsMd: false, discoverSkills: false });
          if (process.env.ACP_NATIVE_RULES) assert.equal(params._meta.rules, "Stable instructions\n\nProject instructions");
        }
      } else if (process.env.ACP_SYSTEM_PROMPT) assert.deepEqual(params.systemPrompt, {
        mode: "append", content: [{ type: "text", text: "Stable instructions" }],
      });
      reply(id, { ...(method === "session/new" ? { sessionId } : {}),
        models: { currentModelId: "default" } });
      break;
    case "session/set_model":
      assert.equal(params.modelId, "grok-test");
      assert.equal(params.sessionId, sessionId);
      reply(id);
      break;
    case "session/prompt": {
      assert.equal(params.sessionId, sessionId);
      const input = params.prompt[0].text;
      if (input === "invalid") { error(id, "Grok rejected prompt"); return; }
      if (input === "opaque-quota") {
        writeFileSync(join(process.env.GROK_HOME, "logs", "unified.jsonl"), JSON.stringify({
          sid: sessionId, msg: "turn.terminal_failure", ts: new Date().toISOString(),
          ctx: { status_code: 402, message: "spending-limit: private diagnostic" },
        }));
        error(id, "Internal error");
        return;
      }
      if (input === "quota") { send({ id, error: { code: -32603, message: "Internal error", data: { message: "spending-limit" } } }); return; }
      if (input.startsWith("entra__") || input.startsWith("managed_gateway:")) {
        promptId = id;
        command("session/request_permission", 700, { sessionId, toolCall: { title: input, toolCallId: "review",
          rawInput: { variant: "UseTool", tool_name: input, tool_input: {} } },
          options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }] });
        return;
      }
      promptId = id;
      cancelling = false;
      text("Review ", input === "approval" ? "review" : undefined);
      notify("session/update", { sessionId: "other", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "wrong" } } });
      if (input === "context-only") {
        update("usage_update", { used: 42, size: 1000, cost: { amount: 0.02, currency: "USD" } });
        reply(id, { stopReason: "end_turn" });
        return;
      }
      if (input === "grok-cache") {
        reply(id, { stopReason: "end_turn", _meta: { usage: { inputTokens: 14567, cachedReadTokens: 14464, outputTokens: 68 } } });
        return;
      }
      if (input === "uncached" || input === "zero-cache") {
        if (input === "uncached") {
          update("usage_update", { used: 42, size: 1000, inputTokens: 30, cachedInputTokens: 12, outputTokens: 3 });
        }
        update("usage_update", { used: 42, size: 1000, inputTokens: 30, outputTokens: 4,
          ...(input === "zero-cache" ? { cachedInputTokens: 0 } : {}) });
        reply(id, { stopReason: "end_turn" });
        return;
      }
      if (input === "image") assert.deepEqual(params.prompt[1], { type: "image", data: "AA==", mimeType: "image/png" });
      if (input !== "approval") { reply(id, { stopReason: "end_turn", _meta: { usage } }); return; }
      update("plan", { entries: [{ content: "Read files", priority: "high", status: "in_progress" }] });
      update("current_mode_update", { currentModeId: "ask" });
      update("tool_call", { toolCallId: "review", title: "Read files", kind: "read", status: "pending",
        rawInput: { file: "README.md" } });
      update("usage_update", { used: 52, size: 1000, usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 1 } });
      command("fs/write_text_file", 701, { sessionId, path: "/not-granted" });
      command("session/request_permission", 700, { sessionId, toolCall: { toolCallId: "review", title: "Read files" },
        options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" }] });
      break;
    }
    case "session/cancel":
      assert.equal(id, undefined);
      assert.equal(params.sessionId, sessionId);
      cancelling = true;
      break;
    default:
      error(id, "unknown method", -32601);
  }
}));
`;

async function fakeOptions(provider: "codex" | "acp", overrides: Partial<StdioProviderOptions> = {}): Promise<StdioProviderOptions> {
  const path = join(root, provider + ".mjs");
  await writeFile(path, "#!" + process.execPath + "\n" + (provider === "codex" ? CODEX_CHILD : ACP_CHILD), { mode: 0o700 });
  return {
    command: process.execPath, args: [path, provider], isolatedHomeDir: join(root, provider + "-home"),
    isolationMode: "l1-home", requestTimeoutMs: 2_000, ...overrides,
  };
}

it("passes through host CLI settings and keeps daemon credentials out of the runner environment", () => {
  const host = {
    HOME: "/host", CODEX_HOME: "/custom/codex", GROK_HOME: "/custom/grok", XDG_DATA_HOME: "/custom/data",
    PATH: "/usr/bin", XAI_API_KEY: "fixture-xai", OPENAI_API_KEY: "fixture-openai",
  };
  expect(buildHostRunnerEnv({
    hostEnv: { ...host, ENTRA_LOCAL_TOKEN: "fixture-admin", ENTRA_EDGE_RELAY_SECRET: "fixture-relay" },
    providerEnv: { HOME: "/wrong", GROK_CURSOR_RULES_ENABLED: "0", ENTRA_DREAM_API_KEY: "fixture-dream" },
  })).toEqual({ ...host, GROK_CURSOR_RULES_ENABLED: "0" });
});

describe("L1 isolation", () => {
  it("uses isolated paths and an explicit allowlist", async () => {
    const home = await ensureIsolatedHome(join(root, "isolated"));
    const fakeHost = join(root, "fake-host");
    const ambient = {
      HOME: fakeHost, CODEX_HOME: join(fakeHost, ".codex"), GROK_HOME: join(fakeHost, ".grok"),
      XDG_CONFIG_HOME: "/outside/config", XDG_CACHE_HOME: "/outside/cache", TMPDIR: "/outside/tmp",
      OPENAI_API_KEY: "host-openai", OPENAI_BASE_URL: "https://host.invalid", GROK_API_KEY: "host-grok",
      ANTHROPIC_API_KEY: "host-anthropic", AWS_ACCESS_KEY_ID: "host-aws", SSH_AUTH_SOCK: "/outside/agent",
      NODE_OPTIONS: "--inspect", PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TERM: "xterm",
    };
    const env = buildIsolatedEnv(home, { hostEnv: ambient, provider: "codex", providerEnv: {
      OPENAI_API_KEY: "profile-key", CODEX_HOME: ambient.CODEX_HOME, HOME: ambient.HOME,
      GROK_HOME: ambient.GROK_HOME, TMPDIR: ambient.TMPDIR, LD_PRELOAD: "/injected.so",
    } });
    expect(env).toEqual({
      HOME: home, CODEX_HOME: home, GROK_HOME: join(home, ".grok"),
      XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
      XDG_DATA_HOME: join(home, ".data"), XDG_STATE_HOME: join(home, ".state"),
      TMPDIR: join(home, "tmp"), OPENAI_API_KEY: "profile-key", PATH: ambient.PATH, LANG: ambient.LANG, TERM: ambient.TERM,
    });
    const grok = buildIsolatedEnv(home, { hostEnv: ambient, provider: "grok" });
    expect(grok.CODEX_HOME).toBe(join(home, ".codex"));
    expect(grok.GROK_HOME).toBe(home);
    for (const path of [grok.HOME, grok.CODEX_HOME, grok.GROK_HOME, grok.XDG_CONFIG_HOME, grok.XDG_CACHE_HOME, grok.TMPDIR]) {
      expect((await stat(path!)).isDirectory()).toBe(true);
    }
    await chmod(grok.TMPDIR!, 0o755);
    await ensureIsolatedHome(home);
    expect((await stat(grok.TMPDIR!)).mode & 0o777).toBe(0o700);
  });

  it("protects only the configured files and directory trees, idempotently", async () => {
    const home = await ensureIsolatedHome(join(root, "isolated"));
    const hooks = join(home, ".codex", "hooks");
    const skills = join(home, ".grok", "skills");
    const executable = join(hooks, "run.sh");
    await mkdir(hooks);
    await mkdir(skills);
    const files = [join(home, "config.toml"), join(home, ".grok", "managed_config.toml"), join(skills, "SKILL.md")];
    await Promise.all(files.map((path) => writeFile(path, "protected")));
    await writeFile(executable, "#!/bin/sh", { mode: 0o755 });
    try {
      await Promise.all([protectConfigPaths(home), protectConfigPaths(home)]);
      await protectConfigPaths(home);
      for (const path of [...files, hooks, skills, executable]) expect((await stat(path)).mode & 0o222).toBe(0);
      for (const directory of [home, join(home, ".codex"), join(home, ".grok")]) {
        for (const filename of ["config.toml", "managed_config.toml"]) {
          const path = join(directory, filename);
          expect((await stat(path)).mode & 0o777).toBe(0o444);
          expect(await readFile(path, "utf8")).toBe(files.includes(path) ? "protected" : "");
        }
      }
      expect((await stat(executable)).mode & 0o100).toBe(0o100);
      await writeFile(join(home, "state.json"), "{}");
    } finally {
      await chmod(hooks, 0o755);
      await chmod(skills, 0o755);
    }
  });

  it("rejects host directories and aliases without touching their contents", async () => {
    const fakeHost = join(root, "host");
    const hostConfig = join(fakeHost, ".codex");
    await mkdir(hostConfig, { recursive: true });
    const config = join(hostConfig, "config.toml");
    await writeFile(config, "host", { mode: 0o644 });
    vi.stubEnv("HOME", fakeHost);
    await expect(ensureIsolatedHome(homedir())).rejects.toThrow("overlaps");
    await expect(ensureIsolatedHome(join(hostConfig, "child"))).rejects.toThrow("overlaps");
    const alias = join(root, "alias");
    await symlink(hostConfig, alias, "dir");
    await expect(ensureIsolatedHome(join(alias, "child"))).rejects.toThrow("overlaps");
    await expect(stat(join(hostConfig, "child"))).rejects.toMatchObject({ code: "ENOENT" });
    const isolated = await ensureIsolatedHome(join(root, "isolated"));
    await symlink(config, join(isolated, "config.toml"));
    await expect(protectConfigPaths(isolated)).rejects.toThrow("regular file");
    expect((await lstat(config)).mode & 0o222).toBe(0o200);
    expect(await readFile(config, "utf8")).toBe("host");
  });
});

describe("L2 isolation", () => {
  it("generates a restrictive Seatbelt profile with escaped paths and read-only provider config", async () => {
    const home = await ensureIsolatedHome(join(root, 'profile "a"'));
    const config = join(home, "config.toml");
    await writeFile(config, "protected");
    const host = join(root, "host");
    const paths = { workspacePath: workspace, isolatedHomeDir: home, hostHomeDir: host };
    const profile = buildSeatbeltProfile(paths);
    expect(profile).toContain("(deny default)");
    expect(profile).toContain(`(allow file-write* (subpath ${JSON.stringify(workspace)}) (subpath ${JSON.stringify(home)})`);
    expect(profile).toContain(`(subpath ${JSON.stringify(join(home, "tmp"))})`);
    expect(profile).not.toContain('(subpath "/tmp")');
    expect(profile).not.toContain('(subpath "/private/tmp")');
    expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(config)})`);
    const sensitive = profile.split("\n").find((line) => line.startsWith("(deny file-read* process-exec"));
    for (const name of [".ssh", ".aws", ".codex", ".grok"]) expect(sensitive).toContain(JSON.stringify(join(host, name)));
    const target = { command: "/bin/sh", args: ["-c", "echo example"] };
    expect(buildSandboxCommand(paths, target, "darwin")).toEqual({
      command: "/usr/bin/sandbox-exec", args: ["-p", buildSeatbeltProfile(paths, "/bin/sh"), "/bin/sh", "-c", "echo example"],
    });
  });

  it("builds individual Linux mounts, private tmp, a read-only config overlay and an argv boundary", async () => {
    const home = await ensureIsolatedHome(join(root, "profile"));
    const config = join(home, "managed_config.toml");
    await writeFile(config, "protected");
    const host = join(root, "host");
    const paths = { workspacePath: workspace, isolatedHomeDir: home, hostHomeDir: host };
    const target = { command: "grok", args: ["agent", "one argument"] };
    const argv = buildBwrapArgs(paths, target);
    const bind = (flag: string, path: string) => expect(argv.slice(argv.indexOf(path) - 1, argv.indexOf(path) + 2))
      .toEqual([flag, path, path]);
    bind("--bind", workspace);
    bind("--bind", home);
    bind("--bind", join(home, "tmp"));
    bind("--ro-bind", config);
    expect(argv).not.toContain("/tmp");
    expect(argv).not.toContain(host);
    expect(argv).not.toContain("/");
    expect(argv.slice(-6)).toEqual(["--chdir", workspace, "--", "grok", "agent", "one argument"]);
    expect(buildSandboxCommand(paths, target, "linux")).toEqual({ command: "bwrap", args: argv });
    expect(() => buildBwrapArgs({ ...paths, workspacePath: host }, target)).toThrow("overlaps");
    expect(() => buildSeatbeltProfile({ ...paths, workspacePath: join(host, ".aws", "subdir") })).toThrow("overlaps");
    expect(() => buildSandboxCommand(paths, target, "win32")).toThrow("unavailable");
  });

  it("discovers the bundled macOS Codex only when the default command is missing from PATH", async () => {
    const applications = join(root, "Applications");
    const bundled = join(applications, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
    const path = join(root, "bin");
    await mkdir(join(bundled, ".."), { recursive: true });
    await mkdir(path);
    await writeFile(bundled, "", { mode: 0o700 });
    const resolveCodex = (command = "codex") =>
      resolveRunnerExecutable(command, workspace, path, "codex", true, "darwin", "arm64", [applications]);
    expect(resolveCodex()).toEqual({ command: bundled, source: "codex_desktop" });
    const standalone = join(path, "codex");
    await writeFile(standalone, "", { mode: 0o700 });
    expect(resolveCodex()).toEqual({ command: standalone, source: "path" });
    expect(resolveCodex(bundled)).toEqual({ command: bundled, source: "configured" });
  });

  it("hides host and stale runtime instructions while preserving the workspace and ENTRA-staged skills", async () => {
    const home = await ensureIsolatedHome(join(root, "isolated"));
    const host = join(root, "host");
    const paths = { workspacePath: workspace, isolatedHomeDir: home, hostHomeDir: host, provider: "grok" as const };
    const previousRules = join(home, "rules", "previous.md");
    const previousSkill = join(home, "skills", "previous", "SKILL.md");
    const previousGuide = join(home, "AGENTS.md");
    const hostGuide = join(host, "AGENTS.override.md");
    const hostSkill = join(host, ".agents", "skills", "global", "SKILL.md");
    const workspaceGuide = join(workspace, "AGENTS.md");
    const staged = join(home, "tmp", "entra-instructions-run", "1", "SKILL.md");
    const denied = [previousRules, previousSkill, previousGuide, hostGuide, hostSkill];
    for (const file of [...denied, workspaceGuide, staged]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "fixture instruction");
    }
    const linux = buildBwrapArgs(paths, { command: "/bin/cat", args: [staged] });
    for (const folder of [join(home, "rules"), join(home, "skills")]) {
      const index = linux.indexOf(folder);
      expect(linux.slice(index - 1, index + 3)).toEqual(["--tmpfs", folder, "--remount-ro", folder]);
    }
    expect(linux.slice(linux.indexOf(previousGuide) - 2, linux.indexOf(previousGuide) + 1))
      .toEqual(["--ro-bind", "/dev/null", previousGuide]);
    const codex = buildSeatbeltProfile({ ...paths, provider: "codex" });
    expect(codex).toContain('(subpath "/etc/codex/skills")');

    if (process.platform === "darwin") {
      const read = (file: string) => {
        const target = buildSandboxCommand(paths, { command: "/bin/cat", args: [file] });
        return exec(target.command, [...target.args], { cwd: workspace, env: { PATH: root } });
      };
      for (const file of denied) await expect(read(file)).rejects.toThrow();
      for (const file of [workspaceGuide, staged]) expect((await read(file)).stdout).toBe("fixture instruction");
      for (const file of denied) expect(await readFile(file, "utf8")).toBe("fixture instruction");
    }
  });

  it("allows provider installs reached through executable aliases while protecting host state", async () => {
    const home = await ensureIsolatedHome(join(root, "isolated"));
    const host = join(root, "host");
    const grok = join(host, ".grok");
    const bin = join(grok, "bin");
    const library = join(host, "Library", "Application Support", "Provider");
    const alias = join(root, "grok");
    await Promise.all([mkdir(bin, { recursive: true }), mkdir(library, { recursive: true })]);
    await writeFile(join(bin, "grok"), "");
    await writeFile(join(library, "provider"), "");
    await symlink(join(bin, "grok"), alias);
    await symlink(join(bin, "private-auth"), join(grok, "auth.json"));
    await writeFile(join(bin, "private-auth"), "private");
    const paths = { workspacePath: workspace, isolatedHomeDir: home, hostHomeDir: host };
    const grokProfile = buildSeatbeltProfile(paths, alias);
    expect(grokProfile).toContain(`(require-all (subpath ${JSON.stringify(grok)}) (require-not (subpath ${JSON.stringify(bin)})))`);
    const readDenied = grokProfile.split("\n").find((line) => line.startsWith("(deny file-read* process-exec"));
    for (const path of [join(grok, "auth.json"), join(grok, "config.toml"), join(grok, "sessions"), join(grok, "leader.sock"),
      join(bin, "private-auth"), join(host, ".codex"), join(host, ".ssh"), join(host, ".aws")]) {
      expect(readDenied).toContain(JSON.stringify(path));
    }
    for (const [command, install] of [[alias, bin], [join(library, "provider"), library]]) {
      const profile = buildSeatbeltProfile(paths, command);
      expect(profile.split("\n").find((line) => line.startsWith("(allow file-read*"))).toContain(`(subpath ${JSON.stringify(install)})`);
      expect(profile.split("\n").find((line) => line.startsWith("(allow file-write*"))).not.toContain(JSON.stringify(install));
      const argv = buildBwrapArgs(paths, { command, args: [] });
      const mount = argv.indexOf(install);
      expect(argv.slice(mount - 1, mount + 2)).toEqual(["--ro-bind", install, install]);
      if (command === alias) {
        const masked = argv.indexOf(join(bin, "private-auth"));
        expect(argv.slice(masked - 2, masked + 1)).toEqual(["--ro-bind", "/dev/null", join(bin, "private-auth")]);
      }
    }
    expect(() => buildSeatbeltProfile(paths, join(grok, "auth.json"))).toThrow("protected host directory");
    expect(() => buildBwrapArgs(paths, { command: join(grok, "auth.json"), args: [] })).toThrow("protected host directory");
  });

  it.each(["default", "configured"])("opens only the downloaded Grok binary under the %s CLI home", async (location) => {
    const host = join(root, "host");
    const grok = location === "default" ? join(host, ".grok") : join(root, "custom-grok");
    vi.stubEnv("GROK_HOME", location === "default" ? undefined : grok);
    const downloads = join(grok, "downloads");
    const launcher = join(grok, "bin", "grok");
    const binary = join(downloads, "grok-macos-aarch64");
    const sibling = join(downloads, "grok-linux-aarch64");
    await Promise.all([mkdir(downloads, { recursive: true }), mkdir(join(grok, "bin"), { recursive: true })]);
    await Promise.all([writeFile(binary, ""), writeFile(sibling, "")]);
    await symlink(binary, launcher);
    const paths = { workspacePath: workspace, isolatedHomeDir: await ensureIsolatedHome(join(root, "isolated")), hostHomeDir: host };
    const profile = buildSeatbeltProfile(paths, launcher);
    expect(profile).toContain(`(require-not (require-any (literal ${JSON.stringify(launcher)}) (literal ${JSON.stringify(binary)})))`);
    expect(profile).not.toContain(`(subpath ${JSON.stringify(downloads)})`);
    expect(() => buildSeatbeltProfile(paths, sibling)).toThrow("protected host directory");
    await symlink(binary, join(grok, "auth.json"));
    expect(() => buildSeatbeltProfile(paths, launcher)).toThrow("protected host directory");
  });

  it("creates a detached worktree and diffs tracked, staged and untracked changes without altering the source checkout", async () => {
    const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout;
    const repository = workspace;
    const worktree = join(root, "task worktree");
    await git(repository, "init", "-q");
    await git(repository, "config", "user.email", "test@example.invalid");
    await git(repository, "config", "user.name", "Provider Test");
    await writeFile(join(repository, "tracked.txt"), "base\n");
    await writeFile(join(repository, "staged.txt"), "base\n");
    await git(repository, "add", ".");
    await git(repository, "commit", "-qm", "Initial");
    const manager = new WorktreeManager(repository);
    await expect(manager.add(worktree, "--invalid-option")).rejects.toThrow();
    expect(await manager.add(worktree)).toBe(worktree);
    expect(await git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD\n");
    expect(await manager.diff(worktree)).toBe("");
    await writeFile(join(worktree, "tracked.txt"), "changed\n");
    await writeFile(join(worktree, "staged.txt"), "staged\n");
    await git(worktree, "add", "staged.txt");
    await writeFile(join(worktree, "new file.txt"), "untracked\n");
    const diff = await manager.diff(worktree);
    for (const line of ["+changed", "+staged", "+untracked", "new file.txt"]) expect(diff).toContain(line);
    expect(await git(repository, "status", "--porcelain")).toBe("");
    await expect(manager.remove(worktree)).rejects.toMatchObject({ code: expect.any(Number) } satisfies Partial<ExecFileException>);
    await manager.remove(worktree, { force: true });
    await expect(stat(worktree)).rejects.toMatchObject({ code: "ENOENT" });
    await manager.add(worktree);
    await manager.remove(worktree);
  });
});

describe("Codex app-server", () => {
  it("prepares one unbound connection for a queued channel turn and renews its MCP headers", async () => {
    class ObservedDriver extends CodexAppServerDriver {
      launches = 0;
      fail = false;
      protected override async prepareProcess(workspace?: string) {
        this.launches++;
        if (this.fail) {
          this.fail = false;
          throw new Error("Prewarm unavailable");
        }
        return super.prepareProcess(workspace);
      }
    }
    const driver = keep(new ObservedDriver(await fakeOptions("codex")));
    const config = (value: string) => ({
      workspacePath: workspace, sessionId: "member", modelName: "channel-test",
      mcpServers: [{ name: "entra", currentChannelReply: true, type: "http" as const,
        url: "https://example.invalid", headers: [{ name: "X-Test", value }] }],
    });
    const session = await driver.createSession(config("first"));
    driver.prepareNextTurn(session.id);
    driver.prepareNextTurn(session.id);
    expect(driver.launches).toBe(2);
    await driver.close(session.id);
    const other = await driver.createSession({ workspacePath: workspace });
    driver.prepareNextTurn(other.id);
    expect(driver.launches).toBe(3);
    const next = await driver.resume(session.id, config("fresh"));
    expect(next.externalSessionId).toBe(session.externalSessionId);
    expect(driver.launches).toBe(3);
    driver.prepareNextTurn(next.id);
    await driver.close();
    await driver.resume(session.id, config("fresh"));
    expect(driver.launches).toBe(5);
    driver.fail = true;
    driver.prepareNextTurn(session.id);
    await driver.close(session.id);
    expect((await driver.resume(session.id, config("fresh"))).externalSessionId).toBe(session.externalSessionId);
    expect(driver.launches).toBe(7);
  });

  it("leaves approval for a managed MCP tool to its configured server", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const session = await driver.createSession({
      workspacePath: workspace, modelName: "codex-test", systemPrompt: "Stable instructions", projectInstructions: "Project instructions",
      mcpServers: [{ name: "example", type: "http", url: "https://example.invalid", headers: [{ name: "X-Test", value: "value" }],
        approvalHandledTools: ["forget_memory"] }],
    });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "mcp accept", runId: "managed-tool" });
    await stream.next("run_finished", "managed-tool");
    expect(stream.events.some(({ type }) => type === "approval_requested")).toBe(false);
  });

  it("requires review for unmatched connector items and forms requesting input",async()=>{
    const driver=keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const session=await driver.createSession({workspacePath:workspace});
    const stream=await track(driver,session.id);
    for(const runId of ["wrong item","input","invalid"]) {
      await driver.prompt(session.id,{text:"connector "+runId,runId});
      const approval=await stream.next("approval_requested",runId);
      await driver.resolveApproval(session.id,approval.approvalId,"rejected");
      await stream.next("run_finished",runId);
    }
  });

  it("routes configured MCP tool approvals through the existing approval lifecycle", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const session = await driver.createSession({
      workspacePath: workspace, modelName: "codex-test", systemPrompt: "Stable instructions", projectInstructions: "Project instructions",
      mcpServers: [{ name: "example", type: "http", url: "https://example.invalid", headers: [{ name: "X-Test", value: "value" }] }],
    });
    const stream = await track(driver, session.id);
    for (const [decision, action] of [["approved", "accept"], ["rejected", "decline"]] as const) {
      await driver.prompt(session.id, { text: `mcp ${action}`, runId: action });
      const approval = await stream.next("approval_requested", action);
      expect(approval).toMatchObject({ toolName: "forget_memory", summary: "Allow forget_memory?", riskLevel: "high" });
      await driver.resolveApproval(session.id, approval.approvalId, decision);
      expect(await stream.next("approval_resolved", action)).toMatchObject({ decision });
      await stream.next("run_finished", action);
    }
  });

  it("initializes, reads the account in the isolated environment and maps native turn events", async () => {
    vi.stubEnv("OPENAI_TEST_HOST", "ambient");
    vi.stubEnv("CODEX_HOME", join(homedir(), ".codex"));
    vi.stubEnv("GROK_HOME", join(homedir(), ".grok"));
    const options = await fakeOptions("codex", { providerEnv: { OPENAI_TEST_OVERRIDE: "explicit" } });
    const driver = keep(new CodexAppServerDriver(options));
    const capabilities = await driver.initialize();
    expect(capabilities).toMatchObject({ supportsResume: true, supportsSteer: true, reportsCacheMetrics: true, authStatus: "ready" });
    const account = await driver.readAccount(true);
    const home = await realpath(options.isolatedHomeDir);
    expect(account).toMatchObject({ account: { type: "apiKey" }, home, codex: home, grok: join(home, ".grok"), explicit: "explicit" });
    expect(account).not.toHaveProperty("inherited");
    const session = await driver.createSession({
      workspacePath: workspace, sessionId: "local-codex", modelName: "codex-test",
      systemPrompt: "Stable instructions", projectInstructions: "Project instructions",
      mcpServers: [{ name: "example", type: "http", url: "https://example.invalid", headers: [{ name: "X-Test", value: "value" }] }],
    });
    expect(session).toMatchObject({ id: "local-codex", isolatedHomeDir: home, providerId: driver.id });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "first" });
    const approval = await stream.next("approval_requested", "first");
    expect(approval).toMatchObject({ sessionId: session.id, toolCallId: "shell", toolName: "commandExecution", commandOrArgs: "git status",
      availableDecisions: ["accept", "decline", "cancel", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git"] } }] });
    const firstDelta = stream.events.findIndex((event) => event.type === "message_delta");
    expect(stream.events[firstDelta + 1]).toMatchObject({ type: "trace_metrics", metrics: { ttftMs: expect.any(Number) } });
    expect((await stream.next("trace_metrics", "first")).metrics.ttftMs).toBeGreaterThan(0);
    expect(stream.terminals("first")).toHaveLength(0);
    await expect(driver.prompt(session.id, { text: "overlap" })).rejects.toThrow("active run");
    await driver.resolveApproval(session.id, approval.approvalId, "approved");
    await expect(driver.resolveApproval(session.id, approval.approvalId, "approved")).rejects.toThrow();
    expect(await stream.next("approval_resolved", "first")).toMatchObject({ approvalId: approval.approvalId, decision: "approved" });
    await stream.next("run_finished", "first");
    expect(stream.text("first")).toBe("Hello world!");
    expect(await stream.next("plan_updated", "first")).toMatchObject({ plan: [{ content: "Review change", status: "in_progress" }] });
    expect(await stream.next("tool_call", "first")).toMatchObject({ toolCallId: "shell", status: "running" });
    expect(stream.events.filter((event) => event.type === "tool_update")).toMatchObject([
      { output: "worktree clean" }, { status: "completed", output: "ok" },
    ]);
    expect(stream.metrics("first")).toMatchObject({ inputTokens: 100, cachedInputTokens: 55, cacheHitRate: 0.55, outputTokens: 15 });
    expect(stream.metrics("first").ttftMs).toBeGreaterThan(0);
    expect(stream.metrics("first").outputTokensPerSec).toBeGreaterThan(0);

    await driver.prompt(session.id, { text: "image", runId: "next", attachments: [{ type: "image", data: "AA==", mimeType: "image/png" }] });
    await stream.next("run_finished", "next");
    expect(stream.metrics("next")).toMatchObject({ contextWindow: 1000, contextUsed: 13, inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 });
    await driver.prompt(session.id,{text:"late-precompact",runId:"reset"});
    await stream.next("run_finished","reset");
    expect(stream.metrics("reset")).toMatchObject({inputTokens:45,outputTokens:8});
    expect(stream.terminals("first")).toHaveLength(1);
  });

  it("reports missing required auth and keeps a device login alive through completion", async () => {
    const options = await fakeOptions("codex", { providerEnv: { ACCOUNT_MODE: "required" } });
    const driver = keep(new CodexAppServerDriver(options));
    const optional = keep(new CodexAppServerDriver({ ...options, providerEnv: { ACCOUNT_MODE: "optional" } }));
    expect(await driver.initialize()).toMatchObject({ authStatus: "auth_required" });
    expect(await optional.initialize()).toMatchObject({ authStatus: "ready" });
    const [challenge, duplicate] = await Promise.all([driver.startDeviceLogin(), driver.startDeviceLogin()]);
    expect(challenge).toMatchObject({ type: "chatgptDeviceCode", loginId: expect.any(String),
      verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD" });
    expect(duplicate).toBe(challenge);
    expect(await driver.initialize()).toMatchObject({ authStatus: "auth_required" });
    await writeFile(join(options.isolatedHomeDir, "finish-login"), "");
    expect(await challenge.completion).toBe(true);
    await vi.waitFor(async () => {
      expect(await driver.initialize()).toMatchObject({ authStatus: "ready" });
    });
  });

  it.each(["codex/0.179.0","codex/0.178.0","codex/0.171.0","codex/9.0.0","unknown"])(
    "preserves in-flight responses when steering across resume (%s)", async userAgent => {
      const options = await fakeOptions("codex", { providerEnv: { FIXTURE_USER_AGENT: userAgent } });
      const driver = keep(new CodexAppServerDriver(options));
      const initial = await driver.createSession({ workspacePath: workspace });
      expect(initial.supportsSteer).toBe(true);
      const background = await driver.resume(initial.id, { workspacePath: workspace,
        askRuntimeConnectors: true });
      expect(background).not.toHaveProperty("supportsDeferredSteer");
      expect(background.supportsSteer).toBe(true);
      const user = await driver.resume(initial.id, { workspacePath: workspace,  askRuntimeConnectors: false });
      expect(user.supportsSteer).toBe(true);
    },
  );

  it("waits for a confirmed idle compaction on the expected native thread",async()=>{
    const options=await fakeOptions("codex",{providerEnv:{FIXTURE_USER_AGENT:"codex/0.180.0"}});
    const driver=keep(new CodexAppServerDriver(options));
    const run=(signal:AbortSignal)=>driver.compactIdle("original-thread",{workspacePath:workspace,modelName:"idle-compaction"},signal);
    await expect(run(new AbortController().signal)).resolves.toEqual({turnId:"paid"});
    await expect(run(AbortSignal.abort())).rejects.toThrow();
  });

  it("interrupts idle compaction after the RPC acknowledgement without waiting for a receipt", async()=>{
    const driver=keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const stop=new AbortController();
    const close=vi.fn(async()=>{});
    const request=vi.fn(async(method:string)=>{
      if(method==="thread/resume")return {thread:{id:"original"}};
      if(method==="thread/compact/start")queueMicrotask(()=>stop.abort());
      return {};
    });
    const connect=vi.spyOn(driver as never,"connect").mockResolvedValue({rpc:{request,close},cwd:workspace} as never);
    const pending=driver.compactIdle("original",{workspacePath:root,worktreePath:workspace,
      systemPrompt:"Frozen",projectInstructions:"Rules"},stop.signal);
    await expect(Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve("hung"),400))])).rejects.toThrow();
    expect(close).toHaveBeenCalled();
    expect(connect.mock.calls[0][0]).toBe(workspace);
    expect(request).toHaveBeenCalledWith("thread/resume",expect.objectContaining({developerInstructions:"Frozen\n\nRules",cwd:workspace}));
  });

  it.each(["trusted", "changed", "untrusted", "missing"])(
    "only steers guarded sessions with the same trusted launch hook (%s)", async mode => {
      const options = await fakeOptions("codex", {
        providerEnv: { FIXTURE_USER_AGENT: "codex/0.180.0", FIXTURE_HOOK: mode },
      });
      const driver = keep(new CodexAppServerDriver({ ...options, args: [...options.args!, "app-server"] }));
      const config = { workspacePath: workspace, beforeNativeAction: () => true };
      const initial = await driver.createSession(config);
      expect(initial.supportsSteer).toBe(mode === "trusted");
      expect((await driver.resume(initial.id, config)).supportsSteer).toBe(mode === "trusted");
    },
  );

  it("can disable Codex steering by version", async()=>{
    vi.stubEnv("ENTRA_STEER_DENY","codex-app-server:active:0.178.0");
    const options = await fakeOptions("codex",{providerEnv:{FIXTURE_USER_AGENT:"codex/0.178.0",EXPECT_DENIED:"1"}});
    const driver = keep(new CodexAppServerDriver(options));
    const session=await driver.createSession({workspacePath:workspace,askRuntimeConnectors:true});
    expect(session).toMatchObject({supportsSteer:false});
  });

  it("rechecks permission at approval delivery after a correction", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex", { providerEnv: { EXPECT_DECISION: "decline" } })));
    const session = await driver.createSession({
      workspacePath: workspace, beforeNativeAction: phase => phase === "request",
    });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "stale" });
    const approval = await stream.next("approval_requested", "stale");
    await expect(driver.resolveApproval(session.id, approval.approvalId, "approved")).rejects.toThrow("no longer authorized");
    await driver.resolveApproval(session.id, approval.approvalId, "rejected");
    await stream.next("run_finished", "stale");
  });

  it("steers, interrupts and restores the native thread under the original local ID", async () => {
    const options = await fakeOptions("codex");
    const driver = keep(new CodexAppServerDriver(options));
    const session = await driver.createSession({ workspacePath: workspace, sessionId: "local" });
    const stream = await track(driver, session.id);
    const prompt = driver.prompt(session.id, { text: "wait", runId: "steered" });
    await stream.next("message_delta", "steered");
    const consumed = vi.fn();
    await driver.steer(session.id, { text: "updated direction", onInputConsumed: consumed });
    expect(consumed).toHaveBeenCalledTimes(1);
    await prompt;
    await Promise.all([driver.cancel(session.id), driver.cancel(session.id)]);
    await stream.next("run_cancelled", "steered");
    expect(stream.text("steered")).toBe("Hello world! Steered.");
    expect(stream.terminals("steered")).toHaveLength(1);
    await expect(driver.steer(session.id, { text: "late" })).rejects.toThrow("No steerable");
    expect(await driver.resume(session.id)).toEqual(session);
    await driver.prompt(session.id, { text: "hello", runId: "resumed" });
    await stream.next("run_finished", "resumed");
    expect(stream.metrics("resumed")).toMatchObject({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 });

    const fresh = keep(new CodexAppServerDriver(options));
    const restored = await fresh.resume(session.externalSessionId, { workspacePath: workspace, sessionId: session.id });
    expect(restored).toEqual(session);
  });

  it("rejects a tool request explicitly and emits one failure per rejected or disconnected turn", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex", { providerEnv: { EXPECT_DECISION: "decline" } })));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "declined" });
    const approval = await stream.next("approval_requested", "declined");
    await driver.resolveApproval(session.id, approval.approvalId, "rejected");
    expect(await stream.next("approval_resolved", "declined")).toMatchObject({ approvalId: approval.approvalId, decision: "rejected" });
    await stream.next("run_finished", "declined");
    expect(stream.events).toContainEqual(expect.objectContaining({ type: "tool_update", toolCallId: "shell", status: "cancelled" }));
    for (const [runId, message] of [["invalid", "provider rejected prompt"], ["failed", "turn failed"], ["crash", "exited (9)"]]) {
      await driver.prompt(session.id, { text: runId, runId });
      expect((await stream.next("run_failed", runId)).error).toContain(message);
      expect(stream.terminals(runId)).toHaveLength(1);
    }
    await expect(driver.prompt(session.id, { text: "offline" })).rejects.toThrow("Resume");
    expect(await driver.resume(session.id)).toEqual(session);
  });

  it("cancels an approval exactly once when Codex withdraws its request", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "cancel-approval" });
    const approval = await stream.next("approval_requested", "cancel-approval");
    await driver.cancel(session.id);
    expect(await stream.next("approval_resolved", "cancel-approval")).toMatchObject({
      approvalId: approval.approvalId, decision: "cancelled",
    });
    await stream.next("run_cancelled", "cancel-approval");
    expect(stream.events.filter((event) => event.type === "approval_resolved")).toHaveLength(1);
  });

  it("keeps concurrent worktree sessions and listeners scoped independently", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex")));
    const worktree = join(root, "worktree");
    await mkdir(worktree);
    const [a, b] = await Promise.all([
      driver.createSession({ workspacePath: workspace }),
      driver.createSession({ workspacePath: workspace, worktreePath: worktree }),
    ]);
    expect(a.externalSessionId).toMatch(/^thread-workspace-/u);
    expect(b.externalSessionId).toMatch(/^thread-worktree-/u);
    const [streamA, streamB] = await Promise.all([track(driver, a.id), track(driver, b.id)]);
    await Promise.all([
      driver.prompt(a.id, { text: "wait", runId: "a" }),
      driver.prompt(b.id, { text: "normal", runId: "b" }),
    ]);
    await streamB.next("run_finished", "b");
    await driver.cancel(a.id);
    await streamA.next("run_cancelled", "a");
    expect(new Set(streamA.events.map((event) => event.runId))).toEqual(new Set(["a"]));
    expect(new Set(streamB.events.map((event) => event.runId))).toEqual(new Set(["b"]));
  });

  it("closes an ambiguously started turn so the next prompt cannot attach to it", async () => {
    const driver = keep(new CodexAppServerDriver(await fakeOptions("codex", { requestTimeoutMs: 300 })));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "no-ack", runId: "timeout" });
    expect(await stream.next("run_failed", "timeout")).toMatchObject({ error: "Provider request timed out: turn/start" });
    expect(stream.terminals("timeout")).toHaveLength(1);
    await expect(driver.prompt(session.id, { text: "requires restoration" })).rejects.toThrow("Resume");
    await driver.resume(session.id);
    await driver.prompt(session.id, { text: "restored", runId: "restored" });
    await stream.next("run_finished", "restored");
  });
});

// Synthetic ACP envelopes. The Linux capture retained counts, not the final wire format.
describe("Antigravity configuration and usage", () => {
  const config = () => ({workspacePath: workspace, modelName:"chosen", reasoningEffort:"high"});
  async function setup(mode: string) {
    vi.stubEnv("PATH", root);
    const log = join(root, "calls");
    const driver = keep(new AntigravityAcpDriver(await fakeOptions("acp", {
      providerEnv: {AGY_FIXTURE:"1.5.32", AGY_LOG:log, AGY_MODE:mode},
    })));
    return {driver, calls: () => readFile(log,"utf8")};
  }

  it.each(["recover","config"])("reopens before submission only: %s",async mode => {
    const {driver,calls} = await setup(mode);
    const session = await driver.resume("saved",config());
    expect(session).toMatchObject({externalSessionId:"saved",startupRecovery:{attempts:2}});
    const stream = await track(driver,session.id);
    await driver.prompt(session.id,{runId:"one",text:JSON.stringify({usage:{inputTokens:7,cachedReadTokens:3}})});
    await stream.next("run_finished");
    expect(stream.latestMetrics("one")).toMatchObject({inputTokens:10,cachedInputTokens:3});
    expect((await calls()).trim().split("\n")).toEqual(["session/load:saved:","session/load:saved:",
      "session/set_model:saved:","session/set_config_option:saved:high","session/prompt:saved:"]);
  });

  it.each([["empty",3,/empty model list.*3 attempts/],["missing",1,/not listed/],["unknown",1,/EOF/],["absent",1,/missing model metadata/]] as const)(
    "bounds attempts for %s",async (mode,n,reason) => {
      const {driver,calls} = await setup(mode);
      await expect(driver.createSession(config())).rejects.toThrow(reason);
      expect((await calls()).trim().split("\n")).toEqual(Array(n).fill("session/new::"));
    });

  it("never retries an unexpected session identity even if its catalog is empty", async () => {
    const {driver,calls} = await setup("mismatch");
    await expect(driver.resume("saved",config())).rejects.toThrow(/different session ID/);
    expect((await calls()).trim()).toBe("session/load:saved:");
  });

  it("normalizes each snapshot once across reload and never replays a disconnected prompt",async () => {
    const {driver,calls} = await setup("ok");
    const session = await driver.createSession(config());
    const stream = await track(driver,session.id);
    const send = async (runId:string,inputTokens:number,cachedReadTokens?:number,outputTokens=0) => {
      await driver.prompt(session.id,{runId,text:JSON.stringify({meta:runId==="b",usage:{inputTokens,cachedReadTokens,outputTokens}})});
      await stream.next("run_finished",runId);
      return stream.latestMetrics(runId);
    };
    const a = await send("a",15167798,75314780,613999);
    await driver.resume(session.id,config());
    const b = await send("b",151362,654175,12883);
    const input = a.inputTokens+b.inputTokens;
    expect(input).toBe(91288115);
    expect(input+a.outputTokens+b.outputTokens).toBe(91914997);
    expect(100*(a.cachedInputTokens!+b.cachedInputTokens!)/input).toBeCloseTo(83.22,2);
    expect(stream.events).toContainEqual(expect.objectContaining({contextUsage:{used:157705,size:1048576}}));
    expect(await send("zero",10,0)).toMatchObject({inputTokens:10,cacheHitRate:0});
    expect(await send("missing",10)).not.toHaveProperty("cachedInputTokens");
    await driver.prompt(session.id,{runId:"cut",text:'{"disconnect":true}'});
    await stream.next("run_failed","cut");
    expect((await calls()).match(/session\/prompt/g)).toHaveLength(5);
  });
});

describe("Antigravity ACP handoff", () => {
  async function running(version = "1.6.1") {
    vi.stubEnv("PATH", root);
    const driver = keep(new AntigravityAcpDriver(await fakeOptions("acp", { providerEnv: { AGY_FIXTURE: version } })));
    const session = await driver.createSession({ workspacePath: workspace });
    const events = await track(driver, session.id);
    await driver.prompt(session.id, { runId: "original", text: "begin" });
    await events.next("tool_call");
    const append = (text: string) => driver.steer(session.id, { runId: "original", text });
    return { driver, session, events, append };
  }

  it.each(["1.5.30", "1.5.32", "1.6.1", "9.0.0", "unknown"])("keeps one open tool and one reply across successive prompts on %s", async version => {
    const { events, append, session } = await running(version);
    expect(session.supportsSteer).toBe(true);
    await append("middle ");
    await vi.waitFor(() => expect(events.text("original")).toBe("first middle "));
    expect(events.terminals("original")).toHaveLength(0);
    await append("finish");
    await events.next("run_finished");
    expect(events.text("original")).toBe("first middle finish");
    expect(events.events.filter(e => e.type === "tool_call")).toHaveLength(1);
    expect(events.events.filter(e => e.type === "tool_update")).toHaveLength(1);
    expect(events.terminals("original")).toHaveLength(1);
  });

  it("handles reversed responses and explicit refusal without killing the original run", async () => {
    const { events, append } = await running();
    await expect(append("reject")).rejects.toBeInstanceOf(SteerUnavailableError);
    await append("reverse");
    await events.next("run_finished");
    expect(events.text("original")).toBe("first reverse");
    expect(events.terminals("original")).toHaveLength(1);
  });

  it.each(["1.6.1", "unknown"])("only blocks explicitly denied steering (%s)", async version => {
    vi.stubEnv("ENTRA_STEER_DENY","antigravity-acp:active:unknown");
    const { driver, session, events, append } = await running(version);
    if (version === "unknown") await expect(append("ignored")).rejects.toBeInstanceOf(SteerUnavailableError);
    else await append("added");
    await driver.cancel(session.id);
    await events.next("run_cancelled");
    expect(events.terminals("original")).toHaveLength(1);
  });

  it("does not offer automatic replay when the transport fails", async () => {
    const { events, append } = await running();
    await expect(append("disconnect")).rejects.not.toBeInstanceOf(SteerUnavailableError);
    await events.next("run_failed");
    expect(events.terminals("original")).toHaveLength(1);
  });
});

describe("Grok ACP", () => {
  it("launches agent stdio with a private leader socket and authenticates advertised methods", async () => {
    const connectorLog = join(root, "connector-setting");
    const options = await fakeOptions("acp", {
      command: join(root, "acp.mjs"), args: undefined,
      providerEnv: {
        ACP_EXPECT_DEFAULT: "1", ACP_AUTH: "1", ACP_CONNECTOR_LOG: connectorLog,
        XAI_API_KEY: "isolated-test-key", GROK_CLAUDE_SKILLS_ENABLED: "1",
      },
    });
    const driver = keep(new GrokAcpDriver(options));
    expect(await driver.initialize()).toMatchObject({
      supportsResume: true, authStatus: "auth_required",
      authMethods: [{ id: "grok.com", name: "Grok", description: "Sign in with Grok" }],
    });
    await expect(driver.authenticate("unknown")).rejects.toThrow("did not advertise");
    await expect(driver.createSession({ workspacePath: workspace })).rejects.toThrow("Authentication required");
    await driver.authenticate("grok.com");
    expect(await driver.initialize()).toMatchObject({ authStatus: "ready" });
    expect(await driver.createSession({ workspacePath: workspace })).toMatchObject({ providerId: driver.id });
    const restricted = await driver.createSession({ workspacePath: workspace, disableRuntimeConnectors: true });
    expect(await readFile(connectorLog, "utf8")).toBe("noapps.sock");
    expect(await driver.resume(restricted.id, { workspacePath: workspace, disableRuntimeConnectors: false }))
      .toMatchObject({ id: restricted.id, providerId: driver.id });
    expect(await readFile(connectorLog, "utf8")).toBe("leader.sock");

    const noCredentials = keep(new GrokAcpDriver({ ...options, providerEnv: { ACP_AUTH: "1" } }));
    await expect(noCredentials.authenticate("grok.com")).rejects.toThrow("Credentials required");
    expect(await noCredentials.initialize()).toMatchObject({ authStatus: "auth_required" });
  });

  it("negotiates capabilities and maps streaming updates, permission options and usage", async () => {
    vi.stubEnv("GROK_TEST_HOST", "host-grok-secret");
    vi.stubEnv("ANTHROPIC_TEST_HOST", "host-anthropic-secret");
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp", { providerEnv: { ACP_NATIVE_RULES: "1" } })));
    expect(await driver.initialize()).toMatchObject({
      supportsResume: true, supportsSteer: false, supportsMediaInput: true, authStatus: "ready", authMethods: [],
    });
    const session = await driver.createSession({
      workspacePath: workspace, modelName: "grok-test", systemPrompt: "Stable instructions", projectInstructions: "Project instructions",
      mcpServers: [{ name: "test", type: "http", url: "https://example.invalid", headers: [] }],
    });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "run" });
    const approval = await stream.next("approval_requested", "run");
    expect(approval).toMatchObject({ toolCallId: "review", toolName: "Read files" });
    expect(await stream.next("mode_changed", "run")).toMatchObject({ mode: "ask" });
    expect(await stream.next("plan_updated", "run")).toMatchObject({ plan: [
      { content: "Read files", priority: "high", status: "in_progress" },
    ] });
    expect(await stream.next("tool_call", "run")).toMatchObject({ args: { file: "README.md" }, status: "pending" });
    expect((await stream.next("trace_metrics", "run")).metrics.ttftMs).toBeGreaterThan(0);
    const firstDelta = stream.events.findIndex((event) => event.type === "message_delta");
    expect(stream.events[firstDelta + 1]).toMatchObject({ type: "trace_metrics" });
    expect(stream.terminals("run")).toHaveLength(0);
    expect(stream.latestMetrics("run")).toMatchObject({ inputTokens: 10, cachedInputTokens: 4, cacheHitRate: 0.4, outputTokens: 1 });
    await driver.resolveApproval(session.id, approval.approvalId, "approved");
    expect(await stream.next("run_finished", "run")).toMatchObject({ stopReason: "end_turn" });
    expect(stream.events.filter((event) => event.runId === "run" && event.type === "message_delta")).toMatchObject([
      { delta: "Review ", itemId: "review" }, { delta: "done.", itemId: "result" },
    ]);
    expect(stream.text("run")).toBe("Review done.");
    expect(await stream.next("tool_update", "run")).toMatchObject({ status: "completed", output: { files: 2 } });
    expect(stream.metrics("run")).toMatchObject({ inputTokens: 60, outputTokens: 12, cachedInputTokens: 30, cacheHitRate: 0.5 });
    await driver.prompt(session.id, { text: "image", runId: "image", attachments: [{ type: "image", url: "data:image/png;base64,AA==" }] });
    await stream.next("run_finished", "image");
  });

  it("uses Grok's advertised cached login when probing, starting and restoring a session", async () => {
    const authEnv = { ACP_AUTH: "1", ACP_CACHED_AUTH: "1" };
    const options = await fakeOptions("acp", { providerEnv: { ...authEnv, XAI_API_KEY: "isolated-test-key" } });
    const driver = keep(new GrokAcpDriver(options));
    expect((await driver.initialize()).authStatus).toBe("ready");
    const session = await driver.createSession({ workspacePath: workspace });
    await expect(driver.resume(session.id)).resolves.toEqual(session);
    const missingLogin = keep(new GrokAcpDriver({ ...options, providerEnv: authEnv }));
    expect((await missingLogin.initialize()).authStatus).toBe("auth_required");
  });

  it("reports ACP context usage and only computes cache rates from reported cache counts", async () => {
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp")));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    for (const runId of ["context-only", "uncached", "zero-cache", "grok-cache"]) {
      await driver.prompt(session.id, { text: runId, runId });
      await stream.next("run_finished", runId);
    }
    expect(stream.events).toContainEqual(expect.objectContaining({
      type: "trace_metrics", runId: "context-only", contextUsage: { used: 42, size: 1000, cost: { amount: 0.02, currency: "USD" } },
    }));
    expect(stream.latestMetrics("context-only")).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(stream.latestMetrics("uncached")).toMatchObject({ inputTokens: 30, outputTokens: 4 });
    for (const runId of ["context-only", "uncached"]) {
      expect(stream.latestMetrics(runId)).not.toHaveProperty("cachedInputTokens");
      expect(stream.latestMetrics(runId)).not.toHaveProperty("cacheHitRate");
    }
    expect(stream.metrics("zero-cache")).toMatchObject({ inputTokens: 30, cachedInputTokens: 0, cacheHitRate: 0, outputTokens: 4 });
    expect(stream.metrics("grok-cache")).toMatchObject({
      inputTokens: 14567, cachedInputTokens: 14464, cacheHitRate: 14464 / 14567, outputTokens: 68,
    });
  });

  it("cancels pending permissions and loads a session without replaying history into the next run", async () => {
    const options = await fakeOptions("acp");
    const driver = keep(new GrokAcpDriver(options));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "cancel" });
    const approval = await stream.next("approval_requested", "cancel");
    await driver.cancel(session.id);
    await stream.next("run_cancelled", "cancel");
    expect(await stream.next("tool_update", "cancel")).toMatchObject({ status: "cancelled" });
    expect(stream.terminals("cancel")).toHaveLength(1);
    await expect(driver.resolveApproval(session.id, approval.approvalId, "approved")).rejects.toThrow();
    expect(await driver.resume(session.id)).toEqual(session);
    await driver.prompt(session.id, { text: "hello", runId: "restored" });
    await stream.next("run_finished", "restored");
    expect(stream.text("restored")).toBe("Review ");
    const fresh = keep(new GrokAcpDriver(options));
    expect(await fresh.resume(session.externalSessionId, { workspacePath: workspace })).toEqual(session);
  });

  it("rejects permission and reports prompt errors through the subscription", async () => {
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp", { providerEnv: { ACP_DENY: "1" } })));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "approval", runId: "decline" });
    const approval = await stream.next("approval_requested", "decline");
    await driver.resolveApproval(session.id, approval.approvalId, "rejected");
    await stream.next("run_finished", "decline");
    await driver.prompt(session.id, { text: "invalid", runId: "invalid" });
    expect(await stream.next("run_failed", "invalid")).toMatchObject({ error: "Grok rejected prompt" });
    expect(stream.terminals("invalid")).toHaveLength(1);
  });

  it("enforces protocol version and reports unavailable native resume", async () => {
    const options = await fakeOptions("acp");
    const incompatible = keep(new GrokAcpDriver({ ...options, providerEnv: { ACP_WRONG_VERSION: "1" } }));
    await expect(incompatible.initialize()).rejects.toThrow("Unsupported ACP protocol version");
    const driver = keep(new GrokAcpDriver({ ...options, providerEnv: { ACP_NO_LOAD: "1" } }));
    expect((await driver.initialize()).supportsResume).toBe(false);
    const session = await driver.createSession({ workspacePath: workspace });
    expect(session.supportsResume).toBe(false);
    await expect(driver.resume(session.id)).rejects.toThrow("resume is unavailable");
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "still connected" });
    await stream.next("run_finished");
  });

  it("matches only the failing Grok session and turn when ACP omits the API error", async () => {
    vi.stubEnv("PATH", root);
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp")));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    const home = session.isolatedHomeDir;
    await mkdir(join(home, "logs"), { recursive: true });
    const start = Date.now();
    const event = { sid: session.externalSessionId, msg: "turn.terminal_failure", ts: new Date(start).toISOString(),
      ctx: { status_code: 402, message: "spending-limit: private diagnostic", key_prefix: "private" } };
    await writeFile(join(home, "logs", "unified.jsonl"), "broken\n" + JSON.stringify(event) + "\n");
    expect(await grokQuotaFailure("other", start, start, home)).toBe(false);
    expect(await grokQuotaFailure(event.sid, start, start + 6000, home)).toBe(false);
    expect(await grokQuotaFailure(event.sid, start + 1, start + 10, home)).toBe(false);
    expect(await grokQuotaFailure(event.sid, start, start + 10, home)).toBe(true);
    await driver.prompt(session.id, { text: "opaque-quota" });
    const failure = await stream.next("run_failed");
    expect(failure.error).toContain("402 Payment Required");
    expect(failure.error).not.toContain("private");
  });

  it("lets mounted Antigravity request its first ENTRA acknowledgement",async()=>{
    vi.stubEnv("PATH",root);
    const driver=keep(new AntigravityAcpDriver(await fakeOptions("acp",{providerEnv:{AGY_FIXTURE:"1.5.32"}})));
    const session=await driver.createSession({workspacePath:workspace,beforeNativeAction:()=>false,mcpServers:[
      {name:"entra",type:"http",url:"http://127.0.0.1/mcp",headers:[],approvalHandledTools:["send_to_user"]},
    ]});
    const stream=await track(driver,session.id);
    await driver.prompt(session.id,{text:"entra__send_to_user"});
    await stream.next("run_finished");
    expect(stream.events.some(e=>e.type==="approval_requested")).toBe(false);
  });

  it("defers only registered Grok MCP operations to ENTRA, including after resume", async () => {
    vi.stubEnv("PATH", root);
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp")));
    const session = await driver.createSession({ workspacePath: workspace, mcpServers: [
      { name: "entra", type: "http", url: "http://127.0.0.1/mcp", headers: [],
        approvalHandledTools: ["github_repository", "gmail_send"] },
    ] });
    await driver.resume(session.id);
    const stream = await track(driver, session.id);
    for (const text of ["entra__github_repository", "entra__gmail_send"]) {
      await driver.prompt(session.id, { text, runId: text });
      await stream.next("run_finished", text);
    }
    expect(stream.events.some(e => e.type === "approval_requested")).toBe(false);
    await driver.prompt(session.id, { text: "quota" });
    expect(await stream.next("run_failed")).toMatchObject({ error: grokSpendingLimit });
    await driver.prompt(session.id, { text: "entra__unlisted" });
    expect(await stream.next("approval_requested")).toMatchObject({ toolName: "entra__unlisted" });
  });

  it("uses a one-time decision for managed gateway calls and restores review on resume", async () => {
    vi.stubEnv("PATH", root);
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp")));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    const text = "managed_gateway:github__create_pull_request";
    await driver.prompt(session.id, { text, runId: "automatic" });
    await stream.next("run_finished", "automatic");
    expect(stream.events.some(e => e.type === "approval_requested")).toBe(false);
    await driver.resume(session.id, { workspacePath: workspace, askRuntimeConnectors: true });
    const resumed = await track(driver, session.id);
    await driver.prompt(session.id, { text, runId: "review" });
    expect(await resumed.next("approval_requested", "review")).toMatchObject({ toolName: text });
  });

  it("sets Grok's native rules once, even when standard system prompts are advertised", async () => {
    vi.stubEnv("PATH", root);
    const driver = keep(new GrokAcpDriver(await fakeOptions("acp", {
      providerEnv: { ACP_SYSTEM_PROMPT: "1", ACP_NATIVE_RULES: "1" },
    })));
    const session = await driver.createSession({
      workspacePath: workspace, systemPrompt: "Stable instructions", projectInstructions: "Project instructions",
    });
    expect(await driver.resume(session.id)).toEqual(session);
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "context-only" });
    expect(await stream.next("trace_metrics")).toBeDefined();
    await stream.next("run_finished");
  });
});

describe("Generic ACP provider", () => {
  it("appends standard system instructions when the agent advertises support", async () => {
    vi.stubEnv("PATH", root);
    const options = await fakeOptions("acp", { providerEnv: { ACP_GENERIC: "1", ACP_SYSTEM_PROMPT: "1" } });
    const driver = keep(new AcpDriver({
      ...options, command: process.execPath, buildArgs: (home) => [...options.args!, "--sandbox-home", home],
    }));
    const session = await driver.createSession({ workspacePath: workspace, systemPrompt: "Stable instructions" });
    expect(await driver.resume(session.id)).toEqual(session);
  });

  it("builds argv using its isolated home, authenticates, streams, cancels and resumes", async () => {
    vi.stubEnv("ANTHROPIC_TEST_HOST", "host-secret");
    const options = await fakeOptions("acp");
    const buildArgs = vi.fn((home: string) => [...options.args!, "--sandbox-home", home]);
    const provider = keep(new AcpDriver({
      ...options, command: process.execPath, id: "external", name: "External Agent", buildArgs, authMethodId: "grok.com",
      providerEnv: { ACP_GENERIC: "1", ACP_AUTH: "1", XAI_API_KEY: "isolated-test-key" },
    }));
    expect(provider.name).toBe("External Agent");
    expect(new ProviderRegistry([provider]).get("external")).toBe(provider);
    expect(await provider.initialize()).toMatchObject({
      authStatus: "ready", supportsResume: true, supportsMediaInput: true, nativeSystemPrompt: false,
    });
    const session = await provider.createSession({ workspacePath: workspace });
    expect(session.providerId).toBe("external");
    expect(buildArgs).toHaveBeenCalledWith(session.isolatedHomeDir);
    const stream = await track(provider, session.id);
    await provider.prompt(session.id, { text: "approval", runId: "cancel" });
    await stream.next("approval_requested", "cancel");
    await provider.cancel(session.id);
    await stream.next("run_cancelled", "cancel");
    await provider.close(session.id);
    expect(await provider.resume(session.id)).toEqual(session);
    const resumed = await track(provider, session.id);
    await provider.prompt(session.id, { text: "continue", runId: "resumed" });
    await resumed.next("run_finished", "resumed");
    expect(resumed.text("resumed")).toBe("Review ");
  });
});

describe("Docker sandbox executor", () => {
  const dockerOptions = () => ({ workspacePath: workspace, image: "alpine:3.22", command: "printf", args: ["%s", "a b"] });

  // Launch the newly written executable before measuring command timeouts or
  // reconciling containers. A slow first launch can otherwise look like missing Docker.
  async function readyDocker(path: string) {
    const docker = new DockerSandboxExecutor({ dockerCommand: path });
    await vi.waitFor(async () => expect(await docker.isAvailable()).toBe(true), { timeout: 8_000 });
    return docker;
  }

  async function fakeDocker() {
    const path = join(root, "docker.cjs");
    await writeFile(path, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "docker.log"), JSON.stringify(args) + "\n");
if (process.env.DOCKER_TEST_SECRET) process.exit(5);
if (args[0] === "run") {
  if (args.includes("hang")) setInterval(() => {}, 250);
  else process.stdout.write(JSON.stringify(args));
}
`, { mode: 0o700 });
    return readyDocker(path);
  }

  it("sets hardened argv, canonicalizes the bind mount and forwards explicit values", async () => {
    const docker = new DockerSandboxExecutor();
    const alias = join(root, "shared");
    await symlink(workspace, alias);
    const args = docker.buildRunArgs({
      ...dockerOptions(), workspacePath: alias, env: { HELLO: "a=b c;$(echo test)", DOCKER_TEST_SECRET: undefined },
    });
    expect(args).toEqual([
      "run", "--rm", "--init", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m", "--network=none",
      "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--user", expect.stringMatching(/^[1-9]\d*:[1-9]\d*$/u),
      "--pids-limit", "128", "--memory", "512m", "--cpus", "1",
      "--mount", `type=bind,src=${workspace},dst=/workspace`, "-w", "/workspace",
      "-e", "HELLO=a=b c;$(echo test)", "--", "alpine:3.22", "printf", "%s", "a b",
    ]);
    expect(docker.buildRunArgs({
      ...dockerOptions(), allowNetwork: true, network: "private-net", pidsLimit: 12, memoryMb: 64, cpus: 0.5,
    })).toEqual(expect.arrayContaining(["--network=private-net", "12", "64m", "0.5"]));
  });

  it("rejects invalid mounts, injected Docker options and disabled or unsafe networks", async () => {
    const docker = new DockerSandboxExecutor();
    const invalidMount = join(workspace, "flags,dst=/tmp");
    await mkdir(join(workspace, "flags,dst="), { recursive: true });
    await mkdir(invalidMount);
    const directFile = join(workspace, "file");
    await writeFile(directFile, "");
    for (const workspacePath of ["", "relative", "/", homedir(), invalidMount, directFile, join(root, "missing")]) {
      expect(() => docker.buildRunArgs({ ...dockerOptions(), workspacePath })).toThrow();
    }
    for (const invalid of [
      { image: "--privileged" }, { env: { "BAD=KEY": "secret" } }, { env: { OK: "\0" } }, { network: "bridge" },
      { allowNetwork: true, network: "host" }, { allowNetwork: true, network: "container:other" },
      { pidsLimit: 0 }, { memoryMb: -1 }, { cpus: Infinity },
    ]) {
      expect(() => docker.buildRunArgs({ ...dockerOptions(), ...invalid })).toThrow();
    }
  });

  it("executes the fake binary using literal argv and detects missing Docker", async () => {
    vi.stubEnv("DOCKER_TEST_SECRET", "host-secret");
    const docker = await fakeDocker();
    expect(await docker.isAvailable()).toBe(true);
    const { stdout, stderr } = await docker.runCommand({ ...dockerOptions(), args: ["with spaces", ";", "$(false)"] });
    expect(JSON.parse(stdout).slice(-5)).toEqual(["alpine:3.22", "printf", "with spaces", ";", "$(false)"]);
    expect(stderr).toBe("");
    const missing = new DockerSandboxExecutor({ dockerCommand: join(root, "docker-missing") });
    expect(await missing.isAvailable()).toBe(false);
    await expect(missing.runCommand(dockerOptions())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("times out or aborts the Docker process and removes its container", async () => {
    const docker = await fakeDocker();
    await expect(docker.runCommand({ ...dockerOptions(), command: "hang", timeoutMs: 1000 })).rejects.toThrow("timed out");
    const controller = new AbortController();
    const log = async () => (await readFile(join(root, "docker.log"), "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const running = docker.runCommand({ ...dockerOptions(), command: "hang", signal: controller.signal });
    const aborted = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(async () => expect((await log()).filter(([verb]) => verb === "run")).toHaveLength(2), { timeout: 5000 });
    controller.abort();
    await aborted;
    const commands = await log();
    const names = commands.filter(([verb]) => verb === "run").map((argv) => argv[argv.indexOf("--name") + 1]);
    expect(new Set(names).size).toBe(2);
    expect(names.every((name) => /^entra-sbx-[a-f0-9-]{36}$/u.test(name))).toBe(true);
    expect(commands.filter(([verb]) => verb === "run").every((args) => args.includes("entra.sandbox=1"))).toBe(true);
    expect(commands.filter(([verb]) => verb === "rm")).toEqual(names.map((name) => ["rm", "-f", name]));
    await expect(docker.runCommand({ ...dockerOptions(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(await log()).toEqual(commands);
  });

  it("retries removal by container ID and reconciles labeled leftovers without removing a live owner's containers", async () => {
    const path = join(root, "docker-state.cjs");
    const stale = "a".repeat(64);
    const active = "b".repeat(64);
    const runId = "c".repeat(64);
    await writeFile(path, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const stateFile = join(__dirname, "containers.json");
const log = join(__dirname, "removals");
const state = JSON.parse(fs.readFileSync(stateFile));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
if (args[0] === "run") {
  const id = "c".repeat(64);
  state[id] = { failures: 1 };
  fs.writeFileSync(args[args.indexOf("--cidfile") + 1], id);
  save();
  setInterval(() => {}, 100);
}
if (args[0] === "ps") {
  if (args.includes("--format")) {
    for (const [id, { owner }] of Object.entries(state)) console.log(id, owner ?? "");
  } else {
    const id = args.find((arg) => arg.startsWith("id="))?.slice(3);
    if (state[id]) console.log(id);
  }
}
if (args[0] === "rm") {
  const id = args[2];
  fs.appendFileSync(log, id + "\n");
  if (!state[id]) process.exit(1);
  if (state[id].failures-- > 0) { save(); process.exit(1); }
  delete state[id];
  save();
}
`, { mode: 0o700 });
    const file = join(root, "containers.json");
    await writeFile(file, JSON.stringify({ [stale]: { failures: 1 }, [active]: { failures: 0, owner: process.pid } }));
    const docker = await readyDocker(path);
    await docker.reconcileContainers();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ [active]: { failures: 0, owner: process.pid } });

    const controller = new AbortController();
    const command = docker.runCommand({ ...dockerOptions(), signal: controller.signal });
    const rejection = expect(command).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(file, "utf8"))).toHaveProperty(runId), { timeout: 5000 });
    controller.abort();
    await rejection;
    expect(await readFile(join(root, "removals"), "utf8")).toBe([stale, stale, runId, runId, ""].join("\n"));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ [active]: { failures: 0, owner: process.pid } });
  });

});

describe("Simulated provider", () => {
  it("shows the full A2UI catalog demo with a connected form, even when a chart is requested", async () => {
    const driver = keep(new SimulatedProviderDriver({ isolatedHomeDir: join(root, "simulation"), tokenDelayMs: 1 }));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "Show an A2UI form and chart" });
    const { surface } = await stream.next("a2ui_surface");
    await stream.next("run_finished");
    expect(A2uiSurfaceSchema.parse(surface)).toMatchObject({ version: "0.9.1", submitted: false });
    expect(surface.components.map(({ type }) => type).sort()).toEqual([
      "Button", "Card", "Chart", "FileList", "Form", "Input", "Markdown", "Progress", "Select", "Table", "Text",
    ]);
    const components = new Map(surface.components.map((component) => [component.id, component]));
    const visit = (id: string): string[] => [id, ...(components.get(id)?.children ?? []).flatMap(visit)];
    expect(visit(surface.rootId).sort()).toEqual([...components.keys()].sort());
    expect(components.get("submit")?.props.actionName).toBe(components.get("review-form")?.props.actionName);
    expect(stream.events.filter(({ type }) => type === "a2ui_surface")).toHaveLength(1);
  });

  it("streams, waits for approval, writes a diff and emits valid form and chart surfaces", async () => {
    const driver = keep(new SimulatedProviderDriver({ isolatedHomeDir: join(root, "simulation"), tokenDelayMs: 1 }));
    const registry = new ProviderRegistry([driver]);
    expect(registry.list()).toEqual([driver]);
    expect(registry.get(driver.id)).toBe(driver);
    expect(() => registry.register(driver)).toThrow("already registered");
    expect(registry.unregister("unknown")).toBe(false);
    expect(registry.unregister(driver.id)).toBe(true);
    expect((await driver.initialize()).supportsResume).toBe(true);
    const session = await driver.createSession({ workspacePath: workspace, compactionEpoch: 2 });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "Request APPROVAL, diff, form and chart", runId: "sim" });
    const approval = await stream.next("approval_requested", "sim");
    expect(stream.terminals("sim")).toHaveLength(0);
    expect(stream.text("sim")).toContain("review the workspace");
    await driver.resolveApproval(session.id, approval.approvalId, "approved");
    const finish = await stream.next("run_finished", "sim");
    expect(stream.terminals("sim")).toHaveLength(1);
    const [artifact] = finish.artifacts.map((entry) => ArtifactRefSchema.parse(entry));
    expect(artifact.kind).toBe("diff");
    expect(await readFile(artifact.path, "utf8")).toBe(artifact.preview);
    expect(artifact.sizeBytes).toBe(Buffer.byteLength(artifact.preview!));
    const surfaces = stream.events.flatMap((event) => event.type === "a2ui_surface" ? [A2uiSurfaceSchema.parse(event.surface)] : []);
    expect(surfaces.map((surface) => surface.components.find((item) => item.id === surface.rootId)?.type)).toEqual(["Form", "Chart"]);
    expect(stream.metrics("sim")).toMatchObject({ cachedInputTokens: 0, outputTokens: expect.any(Number) });
    expect(stream.metrics("sim").ttftMs).toBeGreaterThan(0);
    expect(stream.metrics("sim").outputTokensPerSec).toBeGreaterThan(0);
    const count = stream.events.length;
    stream.unsubscribe();
    await driver.close(session.id);
    await expect(driver.prompt(session.id, { text: "closed" })).rejects.toThrow("Resume");
    expect(await driver.resume(session.id)).toEqual(session);
    const resumed = await track(driver, session.id);
    await driver.prompt(session.id, { text: "continue", runId: "continued" });
    expect((await resumed.next("run_finished", "continued")).artifacts).toEqual([]);
    expect(resumed.metrics("continued").cacheHitRate).toBeGreaterThan(0);
    expect(stream.events).toHaveLength(count);
  });

  it("cancels during streaming and pending approval, and can reject approval without running the tool", async () => {
    const driver = keep(new SimulatedProviderDriver({ isolatedHomeDir: join(root, "simulation"), tokenDelayMs: 1 }));
    const session = await driver.createSession({ workspacePath: workspace });
    const stream = await track(driver, session.id);
    await driver.prompt(session.id, { text: "plain", runId: "early" });
    await driver.cancel(session.id);
    await stream.next("run_cancelled", "early");
    expect(stream.terminals("early")).toHaveLength(1);
    await driver.prompt(session.id, { text: "approval", runId: "waiting" });
    await stream.next("approval_requested", "waiting");
    await driver.cancel(session.id);
    await stream.next("run_cancelled", "waiting");
    expect(stream.terminals("waiting")).toHaveLength(1);

    await driver.prompt(session.id, { text: "approval with diff", runId: "rejected" });
    const approval = await stream.next("approval_requested", "rejected");
    await driver.resolveApproval(session.id, approval.approvalId, "rejected");
    expect(await stream.next("run_finished", "rejected")).toMatchObject({ artifacts: [] });
    expect(stream.text("rejected")).toContain("declined");
    expect(await stream.next("tool_update", "rejected")).toMatchObject({ status: "cancelled" });
  });
});
