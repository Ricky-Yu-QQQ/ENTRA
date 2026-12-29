import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { app: { type: "string" }, case: { type: "string" } } });
assert.equal(process.platform, "linux", "Use a Linux X11 session for the screen regression");
assert.ok(process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS, "X11 and a D-Bus session are required");
assert.ok(values.case === undefined || ["draft-undo", "new-agent", "remote-profile", "clipboard-chat", "local-stream-scroll", "trace-load", "trace-reader", "usage-selection"].includes(values.case),
  "Unknown Linux window case");

const desktop = resolve(import.meta.dirname, "../..");
const repository = resolve(desktop, "../..");
const dmabuf = process.env.WEBKIT_DISABLE_DMABUF_RENDERER;
const rendering = dmabuf === "0" ? "dmabuf-enabled" : dmabuf === "1" ? "dmabuf-disabled" : "default";
const output = join(desktop, "build/ui-review/linux-native", rendering);
const manifest = join(desktop, "src-tauri/Cargo.toml");
const binary = values.app ? resolve(values.app) : join(
  process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(desktop, "src-tauri/target"),
  "debug/entra-desktop",
);

if (!values.app) {
  execFileSync("npm", ["run", "build:web", "-w", "@entra/desktop"], { cwd: repository, stdio: "inherit" });
  execFileSync(process.env.CARGO || "cargo", ["build", "--locked", "--manifest-path", manifest,
    "--features", "tauri/custom-protocol"], { cwd: repository, stdio: "inherit" });
}

await mkdir(output, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), "entra-linux-ui-"));
const env = {
  ...process.env,
  GDK_BACKEND: "x11",
  NO_AT_BRIDGE: "0",
  APPIMAGE_EXTRACT_AND_RUN: "1",
  ENTRA_WORKSPACE_HOST_NAME: "Linux UI Fixture",
  TMPDIR: temporary,
  XDG_CONFIG_HOME: join(temporary, "config"),
  XDG_DATA_HOME: join(temporary, "data"),
  XDG_CACHE_HOME: join(temporary, "cache"),
  XDG_STATE_HOME: join(temporary, "state"),
};
delete env.ENTRA_DATA_DIR;
delete env.ENTRA_DESKTOP_DEV_NODE;
delete env.ENTRA_LOCAL_TOKEN;

const daemons = [];
async function startFixture(name, args = []) {
  const log = await open(join(output, `${name}.log`), "w", 0o600);
  try {
    const daemon = fork(fileURLToPath(new URL(`../../ui-tests/${name}.mts`, import.meta.url)), args, {
      cwd: repository, env: { ...env, ENTRA_UI_TEST_PORT: "0" }, execArgv: ["--import", "tsx"],
      stdio: ["ignore", log.fd, log.fd, "ipc"],
    });
    const stopped = once(daemon, "exit");
    daemons.push({ daemon, stopped });
    const [message] = await Promise.race([
      once(daemon, "message", { signal: AbortSignal.timeout(20_000) }),
      stopped.then(([code]) => { throw new Error(`${name} stopped before listening (${code})`); }),
    ]);
    return message;
  } finally {
    await log.close();
  }
}

async function request({ url, token }, resource, body) {
  const response = await fetch(new URL(`/api/${resource}`, url), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `Fixture resource ${resource} returned ${response.status}`);
  return response;
}

async function runScreen(caseName, { url, dataDir }, ...args) {
  const screenshots = join(output, caseName);
  await rm(screenshots, { recursive: true, force: true });
  await mkdir(screenshots);
  const { port } = new URL(url);
  const python = fileURLToPath(new URL("./screen.py", import.meta.url));
  const check = spawn("/usr/bin/python3", [python, caseName, binary, screenshots, ...args], {
    cwd: repository,
    env: {
      ...env,
      // WebKitGTK persists the channel cost acknowledgement across windows.
      XDG_DATA_HOME: join(temporary, "data", caseName),
      ENTRA_DESKTOP_PORT: port,
      ...(dataDir ? { ENTRA_DATA_DIR: dataDir } : {}),
    },
    stdio: "inherit",
  });
  const [code] = await once(check, "exit");
  assert.equal(code, 0, `${caseName} Linux window test failed. See ${screenshots}`);
}

