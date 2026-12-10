import type { Agent, Conversation, Message } from "@entra/contracts";
import { expect, openChatPicker, test } from "./fixtures.js";

test("preserves the active thread and both drafts when history and send requests finish late", async ({ page, request }, info) => {
  async function post<T>(resource: string, data: object): Promise<T> {
    const response = await request.post(`/api/${resource}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const { agent } = await post<{ agent: Agent }>("agents", {
    name: "异步请求助手", providerId: "codex-app-server", modelName: "codex-fast",
  });
  const { conversation: main } = await post<{ conversation: Conversation }>("conversations", { agentId: agent.id, title: "初始对话" });
  const { conversation: side } = await post<{ conversation: Conversation }>(`conversations/${main.id}/side-threads`, { title: "保留草稿的侧线程" });
  const history = async (id: string) => {
    const response = await request.get(`/api/conversations/${id}/messages?replyParts=1`);
    await expect(response).toBeOK();
    return await response.json() as { messages: Message[] };
  };
  const oldReply = "主线程独有的发布记录。";
  await post(`conversations/${main.id}/prompt`, { content: `Fixture reply: ${oldReply}` });
  await expect.poll(async () => (await history(main.id)).messages.some(({ content }) => content === oldReply)).toBe(true);

  const mainTab = page.getByRole("tab", { name: agent.name, exact: true });
  const sideTab = page.getByRole("tab", { name: side.title, exact: true });
  await page.goto(`/#chat/${main.id}`);
  const transcript = page.locator(".transcript");
  const draft = page.locator(".composer textarea");
  await expect(transcript.getByText(oldReply, { exact: true })).toBeVisible();
  const keep = "留给侧线程的草稿";
  await openChatPicker(page);
  await sideTab.click();
  await draft.fill(keep);

  const requestedHistory = Promise.withResolvers<void>();
  const releaseHistory = Promise.withResolvers<void>();
  const slowRead = (url: URL) => url.pathname === `/api/conversations/${main.id}/messages`;
  const oldHistory = await history(main.id);
  await page.route(slowRead, async (route) => {
    requestedHistory.resolve();
    await releaseHistory.promise;
    await route.fulfill({ json: oldHistory });
  }, { times: 1 });
  await openChatPicker(page);
  await mainTab.click();
  await requestedHistory.promise;
  await openChatPicker(page);
  await sideTab.click();
  await expect(draft).toHaveValue(keep);
  const historyReceived = page.waitForResponse((response) => slowRead(new URL(response.url())));
  releaseHistory.resolve();
  await (await historyReceived).finished();
  await expect(transcript.getByText(oldReply, { exact: true })).toHaveCount(0);
  await openChatPicker(page);
  await expect(sideTab).toHaveAttribute("aria-selected", "true");
  await mainTab.click();
  await expect(transcript.getByText(oldReply, { exact: true })).toBeVisible();
  const answer = "已在原会话收到迟到回复。";
  const text = `Fixture reply: ${answer}`;
  await draft.fill(text);
  const started = Promise.withResolvers<void>();
  const releaseSend = Promise.withResolvers<void>();
  let attempts = 0;
  await page.route(`**/api/conversations/${main.id}/prompt`, async (route) => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { message: "发送服务暂时不可用" } });
    started.resolve();
    await releaseSend.promise;
    await route.continue();
  });
  const send = page.getByRole("button", { name: "发送", exact: true });
  await send.click();
  await expect(page.getByRole("alert")).toContainText("发送服务暂时不可用");
  await expect(draft).toHaveValue(text);
  await send.click();
  await started.promise;
  await openChatPicker(page);
  await sideTab.click();
  await expect(draft).toHaveValue(keep);
  releaseSend.resolve();
  await expect.poll(async () => (await history(main.id)).messages.filter(({ content }) => content === answer).length).toBe(1);
  await expect(draft).toHaveValue(keep);
  await expect(transcript.getByText(answer, { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("unaffected-chat-draft.png"), animations: "disabled" });
  await openChatPicker(page);
  await mainTab.click();
  await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("");
  await page.unrouteAll({ behavior: "wait" });
});

