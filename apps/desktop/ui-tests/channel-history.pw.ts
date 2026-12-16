import type { Channel, ChannelMessage } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("retries paging and sending without offering message pinning", async ({ page, request }, info) => {
  async function post(resource: string, data: object) {
    const response = await request.post(`/api/${resource}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const { agent } = await post("agents", { name: "群聊历史助手", providerId: "codex-app-server", modelName: "codex-fast" });
  const { channel } = await post("channels", { title: "分页复核群", memberIds: [agent.id], leadAgentId: agent.id }) as { channel: Channel };
  const resource = `channels/${channel.id}`;
  const earlier = "群聊历史的第一条验收记录。";
  const recent = "最新一条记录已经归档。";
  await post(`${resource}/messages`, { content: earlier });
  await post(`${resource}/messages`, { content: recent });
  const read = async () => {
    const response = await request.get(`/api/${resource}`);
    await expect(response).toBeOK();
    return await response.json() as { messages: ChannelMessage[]; pending: number; nextBefore: number | null };
  };
  await expect.poll(async () => (await read()).pending).toBe(0);
  const snapshot = await read();
  expect(snapshot.messages).toHaveLength(4);
  const oldest = snapshot.messages[0];
  await page.goto(`/#channels/${channel.id}`);
  const feed = page.getByRole("log", { name: "群聊消息", exact: true });
  const first = feed.locator(`article[data-message-id="${oldest.id}"]`);
  await first.getByRole("button", { name: "消息操作", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "置顶消息" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const channelResource = (url: URL) => url.pathname === `/api/${resource}`;
  let attempts = 0;
  const secondPageStart = snapshot.messages[2].seq;
  await page.route(channelResource, (route) => {
    const before = new URL(route.request().url()).searchParams.get("before");
    if (!before) return route.fulfill({ json: { ...snapshot, messages: snapshot.messages.slice(2), nextBefore: secondPageStart } });
    expect(Number(before)).toBe(secondPageStart);
    if (++attempts === 1) return route.fulfill({ status: 503, json: { message: "暂时无法读取较早的群聊记录" } });
    return route.fulfill({ json: { ...snapshot, messages: snapshot.messages.slice(0, 2), nextBefore: null } });
  });
  await page.reload();
  const loadEarlier = feed.getByRole("button", { name: "更早的消息", exact: true });
  await expect(first).toHaveCount(0);
  await loadEarlier.click();
  await expect(page.getByRole("alert")).toContainText("暂时无法读取较早的群聊记录");
  await expect(loadEarlier).toBeEnabled();
  await loadEarlier.click();
  await expect(first).toContainText(earlier);
  await expect(feed.locator("article[data-message-id]")).toHaveCount(snapshot.messages.length);
  await expect(loadEarlier).toHaveCount(0);
  await page.unroute(channelResource);

  await first.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  const input = page.getByRole("textbox", { name: "群聊消息", exact: true });
  const reply = "补充刚才那条历史验收记录。";
  await input.fill(reply);
  await page.route(`**/api/${resource}/messages`, (route) => route.fulfill({
    status: 503, json: { message: "发送暂时不可用" },
  }), { times: 1 });
  const send = page.getByRole("button", { name: "发送群聊消息", exact: true });
  await send.click();
  await expect(page.getByRole("alert")).toContainText("发送暂时不可用");
  await expect(input).toHaveValue(reply);
  await expect(page.locator(".channel-compose .message-reply")).toContainText(earlier);
  await send.click();
  const sent = feed.locator("article").filter({ hasText: reply }).first();
  await expect(sent.locator(".message-reply")).toContainText(earlier);
  await expect(input).toHaveValue("");
  await page.screenshot({ path: info.outputPath("channel-history-recovered.png"), animations: "disabled" });
  expect((await read()).messages.filter(({ content, authorAgentId }) => content === reply && !authorAgentId))
    .toMatchObject([{ replyToMessageId: oldest.id }]);
});

test("keeps channel creation and edits after errors, including the lead and member thread", async ({ page, request }, info) => {
  const first = "群负责人测试甲";
  const second = "群负责人测试乙";
  for (const name of [first, second]) {
    const response = await request.post("/api/agents", { data: { name, providerId: "codex-app-server" } });
    await expect(response).toBeOK();
  }
  await page.goto("/#chat");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".workspace-popover-panel").getByRole("button", { name: "创建群聊", exact: true }).click();
  const form = page.getByRole("region", { name: "创建群聊", exact: true });
  const recipient = form.getByRole("searchbox", { name: "收件人", exact: true });
  const create = form.getByRole("button", { name: "创建", exact: true });
  await expect(create).toBeDisabled();
  await recipient.fill("不存在的测试 Bot");
  await recipient.press("Enter");
  await expect(form.getByText("没有匹配的 Bot", { exact: true })).toBeVisible();
  await expect(create).toBeDisabled();
  await recipient.fill(first);
  await recipient.press("Enter");
  await recipient.fill(second);
  await form.getByRole("button", { name: second, exact: true }).click();
  await form.getByText("群聊选项", { exact: true }).click();
  const selectLead = async (name: string) => {
    await page.getByRole("combobox", { name: "负责人", exact: true }).click();
    await page.getByRole("listbox", { name: "负责人", exact: true }).getByRole("option", { name, exact: true }).click();
  };
  await selectLead(second);
  await form.getByRole("button", { name: `移除 ${second}`, exact: true }).click();
  await expect(form.getByRole("combobox", { name: "负责人", exact: true })).toHaveText(first);
  await form.getByRole("button", { name: second, exact: true }).click();
  await selectLead(second);
  const title = `${first}、${second}`;
  await form.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  ");
  await form.getByRole("textbox", { name: "群聊说明", exact: true }).fill("保留发布条件。");
  await page.route((url) => url.pathname === "/api/channels" && !url.search, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { message: "群聊暂时无法创建" } }) : route.continue(), { times: 1 });
  await create.click();
  await expect(form.getByRole("alert")).toContainText("群聊暂时无法创建");
  await expect(form.getByRole("combobox", { name: "负责人", exact: true })).toHaveText(second);
  const pending = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/channels");
  await create.click();
  const { channel } = await (await pending).json() as { channel: Channel };
  await page.getByRole("button", { name: `查看群聊资料：${title}`, exact: true }).click();
  const panel = page.getByRole("complementary", { name: "群聊资料", exact: true });
  await expect(panel.getByRole("button", { name: "资料库" })).toHaveCount(0);
  await panel.getByRole("button", { name: "详情", exact: true }).click();
  await expect(panel.getByRole("textbox", { name: "群聊说明", exact: true })).toHaveValue("保留发布条件。");
  await panel.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  ");
  const save = panel.getByRole("button", { name: "保存", exact: true });
  await expect(save).toBeDisabled();
  await panel.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  群聊更新已复核  ");
  await panel.getByRole("textbox", { name: "群聊说明", exact: true }).fill("核对新的验收条件。");
  await selectLead(first);
  await page.route(`**/api/channels/${channel.id}`, (route) => route.request().method() === "PATCH"
    ? route.fulfill({ status: 409, json: { message: "群聊正在处理变更" } }) : route.continue(), { times: 1 });
  await save.click();
  await expect(panel.getByRole("alert")).toContainText("群聊正在处理变更");
  await expect(panel.getByRole("combobox", { name: "负责人", exact: true })).toHaveText(first);
  await save.click();
  await expect(panel.getByRole("heading", { name: "群聊更新已复核", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "成员", exact: true }).click();
  await panel.getByRole("button", { name: `移除 ${first}`, exact: true }).click();
  await expect(panel.getByRole("link", { name: first, exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "详情", exact: true }).click();
  await expect(panel.getByRole("combobox", { name: "负责人", exact: true })).toHaveText(second);
  await panel.getByRole("button", { name: "成员", exact: true }).click();
  await panel.getByRole("link", { name: second, exact: true }).click();
  await expect(page.getByText("在群聊页面发送消息。", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("channel-member-thread-readonly.png"), animations: "disabled" });
});

test("uses each channel speaker's avatar color in both themes", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
  async function post(resource: string, data: object) {
    const response = await request.post(`/api/${resource}`, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const { agent: blue } = await post("agents", { name: "晴空", avatarId: "ocean", providerId: "codex-app-server" });
  const { agent: green } = await post("agents", { name: "青叶", avatarId: "jade", providerId: "codex-app-server" });
  const { channel } = await post("channels", { title: "配色验证", memberIds: [blue.id, green.id], leadAgentId: blue.id });
  const resource = `channels/${channel.id}`;
  for (const speaker of [blue, green]) {
    await post(`${resource}/messages`, { content: `@${speaker.name} 请检查文档` });
    await expect.poll(async () => (await (await request.get(`/api/${resource}`)).json()).pending).toBe(0);
  }
  await page.addInitScript(() => localStorage.setItem("entra.replyBackground", "1"));
  await page.goto(`/#${resource}`);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => localStorage.setItem("entra.theme", value), theme);
    await page.reload();
    const bubbles = page.locator(".channel-message:not(.channel-user) .channel-bubble");
    await expect(bubbles).toHaveCount(2);
    await expect(page.locator(".channel-message .channel-author")).toHaveText([blue.name, green.name]);
    const colors = await bubbles.evaluateAll(rows => rows.map(row => getComputedStyle(row).backgroundColor));
    expect(colors[0]).not.toBe(colors[1]);
    await page.screenshot({ path: info.outputPath(`${theme}-speakers.png`), animations: "disabled" });
  }
});

test("sends a channel attachment without text and downloads the original bytes", async ({ page, request }, info) => {
  const { agent } = await (await request.post("/api/agents", { data: {
    name: "文件核对助手", providerId: "codex-app-server", modelName: "codex-fast",
  } })).json();
  const { channel } = await (await request.post("/api/channels", { data: {
    title: "文件核对", memberIds: [agent.id], leadAgentId: agent.id,
  } })).json();
  await page.goto(`/#channels/${channel.id}`);
  const file = { name: "核对.txt", mimeType: "text/plain", buffer: Buffer.from("ENTRA 群聊文件") };
  const pick = async () => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "添加群聊附件" }).click();
    await (await chooser).setFiles(file);
  };
  await pick();
  await page.getByRole("button", { name: "移除附件 核对.txt" }).click();
  const send = page.getByRole("button", { name: "发送群聊消息" });
  await expect(send).toBeDisabled();
  await pick();
  await send.click();
  const tile = page.locator(".channel-user .message-artifacts button").first();
  await expect(tile).toBeVisible();
  await page.screenshot({ path: info.outputPath("group-files.png") });
  await tile.click();
  const preview = page.getByRole("dialog", { name: file.name });
  await expect(preview).toContainText("ENTRA 群聊文件");
  const downloading = page.waitForEvent("download");
  await preview.locator("a[download]").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(file.name);
  const data = await (await download.createReadStream()).toArray();
  expect(Buffer.concat(data)).toEqual(file.buffer);
});

