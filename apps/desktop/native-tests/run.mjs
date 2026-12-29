import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test, before, after } from "node:test";
import { verifyCandidateWindow, prepare, removeScratch, scratch, waitFor, workspace } from "./fixtures.mjs";
import { nativeWindow } from "./window.mjs";

const details = "#bot-details";
const composer = ".composer textarea";
const settings = ".workspace-settings-dialog";
const busy = "本机仍有任务或对话在运行。请完成或取消后重试。";
let root;
let fixture;

before(async () => {
  root = await scratch();
  fixture = await prepare(root);
});
after(async () => { if (root) await removeScratch(root); });

function bot(host, name) {
  return host.api("agents", { body: {
    name, avatarId: "ocean", providerId: "simulated", greetingLanguage: "zh-CN",
  } });
}

async function prompt(host, conversation, content, status) {
  const { runId } = await host.api(`conversations/${conversation.id}/prompt`, { body: { content } });
  await waitFor(`${content} to become ${status}`, async () =>
    (await host.api(`runs/${runId}/trace`)).run.status === status);
  return runId;
}

async function openBot(win, name) {
  await win.click(name, { root: ".chat-list" });
  await win.click(`查看助手资料：${name}`, { selector: ".bot-details-toggle" });
}

async function showVersion(win, version) {
  await win.text(settings, `本机守护进程 ${version}`);
}

async function openUpdates(win) {
  await win.click("设置", { selector: ".workspace-settings-button" });
  await win.click("桌面更新", { root: `${settings} nav` });
}

async function exitDesktop(win, host, action) {
  try {
    await win.exit(action);
  } catch (error) {
    const owner = await host.marker().catch(() => "released");
    const health = await host.api("health").catch(() => "unreachable");
    const log = await readFile(`${host.data}/daemon.log`, "utf8").catch(() => "");
    const detail = [error.message, `Daemon lock: ${owner}`, `Daemon health: ${JSON.stringify(health)}`,
      ...log.trimEnd().split("\n").slice(-18)].join("\n");
    throw new Error(detail, { cause: error });
  }
}

