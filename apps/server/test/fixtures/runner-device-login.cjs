const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { basename, join } = require("node:path");
const { createInterface } = require("node:readline");

const grok = basename(process.argv[1]) === "grok";
const openCode = basename(process.argv[1]) === "opencode";
const home = grok ? process.env.GROK_HOME || join(homedir(), ".grok")
  : process.env.CODEX_HOME || join(homedir(), ".codex");
const auth = join(home, "auth.json");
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

if (grok && process.argv[2] === "--version") {
  process.stdout.write("grok 1.0.98 (fixture) [stable]\n");
} else if (grok && process.argv[2] === "login") {
  if (process.argv[3] !== "--device-auth") process.exit(2);
  process.stderr.write("To sign in, open this URL in your browser:\n\n");
  process.stderr.write("  https://accounts.x.ai/oauth2/device?user_code=DEMO-GROK\n\n");
  whenAuthorized((success) => process.exit(success ? 0 : 1));
} else {
  let selectedModel = "";
  let selectedEffort = "";
  let codexMcp;
  const grokModels = [
    { value: "grok-fast", name: "Grok Fast" },
    { value: "grok-deep", name: "Grok Deep" },
  ];
  const models = openCode ? [{ value: "opencode/big-pickle", name: "Big Pickle" }] : grokModels;
  const effortOptions = {
    id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "medium",
    options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
  };
  const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    const reply = (result) => send({ id, result });
    const fail = () => send({ id, error: { code: -32000, message: "Fixture credentials required" } });
    const notify = (method, params) => send({ method, params });
    switch (method) {
      case "initialize":
        reply(openCode ? { protocolVersion: 1, agentInfo: { name: "opencode", version: "1.19.6" } } : grok ? {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          authMethods: [{ id: "grok.com" }, ...(existsSync(auth) ? [{ id: "cached_token" }] : [])],
        } : { userAgent: "codex/0.171.0 (fixture)" });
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
      case "session/new":
      case "session/load": {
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
        notify("session/update", { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: {
            type: "text", text: [selectedModel, selectedEffort].filter(Boolean).join(":") || "Grok fixture reply.",
          },
        } });
        reply({ stopReason: "end_turn", ...(nativeForks && { _meta: { promptId: turn.id } }) });
        break;
      }
      case "thread/start":
      case "thread/resume":
        selectedModel = params.model || "";
        codexMcp = params.config?.mcp_servers?.entra;
        if (isAuthorized()) reply({ thread: { id: params.threadId ?? (nativeForks ? randomUUID() : "codex-fixture") } });
        else fail();
        break;
      case "thread/fork": {
        const index = readTurns(params.threadId).findIndex(({ id }) => id === params.lastTurnId);
        reply({ thread: { id: forkTurns(params.threadId, index) } });
        break;
      }
      case "thread/turns/list":
        reply({ data: readTurns(params.threadId).slice(-1) });
        break;
      case "turn/start": {
        const turn = { id: nativeForks ? randomUUID() : "fixture-turn", status: "completed" };
        if (nativeForks) writeTurns(params.threadId, [...readTurns(params.threadId), turn]);
        reply({ turn });
        const lines = params.input?.flatMap((item) => item.type === "text" ? item.text.split("\n") : []) ?? [];
        const complete = (delta) => {
          notify("item/agentMessage/delta", { threadId: params.threadId, turnId: turn.id, delta });
          notify("turn/completed", { threadId: params.threadId, turn });
        };
        const peer = lines.map((line) => /^请让「(.+?)」(.+)$/u.exec(line)).find(Boolean);
        if (peer && codexMcp) {
          const call = async (name, args) => {
            const response = await fetch(codexMcp.url, {
              method: "POST", headers: { ...codexMcp.http_headers,
                "content-type": "application/json", accept: "application/json, text/event-stream" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
                name, arguments: args,
              } }),
            });
            const { result } = await response.json();
            if (!result || result.isError) throw new Error("Fixture assistant tool call failed");
            return JSON.parse(result.content[0].text);
          };
          void call("assistant_search", { query: peer[1] })
            .then(({ agents }) => call("send_to_agent", {
              targetAgentId: agents[0].id, message: peer[2], priority: true,
            })).then(() => complete("已发送给验收助手。"))
            .catch(() => complete("助手私聊发送失败。"));
          break;
        }
        if (lines.some((line) => line.includes('"body":"检查安装包签名。"'))) {
          complete("签名检查通过。");
          break;
        }
        const fixturePrefix = "Fixture reply: ";
        const canned = lines.find((line) => line.startsWith(fixturePrefix));
        complete(canned?.slice(fixturePrefix.length)
          || [selectedModel, params.effort].filter(Boolean).join(":") || "Codex fixture reply.");
        break;
      }
    }
  });
}
