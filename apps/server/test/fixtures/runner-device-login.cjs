const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const { createInterface } = require("node:readline");

const grok = basename(process.argv[1]) === "grok";
const openCode = basename(process.argv[1]) === "opencode";
const home = grok ? process.env.GROK_HOME : process.env.CODEX_HOME;
const auth = join(home, "auth.json");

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
          agentCapabilities: { loadSession: true },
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
      case "session/load":
        if (openCode || isAuthorized()) reply({ sessionId: params.sessionId ?? "acp-fixture", configOptions: [{
          id: "model", category: "model", type: "select", currentValue: models[0].value,
          options: [{ name: "Models", group: "models", options: models }],
        }, ...(openCode ? [] : [effortOptions])] });
        else fail();
        break;
      case "session/set_config_option":
        if (params.configId === "model" && models.some(({ value }) => value === params.value)) selectedModel = params.value;
        else if (!openCode && params.configId === effortOptions.id &&
          effortOptions.options.some(({ value }) => value === params.value)) selectedEffort = params.value;
        else { fail(); break; }
        reply({});
        break;
      case "session/prompt":
        notify("session/update", { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: {
            type: "text", text: [selectedModel, selectedEffort].filter(Boolean).join(":") || "Grok fixture reply.",
          },
        } });
        reply({ stopReason: "end_turn" });
        break;
      case "thread/start":
      case "thread/resume":
        selectedModel = params.model || "";
        if (isAuthorized()) reply({ thread: { id: params.threadId ?? "codex-fixture" } });
        else fail();
        break;
      case "turn/start": {
        const turn = { id: "fixture-turn", status: "completed" };
        reply({ turn });
        const fixturePrefix = "Fixture reply: ";
        const canned = params.input?.flatMap((item) => item.type === "text" ? item.text.split("\n") : [])
          .find((line) => line.startsWith(fixturePrefix));
        const delta = canned?.slice(fixturePrefix.length)
          || [selectedModel, params.effort].filter(Boolean).join(":") || "Codex fixture reply.";
        notify("item/agentMessage/delta", { threadId: params.threadId, turnId: turn.id, delta });
        notify("turn/completed", { threadId: params.threadId, turn });
        break;
      }
    }
  });
}