test("macOS anchors the runtime picker to each button and switches a workspace independently", async (t) => {
  const host = await workspace(fixture, `${root}/session-model`, "Mac runtime fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  const { agent, conversation } = await host.api("agents", { body: {
    name: "Native Runtime Bot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await prompt(host, conversation, "Prepare the runtime picker.", "COMPLETED");
  const { conversation: side } = await host.api(`conversations/${conversation.id}/side-threads`, { body: { title: "Runtime workspace" } });
  const chat = ".chat-header-tools .runner";
  const detail = '.context-runtime-button[aria-label="切换运行时与模型"]';
  const picker = ".runner-picker-dialog[open]";
  async function openPicker(trigger) {
    await win.click(null, { selector: trigger });
    await waitFor("runtime popup at its trigger", () => win.evaluate((trigger, picker) => {
      const anchor = document.querySelector(trigger).getBoundingClientRect();
      const dialog = document.querySelector(picker);
      if (!dialog) return false;
      const bounds = dialog.getBoundingClientRect();
      return Math.abs(bounds.right - anchor.right) < 18 &&
        (Math.abs(bounds.top - anchor.bottom - 6) < 2 || Math.abs(anchor.top - bounds.bottom - 6) < 2);
    }, trigger, picker));
  }
  async function chooseModel(name) {
    await win.click(name, { root: picker });
    await win.click("应用", { root: picker });
    await waitFor("runtime choice saved", async () => !await win.read(picker, "visible"));
  }
  await win.text(".chat-list", agent.name);
  await openBot(win, agent.name);
  await openPicker(detail);
  await win.screenshot("native-chat-runtime-details");
  await chooseModel("Codex Deep");
  await win.text(chat, "codex-deep");
  await openPicker(chat);
  await win.screenshot("native-chat-runtime-header");
  await win.key("\u001b", 53);
  await waitFor("focus restored to the runtime button", () => win.read(chat, "focused"));

  await win.click("会话列表");
  await waitFor("workspace menu anchored to the chat list", () => win.evaluate(() => {
    const menu = document.querySelector(".conversation-switcher-content");
    const leading = document.querySelector(".chat-header-leading");
    return menu && leading && Math.abs(menu.getBoundingClientRect().left - leading.getBoundingClientRect().left) < 1;
  }));
  await win.click("Runtime workspace", { root: ".workspace-popover-panel" });
  await win.text(chat, "codex-fast");
  await openPicker(chat);
  await chooseModel("Codex Deep");
  await win.text(chat, "codex-deep");
  await openPicker(chat);
  await chooseModel("Codex Fast");
  await win.text(chat, "codex-fast");
  await win.text(detail, "codex-deep");
  const { conversations } = await host.api("conversations");
  assert.equal(conversations.find(({ id }) => id === side.id).runtimeOverride.modelName, "codex-fast");
  await openPicker(chat);
  await win.click("使用 Bot 默认", { root: picker });
  await win.text(chat, "codex-deep");
  await win.click("设置", { selector: ".workspace-settings-button" });
  await win.click("运行时", { root: `${settings} nav` });
  await win.click(null, { root: settings, selector: ".provider-record[href$='codex-app-server']" });
  await win.text(".runtime-agents", agent.name);
  await waitFor("linked Bot avatar", () => win.read(".runtime-agents .avatar canvas[data-ready]", "visible"));
  await win.screenshot("native-runtime-agents");
});

test("macOS opens connector settings and persists a runtime connector switch", async (t) => {
  const host = await workspace(fixture, root + "/connectors", "Mac connector fixture");
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await win.click("连接器", { root: ".workspace-account" });
  await win.text(".connector-catalog", "Gmail");
  assert.equal(await win.evaluate(() => !!document.querySelector(".page-scroller .connector-catalog")), true);
  await win.click(null, { selector: '.connector-catalog a[href$="github"]' });
  await win.text(".connector-detail", "个人令牌直连 GitHub");
  await win.screenshot("github-direct-native");
  await win.click(null, { selector: ".connector-detail .connector-back" });
  await win.click("连接 Gmail", { root: ".connector-catalog" });
  await win.text(".connector-sign-in", "此工作区尚未启用 Gmail 登录");
  await win.screenshot("connector-setup-native");
  await win.click("关闭", { root: ".connector-sign-in" });
  const codex = '[type="radio"][aria-label="Codex · 禁止"]';
  await win.click(null, { selector: codex });
  await waitFor("runtime connector disabled", async () => (await host.api("connectors")).nativeDisabled.includes("codex-app-server"));
  await waitFor("disabled policy selected", () => win.evaluate(() => document.querySelector('[aria-label="Codex · 禁止"]')?.checked));
  await win.screenshot("connector-settings-native");
  await win.click(null, { selector: '[type="radio"][aria-label="Codex · 免审批"]' });
  await waitFor("runtime connector enabled", async () => !(await host.api("connectors")).nativeDisabled.includes("codex-app-server"));
  await win.click(null, { selector: ".workspace-account .action-outcomes" });
  await waitFor("connector page closed", async () => !await win.read(".connector-catalog", "visible"));
});

test("macOS clicks focus and save Bot profile fields, isolate avatar changes and browse real attachments", async (t) => {
  const host = await workspace(fixture, `${root}/profile`, "Mac profile fixture");
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("Tauri WKWebView", () => win.evaluate(() =>
    !!window.__TAURI_INTERNALS__ && navigator.userAgent.includes("AppleWebKit")));
  await waitFor("bundled daemon", async () => (await host.api("health")).version === fixture.version);
  const { agent, conversation } = await bot(host, "Native Profile Bot");
  await prompt(host, conversation, "Create a diff for the attachments click test", "COMPLETED");
  await openBot(win, agent.name);
  const name = `${details} input[aria-label="助手名称"]`;

  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Unsent native draft");
  await win.click("修改助手名称", { root: details });
  await win.replaceText(name, "  Renamed Native Bot  ");
  await win.key("\r", 36);
  await win.text(".bot-details-toggle", "Renamed Native Bot");
  assert.equal(await win.read(composer, "value"), "Unsent native draft");

  await win.click("修改助手名称", { root: details });
  await win.replaceText(name, "Cancelled native edit");
  await win.key("\u001b", 53);
  await waitFor("Escape to return focus to the saved name", () => win.read(`${details} .context-name-trigger`, "focused"));
  await win.text(`${details} .context-name-trigger`, "Renamed Native Bot");
  assert.equal(await win.evaluate(() => document.querySelector('#bot-details button[aria-label="修改描述"]') === null), true);
  await win.click("附件", { root: details });
  await win.text(`${details} .context-files`, "Workspace notes.diff");
  await win.click("媒体", { root: details });
  await win.text(details, "没有此类附件");
  await win.click("文件", { root: details });
  await win.click(null, { root: details, selector: ".context-file[data-hint='Workspace notes.diff']" });
  await win.text(".right-pane-preview", "Workspace notes.diff");
  await win.click("保存文件", { root: ".right-pane-preview" });
  await win.cancelFilePanel();
  await waitFor("the artifact cancellation to finish", async () =>
    (await win.read(".right-pane-preview .artifact-save", "disabled")) === false);
  await assert.rejects(access(`${host.data}/Workspace notes.diff`), { code: "ENOENT" });
  await win.click("关闭预览", { root: ".right-pane-preview" });
  await win.click("信息", { root: details });
  await win.text(details, "Renamed Native Bot");

  const avatar = `${details} [aria-label="编辑助手形象"]:not(button)`;
  const portrait = `${avatar} .avatar-preview`;
  await win.click("编辑助手形象", { root: details });
  await win.click("猫头", { root: avatar });
  assert.equal(await win.read(portrait, "data-shape"), "cat");
  await win.click("取消", { root: avatar });
  assert.notEqual(await win.read(".bot-details-toggle .avatar", "data-shape"), "cat");
  await win.click("编辑助手形象", { root: details });
  await win.click("猫头", { root: avatar });
  await win.click("翡翠", { root: avatar });
  await win.screenshot("native-bot-avatar");
  await win.click("保存", { root: avatar });
  await waitFor("saved avatar in chat", async () =>
    (await win.read(".bot-details-toggle .avatar", "data-shape")) === "cat");
  const { agents } = await host.api("agents");
  const saved = agents.find(({ id }) => id === agent.id);
  assert.equal(saved.name, "Renamed Native Bot");
  assert.equal(saved.avatarId, "jade");
  assert.equal(saved.avatarDesign.shape, "cat");
  assert.equal(await win.read(composer, "value"), "Unsent native draft");

  await exitDesktop(win, host, "close");
  await host.stopped();
});

test("macOS keeps a long quote within the chat dock", async (t) => {
  const host = await workspace(fixture, `${root}/quote`, "Long quote");
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("the native daemon", () => host.api("health"));
  await bot(host, "Quote Bot");
  await win.click("Quote Bot", { root: ".chat-list" });
  await win.click(null, { selector: composer });
  const centered = () => win.evaluate(() => {
    const box = document.querySelector(".chat-dock .composer");
    const mid = el => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
    return Array.from(box.querySelectorAll("textarea, button")).filter(el => el.clientWidth)
      .every(el => Math.abs(mid(el) - mid(box)) <= 1);
  });
  await waitFor("centered empty composer", centered);
  await win.replaceText(composer, "输入一行");
  await waitFor("centered single line", centered);
  await win.screenshot("single-line");
  await win.replaceText(composer, "长消息预览不应挤出发送按钮".repeat(32));
  await win.click("发送", { root: ".composer" });
  await win.text(".transcript article.user", "长消息预览");
  await waitFor("the reply to finish", () => win.evaluate(() => !!document.querySelector(".composer button.send")));
  const bounds = () => win.evaluate(() => {
    const frame = document.querySelector(".chat-dock .composer").getBoundingClientRect();
    return [frame.left, frame.right];
  });
  const before = await bounds();
  await win.click("消息操作", { root: ".transcript article.user" });
  await win.click("回复", { root: '[role="menu"]' });
  await win.text(".message-reply-draft", "长消息预览");
  assert.deepEqual(await bounds(), before);
  await win.screenshot("long-quote");
  await win.click("取消回复", { root: ".composer" });
  assert.deepEqual(await bounds(), before);
  await exitDesktop(win, host, "close");
});

test("macOS opens the Bot menu at the caret and fits a multi-image preview", async (t) => {
  const host = await workspace(fixture, `${root}/composer`, "Native chat fixture");
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("the native daemon", () => host.api("health"));
  const { conversation } = await bot(host, "Preview Bot");
  await bot(host, "Mention Target");
  await win.click("Preview Bot", { root: ".chat-list" });
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Draft @Mention");
  await waitFor("the caret to reach the end of the mention", async () =>
    await win.read(composer, "selectionEnd") === "Draft @Mention".length);
  const menu = ".bot-mentions";
  await win.text(menu, "Mention Target");
  await waitFor("the menu to align near the caret", () => win.evaluate(() => {
    const field = document.querySelector(".composer textarea").getBoundingClientRect();
    const menu = document.querySelector(".bot-mentions").getBoundingClientRect();
    return menu.left > field.left + 35 && Math.abs(menu.bottom - field.top) < 20;
  }));
  await win.screenshot("native-chat-bot-menu");
  await win.click(null, { root: menu, selector: "[role=option]" });
  assert.equal(await win.read(composer, "value"), "Draft @Mention Target ");
  await win.text(".inline-draft .message-bot-mention", "@Mention Target");
  assert.equal(await win.read(composer, "hidden"), true);
  await win.screenshot("native-inline-mention");

  await win.evaluate(() => {
    const data = new DataTransfer();
    for (const [name, width, height] of [["Landscape", 1400, 350], ["Portrait", 350, 1400]]) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      context.fillStyle = width > height ? "#8e321e" : "#185bd1";
      context.fillRect(0, 0, width, height);
      context.strokeStyle = "#fff";
      context.strokeRect(5, 5, width - 10, height - 10);
      const encoded = canvas.toDataURL().split(",")[1];
      const bytes = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
      data.items.add(new File([bytes], name + ".png", { type: "image/png" }));
    }
    const editor = document.querySelector(".inline-draft");
    const dropped = new DataTransfer();
    dropped.items.add(data.files[0]);
    editor.dispatchEvent(new DragEvent("drop", { dataTransfer: dropped, bubbles: true, cancelable: true }));
    const pasted = new DataTransfer();
    pasted.items.add(data.files[1]);
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: pasted, bubbles: true }));
  });
  const viewer = ".right-pane-preview";
  const canvasFits = (name, ratio) => win.evaluate((name, ratio) => {
    const frame = document.querySelector(".image-viewport").getBoundingClientRect();
    const image = document.querySelector(".image-viewport img");
    if (!image || image.alt !== name) return false;
    const bounds = image.getBoundingClientRect();
    return bounds.width > 0 && Math.abs(bounds.width / bounds.height - ratio) < 0.02 &&
      bounds.width <= frame.width + 1 && bounds.height <= frame.height + 1;
  }, name, ratio);
  await win.click("预览 Landscape.png", { root: ".composer" });
  await waitFor("the whole landscape", () => canvasFits("Landscape.png", 4));
  await win.click("下一张", { root: viewer });
  await waitFor("the whole portrait", () => canvasFits("Portrait.png", 0.25));
  await win.screenshot("native-chat-portrait");
  await win.evaluate(() => {
    const frame = document.querySelector(".image-viewport");
    frame.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }));
  });
  await waitFor("wheel zoom", () => win.evaluate(() => {
    const frame = document.querySelector(".image-viewport");
    return frame.scrollHeight > frame.clientHeight;
  }));
  await win.click("适应窗口", { root: viewer });
  await win.click("放大", { root: viewer });
  await waitFor("the image to scroll when zoomed", () => win.evaluate(() => {
    const frame = document.querySelector(".image-viewport");
    return frame.scrollHeight > frame.clientHeight;
  }));
  await win.click("适应窗口", { root: viewer });
  await waitFor("the whole portrait after zoom", () => canvasFits("Portrait.png", 0.25));
  await win.click("关闭预览", { root: viewer });
  await win.click("移除附件 Portrait.png", { root: ".composer" });
  assert.equal(await win.read(composer, "value"), "Draft @Mention Target ");
  await win.click("发送", { root: ".composer" });
  // The first reply scrolls the transcript. Let the sent tile settle before the AppKit mouse-down.
  await waitFor("the first reply to finish", () => win.evaluate(() =>
    [...document.querySelectorAll(".transcript article.assistant")].at(-1)?.textContent.includes("The simulated review is complete") &&
    !document.querySelector(".composer button.stop")));
  await win.click("Landscape.png", { root: ".transcript" });
  await waitFor("the sent image to open", () => canvasFits("Landscape.png", 4));
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Send while the image is open");
  await win.click("发送", { root: ".composer" });
  await win.text(".transcript", "Send while the image is open");
  await waitFor("the new reply while the image stays open", () => win.evaluate(() => {
    const replies = [...document.querySelectorAll(".transcript article.assistant")];
    const sent = [...document.querySelectorAll(".transcript article.user")].at(-1);
    const reply = replies.at(-1);
    return reply?.textContent.includes("The simulated review is complete") &&
      !!(sent?.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
  }));
  await waitFor("the image to stay visible beside the reply", () => canvasFits("Landscape.png", 4));
  await waitFor("the new reply to be visible in the expanded history", () => win.evaluate(() => {
    if (document.querySelector(".composer button.stop")) return false;
    const transcript = document.querySelector(".transcript");
    const reply = [...transcript.querySelectorAll("article.assistant .bubble")].at(-1)?.getBoundingClientRect();
    const bounds = transcript.getBoundingClientRect();
    return !!reply && reply.top < bounds.bottom && reply.bottom > bounds.top;
  }));
  await win.screenshot("native-chat-image-reply");
  await win.click("关闭预览", { root: viewer });
  const { runId } = await host.api(`conversations/${conversation.id}/prompt`, { body: {
    content: "Review the attachment",
    attachments: [{ name: "preview.md", mimeType: "text/markdown", bytes: Buffer.from("# 标题_测试\n正文。").toString("base64") }],
  } });
  await waitFor("the Markdown attachment to settle", async () =>
    (await host.api(`runs/${runId}/trace`)).run.status === "COMPLETED");
  await win.click("preview.md", { root: ".transcript" });
  await win.click("源码", { root: viewer });
  await win.text(".preview-code", "正文。");
  await win.click("展开至主工作区", { root: viewer });
  await win.screenshot("native-chat-markdown-expanded");
  await win.click("还原分栏", { root: viewer });
  await win.click("关闭预览", { root: viewer });
  await exitDesktop(win, host, "close");
});