test("opens a Bot with no history from search and retries creation of its first conversation", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "新会话检索助手", providerId: "codex-app-server", modelName: "codex-fast",
  } });
  await expect(created).toBeOK();
  const { agent } = await created.json() as { agent: Agent };
  await page.goto("/#chat");
  await page.getByRole("button", { name: "快速查找", exact: true }).click();
  const search = page.getByRole("dialog", { name: "快速查找", exact: true });
  await search.locator("input").fill(agent.name);
  await search.getByRole("button", { name: agent.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#chat/new/${agent.id}$`, "u"));
  const draft = page.locator(".composer textarea");
  const first = "为新会话保存第一条消息。";
  await draft.fill(first);
  const conversationCreates = (url: URL) => url.pathname === "/api/conversations" && !url.search;
  await page.route(conversationCreates, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 503, body: "Temporarily unavailable" }) : route.continue(), { times: 1 });
  const send = page.getByRole("button", { name: "发送", exact: true });
  await send.click();
  await expect(page.getByRole("alert")).toContainText("HTTP 503");
  await expect(draft).toHaveValue(first);
  expect((await (await request.get("/api/conversations")).json()).conversations
    .filter(({ agentId }: Conversation) => agentId === agent.id)).toHaveLength(0);
  const newChat = page.waitForResponse((response) => response.request().method() === "POST" && conversationCreates(new URL(response.url())));
  await send.click();
  const { conversation } = await (await newChat).json() as { conversation: Conversation };
  await expect(page).toHaveURL(new RegExp(`#chat/${conversation.id}$`, "u"));
  await expect(draft).toHaveValue("");
  await expect(page.locator("article[data-message-id]").getByText(first, { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("first-conversation-recovered.png"), animations: "disabled" });
});

test("recovers an older saved quote and preserves the draft if its selected reply part is no longer available", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "历史引用助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json() as { conversation: Conversation };
  const path = `/api/conversations/${conversation.id}/messages`;
  const initial = await request.get(path);
  await expect(initial).toBeOK();
  const { messages } = await initial.json() as { messages: Message[] };
  const source = messages[0];
  const identity = await request.get(`/api/pairing/identity?nonce=${crypto.randomUUID()}`);
  await expect(identity).toBeOK();
  const { serverPubKey } = await identity.json() as { serverPubKey: string };
  const scope = `entra.${serverPubKey}`;
  const draftKey = `${scope}.draft.${conversation.id}`;
  const draft = "继续上次保存的引用。";
  await page.addInitScript(({ key, readKey, messageId, draft }) => {
    if (sessionStorage.getItem("restored-chat-fixture")) return;
    sessionStorage.setItem("restored-chat-fixture", "1");
    localStorage.setItem(readKey, "{invalid legacy preferences");
    localStorage.setItem(key, draft);
    localStorage.setItem(`${key}.reply`, JSON.stringify({ replyToMessageId: messageId, replyToPartIndex: 2 }));
  }, { key: draftKey, readKey: `${scope}.readReplies`, messageId: source.id, draft });
  await page.route((url) => url.pathname === path, (route) => route.fulfill({ json: { messages } }));
  await page.goto(`/#chat/${conversation.id}`);
  const editor = page.locator(".composer textarea");
  const quote = page.locator(".composer-reply");
  await expect(quote).toContainText("引用消息");
  await expect(editor).toHaveValue(draft);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("无法引用这段历史回复，请重新选择。");
  await expect(editor).toHaveValue(draft);
  await quote.getByRole("button", { name: "取消回复", exact: true }).click();
  await expect(editor).toBeFocused();
  const row = page.locator(`article[data-message-id="${source.id}"]`);
  await row.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  await expect(quote).toContainText(source.content);
  await page.reload();
  await expect(quote).toContainText(source.content);
  await expect(editor).toHaveValue(draft);
  await quote.getByRole("button").filter({ hasText: source.content }).click();
  await expect(row).toBeFocused();
  await page.screenshot({ path: info.outputPath("restored-legacy-quote.png"), animations: "disabled" });
  await page.unrouteAll({ behavior: "wait" });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".transcript").getByText(draft, { exact: true })).toBeVisible();
  const history = await request.get(path);
  await expect(history).toBeOK();
  expect((await history.json() as { messages: Message[] }).messages.find(({ content }) => content === draft))
    .toMatchObject({ replyToMessageId: source.id });
});