test("shows Dot activity for this channel independently of subscription state", async ({ page, request }, info) => {
  const { agent } = await (await request.post("/api/agents", {
    data: { name: "文件测试助手", providerId: "codex-app-server", modelName: "codex-fast" },
  })).json();
  const { channel } = await (await request.post("/api/channels", {
    data: { title: "附件活动测试群", memberIds: [agent.id], leadAgentId: agent.id },
  })).json();
  await page.route("**/api/agents", async route => {
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.agents.find((item: { id: string }) => item.id === agent.id), { providerId: "external-dot-mcp" });
    await route.fulfill({ response, json: data });
  });
  let done = false;
  await page.route("**/api/dot/activities", route => route.fulfill({ json: {
    agentId: agent.id, connected: true, subscribed: !done, entries: [
      { id: "one", scope: "group", target: channel.id, updated: new Date().toISOString(),
        status: done ? "COMPLETED" : "IN_PROGRESS", replica: true, backedUp: true, returned: !done, reply: done ? "文件内容已确认" : undefined, summary: "请核对附件", progress: "已核对附件",
        fileTools: done ? ["entra_read_attachment", "entra_reply_files"] : ["entra_read_attachment"] },
      { id: "two", scope: "direct", target: "other", status: "DELIVERED", summary: "其他会话" },
    ],
  } }));
  await page.goto(`/#channels/${channel.id}`);
  await expect(page.locator(".sidebar-agent-summary").filter({ hasText: "文件测试助手" }).locator(".sidebar-agent-host")).toHaveText("云端");
  await page.getByRole("button", { name: /Dot 活动.*处理中/ }).click();
  const dialog = page.locator(".dot-activity-dialog");
  await expect(dialog).toContainText("已读取附件");
  await expect(dialog).toContainText("其他主机已备份");
  await expect(dialog).not.toContainText("其他会话");
  done = true;
  await expect(dialog).toContainText("待订阅", { timeout: 10000 });
  await expect(dialog).toContainText("已回复");
  await expect(dialog).toContainText("已回传文件");
  await expect(dialog).toContainText("待原主机同步");
  await expect(dialog).not.toContainText("其他主机已备份");
  await expect(dialog).toContainText("来自其他主机");
  await expect(dialog).toContainText("文件内容已确认");
  await page.screenshot({ path: info.outputPath("dot-activity.png"), animations: "disabled" });
});