test("macOS creates a Bot on a peer and sends from the resulting main chat", async (t) => {
  const local = await workspace(fixture, `${root}/create-local`, "Create origin");
  const peer = await workspace(fixture, `${root}/create-peer`, "Create target", { codex: true });
  t.after(() => Promise.all([local.dispose(), peer.dispose()]));
  await peer.startPeer();
  const win = nativeWindow(await local.open());
  await waitFor("the native create origin", () => local.api("health"));
  const { invite } = await peer.api("workspace/invites", { body: { endpoint: peer.url } });
  await local.api("workspace/join", { body: invite });
  const { hostId } = await peer.api("workspace");
  await waitFor("the native create target to connect", async () => (await local.api("workspace"))
    .hosts.some(({ id, online }) => id === hostId && online));

  await win.screenshot("peer-before-create");
  await win.click("新建");
  await win.click("新建助手", { root: ".workspace-popover-panel" });
  const form = ".agent-create-form";
  const name = `${form} .agent-create-name`;
  const botName = "Native remote Bot";
  await win.click(null, { selector: name });
  await win.replaceText(name, botName);
  await win.click("短绒", { root: form });
  await win.click("自定义颜色", { root: form });
  const tint = ".avatar-color-dialog input[aria-label='六位色值']";
  await win.click(null, { selector: ".avatar-spectrum" });
  await win.click(null, { selector: tint });
  await win.replaceText(tint, "73befb");
  await win.screenshot("native-avatar-color");
  await win.click("确定", { root: ".avatar-color-dialog" });
  await win.screenshot("native-avatar-material");
  await win.click("所在主机", { root: form, selector: '[role="combobox"]' });
  await win.click("Create target", { selector: '[role="option"]' });
  await win.click("运行时和模型", { root: form });
  await win.click("Codex Deep", { root: form });
  await win.click("推理强度", { root: form, selector: 'input[type="range"]' });
  await win.key("\uf703", 124); // Right arrow
  await waitFor("high reasoning effort", () => win.read(form + ' input[type="range"][aria-valuetext="高"]', "visible"));
  await win.screenshot("native-remote-create-picker");
  await win.click("创建助手", { root: form });
  await win.text(".transcript", "你好！有什么我可以帮你的吗？");
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Check the remote runner");
  await win.key("\r", 36);
  await win.text(".transcript", "codex-deep:high");
  await win.screenshot("native-remote-create-main-chat");

  const [created] = (await peer.api("agents")).agents.filter(({ name }) => name === botName);
  assert.equal(created?.providerId, "codex-app-server");
  assert.equal(created.avatarDesign.material, "short");
  assert.equal(created.avatarDesign.tint, "#73befb");
  assert.ok(!(await local.api("agents")).agents.some(({ name }) => name === botName));
  const [main] = (await peer.api("conversations")).conversations.filter(({ agentId }) => agentId === created.id);
  assert.ok((await peer.api(`conversations/${main.id}/messages`)).messages.some(({ content }) => content === "codex-deep:high"));
  await exitDesktop(win, local, "close");
});