try {
  if (!values.case || values.case === "new-agent") {
    const url = await startFixture("server");
    await runScreen("new-agent", { url });
  }
  if (!values.case || values.case === "usage-selection") {
    const local = { url: await startFixture("server") };
    const { conversation } = await (await request(local, "agents", {
      name: "Usage selection", providerId: "codex-app-server", greetingLanguage: "zh-CN",
    })).json();
    await request(local, `conversations/${conversation.id}/prompt`, {
      content: "Fixture metered reply: " + JSON.stringify({
        reply: "Usage recorded", inputTokens: 300, cachedInputTokens: 100, outputTokens: 20,
      }),
    });
    await runScreen("usage-selection", local);
  }
  if (!values.case || values.case === "trace-load") {
    const local = { url: await startFixture("server") };
    const name = "Linux Trace Bot";
    const { conversation } = await (await request(local, "agents", {
      name, providerId: "codex-app-server", greetingLanguage: "zh-CN",
    })).json();
    const { conversation: side } = await (await request(local, `conversations/${conversation.id}/side-threads`, { title: "Process workspace" })).json();
    await request(local, `conversations/${side.id}/prompt`, { content: "Fixture reply: 保留这条验收决定。" });
    await runScreen("trace-load", local, name, side.id);
  }
  if (!values.case || values.case === "trace-reader") {
    const local = { url: await startFixture("server") };
    const name = "Linux Reader Bot";
    const { conversation } = await (await request(local, "agents", {
      name, providerId: "codex-app-server", greetingLanguage: "zh-CN",
    })).json();
    const { conversation: side } = await (await request(local, `conversations/${conversation.id}/side-threads`, { title: "Reader workspace" })).json();
    await request(local, `conversations/${side.id}/prompt`, { content: "Fixture reply: Reader history\n\n" + "Earlier message.\n\n".repeat(36) });
    await runScreen("trace-reader", local, name, side.id);
  }
  for (const scenario of ["local-stream-scroll", "draft-undo"]) {
    if (values.case && values.case !== scenario) continue;
    const local = { url: await startFixture("server") };
    const name = "Linux Local Scroll Bot";
    const { conversation, agent } = await (await request(local, "agents", {
      name, providerId: "codex-app-server", greetingLanguage: "zh-CN",
    })).json();
    if (scenario === "local-stream-scroll") await request(local, `conversations/${conversation.id}/prompt`, {
      content: "Fixture reply: History seeded\n\n" + "Earlier message for scroll history.\n\n".repeat(32),
    });
    const second = await (await request(local, "agents", {
      name: "Linux Second Bot", providerId: "codex-app-server",
    })).json();
    const { channel } = await (await request(local, "channels", {
      title: "Linux Scroll Room", memberIds: [agent.id, second.agent.id],
    })).json();
    if (scenario === "draft-undo") await runScreen(scenario, local, name);
    else await runScreen(scenario, local, name, conversation.id, channel.id);
  }
  if (!values.case || values.case === "remote-profile") {
    const [peer, local] = await startFixture("workspace-server", ["--ipc-endpoints"]);
    const { invite } = await (await request(peer, "workspace/invites", { endpoint: peer.url })).json();
    await request(local, "workspace/join", invite);
    const renamed = "Linux Peer 73";
    await runScreen("remote-profile", local, renamed);
    const { agents } = await (await request(peer, "agents")).json();
    assert.ok(agents.some(({ name }) => name === renamed), "The peer daemon did not save the renamed Bot");
  }
  if (!values.case || values.case === "clipboard-chat") {
    const [peer, local] = await startFixture("workspace-server", ["--ipc-endpoints"]);
    const { invite } = await (await request(peer, "workspace/invites", { endpoint: peer.url })).json();
    await request(local, "workspace/join", invite);
    await request(peer, `conversations/${peer.conversationId}/prompt`, {
      content: "Fixture reply: Markdown ready",
      attachments: [{ name: "preview.md", mimeType: "text/markdown", bytes: Buffer.from("# 标题_测试\n正文。").toString("base64") }],
    });
    try {
      await runScreen("clipboard-chat", local);
    } catch (error) {
      const { messages } = await (await request(peer, `conversations/${peer.conversationId}/messages`)).json();
      console.error("Remote clipboard fixture status", {
        recordedLongPrompt: messages.some(({ role, content }) => role === "user" && content.includes("History position fixture 32")),
        recordedFinalReply: messages.some(({ role, content }) => role === "assistant" && content.includes("The workspace inspection was declined")),
      });
      throw error;
    }
    const { messages } = await (await request(peer, `conversations/${peer.conversationId}/messages`)).json();
    const sent = messages.find(({ role, content }) => role === "user" && content === "Clipboard text across hosts");
    assert.ok(sent, "The Bot host did not receive the pasted text");
    assert.equal(sent.artifacts.length, 1);
    const asset = sent.artifacts[0];
    const raw = Buffer.from(await (await request(peer, `artifacts/${asset.id}`)).arrayBuffer());
    assert.equal(asset.mimeType, "image/png");
    assert.equal(raw.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(raw.readUInt32BE(16), 32);
    assert.equal(raw.readUInt32BE(20), 20);
  }
} finally {
  for (const { daemon } of daemons) {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM");
  }
  await Promise.allSettled(daemons.map(({ stopped }) => stopped));
  await rm(temporary, { recursive: true, force: true });
}
