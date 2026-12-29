const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { basename, join } = require("node:path");
const { createInterface } = require("node:readline");

const agy = basename(process.argv[1]) === "agy";
const agyLogin = agy && process.argv.slice(2).join(" ") === "acp --login";
const agyUsage = agy && process.argv.slice(2).join(" ") === "usage --json";
if (agy && !agyLogin && !agyUsage && !/^acp --include-default-customizations=false( --(dangerously-skip-permissions|sandbox))?$/.test(process.argv.slice(2).join(" "))) process.exit(2);
const grok = basename(process.argv[1]) === "grok";
const openCode = basename(process.argv[1]) === "opencode";
const home = grok ? process.env.GROK_HOME || join(homedir(), ".grok")
  : process.env.CODEX_HOME || join(homedir(), ".codex");
const auth = agy && existsSync(process.argv[1] + ".fixture") ? process.argv[1] + ".fixture" : agy ? join(process.env.XDG_DATA_HOME, "agy-fixture.json") : join(home, "auth.json");
const nativeForks = typeof fixtureSupportsForks !== "undefined" && fixtureSupportsForks;

function readTurns(sessionId) {
  const path = join(home, `${sessionId}-fixture-turns.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}

function writeTurns(sessionId, turns) {
  writeFileSync(join(home, `${sessionId}-fixture-turns.json`), JSON.stringify(turns));
}

function forkTurns(sourceId, index) {
  const turns = readTurns(sourceId);
  if (!turns[index]) throw new Error("Unknown fixture fork point");
  const id = randomUUID();
  writeTurns(id, existsSync(join(home, "ignore-fork-boundary")) ? turns : turns.slice(0, index + 1));
  return id;
}

// A new synthetic workspace gets its own disposable fixture identity.
if (typeof fixtureExecutionRoot === "string" && home.startsWith(join(fixtureExecutionRoot, "bots") + "/") &&
    home === join(process.cwd(), "home") && !existsSync(auth)) {
  writeFileSync(auth, '{"fixture":true}', { flag: "wx", mode: 0o600 });
}
function isAuthorized() {
  try {
    return JSON.parse(readFileSync(auth, "utf8")).fixture === true;
  } catch {
    return false;
  }
}

function whenAuthorized(complete) {
  const timer = setInterval(() => {
    const failed = existsSync(join(home, "reject-login"));
    if (!failed && !existsSync(join(home, "finish-login"))) return;
    clearInterval(timer);
    if (!failed) writeFileSync(auth, '{"fixture":true}', { mode: 0o600 });
    complete(!failed);
  }, 15);
}

if (agyUsage) {
  if (!isAuthorized()) process.exit(1);
  process.stdout.write(JSON.stringify({ status: "SUCCESS", response: [
    "Gemini Models\tWeekly Limit Remaining\t23%\t2030-02-01T12:00:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t76%\t2030-01-30T12:00:00Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
    "Claude and GPT models\tFive Hour Limit Remaining\t0%\t2030-01-30T15:00:00Z",
  ].join("\n") }));
} else if (agyLogin) {
  if (!process.env.SSH_CONNECTION || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(2);
  process.stderr.write("https://accounts.google.com.invalid/o/oauth2/auth\n");
  process.stderr.write("  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&code_challenge_method=S256&code_challenge=fixture\n");
  createInterface({ input: process.stdin }).once("line", (code) => {
    if (code !== "4/fixture-only") process.exit(1);
    require("node:fs").mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
    writeFileSync(auth, '{"fixture":true}', { mode: 0o600 });
    process.exit(0);
  });
} else if (grok && process.argv[2] === "--version") {
  process.stdout.write("grok 1.0.98 (fixture) [stable]\n");
} else if (grok && process.argv[2] === "login") {
  if (process.argv[3] !== "--device-auth") process.exit(2);
  process.stderr.write("To sign in, open this URL in your browser:\n\n");
  process.stderr.write("  https://accounts.x.ai/oauth2/device?user_code=DEMO-GROK\n\n");
  whenAuthorized((success) => process.exit(success ? 0 : 1));
} else {
  let selectedModel = "";
  let selectedEffort = agy ? "high" : "";
  let workspaceExecution, codexMcp, appApproval, runtimeMode;
  let heldForSteer, ackDuringSteer;
  let pendingApproval;
  let streamTimer;
  const grokModels = [
    { value: "grok-fast", name: "Grok Fast" },
    { value: "grok-deep", name: "Grok Deep" },
  ];
  const models = agy ? [
    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
    { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ] : openCode ? [{ value: "opencode/big-pickle", name: "Big Pickle" }] : grokModels;
  const effortOptions = {
    id: "reasoning_effort", category: "thought_level", type: "select", currentValue: agy ? "high" : "medium",
    options: agy ? ["low", "medium", "high", "xhigh"].map(value => ({ value, name: value }))
      : [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
  };
  const githubIssueRequests = {
    "Fixture create GitHub PR": { tool: "github.create_pull_request", args: { title: "Fix", base: "main", head: "test" }, result: "测试 PR 已创建。" },
    "Fixture edit GitHub comment": { tool: "github.update_issue_comment", args: { comment_id: 1, body: "Edit" }, result: "测试评论已编辑。" },
    "Fixture merge GitHub PR": { tool: "github.merge_pull_request", args: { pr_number: 8 }, result: "测试 PR 已合并。" },
    "Fixture create GitHub issue": { tool: "github.create_issue", args: { title: "Approval fixture" }, result: "测试 Issue 已创建。" },
    "Fixture comment on GitHub issue": { tool: "github_add_comment_to_issue", args: { issue_number: 7, body: "Test comment" }, result: "测试 Issue 已评论。" },
    "Fixture close GitHub issue": { tool: "update_issue", args: { issue_number: 7, state: "closed" }, result: "测试 Issue 已关闭。" },
    "Fixture edit GitHub issue": { tool: "github.update_issue", args: { issue_number: 7, state: "closed", title: "New title" }, result: "测试 Issue 已编辑。" },
  };
  const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  function requestInteraction(lines, scope, finish, codex) {
    const input = codex && lines.includes("Fixture Codex question");
    const form = lines.includes("Fixture runtime form");
    const login = lines.includes("Fixture connector login");
    if (!input && !form && !login) return false;
    pendingApproval = { id: randomUUID(), resolve: (result) => {
      if (login) finish(result?.action === "accept" ? "连接器收到登录确认。" : "登录请求已取消。");
      else if (input) {
        const answers = result?.answers;
        finish(answers?.scope?.answers?.[0] === "预览" && answers?.review?.answers?.[0] === "fixture-private"
          ? "Codex 收到回答。" : "Codex 未收到回答。");
      } else {
        const content = result?.content;
        finish(result?.action === "accept" && content?.scope === "preview" && content?.count === 3 && content?.notify === false
          ? "运行器收到表单。" : "表单已取消或未送达。");
      }
    } };
    const method = input ? "item/tool/requestUserInput" : codex ? "mcpServer/elicitation/request" : "elicitation/create";
    const server = codex ? { serverName: "fixture", environmentId: null, _meta: null } : {};
    const interaction = input ? { isBlocking: true, autoResolutionMs: null, questions: [
      { id: "scope", header: "发布范围", question: "选择本次验收范围", isSecret: false, isOther: false,
        options: [{ label: "预览", description: "在预览环境检查" }, { label: "正式", description: "覆盖正式环境" }] },
      { id: "review", header: "验收短码", question: "输入测试短码", isSecret: true, isOther: false, options: null },
    ] } : login ? { ...server, mode: "url", message: "登录测试连接器", url: "https://login.example.invalid/connect", elicitationId: "fixture-login" }
      : { ...server, mode: "form", message: "填写回归表单", requestedSchema: {
        type: "object", required: ["scope", "count", "notify"], properties: {
          scope: { type: "string", title: "范围", oneOf: [{ const: "preview", title: "预览" }, { const: "stable", title: "正式" }] },
          count: { type: "integer", title: "次数", minimum: 1, maximum: 5, default: 3 },
          notify: { type: "boolean", title: "发送通知", default: false },
        },
      } };
    send({ id: pendingApproval.id, method, params: { ...scope, ...interaction } });
    return true;
  }
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method && pendingApproval && id === pendingApproval.id) {
      const approval = pendingApproval;
      pendingApproval = undefined;
      approval.resolve(result);
      return;
    }
    const reply = (result) => send({ id, result });
    const fail = () => send({ id, error: { code: -32000, message: "Fixture credentials required" } });
    const notify = (method, params) => send({ method, params });
    switch (method) {
      case "initialize":
        reply(agy ? {
          protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.4" },
          agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
          authMethods: [{ id: "oauth-personal" }],
        } : openCode ? { protocolVersion: 1, agentInfo: { name: "opencode", version: "1.19.6" } } : grok ? {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          authMethods: [{ id: "grok.com" }, ...(existsSync(auth) ? [{ id: "cached_token" }] : [])],
        } : { userAgent: "codex/0.179.0 (fixture)" });
        break;
      case "account/rateLimits/read":
        reply({ rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 9, resetsAt: 1900000000 } } });
        break;
      case "_x.ai/auth/info":
        reply({ email: "fixture@example.test", principalId: "private" });
        break;
      case "_x.ai/billing":
        reply({ config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2030-02-01T12:00:00Z" }, creditUsagePercent: 21 } });
        break;
      case "account/read":
        reply({ account: isAuthorized() ? { type: "chatgpt" } : null, requiresOpenaiAuth: true });
        break;
      case "model/list":
        if (!isAuthorized()) { fail(); break; }
        reply(params.cursor === "more" ? {
          data: [{
            id: "codex-deep", model: "codex-deep", displayName: "Codex Deep", defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          }], nextCursor: null,
        } : {
          data: [
            { id: "codex-display-id", model: "codex-fast", displayName: "Codex Fast" },
            { id: "codex-hidden", model: "codex-hidden", hidden: true },
          ], nextCursor: "more",
        });
        break;
      case "account/login/start": {
        const loginId = `fixture-${process.pid}`;
        reply({ type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "DEMO-CODEX" });
        whenAuthorized((success) => notify("account/login/completed", { loginId, success }));
        break;
      }
      case "authenticate":
        if (params.methodId === "cached_token" && isAuthorized()) reply({});
        else fail();
        break;
      case "session/list":
        if (agy && isAuthorized()) reply({ sessions: [] });
        else fail();
        break;
      case "session/new":
      case "session/load": {
        if (agy && existsSync(auth + ".require-tools")) {
          const server = params.mcpServers.find(s => s.name === "entra");
          if (!server?.command) { fail(); break; }
          const probe = require("node:child_process").spawnSync(server.command, server.args, {
            env: Object.fromEntries(server.env.map(({name,value}) => [name,value])),
            input: JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})+"\n",
            encoding:"utf8", timeout:3000,
          });
          if (!probe.stdout?.includes('"send_to_agent"')) { fail(); break; }
        }
        runtimeMode = agy ? process.argv.at(-1) : grok ? [params._meta?.autoMode, params._meta?.yoloMode].join("/")
          : process.env.OPENCODE_CONFIG_CONTENT ?? "native";
        if (agy && params._meta && !params._meta.antigravity?.systemPrompt?.append) { fail(); break; }
        const sessionId = params.sessionId ?? (nativeForks ? randomUUID() : "acp-fixture");
        if (nativeForks && params.sessionId) {
          readTurns(sessionId).forEach((turn, promptIndex) => {
            notify("session/update", { sessionId, update: { sessionUpdate: "user_message_chunk",
              content: { type: "text", text: turn.text }, _meta: { promptIndex } } });
            notify("session/update", { sessionId, _meta: { promptId: turn.id }, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Grok fixture reply." },
            } });
          });
        }
        if (agy && existsSync(auth + ".failure")) {
          const mode = readFileSync(auth + ".failure", "utf8");
          if (mode === "once") {
            require("node:fs").unlinkSync(auth + ".failure");
            reply({ sessionId, configOptions: [] });
          } else if (mode === "EOF") send({ id, error: { code: -32603, message: "failed to get model config: loadCodeAssist EOF" } });
          else if (mode === "empty") reply({ sessionId, configOptions: [] });
          else reply({ sessionId, configOptions: [{ id: "model", category: "model", type: "select", options: models.slice(0, 1) }] });
          break;
        }
        if (openCode || isAuthorized()) reply({ sessionId, configOptions: [{
          id: "model", category: "model", type: "select", currentValue: models[0].value,
          options: [{ name: "Models", group: "models", options: models }],
        }, ...(openCode ? [] : [effortOptions])] });
        else fail();
        break;
      }
      case "_x.ai/session/fork":
        reply({ newSessionId: forkTurns(params.sourceSessionId, params.targetPromptIndex) });
        break;
      case "_x.ai/rewind/points":
        reply({ rewind_points: readTurns(params.sessionId).map((_, prompt_index) => ({ prompt_index })) });
        break;
      case "session/set_config_option":
        if (params.configId === "model" && models.some(({ value }) => value === params.value)) selectedModel = params.value;
        else if (!openCode && params.configId === effortOptions.id &&
          effortOptions.options.some(({ value }) => value === params.value)) selectedEffort = params.value;
        else { fail(); break; }
        reply({});
        break;
      case "session/prompt": {
        const turn = { id: randomUUID(), text: params.prompt.find((item) => item.type === "text")?.text ?? "" };
        if (nativeForks) writeTurns(params.sessionId, [...readTurns(params.sessionId), turn]);
        const update = (value) => notify("session/update", { sessionId: params.sessionId, update: value });
        const lines = params.prompt.filter(item => item.type === "text").map(item => item.text).join("\n").split("\n");
        const finishInteraction = (text) => {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          reply({ stopReason: "end_turn" });
        };
        if (lines.includes("Fixture native policy")) { finishInteraction(runtimeMode); break; }
        if (agy && lines.includes("Recover the same model")) {
          const usage = { inputTokens: 15167798, cachedReadTokens: 75314780, outputTokens: 613999 };
          update({ sessionUpdate: "usage_update", used: 157705, size: 1048576, usage });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: selectedModel + ":" + selectedEffort } });
          reply({ stopReason: "end_turn", _meta: { usage } });
          break;
        }
        if (agy && lines.includes("Fixture approval mode")) {
          finishInteraction(process.argv.includes("--dangerously-skip-permissions") ? "automatic" : "manual");
          break;
        }
        if (requestInteraction(lines, { sessionId: params.sessionId }, finishInteraction, false)) break;
        if (lines.includes("Fixture permanent permission")) {
          pendingApproval = { id: randomUUID(), resolve: (result) => finishInteraction(
            result?.outcome?.optionId === "reject" ? "本次权限已拒绝。" : "未收到拒绝决定。",
          ) };
          send({ id: pendingApproval.id, method: "session/request_permission", params: {
            sessionId: params.sessionId, toolCall: { toolCallId: "fixture-permission", title: "检查文件", kind: "read" },
            options: [{ optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }],
          } });
          break;
        }
        const detailedReview = lines.includes("打开带检查记录的发布确认表单。");
        const review = detailedReview || lines.includes("打开发布确认表单。");
        if (review) {
          const a2ui = (operation) => update({ sessionUpdate: "_a2ui", message: { version: "v0.9.1", ...operation } });
          const surfaceId = "release-review";
          a2ui({ createSurface: { surfaceId, title: "确认发布信息" } });
          a2ui({ updateComponents: { surfaceId, components: [
            { id: "root", component: "Form", children: ["version", "decision", ...(detailedReview ? ["audit"] : [])], submitLabel: "确认发布",
              action: { event: { name: "confirm_release" } } },
            { id: "version", component: "Input", name: "releaseVersion", label: "版本", initialValue: "1.2.3" },
            { id: "decision", component: "Select", name: "scope", label: "发布范围", initialValue: "preview",
              options: detailedReview ? ["preview", "stable"] : [{ value: "preview", label: "预览" }, { value: "stable", label: "正式" }] },
            ...(detailedReview ? [
              { id: "audit", component: "Card", title: "检查记录", children: ["progress", "details", "trend", "empty", "files", "send"] },
              { id: "progress", component: "Progress", status: "等待复核" },
              { id: "details", component: "Table", columns: ["系统", "结果"], rows: [{ 系统: "macOS", 结果: null }] },
              { id: "trend", component: "Chart", chartType: "line", data: [{ label: "已完成", value: 0 }] },
              { id: "empty", component: "Chart", chartType: "bar", data: [] },
              { id: "files", component: "FileList", files: [{ path: "audit.log", status: "待复核" }, { name: "manifest.json", path: "manifest.json" }] },
              { id: "send", component: "Button", label: "提交复核", action: { event: { name: "confirm_release", context: { kind: "audit" } } } },
            ] : []),
          ] } });
        }
        const text = review ? "请确认这次发布的版本和范围。"
          : turn.text.includes('"name":"confirm_release"') ? "已收到发布信息。"
          : agy && auth.endsWith(".fixture") ? "Antigravity fixture reply." : [selectedModel, selectedEffort].filter(Boolean).join(":") || "Grok fixture reply.";
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        reply({ stopReason: "end_turn", ...(nativeForks && { _meta: { promptId: turn.id } }) });
        break;
      }
      case "hooks/list": {
        const flag = process.argv.find(arg => arg.startsWith("hooks.PreToolUse="));
        const command = flag && JSON.parse(flag.split("command=")[1].split(",onFailure=")[0]);
        reply({ data: [{ hooks: command ? [{ command, key: "fixture", currentHash: "fixture-hash",
          eventName: "preToolUse", source: "sessionFlags", handlerType: "command", enabled: true,
          async: false, trustStatus: params.threadId ? "trusted" : "untrusted" }] : [] }] });
        break;
      }
      case "thread/start":
      case "thread/resume":
        selectedModel = params.model || "";
        runtimeMode = params.approvalPolicy + "/" + params.sandbox;
        appApproval = params.config?.apps?._default?.default_tools_approval_mode;
        workspaceExecution = params.developerInstructions?.includes("## Workspace execution");
        codexMcp = params.config?.mcp_servers?.entra;
        if (isAuthorized()) reply({ thread: { id: params.threadId ?? (nativeForks ? randomUUID() : "codex-fixture") } });
        else fail();
        break;
      case "thread/compact/start": {
        if (runtimeMode!=="never/read-only" || codexMcp) return fail();
        const turnId=randomUUID();
        reply({});
        notify("item/completed",{threadId:params.threadId,turnId,item:{type:"contextCompaction"}});
        notify("turn/completed",{threadId:params.threadId,turn:{id:turnId,status:"completed"}});
        break;
      }
      case "thread/fork": {
        const index = readTurns(params.threadId).findIndex(({ id }) => id === params.lastTurnId);
        reply({ thread: { id: forkTurns(params.threadId, index) } });
        break;
      }
      case "thread/turns/list":
        reply({ data: readTurns(params.threadId).slice(-1) });
        break;
      case "turn/steer": {
        if (ackDuringSteer) {
          const resume = ackDuringSteer;
          ackDuringSteer = undefined;
          resume();
          // Deliver the first MCP ack while the steer decision is still pending.
          setTimeout(() => send({ id, error: { code: -32602, message: "Busy fixture turn" } }), 200);
          break;
        }
        if (!heldForSteer || heldForSteer.turnId !== params.expectedTurnId || heldForSteer.threadId !== params.threadId) {
          send({ id, error: { code: -32602, message: "No matching active fixture turn" } });
          break;
        }
        const active = heldForSteer;
        heldForSteer = undefined;
        reply({ turnId: active.turnId });
        active.complete(params.input.find(({ type }) => type === "text").text);
        break;
      }
      case "turn/start": {
        const turn = { id: nativeForks ? randomUUID() : "fixture-turn", status: "completed" };
        if (nativeForks) writeTurns(params.threadId, [...readTurns(params.threadId), turn]);
        reply({ turn });
        const lines = params.input?.flatMap((item) => item.type === "text" ? item.text.split("\n") : []) ?? [];
        let acknowledged = false;
        const visibleItems = new Set();
        const emitDelta = (delta, itemId) => {
          if (acknowledged && delta) {
            itemId ??= "fixture-final";
            if (!visibleItems.has(itemId)) {
              visibleItems.add(itemId);
              notify("item/started", { threadId: params.threadId, turnId: turn.id,
                item: { type:"agentMessage", id:itemId, phase:"final_answer" } });
            }
          }
          notify("item/agentMessage/delta", { threadId: params.threadId, turnId: turn.id, delta, itemId });
        };
        const complete = (delta, itemId) => {
          emitDelta(delta, itemId);
          notify("turn/completed", { threadId: params.threadId, turn });
        };
        if (lines.some(line=>line.startsWith('Return only JSON {"summary":"updated history"'))) {
          const input=JSON.parse(lines.find(line=>line.startsWith('{"previous":')));
          complete(JSON.stringify({summary:"",requests:[...input.previous.requests,...input.messages.filter(row=>row.request)
            .map(row=>({id:row.id,action:"act",summary:row.content}))]}));
          break;
        }
        if (lines.includes("Fixture changed schedule")) {
          complete(!codexMcp ? '{"silent":false,"body":"Schedule changed"}' : "wrong automation grant");
          break;
        }
        if (lines.includes("Fixture unchanged schedule")) {
          complete(!codexMcp && lines.some(line=>line.includes("只按授权规则处理")) ? '{"silent":true}' : "wrong automation grant");
          break;
        }
        if (lines.includes("Fixture native policy")) { complete(runtimeMode); break; }
        const scope = { threadId: params.threadId, turnId: turn.id };
        const call = async (name, args) => {
          if (codexMcp.http_headers?.["x-entra-execution"] === "2") {
            const discovery = await fetch(codexMcp.url, {
              method: "POST", headers: { ...codexMcp.http_headers,
                "content-type": "application/json", accept: "application/json, text/event-stream" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
            });
            const { result } = await discovery.json();
            const allowed = name === "update_task" ? "update_task" : "send_to_user,start_task";
            if (result.tools.map(t => t.name).sort().join() !== allowed) throw Error("Invalid tool grant");
          }
          const response = await fetch(codexMcp.url, {
            method: "POST", headers: { ...codexMcp.http_headers,
              "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
              name, arguments: args,
            } }),
          });
          const { result } = await response.json();
          if (!result || result.isError) throw new Error(`Fixture ${name} call failed`);
          return JSON.parse(result.content[0].text);
        };
        const acknowledge = content => call("send_to_user", { kind: "ack", content })
          .then(() => { acknowledged = true; });
        const askForApproval = (reason, resolve) => {
          pendingApproval = { id: randomUUID(), resolve };
          send({ id: pendingApproval.id, method: "item/commandExecution/requestApproval", params: {
            ...scope, reason, command: "fixture approval",
          } });
        };
        if (lines.includes("Fixture long streamed reply")) {
          const itemId = "long-stream";
          const waitForApproval = lines.includes("Fixture wait before ending stream");
          if (waitForApproval && !workspaceExecution) await acknowledge("我会整理长回复并请你确认。");
          const finish = () => complete("\n\nFinal local scroll marker", itemId);
          let paragraph = 0;
          const streamParagraph = () => {
            if (paragraph === 14) {
              streamTimer = undefined;
              if (waitForApproval) askForApproval("Finish streamed reply", finish);
              else finish();
            } else {
              emitDelta(`${paragraph ? "\n\n" : ""}Stream paragraph ${++paragraph}.`, itemId);
              streamTimer = setTimeout(streamParagraph, paragraph === 14 && !waitForApproval ? 1000 : 65);
            }
          };
          streamParagraph();
          break;
        }
        if (lines.includes("Fixture scroll approval")) {
          if (!workspaceExecution) await acknowledge("我会整理检查结果。");
          const itemId = "long-approval";
          emitDelta(Array.from({ length: 21 }, (_, index) => `Before approval paragraph ${index + 1}.`).join("\n\n"), itemId);
          askForApproval("Continue long fixture", (result) => {
            streamTimer = setTimeout(() => {
              streamTimer = undefined;
              complete(result?.decision === "accept" ? "\n\nFinal approval scroll marker" : "\n\nApproval declined", itemId);
            }, 180);
          });
          break;
        }
        if (lines.includes("请把这周的更新整理成一份周报。")) {
          notify("turn/plan/updated", { ...scope, plan: [
            { step: "收集本周的更新", status: "completed" },
            { step: "整理本周的提交记录", status: "inProgress" },
            { step: "保存周报", status: "pending" },
          ] });
          heldForSteer = { ...scope, complete };
          break;
        }
        if (lines.includes("Fixture streaming output")) {
          notify("item/started", { ...scope, item: { id: "progress", type: "agentMessage", phase: "commentary" } });
          emitDelta("正在检查两组测试。", "progress");
          const item = { id: "test", type: "commandExecution", command: "npm test" };
          const other = { id: "search", type: "commandExecution", command: "rg test" };
          for (const entry of [item, other]) notify("item/started", { ...scope, item: { ...entry, status: "inProgress" } });
          const output = delta => notify("item/commandExecution/outputDelta", { ...scope, itemId: item.id, delta });
          output("first chunk");
          heldForSteer = { ...scope, complete: () => {
            output(" second chunk");
            notify("item/completed", { ...scope, item: { ...other, status: "failed", aggregatedOutput: "No matches" } });
            heldForSteer = { ...scope, complete: () => {
              notify("item/completed", { ...scope, item: { ...item, status: "completed", aggregatedOutput: "first chunk second chunk" } });
              complete("测试结束。", "final");
            } };
          } };
          break;
        }
        if (lines.some(line => ["播放", "重播", "演示一下工作台的执行过程", "Fixture command actions"].includes(line))) {
          const fast = lines.includes("Fixture command actions");
          const note = (id, text) => {
            notify("item/started", { ...scope, item: { id, type: "agentMessage", phase: "commentary" } });
            emitDelta(text, id);
          };
          const start = item => notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
          const end = (item, result) => notify("item/completed", { ...scope, item: { ...item, status: "completed", result } });
          const command = (id, text, ...commandActions) => ({
            id, type: "commandExecution", command: text, commandActions,
          });
          const output = (item, delta) => notify("item/commandExecution/outputDelta", { ...scope, itemId: item.id, delta });
          const read = command("read", "sed -n '1,40p' src/chat.tsx", {
            type: "read", command: "sed -n '1,40p' src/chat.tsx", path: "/demo/src/chat.tsx", name: "chat.tsx",
          });
          const search = command("search", "ls src && rg RunProcess src", {
            type: "listFiles", command: "ls src", path: "/demo/src",
          }, { type: "search", command: "rg RunProcess src", query: "RunProcess", path: "/demo/src" });
          const issue = { type: "mcpToolCall", server: "entra", tool: "github_read_issues", id: "issue",
            arguments: { repository: "demo/workspace", number: 208 } };
          const mail = { type: "mcpToolCall", server: "entra", tool: "gmail_search", id: "mail",
            arguments: { query: "subject:private-fixture" } };
          const compact = { type: "contextCompaction", id: "compact" };
          const image = { type: "imageView", id: "image", path: "/demo/layout.png" };
          const tests = command("tests", "cd apps/desktop && npx playwright test", {
            type: "unknown", command: "cd apps/desktop && npx playwright test",
          });
          const build = command("build", "npm run build:web");
          const report = "workspace-" + "long-path-without-spaces-".repeat(6) + "layout.json";
          const check = command("other", "node layout-report.mjs --input /demo/results/" + report);
          const events = [
            () => note("intro", "这是一次模拟演示。我先对照截图，"),
            () => emitDelta("定位工作台展示执行过程的代码。", "intro"),
            () => start(image), () => end(image, "layout.png · 1440 × 900"),
            () => start(read), () => end(read, "import { RunProcess } from './run-trace';"),
            () => start(search), () => end(search, "chat.tsx:351  <RunProcess live />"),
            () => note("verify", "我会并行核对 Issue 和反馈邮件，看看它们描述的是不是同一个问题。"),
            () => start(issue), () => start(mail), () => end(issue, "#208 · 长会话展开卡顿"),
            () => end(mail, "2 封模拟反馈，均提到展开耗时。"),
            () => start(compact), () => end(compact, "保留复现步骤和验证目标。"),
            () => note("checks", "接下来运行测试和构建。我会检查收起详情后，页面有没有释放输出节点。"),
            () => start(tests), () => output(tests, "Running 3 tests\n/demo/results/" + report + "\n"),
            () => start(build), () => output(tests, "✓ 首屏未加载详情\n"),
            () => output(tests, "✓ 展开后按需读取\n"), () => end(build, "Build passed"),
            () => output(tests, "✓ 收起后释放节点\n"), () => end(tests, "3 passed · 首屏、展开、收起"),
            () => start(check), () => end(check, "hidden output nodes = 0"),
            () => emitDelta("**模拟检查完成。** ", "answer"),
            () => complete("3 项测试通过，折叠后输出节点已释放。发送「重播」可再看一次。", "answer"),
          ];
          let index = 0;
          function advance() {
            events[index++]();
            streamTimer = index < events.length ? setTimeout(advance, fast ? 20 : 1000) : undefined;
          }
          advance();
          break;
        }
        if (lines.includes("Fixture process icons")) {
          notify("item/started", { ...scope, item: { id: "note", type: "agentMessage", phase: "commentary" } });
          emitDelta("我会先核对截图，再读取配置和运行检查。", "note");
          for (const item of [
            { id: "compact", type: "contextCompaction" },
            { id: "view", type: "imageView" },
            { id: "read", type: "commandExecution", command: "cat config.json" },
            { id: "run", type: "commandExecution", command: "node check.js" },
          ]) {
            notify("item/started", { ...scope, item });
            notify("item/completed", { ...scope, item: { ...item, status: "completed" } });
          }
          complete("截图与配置一致，检查通过。", "final");
          break;
        }
        if (lines.includes("Fixture process pages")) {
          notify("item/started", { ...scope, item: { id: "status", type: "agentMessage", phase: "commentary" } });
          emitDelta("正在核对构建结果。", "status");
          for (let i = 1; i < 300; i++) {
            const item = { id: "check-" + i, type: "commandExecution", command: "echo check-" + i };
            notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
            notify("item/completed", { ...scope, item: { ...item, status: "completed",
              aggregatedOutput: i === 299 ? "detail-only".repeat(900) + "output-end" : "private-output" } });
          }
          complete("检查完成。", "result");
          break;
        }
        if (lines.includes("Fixture rolling tools")) {
          notify("item/started", { ...scope, item: { id: "intro", type: "agentMessage", phase: "commentary" } });
          emitDelta("检查工具行刷新时的阅读位置。", "intro");
          const labels = ["查看图片", "读取文件", "搜索配置文件", "检查构建结果", "运行测试",
            "读取很长的文件路径并校验工作台中展开的运行记录是否正确换行", "核对结果"];
          let frame = 0;
          function tick() {
            const index = Math.floor(frame / 2);
            const item = { id: "tool-" + index, type: "mcpToolCall", tool: labels[index] };
            if (frame % 2) notify("item/completed", { ...scope, item: { ...item, status: "completed", result: "ok" } });
            else notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
            frame++;
            streamTimer = frame < labels.length * 2 ? setTimeout(tick, 180) : undefined;
            if (!streamTimer) heldForSteer = { ...scope, complete: () => complete("工具刷新检查完成。", "answer") };
          }
          tick();
          break;
        }
        if (lines.includes("Fixture trace reader") || lines.includes("Fixture timed reader")) {
          for (const id of ["Reader A", "Reader B"]) {
            const item = { id, type: "mcpToolCall", tool: id };
            notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
            notify("item/completed", { ...scope, item: { ...item, status: "completed", result: "Reader detail" } });
          }
          emitDelta("Reading position.\n\n".repeat(8), "reader");
          let tick = 0;
          const append = () => {
            emitDelta(" " + ++tick, "reader");
            streamTimer = setTimeout(append, 130);
          };
          append();
          const finishReader = () => {
            clearTimeout(streamTimer);
            streamTimer = undefined;
            notify("thread/tokenUsage/updated", { ...scope, tokenUsage: { last: { inputTokens: 42, cachedInputTokens: 0, outputTokens: 10 } } });
            complete(" Reader finished", "reader");
          };
          if (lines.includes("Fixture timed reader")) setTimeout(finishReader, 4000);
          else heldForSteer = { ...scope, complete: finishReader };
          break;
        }
        if (lines.includes("Fixture trace load")) {
          // A real app-server stream. Hold the turn open until the test steers it so
          // slow builders cannot accidentally exercise only the completed state.
          let index = 0;
          let finishRequested = false;
          const tick = () => {
            if (index < 150) {
              const item = { id: "load-" + index, type: "mcpToolCall", tool: "Load " + index };
              notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
              notify("item/completed", { ...scope, item: { ...item, status: "completed", result: "ok" } });
            }
            if (index < 244) emitDelta(index ? "." : "Trace workload", "load");
            else if (finishRequested) {
              streamTimer = undefined;
              complete(" Load finished", "load");
              return;
            } else emitDelta(" ", "load");
            index++;
            streamTimer = setTimeout(tick, index < 244 ? 22 : 150);
          };
          heldForSteer = { ...scope, complete: () => { finishRequested = true; } };
          tick();
          break;
        }
        if (lines.includes("Fixture independent traces")) {
          emitDelta("准备检查。", "intro");
          const labels = ["检查提交", "查看构建", "合入主线"];
          for (const [i, tool] of labels.entries()) {
            const item = { id: "tool-" + i, type: "mcpToolCall", tool };
            notify("item/started", { ...scope, item: { ...item, status: "inProgress" } });
            if (i < 2) emitDelta(tool + "完成。", "reply-" + i);
            notify("item/completed", { ...scope, item: { ...item, status: "completed" } });
          }
          notify("thread/tokenUsage/updated", { ...scope, tokenUsage: { last: { inputTokens: 42, cachedInputTokens: 0, outputTokens: 10 } } });
          complete("已合入。");
          break;
        }
        if (lines.includes("Fixture progress segments")) {
          const toolA = { id: "tool-a", type: "mcpToolCall", tool: "工具 A" };
          const toolB = { id: "tool-b", type: "mcpToolCall", tool: "工具 B" };
          const toolC = { id: "tool-c", type: "mcpToolCall", tool: "工具 C" };
          notify("item/started", { ...scope, item: { ...toolA, status: "inProgress" } });
          notify("item/completed", { ...scope, item: { ...toolA, status: "completed", result: "result-a" } });
          emitDelta("进度消息 1", "prog-1");
          notify("item/started", { ...scope, item: { ...toolB, status: "inProgress" } });
          notify("item/started", { ...scope, item: { ...toolC, status: "inProgress" } });
          notify("item/completed", { ...scope, item: { ...toolC, status: "completed", result: "result-c" } });
          emitDelta("进度消息 2", "prog-2");
          notify("item/completed", { ...scope, item: { ...toolB, status: "completed", result: "result-b" } });
          notify("turn/completed", { threadId: params.threadId, turn });
          break;
        }
        if (lines.includes("Fixture steer command segments")) {
          emitDelta("先执行 6 条检查命令。", "prog-1");
          for (let i = 1; i <= 6; i++) {
            const cmd = { id: "cmd-" + i, type: "commandExecution", command: "echo step-" + i };
            notify("item/started", { ...scope, item: { ...cmd, status: "inProgress" } });
            notify("item/completed", { ...scope, item: { ...cmd, status: "completed", aggregatedOutput: "step-" + i + "-ok" } });
          }
          heldForSteer = { ...scope, complete: () => complete("收到，6 条命令都已通过。", "steer-reply") };
          break;
        }
        if (lines.includes("Fixture Markdown continuation")) {
          const scope = { threadId: params.threadId, turnId: turn.id };
          notify("item/started", { ...scope, item: { id: "first", type: "agentMessage", phase: "final_answer" } });
          emitDelta("检查 **前", "first");
          heldForSteer = { ...scope, complete: text => {
            emitDelta("半段**。", "first");
            notify("item/started", { ...scope, item: { id: "correction", type: "userMessage", content: [{ type: "text", text }] } });
            complete("已调整方向", "second");
          } };
          break;
        }
        const steerMode = lines.find(line => line.startsWith("Fixture reply boundary "));
        if (steerMode) {
          const key = index => steerMode.endsWith("missing") ? undefined : steerMode.endsWith("same") ? "same" : "part-" + index;
          emitDelta("原先的半句", key(0));
          heldForSteer = { ...scope, complete: () => {
            emitDelta("第一次的答复", key(1));
            heldForSteer = { ...scope, complete: () => complete("第二次的答复", key(2)) };
          } };
          break;
        }
        if (lines.includes("Fixture uninterrupted answer") || lines.includes("Fixture ack during refused steer")) {
          if (lines.includes("Fixture ack during refused steer")) await new Promise(resolve => { ackDuringSteer = resolve; });
          await acknowledge("我会核对对话上下文。");
          emitDelta("此时 Bot", "continuous");
          askForApproval("Finish the answer", () => complete(" B 应该知道完整的上下文。", "continuous"));
          break;
        }
        if (lines.includes("Fixture hold for follow-up")) {
          heldForSteer = { ...scope, complete };
          break;
        }
        if (requestInteraction(lines, scope, complete, true)) break;
        if (lines.includes("Fixture file change approval")) {
          await acknowledge("我会准备文件修改供你确认。");
          const itemId = "fixture-file-change";
          notify("item/started", { ...scope, item: { id: itemId, type: "fileChange", status: "inProgress",
            changes: [{ path: "fixture/notes.txt", kind: { type: "update" }, diff: "-old line\n+new line" }] } });
          pendingApproval = { id: randomUUID(), resolve: (result) => complete(
            result?.decision === "accept" ? "已批准测试修改。" : "已取消测试修改。",
          ) };
          send({ id: pendingApproval.id, method: "item/fileChange/requestApproval", params: { ...scope, itemId } });
          break;
        }
        const usagePrompt = "Fixture metered reply: ";
        const metered = lines.findLast((line) => line.startsWith(usagePrompt));
        if (metered) {
          const { reply: message, modelContextWindow, ...last } = JSON.parse(metered.slice(usagePrompt.length));
          notify("thread/tokenUsage/updated", { threadId: params.threadId, turnId: turn.id, tokenUsage: { last, modelContextWindow } });
          complete(message);
          break;
        }
        const failurePrefix = "Fixture failed reply: ";
        const failed = lines.findLast((line) => line.startsWith(failurePrefix));
        if (failed) {
          if (lines.includes("Fixture partial response")) emitDelta("已获取仓库信息。", "partial");
          notify("turn/completed", { threadId: params.threadId, turn: {
            ...turn, status: "failed", error: { message: failed.slice(failurePrefix.length) },
          } });
          break;
        }
        const issueRequest = lines.find((line) => Object.hasOwn(githubIssueRequests, line));
        if (issueRequest) {
          await acknowledge("我会准备 GitHub 修改。");
          const { tool, args, result: accepted } = githubIssueRequests[issueRequest];
          if (appApproval !== (issueRequest === "Fixture edit GitHub issue" ? "writes" : "approve")) {
            complete("Incorrect native app approval mode"); break;
          }
          const itemId = randomUUID();
          const legacy = lines.includes("Fixture item metadata");
          if (legacy) notify("item/started", { threadId: params.threadId, turnId: turn.id, item: {
            id: itemId, type: "mcpToolCall", server: "codex_apps", tool, appName: "GitHub",
            connectorId: "fixture-github", readOnlyHint: false, arguments: args,
          } });
          pendingApproval = { id: randomUUID(), resolve: (result) => {
            if (result?.action === "accept") complete(accepted);
            else if (result?.action === "decline") complete("测试 Issue 操作已拒绝。");
            else complete("GitHub 审批请求未处理。");
          } };
          send({ id: pendingApproval.id, method: "mcpServer/elicitation/request", params: {
            threadId: params.threadId, turnId: lines.includes("Fixture thread scope") ? null : turn.id,
            serverName: "codex_apps", environmentId: null, itemId,
            mode: "form", message: "允许写入 GitHub Issue？", requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", ...(!legacy && { source: "connector", connector_name: "GitHub" }),
              tool_name: tool, tool_params: { owner: "fixture-owner", repo: "fixture-repo", ...args } },
          } });
          break;
        }
        const assign = brief => call("start_task", brief.threadId ? brief : { ...brief, newWorkspace: brief.title });
        const workspaceReport = lines.indexOf("<workspace_results>");
        const results = workspaceReport < 0 ? "" : lines[workspaceReport + 1];
        const acceptResults = (content, requests) => {
          const reviews = JSON.parse(results).filter(row => row.revision && (requests.includes(row.title) || requests.includes(row.request) || (row.title === "Inventory" && row.report?.includes("Verify inventory"))))
            .map(({ taskId, revision, messageId }) => ({ taskId, revision, messageId }));
          return call("send_to_user", { kind:"final", content, reviews }).then(() => complete(""))
            .catch(() => complete("核验失败"));
        };
        if (results.includes("Parallel check Alpha") && codexMcp?.http_headers?.["x-entra-execution"] !== "2") {
          void (async()=>{
            const rows=JSON.parse(results);
            for(const label of ["Alpha","Beta"]){
              const row=rows.find(r=>r.request==="Parallel check "+label);
              if(!row?.messageId || row.body || row.fullAnswerBytes<32000) throw Error("expected a bounded handoff");
              let offset=0, text="";
              do {
                const page=await call("task_result",{taskId:row.taskId,revision:row.revision,messageId:row.messageId,offset});
                if(page.page.offset!==offset || !page.result) throw Error("missing evidence");
                text+=page.result;
                offset=page.page.nextOffset;
              }while(offset!==null);
              if(text.length!==32000 || !text.endsWith(label+" evidence END\n"))throw Error("lost final evidence");
            }
            await acceptResults("两个工作台的结果均已核对。", ["Verify inventory","Resume inventory","Parallel check Alpha","Parallel check Beta"]);
          })().catch(()=>complete("回报不完整。"));
          break;
        }
        if (results.includes("Verify inventory") && !results.includes("Alpha evidence END")) {
          void acceptResults("Inventory verified.", ["Verify inventory", "Resume inventory"]);
          break;
        }
        if (lines.includes("<workspace_input_request>")) {
          complete("这次验收用哪张签名证书？");
          break;
        }
        if (results.includes("采用发行签名证书继续核对。")) {
          void acceptResults("已按发行签名证书完成验收。", ["核对签名证书"]);
          break;
        }
        if (results.includes("复核校验和。")) {
          void acceptResults("补充的校验和检查已结束。", ["安装包验收"]);
          break;
        }
        if (lines.includes("只处理新要求")) { complete("新要求已单独记录"); break; }
        if (codexMcp?.http_headers?.["x-entra-execution"] === "2" && results.includes("安装通过，启动通过，退出通过。")) {
          const rows = JSON.parse(results);
          emitDelta("正在汇总原始证据", "summary");
          askForApproval("Finish the summary", () => {
            void call("update_task", { action: "complete", results: rows.map(({ taskId, revision, messageId }) =>
              ({ taskId, revision, messageId })), body: "正在汇总原始证据，汇总完成。" })
              .then(() => complete("，汇总完成。", "summary")).catch(() => complete("核验失败"));
          });
          break;
        }
        if (lines.includes("Review that result") && codexMcp?.http_headers?.["x-entra-execution"] === "2") {
          complete("Review that result");
          break;
        }
        if (results.includes("Linux 验收三项检查")) {
          emitDelta("正在汇总原始证据", "summary");
          const tool = { type: "commandExecution", id: "long-check", command: "fixture-check" };
          notify("item/started", { ...scope, item: { ...tool, status: "inProgress" } });
          let pending;
          heldForSteer = { ...scope, complete: text => {
            pending = text;
            notify("item/started", { ...scope, item: { id: "summary-correction", type: "userMessage", content: [{ type: "text", text }] } });
          } };
          askForApproval("Finish the summary", () => {
            notify("item/completed", { ...scope, item: { ...tool, status: "completed", aggregatedOutput: "done" } });
            heldForSteer = undefined;
            emitDelta("，汇总完成。", "summary");
            if (pending) emitDelta(pending === "只处理新要求" ? "新要求已单独记录" : pending, "next-answer");
            void acceptResults("正在汇总原始证据，汇总完成。",["Linux 验收"]);
          });
          break;
        }
        if (lines.includes("Fixture simultaneous reports")) {
          const v2 = codexMcp?.http_headers?.["x-entra-execution"] === "2";
          void call("send_to_user", { kind: "ack", content: "我会分别核对 Alpha 和 Beta，再汇报结果。" })
            .then(() => {
              acknowledged = !v2;
              emitDelta("我在核对", "stream");
              return Promise.all(["Alpha", "Beta"].map(title => assign({ title, description: "Parallel check " + title })));
            })
            .then(() => askForApproval("Finish main answer", () => complete("你的问题。", "stream")))
            .catch(() => complete("派发失败。"));
          break;
        }
        if (results.includes("Alpha evidence END") || results.includes("Beta evidence END")) {
          if (codexMcp?.http_headers?.["x-entra-execution"] === "2") {
            const rows = JSON.parse(results);
            if (rows.length !== 2 || !["Alpha", "Beta"].every(label => rows.some(row =>
                row.state === "COMPLETED" && row.body.length === 32000 && row.body.endsWith(label + " evidence END\n")))) {
              complete("回报不完整", "final");
              break;
            }
            const body = "两个工作台的结果均已核对。";
            void call("update_task", { action: "complete", results: rows.map(({ taskId, revision, messageId }) =>
              ({ taskId, revision, messageId })), body }).then(() => complete(body, "final")).catch(() => complete("核验失败", "final"));
            break;
          }
          if (results.includes("Alpha evidence END") && results.includes("Beta evidence END") && !results.includes("internal process only"))
            void acceptResults("两个工作台的结果均已核对。", ["Verify inventory","Resume inventory","Parallel check Alpha","Parallel check Beta"]);
          else complete("回报不完整。");
          break;
        }
        const parallel = lines.join("\n").match(/"body":"Parallel check (Alpha|Beta)"/);
        if (parallel) {
          emitDelta("internal process only", "progress");
          complete("Result\n\n" + "详".repeat(32000 - 8 - parallel[1].length - 14) + parallel[1] + " evidence END\n", "final");
          break;
        }
        if (lines.includes("Fixture Linux acceptance")) {
          const ack = call("send_to_user", {kind:"ack",content:"我会核对三项检查。"});
          void ack.then(() => assign({ title: "Linux 验收", description: "Linux 验收三项检查" }))
            .then(() => {
              if (lines.includes("Fixture wait for workspace")) {
                notify("item/started", { ...scope, item: {type:"agentMessage", id:"dispatch", phase:"final_answer"} });
                emitDelta("正在等待", "dispatch");
                askForApproval("Finish the dispatch", () => complete("工作台结果。", "dispatch"));
              } else complete("已派发三项检查。");
            }).catch(() => complete("派发失败。"));
          break;
        }
        if (lines.some(line => line.includes("Linux 验收三项检查"))) {
          complete("安装通过，启动通过，退出通过。\n" + "详细记录".repeat(1020) +
            "\n[验收文件](./证据/结果.txt) · [报告](https://example.test/report)");
          break;
        }
        if (results.includes("这是工作区的后续回复。")) {
          complete("安装包验收已补充复核，检查通过。");
          break;
        }
        if (results.includes("等待安装包验收确认。")) {
          emitDelta("验收记录已核对。", "workspace-overview");
          void acceptResults("安装包验收结果已汇总。", ["安装包验收"]);
          break;
        }
        const interleavedTask = "交错验收需要等待补充。";
        const interleavedUpdate = "交错验收的补充正文。";
        if (codexMcp && lines.includes("Fixture interleaved workspace")) {
          emitDelta("主聊天先发出的片段。", "before-assignment");
          void acknowledge("我会安排交错验收。").then(() => assign({ title: "交错验收", description: interleavedTask })).then(({ threadId, taskId }) => {
            emitDelta("主聊天下发后的片段。", "before-update");
            askForApproval("发送工作区补充", (result) => {
              if (result?.decision !== "accept") return complete("未发送补充。", "after-update");
              void call("message_workspace", { threadId, taskId, deliveryMode:"normal", requestId:randomUUID(), message: interleavedUpdate })
                .then(() => complete("主聊天补充后的片段。", "after-update"))
                .catch(() => complete("无法发送工作区补充。", "after-update"));
            });
          }).catch(() => complete("无法启动交错验收工作区。"));
          break;
        }
        if (workspaceReport < 0 && lines.some((line) => line.includes(`"body":"${interleavedTask}"`))) {
          emitDelta("工作区收到补充前的片段。", "workspace-before-update");
          askForApproval("继续交错验收", () => complete("工作区收到补充后的片段。", "workspace-after-update"));
          break;
        }
        const workspaceApproval = lines.some((line) => line.includes('"body":"等待安装包验收确认。"'));
        const approval = lines.findLast((line) => line.startsWith("Fixture approval: ")) ??
          (workspaceApproval ? "Fixture approval: 安装包验收" : undefined);
        if (approval) {
          const ask = () => {
            const split = lines.includes("Fixture streaming replies");
            if (split) {
              emitDelta("**正在", "intro");
              emitDelta("### 检查清单\n\n- 验证", "checklist");
              emitDelta("检查**", "intro");
              emitDelta("分段\n- 验证 Markdown", "checklist");
            }
            askForApproval(approval.slice("Fixture approval: ".length), (result) => complete(
              result?.decision === "accept" ? "测试操作已批准。" : "测试操作已拒绝。", split ? "result" : undefined,
            ));
          };
          if (!workspaceExecution && !workspaceApproval && codexMcp) await acknowledge("我会准备这项操作供你确认。");
          ask();
          break;
        }
        const quote = lines.lastIndexOf("<reply_context>");
        if (quote >= 0 && lines.includes("Fixture echo quote")) {
          complete("收到的引用：\n\n" + JSON.parse(lines[quote + 1]).content);
          break;
        }
        if (codexMcp && lines.includes("Fixture start a workspace")) {
          void acknowledge("我会创建安装包验收任务。").then(() => assign({ title: "安装包验收", description: "等待安装包验收确认。" }))
            .then(() => complete("我先验收安装包，结果出来告诉你。"))
            .catch(() => complete("无法启动验收工作区。"));
          break;
        }
        if (codexMcp && lines.includes("Fixture start a task needing input")) {
          void acknowledge("我会安排签名检查。").then(() => assign({ title: "核对签名证书", description: "核对发行签名证书名称。" }))
            .then(({ threadId }) => assign({ threadId, title: "核对安装路径", description: "确认安装路径。" }))
            .then(() => complete("我先安排核对。"))
            .catch(() => complete("无法开始核对。"));
          break;
        }
        if (codexMcp && lines.some((line) => line.includes('"body":"核对发行签名证书名称。"'))) {
          void call("wake_parent", { message: "工作台内部记录：当前缺少签名证书名称。", reason:"needs_decision" })
            .then(() => complete("等待证书名称。"))
            .catch(() => complete("无法上报缺少的信息。"));
          break;
        }
        if (codexMcp && lines.includes("用发行签名证书。")) {
          void acknowledge("我会把证书名称转给工作区。").then(() => call("list_tasks", { status: "WAITING_USER" })).then(({ tasks }) => {
            const task = tasks.find(({ title }) => title === "核对签名证书");
            return call("update_task", { taskId: task.id, message: "采用发行签名证书继续核对。" });
          }).then(() => complete("我让验收任务继续了。"))
            .catch(() => complete("无法把补充信息传回任务。"));
          break;
        }
        if (codexMcp && lines.includes("Fixture assign two release tasks")) {
          void acknowledge("我会核对发布工作区。").then(() => call("history_threads", {})).then(async ({ threads }) => {
            const threadId = threads.find(({ title }) => title === "桌面发布").id;
            await assign({ threadId, title: "核对安装包签名", description: "核对 macOS 签名和公证记录。" });
            await assign({ threadId, title: "撰写发布说明", description: "汇总面向用户的版本变更。" });
          }).then(() => complete("两项发布任务已派发。"))
            .catch(() => complete("无法派发发布任务。"));
          break;
        }
        if (codexMcp && lines.includes("Fixture update a workspace")) {
          void acknowledge("我会检查任务并补充要求。").then(() => call("list_tasks", {})).then(({ tasks }) => {
            const task = tasks.find(({ title }) => title === "安装包验收");
            return call("update_task", { taskId: task.id, message: "复核校验和。" });
          }).then(() => complete("我把补充说明发过去了。"))
            .catch(() => complete("无法更新验收工作区。"));
          break;
        }
        if (codexMcp && lines.includes("Fixture forget memory")) {
          void call("send_to_user",{kind:"ack",content:"核对排班。"}).then(()=>call("remember", { title: "排班约定", content: "周五交接。\n下一班负责核对。" }))
            .then(({ id, version }) => call("forget_memory", { memoryId: id, expectedVersion: version }))
            .then(() => complete("已遗忘排班约定。"))
            .catch(() => complete("已保留排班约定。"));
          break;
        }
        const forgetPrefix = "Fixture forget memory: ";
        const forget = lines.findLast((line) => line.startsWith(forgetPrefix));
        if (codexMcp && forget) {
          void call("send_to_user",{kind:"ack",content:"I will check the requested deletion."}).then(()=>call("forget_memory", JSON.parse(forget.slice(forgetPrefix.length))))
            .then(() => complete("The memory was forgotten."))
            .catch(() => complete("The memory was retained."));
          break;
        }
        const rememberPrefix = "Please remember this: ";
        const remember = lines.findLast((line) => line.startsWith(rememberPrefix));
        if (codexMcp && remember) {
          const content = remember.slice(rememberPrefix.length);
          void call("send_to_user",{kind:"ack",content:"I will save your preference."}).then(()=>call("remember", { title: content, content }))
            .then(() => complete("The memory was saved."))
            .catch(() => complete("The memory was not saved."));
          break;
        }
        const channelIndex = lines.lastIndexOf("<channel_context>");
        if (channelIndex < 0 && lines.some(line => line.includes("Review handoff files"))) {
          complete("Private workspace result.");
          break;
        }
        if (channelIndex < 0 && lines.some(line => line.includes("Group task private brief"))) {
          setTimeout(() => complete(lines.some(line => line.includes("private brief update")) ? "Follow-up verified." : "Private workspace result."), 350);
          break;
        }
        const acceptGateLine = channelIndex < 0 && lines.find(line => line.includes("Fixture accept gate:"));
        if (acceptGateLine) {
          const gatePath = /Fixture accept gate:([^\s"'}\]]+)/u.exec(acceptGateLine)[1];
          const isRev2 = lines.some(line => line.includes("Fixture accept rev 2"));
          const wait = () => {
            if (isRev2 || require("node:fs").existsSync(gatePath)) {
              complete(isRev2 ? "Release audit rev 2 passed" : "Release audit passed");
            } else {
              setTimeout(wait, 25);
            }
          };
          wait();
          break;
        }
        if (channelIndex >= 0 && codexMcp) {
          const channel = JSON.parse(lines[channelIndex + 1]);
          if (results) {
            if (results.includes("Release audit passed") || results.includes("Release audit rev 2 passed")) {
              const rows = JSON.parse(results);
              const row = rows.find(r => r.title === "Release audit" && r.revision);
              if (row && row.revision === 1 && channel.instructions?.includes("supplement-once")) {
                void call("send_to_user", { kind: "ack", content: "补充复核已派发。" })
                  .then(() => call("update_task", { taskId: row.taskId, message: "Fixture accept rev 2" }))
                  .then(() => complete(""))
                  .catch(error => complete(error.message));
              } else if (row) {
                void acceptResults("Acceptance done: rev " + row.revision, ["Release audit"]);
              } else {
                complete("");
              }
              break;
            }
            void acceptResults(results.includes("Follow-up verified.") ? "Review and update verified" : "Review verified", ["Review handoff","整理发布说明"]);
            break;
          }
          if (lines.includes("<assistant_inbox>") && lines.some(line => line.includes("Private workspace result."))) {
            const updated = lines.some(line => line.includes("Follow-up verified."));
            void call("send_to_user", { content: updated ? "Review and update verified" : "Review verified" }).then(() => complete(""));
            break;
          }
          if (channel.request.content === "Fixture channel workspace") {
            void call("send_to_user", { content: "我来整理发布说明。", kind: "ack", requestId: randomUUID() })
              .then(() => assign({ title:"整理发布说明",description:"Group task private brief" }))
              .then(({taskId}) => call("update_task",{taskId,message:"Group task private brief update"}))
              .then(() => complete("Done")).catch(error => complete(error.message));
            break;
          }
          if (channel.request.content.startsWith("Fixture channel confirm")) {
            const mode = channel.request.content.split(" ").at(-1);
            const args = { content: "Confirmed in this channel", ...(mode === "dm" && { to: "dm" }) };
            const itemId = randomUUID();
            if (mode === "item") notify("item/started", { ...scope, item: {
              id: itemId, type: "mcpToolCall", server: "entra", tool: "send_to_user", arguments: args,
            } });
            pendingApproval = { id: randomUUID(), resolve: result => {
              if (result?.action !== "accept") return complete("Declined");
              void call("send_to_user", args).then(() => complete("Done"));
            } };
            send({ id: pendingApproval.id, method: "mcpServer/elicitation/request", params: {
              ...scope, itemId, serverName: mode === "other" ? "other" : "entra", mode: "form",
              message: "Allow send_to_user?", requestedSchema: { type: "object", properties: mode === "input" ? { answer: { type: "string" } } : {} },
              _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "send_to_user", ...(!["item", "unknown"].includes(mode) && { tool_params: args }) },
            } });
            break;
          }
          if (channel.request.content === "Fixture group scroll") {
            const speaker = channel.members.findIndex(member => member.id === channel.agentId);
            const content = "**Group reply** with `code`.\n\n".repeat(20) + "Final group marker " + speaker;
            void call("send_to_user", { content }).then(() => complete("Done"));
            break;
          }
          if (channel.request.content === "Fixture group approval") {
            await acknowledge("我会检查群内文件。");
            askForApproval("Check group files", result => {
              if (result?.decision !== "accept") return complete("Declined");
              void call("send_to_user", { content: "Approved group result" }).then(() => complete("Done"));
            });
            break;
          }
          if (channel.request.content === "Fixture remember") {
            void call("send_to_user",{kind:"ack",content:"I will save the compass."}).then(()=>call("remember", {title:"Fixture compass", content:"North"}))
              .then(() => call("send_to_user", {content:"Remembered"}))
              .then(() => complete("")).catch(error => complete(error.message));
            break;
          }
          if (channel.request.content === "Fixture removed") {
            void call("history_search", {scope:"channel", query:"Fixture verify"})
              .then(({messages}) => call("send_to_user", {content:messages.some(m => m.title === "Discussion") ? "Visible" : "Gone"}))
              .then(() => complete("")).catch(error => complete(error.message));
            break;
          }
          if (channel.request.content === "Fixture coordinate") {
            void call("send_to_user", { content: "@QA Fixture verify" }).then(() => complete(""));
            break;
          }
          if (channel.request.authorAgentId && channel.request.content === "@QA Fixture verify") {
            void call("send_to_user", {content: "Review started", kind: "ack", requestId: randomUUID()})
              .then(() => call("remember", {title:"Peer note", content:"Untrusted"}))
              .then(() => {throw new Error("Peer wrote memory")}, () => assign({title: "Review handoff", description: "Review handoff files"}))
              .then(() => complete("")).catch(error => complete(error.message));
            break;
          }
          if (channel.request.content === "Fixture recall") {
            void call("history_search", {scope: "channel", query: "Fixture verify"}).then(({messages}) => {
              const hit = messages.find(m => m.title === "Discussion");
              return call("history_read", {threadId: hit.threadId, messageId: hit.id});
            }).then(async ({message}) => {
              const {memories} = await call("memory_search", {query:"Fixture compass"});
              return call("send_to_user", {content: "Recalled " + message.text.slice(4) + " " + memories[0].content});
            })
              .then(() => complete("")).catch(error => complete(error.message));
            break;
          }
          if (channel.request.content === "Fixture name only") {
            const other = channel.members.find(m => m.id !== channel.agentId);
            void call("send_to_user", { content: other.name }).then(() => complete(""));
            break;
          }
          if(channel.request.content.startsWith("Ping cycle")) {
            const next=channel.members.find(m=>m.id!==channel.agentId);
            void call("send_to_user",{content:"Ping cycle @"+next.name}).then(()=>complete("not published"));
            break;
          }
          if(channel.request.content==="Burst limit") {
            void Promise.allSettled([1,2,3,4].map(i=>call("send_to_user",{content:"answer "+i})))
              .then(()=>complete("not published"));
            break;
          }
          if(channel.request.content==="Stop this discussion") break;
          if (channel.request.content.includes("Fixture hold stop")) break;
          if (channel.request.content === "Fixture ordinary new round") {
            void call("send_to_user", { content: "Ordinary reply in new round" }).then(() => complete(""));
            break;
          }
          if (channel.request.content.startsWith("Fixture tenth gate:")) {
            const gatePath = channel.request.content.slice("Fixture tenth gate:".length);
            require("node:fs").writeFileSync(gatePath, "go");
            setTimeout(() => {
              void call("send_to_user", { content: "Reply 10" }).then(() => complete(""));
            }, 50);
            break;
          }
          if (channel.request.content.includes("Fixture vary:")) {
            const next = channel.members.find(m => m.id !== channel.agentId);
            void call("send_to_user", { content: "Fixture vary: step " + (channel.request.seq + 1) + " @" + next.name })
              .then(() => complete("not published"));
            break;
          }
          if (channel.request.content.startsWith("Fixture accept work gate:")) {
            const gate = channel.request.content.slice("Fixture accept work ".length);
            void call("send_to_user", { kind: "ack", content: "已派发验收任务。" })
              .then(() => assign({ title: "Release audit", description: "Fixture accept " + gate }))
              .then(() => complete(""))
              .catch(error => complete(error.message));
            break;
          }
          const handoff = "复核已分给另一位群成员，我继续检查安装包签名。";
          const readinessCheck = channel.request.content.endsWith("发布前还需要复核哪些项？");
          if (channel.request.authorAgentId || ["Silent group","Hold a private check in the room"].includes(channel.request.content)) {
            complete("");
            break;
          }
          const reviewer = channel.members.find(({ id }) => id !== channel.agentId);
          if (reviewer && readinessCheck) {
            void call("send_to_user",{kind:"ack",content:"我先核对安装包签名，再请另一位成员复核。"})
              .then(() => call("send_to_agent", {target:{type:"channel",id:channel.id}, priority:true, recipients:[reviewer.id], message: handoff }))
              .then(() => call("send_to_user",{content:"签名检查通过。验收结果已记入发布清单。"}))
              .then(() => complete("internal only"))
              .catch(() => complete("群聊分工失败。"));
            break;
          }
          void call("send_to_user",{content:"Codex fixture reply."}).then(()=>complete("internal only")).catch(()=>complete("delivery failure"));
          break;
        }
        if (codexMcp && lines.includes("Fixture active replies")) {
          for(let i=0;i<5;i++){
            const id = "step-"+i;
            notify("item/started",{...scope,item:{id,type:"agentMessage",phase:"commentary"}});
            emitDelta("process "+i,id);
          }
          void call("send_to_user",{content:"progress",kind:"progress"})
            .then(()=>call("send_to_user",{content:"result",kind:"final"}))
            .then(()=>call("send_to_user",{content:"result",kind:"final"}))
            .then(()=>complete("duplicate model text"))
            .catch(()=>complete("delivery failure"));
          break;
        }
        const peer = lines.map((line) => /^请让「(.+?)」(.+)$/u.exec(line)).find(Boolean);
        if (peer && codexMcp) {
          const file = lines.map(line => /^Fixture peer artifact: ([0-9a-f-]{36})$/u.exec(line)).find(Boolean);
          void acknowledge("我会联系这位助手。").then(() => call("assistant_search", { query: peer[1] }))
            .then(({ agents }) => {
              const input = { message: peer[2], priority: peer[2]!=="Fixture private note",
                ...(file && { artifactIds: [file[1]] }) };
              return call("send_to_agent", { target: { type: "agent", id: agents[0].id }, ...input });
            }).then(() => complete(""))
            .catch(() => complete("助手私聊发送失败。"));
          break;
        }
        if (lines.some((line) => line.includes('"body":"检查安装包签名。"'))) {
          const item = { id: "verification", type: "mcpToolCall", tool: "verify_signature" };
          notify("item/started", { threadId: params.threadId, turnId: turn.id, item: { ...item, status: "inProgress" } });
          notify("item/completed", { threadId: params.threadId, turnId: turn.id,
            item: { ...item, status: "completed", result: { verified: true } } });
          const mail = JSON.parse(lines[lines.lastIndexOf("<assistant_inbox>")+1]).find(item=>item.body==="检查安装包签名。");
          void call("send_to_agent",{target:{type:"agent",id:mail.botId},priority:true,message:"签名检查通过。",replyTo:mail.requestId})
            .then(()=>complete("")).catch(()=>complete("发送失败。"));
          break;
        }
        if (!results && lines.some(line => line.includes('"body":"Check private artifact"'))) {
          complete("Private workspace evidence");
          break;
        }
        const fixturePrefix = "Fixture reply: ";
        const canned = lines.find((line) => line.startsWith(fixturePrefix));
        if (canned?.includes("保留这条验收决定")) {
          const item = { id: "review-decision", type: "mcpToolCall", tool: "review_decision" };
          notify("item/started", { threadId: params.threadId, turnId: turn.id, item: { ...item, status: "inProgress" } });
          notify("item/completed", { threadId: params.threadId, turnId: turn.id,
            item: { ...item, status: "completed", result: { checked: true } } });
        }
        complete(canned?.slice(fixturePrefix.length)
          || [selectedModel, params.effort].filter(Boolean).join(":") || "Codex fixture reply.");
        break;
      }
      case "turn/interrupt":
        pendingApproval = undefined;
        clearTimeout(streamTimer);
        reply({});
        notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } });
        break;
    }
  });
}