test("macOS clicks create and fork a Bot workspace with its own conversation", async (t) => {
  const host = await workspace(fixture, `${root}/workspace`, "Mac workspace fixture");
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", async () => (await host.api("health")).version === fixture.version);
  const { agent, conversation } = await bot(host, "Native Workspace Bot");
  await prompt(host, conversation, "Prepare the workspace click test", "COMPLETED");
  // Wait for the settled reply preview rather than racing the debounced completion refresh.
  await win.text('.chat-list [aria-label="Native Workspace Bot"] .sidebar-agent-preview', "The simulated review is complete");
  await win.click(agent.name, { root: ".chat-list" });
  await waitFor("selected conversation to render before opening its menu", () => win.evaluate((id) =>
    location.hash === `#chat/${id}` && document.querySelector(".composer textarea") !== null, conversation.id));
  await win.text(".message-turn.user", "Prepare the workspace click test");
  await win.click("会话列表");
  await win.click("新建工作区", { root: ".workspace-popover-panel" });
  await win.click(null, { root: "dialog", selector: "input" });
  await win.replaceText("dialog input", "Package verification");
  await win.click("创建工作区", { root: "dialog" });
  await waitFor("workspace creation to finish", () => win.evaluate(() =>
    !document.querySelector("dialog[open]") && !!document.querySelector(".chat-workspace-title")));
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Check the desktop package");
  await win.key("\r", 36);
  await win.text(".transcript", "Check the desktop package");
  await win.click("会话列表");
  await win.text('.conversation-tab[aria-selected="true"]', "Package verification");

  const selected = '.conversation-tab[aria-selected="true"]';
  const workspaceId = (await win.read(selected, "id")).replace(/^conversation-tab-/, "");
  await win.click("会话列表");
  await waitFor("workspace response", async () => {
    const { messages } = await host.api(`conversations/${workspaceId}/messages`);
    return messages.some(({ role }) => role === "assistant");
  });
  await win.click("消息操作", { root: ".transcript article.assistant" });
  await win.click("从这条消息创建工作区", { root: '[role="menu"]' });
  await win.click(null, { root: "dialog", selector: "input" });
  await win.replaceText("dialog input", "Package verification alternate");
  await win.click("创建工作区", { root: "dialog" });
  await waitFor("workspace creation to finish", () => win.evaluate(() =>
    !document.querySelector("dialog[open]") && !!document.querySelector(".chat-workspace-title")));
  await win.click("会话列表");
  await win.text(selected, "Package verification alternate");
  await win.text(".transcript", "Check the desktop package");

  const { threads } = await host.api("conversations?threads=1");
  assert.ok(threads.some(({ parentThreadId, branchMessageId, kind }) =>
    parentThreadId === workspaceId && branchMessageId && kind === "side"));
  const archivedId = (await win.read(selected, "id")).replace(/^conversation-tab-/, "");
  const readThread = async () => (await host.api("conversations?threads=1")).threads.find(({ id }) => id === archivedId);
  assert.equal((await readThread()).workspaceOrigin, "user");
  await win.click("会话列表");
  await win.click("归档工作区", { root: ".chat-header-leading" });
  await waitFor("the workspace to be archived", async () => (await readThread())?.archivedAt);
  await waitFor("the main chat to be selected after archiving", () => win.evaluate((id) =>
    location.hash === `#chat/${id}` && document.querySelector(".composer textarea") !== null, conversation.id));
  await win.click("会话列表");
  await win.click("Package verification alternate", { selector: '[role="tab"]' });
  await win.click("恢复工作区");
  await waitFor("the same workspace to be restored", async () => (await readThread())?.archivedAt === null);
  await waitFor("the restored workspace composer", () => win.evaluate(() => document.querySelector(".composer textarea") !== null));
  await win.text(".transcript", "Check the desktop package");
  await win.screenshot("restored-workspace");
  await win.click("会话列表");
  await win.click(agent.name, { selector: '[role="tab"]' });
  await win.text(".bot-details-toggle", agent.name);
  assert.equal((await host.api(`conversations/${conversation.id}/messages`)).messages.some(({ content }) =>
    content.includes("Check the desktop package")), false);
  await win.screenshot("bot-workspaces");
  async function waitForApproval(root) {
    await win.text(root, "Allow the simulated workspace inspection?");
    // The transcript follows new messages on the next frame. Avoid pressing a moving button.
    let previous;
    await waitFor("the approval button to settle in the transcript", async () => {
      const position = await win.evaluate((root) => {
        const button = document.querySelector(root + ' button[type="submit"]:enabled');
        if (!button) return null;
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) ? [x, y] : null;
      }, root);
      const stable = position && previous && position[0] === previous[0] && position[1] === previous[1];
      previous = position;
      return stable;
    });
  }
  const runId = await prompt(host, conversation, "Request approval for the native workspace check", "WAITING_APPROVAL");
  await waitForApproval(".chat-approval");
  await win.click("批准", { root: ".chat-approval" });
  await waitFor("approved native workspace run", async () => (await host.api(`runs/${runId}/trace`)).run.status === "COMPLETED");

  const inspection = await prompt(host, { id: workspaceId }, "Request approval for package inspection", "WAITING_APPROVAL");
  const mirrored = ".task-approval-notice .chat-approval";
  await waitForApproval(mirrored);
  await win.screenshot("workbench-approval-in-main-chat");
  await win.click("批准", { root: mirrored });
  await win.text(mirrored, "已批准");
  await waitFor("the workbench inspection to finish", async () => (await host.api(`runs/${inspection}/trace`)).run.status === "COMPLETED");
  await waitFor("the workspace approval to settle in the chat list", () => win.evaluate(() =>
    !document.querySelector(".chat-running-count, .chat-waiting-count") && !!document.querySelector(".chat-unread-count")));
  await win.click("会话列表");
  await win.click("Package verification", { selector: '[role="tab"]' });
  await win.text(mirrored, "已批准");
});

test("macOS idle upgrade replaces the real v1.1.0 daemon and Command+Q stops its successor", async (t) => {
  const host = await workspace(fixture, `${root}/idle`, "Mac idle upgrade fixture");
  t.after(host.dispose);
  const { daemon, runtime } = await host.startLegacy();
  assert.equal((await host.api("health")).version, "1.1.0");
  const { agent, conversation } = await bot(host, "Idle Legacy Bot");
  const win = nativeWindow(await host.open());
  await waitFor("the automatically replaced local daemon", async () =>
    (await host.api("health")).version === fixture.version);
  await openUpdates(win);
  await win.text(settings, `桌面端 ${fixture.version}`);
  await showVersion(win, fixture.version);
  await win.click("检查更新", { root: settings });
  await win.text(settings, "检查更新失败。");
  await win.click("运行时", { root: `${settings} nav` });
  await win.click(null, { root: settings, selector: ".provider-record[href$='codex-app-server']" });
  // The centered dialog moves when the host returns the permission controls.
  await win.text("dialog:not(.workspace-settings-dialog)", "权限模式");
  await win.click("配置 CLI", { root: "dialog:not(.workspace-settings-dialog)" });
  await win.click("浏览文件", { root: ".runner-executable-dialog" });
  await win.cancelFilePanel();
  assert.equal(await win.read(".runner-executable-dialog input", "value"), "");
  await win.click("关闭", { root: ".runner-executable-dialog" });
  await win.click("关闭", { root: "dialog:not(.workspace-settings-dialog)" });
  assert.notEqual(await host.marker(), daemon.pid);
  assert.equal(daemon.exitCode, 0);
  await assert.rejects(access(runtime), { code: "ENOENT" });
  await win.click("关闭", { root: settings });
  await openBot(win, agent.name);
  assert.equal((await host.api("conversations")).conversations.some(({ id }) => id === conversation.id), true);
  await exitDesktop(win, host, "quit");
  await host.stopped();
});

test("macOS busy upgrade keeps the daemon until an actual Stop click, then retains Bot, history and paired connections", async (t) => {
  const host = await workspace(fixture, `${root}/busy`, "Mac busy upgrade fixture");
  const peer = await workspace(fixture, `${root}/peer`, "Peer fixture");
  t.after(() => Promise.all([host.dispose(), peer.dispose()]));
  const { daemon, runtime } = await host.startLegacy();
  await peer.startPeer();
  const { agent, conversation } = await bot(host, "Busy Legacy Bot");
  const { agent: peerBot } = await bot(peer, "Paired Peer Bot");
  await prompt(host, conversation, "History before native upgrade", "COMPLETED");
  const workspaceId = (await host.api("workspace")).workspaceId;
  const peerId = (await peer.api("workspace")).hostId;
  const { invite } = await host.api("workspace/invites", { body: { endpoint: host.url } });
  await peer.api("workspace/join", { body: invite });
  const { pairing } = await host.api("pairing/sessions", { body: { tailnetEndpoint: `100.64.0.2:${host.port}` } });
  const { deviceToken, device } = await host.api("pairing/redeem", { token: null, body: {
    pairCode: pairing.pairCode, name: "Paired Android fixture", platform: "android",
  } });
  const online = () => host.api("workspace").then(({ hosts }) => hosts.some(host => host.id === peerId && host.online));
  await waitFor("paired workspace host to come online", online);
  const runId = await prompt(host, conversation, "Keep busy for approval during native upgrade", "WAITING_APPROVAL");

  let win = nativeWindow(await host.open());
  await win.click("查看版本", { root: ".toast" });
  await showVersion(win, "1.1.0");
  await win.text(settings, busy);
  await win.click("重启守护进程", { root: settings });
  await win.text(settings, busy);
  assert.equal(await host.marker(), daemon.pid);
  await win.requestClose();
  await win.dismissNativeDialog("\r", 36);
  assert.equal(await host.marker(), daemon.pid);
  await win.screenshot("native-legacy-busy");
  await win.click("关闭", { root: settings });
  await win.click(agent.name, { root: ".chat-list" });
  await win.click("停止生成", { root: ".composer" });
  await waitFor("legacy run cancellation", async () => (await host.api(`runs/${runId}/trace`)).run.status === "CANCELLED");

  await openUpdates(win);
  await win.click("重启守护进程", { root: settings });
  await showVersion(win, fixture.version);
  await win.screenshot("native-daemon-converged");
  assert.notEqual(await host.marker(), daemon.pid);
  assert.equal(daemon.exitCode, 0);
  await assert.rejects(access(runtime), { code: "ENOENT" });
  await waitFor("paired peer reconnection after daemon restart", online);
  assert.equal((await host.api("workspace")).workspaceId, workspaceId);
  assert.equal((await host.api("devices", { token: deviceToken })).devices.some(({ id }) => id === device.id), true);

  await win.click("关闭", { root: settings });
  await win.click(agent.name, { root: ".chat-list" });
  await win.text(".transcript", "History before native upgrade");
  await openBot(win, peerBot.name);
  const remoteName = `${details} input[aria-label="助手名称"]`;
  await win.click("修改助手名称", { root: details });
  await win.replaceText(remoteName, "Renamed Peer Bot");
  await win.key("\r", 36);
  await win.text(".bot-details-toggle", "Renamed Peer Bot");
  assert.equal((await peer.api("agents")).agents.find(({ id }) => id === peerBot.id).name, "Renamed Peer Bot");

  await win.exit("close");
  await host.stopped();
  assert.equal((await peer.api("health")).version, fixture.version);
  win = nativeWindow(await host.open());
  await waitFor("the bundled daemon after reopening the window", async () =>
    (await host.api("health")).version === fixture.version);
  await openUpdates(win);
  await showVersion(win, fixture.version);
  await win.click("关闭", { root: settings });
  await win.click(agent.name, { root: ".chat-list" });
  await win.text(".transcript", "History before native upgrade");
  await win.exit("quit");
  await host.stopped();
});

test("macOS expands a workspace process without opening a trace dialog", async (t) => {
  const host = await workspace(fixture, `${root}/process`, "Mac process fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await verifyCandidateWindow(win, host);
  const { agent, conversation } = await host.api("agents", { body: {
    name: "Process Bot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation: side } = await host.api(`conversations/${conversation.id}/side-threads`, { body: { title: "Process workspace" } });
  await prompt(host, side, "Fixture process pages", "COMPLETED");
  await win.click(agent.name, { root: ".chat-list" });
  await win.click("会话列表");
  await win.click("Process workspace", { root: ".workspace-popover-panel" });
  const toggle = ".run-process > .process-toggle";
  await win.text(toggle, "用时");
  await win.click(null, { selector: toggle });
  await win.text(".process-comment", "正在核对构建结果。");
  await win.click(null, { selector: ".process-group" });
  await win.click(null, { selector: ".trace-timeline li:first-child .trace-step" });
  await win.text(".trace-step-detail pre", "echo check-1");
  await win.screenshot("native-process-expanded");
  await win.click(null, { selector: toggle });
  await waitFor("released process details", () => win.evaluate(() => !document.querySelector(".trace-step-detail, .trace-timeline")));
});

test("macOS batches two workspace reports without splitting the active main answer", async (t) => {
  const host = await workspace(fixture, root + "/reports", "Workspace reports", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await verifyCandidateWindow(win, host);
  const { agent } = await host.api("agents", { body: {
    name: "回报验证", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await win.click(agent.name, { root: ".chat-list" });
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Fixture simultaneous reports");
  await win.key("\r", 36);
  await win.text(".chat-approval", "Finish main answer");
  for (const label of ["Alpha", "Beta"]) await win.text(".transcript", label);
  await waitFor("both reports received before delivery", () => win.evaluate(() => {
    const rows = [...document.querySelectorAll(".transcript .timeline-summary")];
    return rows.filter(el => el.innerText.includes("已收到结果")).length === 2 &&
      !rows.some(el => el.innerText.includes("已交付"));
  }));
  const before = await win.evaluate(() => document.querySelector(".transcript").innerText);
  assert.match(before, /我在核对/);
  assert.doesNotMatch(before, /evidence END|internal process only|均已核对|回报不完整/);
  await win.screenshot("native-workspace-reports-queued");
  await win.click("批准", { root: ".chat-approval" });
  // The live stream can already contain the text before the saved bubble replaces it.
  await waitFor("saved workspace summary", () => win.evaluate(() =>
    [...document.querySelectorAll(".transcript article.assistant .bubble")].some(el => el.innerText.trim() === "两个工作台的结果均已核对。")));
  const bubbles = await win.evaluate(() => [...document.querySelectorAll(".transcript article.assistant .bubble")].map(el => el.innerText.trim()));
  assert.deepEqual(bubbles.slice(-3), ["我会分别核对 Alpha 和 Beta，再汇报结果。", "我在核对你的问题。", "两个工作台的结果均已核对。"]);
  await waitFor("both deliveries committed", () => win.evaluate(() =>
      [...document.querySelectorAll(".transcript .timeline-summary")].filter(el => el.innerText.includes("已交付")).length === 2));
  await win.screenshot("native-workspace-reports-finished");
});

test("macOS keeps a streaming main reply intact while a message waits", async (t) => {
  const host = await workspace(fixture, root + "/main-queue", "Mac queue fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await verifyCandidateWindow(win, host);
  const { agent, conversation } = await host.api("agents", { body: {
    name: "Queue Bot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await win.click(agent.name, { root: ".chat-list" });
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Fixture uninterrupted answer");
  await win.key("\r", 36);
  await win.text(".transcript", "此时 Bot");
  assert.equal(await win.evaluate(() => location.hash), `#chat/${conversation.id}`);
  await win.text(".chat-approval", "Finish the answer");
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Fixture reply: Next question");
  await waitFor("main follow-up enabled after the first send settles", () => win.evaluate(() =>
    !!document.querySelector(".composer-toolbar .send:enabled")));
  await win.key("\r", 36);
  await win.text(".queued-chat-prompts", "当前回复结束后优先处理").catch(async error => {
    await win.screenshot("native-chat-main-queue-failed");
    throw error;
  });
  assert.equal(await win.evaluate(() => document.querySelector(".transcript").innerText.includes("Next question")), false);
  await win.screenshot("native-main-queued");
  await win.click("批准", { root: ".chat-approval" });
  await win.text(".transcript", "此时 Bot B 应该知道完整的上下文。");
  await waitFor("next reply", () => win.evaluate(() =>
    Array.from(document.querySelectorAll(".transcript article.assistant")).at(-1)?.innerText.includes("Next question")));
  await win.screenshot("native-main-finished");

  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Fixture Linux acceptance");
  await win.key("\r", 36);
  await win.text(".chat-approval", "Finish the summary");
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Review that result");
  await waitFor("summary follow-up enabled", () => win.evaluate(() =>
    !!document.querySelector(".composer-toolbar .send:enabled")));
  await win.key("\r", 36);
  await win.text(".transcript", "Review that result");
  assert.equal(await win.evaluate(() => !!document.querySelector(".queued-chat-prompts")), false);
  await win.screenshot("native-deferred-steer");
  await win.click("批准", { root: ".chat-approval" });
  await win.text(".transcript", "正在汇总原始证据，汇总完成。");
  await waitFor("deferred answer", () => win.evaluate(() =>
    Array.from(document.querySelectorAll(".transcript article.assistant")).at(-1)?.innerText.includes("Review that result")));
  await win.screenshot("native-deferred-finished");
});

test("macOS queues workspace Enter and promotes the pending message into the active turn", async (t) => {
  const host = await workspace(fixture, root + "/queued", "Mac queue fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await verifyCandidateWindow(win, host);
  const { agent, conversation } = await host.api("agents", { body: {
    name: "Queue Bot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation: side } = await host.api(`conversations/${conversation.id}/side-threads`, { body: { title: "Queue workspace" } });
  await prompt(host, side, "Fixture reply boundary same", "RUNNING");
  await win.click(agent.name, { root: ".chat-list" });
  await win.click("会话列表");
  await win.click("Queue workspace", { root: ".workspace-popover-panel" });
  await win.text(".transcript", "原先的半句");
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Review the changes");
  await win.key("\r", 36);
  await win.text(".queued-chat-prompts", "Review the changes");
  await win.screenshot("native-workspace-queue");
  await win.click("改为追加", { root: ".queued-chat-prompts" });
  await win.text(".transcript", "第一次的答复");
  await waitFor("queue cleared", () => win.evaluate(() => !document.querySelector(".queued-chat-prompts")));
  await win.click("停止生成", { selector: ".composer button" });
});

test("macOS shows workspace approval without a progress report", async (t) => {
  const host = await workspace(fixture, root + "/progress", "Mac progress fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  await verifyCandidateWindow(win, host);
  const { agent } = await host.api("agents", { body: {
    name: "Progress Bot", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await win.click(agent.name, { root: ".chat-list" });
  await win.click(null, { selector: composer });
  await win.replaceText(composer, "Fixture start a workspace");
  await win.key("\r", 36);
  await win.text(".task-approval-notice", "批准");
  const dispatch = ".transcript .message-activity button.timeline-summary:not(:disabled):has(.timeline-task-name)";
  await win.text(dispatch, "安装包验收");
  await win.click("会话列表");
  await win.text(".workspace-popover-panel", agent.name);
  assert.equal(await win.evaluate(() => !!document.querySelector('.workspace-popover-panel [aria-label="安装包验收"]')), false);
  await win.key("\u001b", 53);
  await waitFor("workspace picker to close", async () => !await win.read(".workspace-popover-panel", "visible"));
  await win.evaluate(selector => {
    document.querySelector(selector).scrollIntoView({ block: "center", behavior: "instant" });
    return true;
  }, dispatch);
  await win.click(null, { selector: dispatch });
  await win.text(".chat-workspace-title", "安装包验收");
  await win.text(".chat-approval", "批准");
  assert.equal(await win.evaluate(() => document.querySelector(".transcript").innerText.includes("上报任务进度")), false);
  assert.equal(await win.evaluate(() => document.querySelectorAll(".transcript .workspace-delivery").length), 0);
  assert.equal(await win.evaluate(() => document.querySelector(".transcript").innerText.includes("已核对安装包清单。")), false);
  await win.screenshot("native-workspace-progress");
  await win.click("批准", { root: ".chat-approval" });
  await win.text(".transcript", "测试操作已批准。");
});

test("macOS retains the remote channel while a peer restarts and recovers without a click", async (t) => {
  const local = await workspace(fixture, root + "/rooms-local", "Reader");
  const peer = await workspace(fixture, root + "/rooms-peer", "Owner");
  t.after(() => Promise.all([local.dispose(), peer.dispose()]));
  const { daemon } = await peer.startPeer();
  const { agent } = await bot(peer, "Owner Bot");
  const { channel } = await peer.api("channels", { body: { title: "远端讨论组", memberIds: [agent.id] } });
  await peer.api("channels/" + channel.id + "/messages", { body: { content: "断联前的消息" } });
  const win = nativeWindow(await local.open());
  await waitFor("reader", () => local.api("health"));
  const { invite } = await peer.api("workspace/invites", { body: { endpoint: peer.url } });
  await local.api("workspace/join", { body: invite });
  await win.click("远端讨论组", { selector: ".sidebar-channel" });
  await win.text(".channel-feed", "断联前的消息");
  daemon.kill("SIGTERM");
  await peer.stopped();
  await win.text(".channel-offline", "部分主机离线");
  await waitFor("writable group replica", () => win.evaluate(() => !!document.querySelector(".channel-compose")));
  await win.text(".channel-feed", "断联前的消息");
  await win.text(".sidebar-channel", "远端讨论组");
  await waitFor("offline channel preview", () => win.evaluate(() => {
    const text = document.querySelector(".sidebar-channel")?.textContent;
    return !!text && !text.includes("暂无消息");
  }));
  await win.screenshot("native-channel-owner-offline");
  await peer.startPeer();
  await peer.api("channels/" + channel.id + "/messages", { body: { content: "重连后的消息" } });
  await win.text(".channel-feed", "重连后的消息");
  await waitFor("notice to clear", () => win.evaluate(() =>
    !!document.querySelector(".channel-compose") && !document.querySelector(".channel-offline, .workspace-alert")));
  await win.screenshot("native-channel-owner-recovered");
});

test("macOS shows the latest context beside send and in the conversation picker", async (t) => {
  const host = await workspace(fixture, `${root}/context-meter`, "Mac context fixture", { codex: true });
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("bundled daemon", () => host.api("health"));
  const { agent, conversation } = await host.api("agents", { body: {
    name: "用量回归", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  await prompt(host, conversation, "Fixture metered reply: " + JSON.stringify({
    reply: "已完成回归检查。", inputTokens: 800, cachedInputTokens: 600, outputTokens: 50, modelContextWindow: 1000,
  }), "COMPLETED");
  await host.api(`conversations/${conversation.id}/side-threads`, { body: { title: "回归工作台" } });
  await win.text(".chat-list", agent.name);
  await win.evaluate(id => { location.hash = "#chat/" + id; }, conversation.id);
  const snapshot = await host.api("conversations/" + conversation.id + "/usage");
  assert.equal(snapshot.contextUsed, 850);

  await win.text(".transcript", "已完成回归检查。");
  await waitFor("native context data", () => win.evaluate(() => document.querySelector(".composer .usage-ring")?.getAttribute("aria-label")?.includes("85.0%")));
  // A background WKWebView can ignore focus(). Verify hit testing and use the
  // button's activation path. Playwright covers keyboard focus and Escape.
  await waitFor("context meter hit target", () => win.evaluate(() => {
    const ring = document.querySelector(".composer .usage-ring");
    if (!ring) return false;
    const r = ring.getBoundingClientRect();
    return ring.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  }));
  await win.evaluate(() => document.querySelector(".composer .usage-ring").click());
  await win.text(".usage-tip", "850");
  await win.text(".usage-tip", "75%");
  await win.screenshot("native-context-usage");
  await win.evaluate(() => document.querySelector(".conversation-switcher > button").click());
  await waitFor("per-thread meters", () => win.evaluate(() =>
    document.querySelectorAll(".conversation-option-row .usage-ring").length === 2));
  await win.screenshot("native-context-picker");
});

test("macOS sends through the normal daemon and reloads the saved reply", async (t) => {
  const host = await workspace(fixture, root + "/execution", "Persistent daemon", {codex:true});
  t.after(host.dispose);
  const win = nativeWindow(await host.open());
  await waitFor("candidate daemon", () => host.api("health"));
  assert.equal((await host.api("runtime/capabilities")).schemaVersion,41);
  const {agent,conversation} = await host.api("agents",{body:{
    name:"Persistent Bot",providerId:"codex-app-server",modelName:"codex-fast",greetingLanguage:"zh-CN",
  }});
  await win.click(agent.name, { root: ".chat-list" });
  await win.click(null, { selector: composer });
  const text="Fixture reply: Saved reply";
  await win.replaceText(composer, text);
  await win.key("\r", 36);
  await waitFor("persisted assistant reply", () => win.evaluate(() =>
    [...document.querySelectorAll(".transcript article.assistant .bubble")].at(-1)?.innerText.trim() === "Saved reply"));
  await win.evaluate(() => { location.reload(); });
  await waitFor("persisted assistant reply", () => win.evaluate(() =>
    [...document.querySelectorAll(".transcript article.assistant .bubble")].at(-1)?.innerText.trim() === "Saved reply"));
  const history = await host.api("conversations/"+conversation.id+"/messages");
  assert.deepEqual(history.messages.slice(-2).map(m => [m.role, m.content]), [["user", text], ["assistant", "Saved reply"]]);
});
