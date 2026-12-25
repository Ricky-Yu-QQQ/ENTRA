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
  await expect(feed.locator("article[data-message-id]")).toHaveCount(2);
  await expect(first).toHaveCount(0);
  await expect(page.getByRole("button", { name: "分页复核群", exact: true })).toBeVisible();
  await loadEarlier.scrollIntoViewIfNeeded();
  const failedPage = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/${resource}` &&
    new URL(response.url()).searchParams.get("before") === String(secondPageStart) &&
    response.status() === 503);
  await loadEarlier.click();
  await failedPage;
  await expect(page.getByRole("alert")).toContainText("暂时无法读取较早的群聊记录");
  await expect(loadEarlier).toBeEnabled();
  await loadEarlier.click();
  await expect(first).toContainText(earlier);
  await expect(feed.locator("article[data-message-id]")).toHaveCount(snapshot.messages.length);
  await expect(loadEarlier).toHaveCount(0);
  await page.unroute(channelResource);
  // A scroll dismisses message menus. Finish restoring the page before opening one.
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await first.getByRole("button", { name: "消息操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  const input = page.getByRole("textbox", { name: "群聊消息", exact: true });
  const reply = "补充刚才那条历史验收记录。";
  await input.fill(reply);
  await page.route(`**/api/${resource}/messages`, async route => {
    // The write succeeded, but its acknowledgement was lost.
    expect((await route.fetch()).status()).toBe(202);
    await route.fulfill({ status: 503, json: { message: "发送暂时不可用" } });
  }, { times: 1 });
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
  await expect(form.getByRole("combobox",{name:"负责人"})).toHaveCount(0);
  await form.getByRole("button", { name: `移除 ${second}`, exact: true }).click();
  await form.getByRole("button", { name: second, exact: true }).click();
  const title = `${first}、${second}`;
  await form.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  ");
  await form.getByRole("textbox", { name: "群聊说明", exact: true }).fill("保留发布条件。");
  await page.route((url) => url.pathname === "/api/channels" && !url.search, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { message: "群聊暂时无法创建" } }) : route.continue(), { times: 1 });
  await create.click();
  await expect(form.getByRole("alert")).toContainText("群聊暂时无法创建");
  const pending = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/channels");
  await create.click();
  const { channel } = await (await pending).json() as { channel: Channel };
  await page.getByRole("button", { name: `查看群聊资料：${title}`, exact: true }).click();
  const panel = page.getByRole("complementary", { name: "群聊资料", exact: true });
  await expect(panel.getByRole("button", { name: "资料库" })).toHaveCount(0);
  await panel.getByRole("button", { name: "详情", exact: true }).click();
  await panel.getByText("群聊选项",{exact:true}).click();
  await expect(panel.getByRole("textbox", { name: "群聊说明", exact: true })).toHaveValue("保留发布条件。");
  await panel.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  ");
  const save = panel.getByRole("button", { name: "保存", exact: true });
  await expect(save).toBeDisabled();
  await panel.getByRole("textbox", { name: "群聊名称", exact: true }).fill("  群聊更新已复核  ");
  await panel.getByRole("textbox", { name: "群聊说明", exact: true }).fill("核对新的验收条件。");
  await page.route(`**/api/channels/${channel.id}`, (route) => route.request().method() === "PATCH"
    ? route.fulfill({ status: 409, json: { message: "群聊正在处理变更" } }) : route.continue(), { times: 1 });
  await save.click();
  await expect(panel.getByRole("alert")).toContainText("群聊正在处理变更");
  await save.click();
  await expect(panel.getByRole("heading", { name: "群聊更新已复核", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "成员", exact: true }).click();
  await panel.getByRole("button", { name: `移除 ${first}`, exact: true }).click();
  await expect(panel.getByRole("link", { name: first, exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "详情", exact: true }).click();
  await panel.getByRole("button", { name: "成员", exact: true }).click();
  await panel.getByRole("link", { name: second, exact: true }).click();
  await expect(page.getByText("在群聊页面发送消息。", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("channel-member-thread-readonly.png"), animations: "disabled" });
});

test("keeps neutral bubbles and distinguishes speakers by name in both themes", { tag: "@fresh-daemon" }, async ({ page, request }, info) => {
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
    await post(`${resource}/messages`, { content: `@${speaker.name} **请检查文档**` });
    await expect.poll(async () => (await (await request.get(`/api/${resource}`)).json()).pending).toBe(0);
  }
  await page.addInitScript(() => localStorage.setItem("entra.replyBackground", "1"));
  await page.goto(`/#${resource}`);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => localStorage.setItem("entra.theme", value), theme);
    await page.reload();
    await expect(page.locator(".channel-user .channel-bubble").first()).toContainText("**请检查文档**");
    const bubbles = page.locator(".channel-message:not(.channel-user) .channel-bubble");
    await expect(bubbles).toHaveCount(2);
    await expect(page.locator(".channel-message .channel-author")).toHaveText([blue.name, green.name]);
    const avatar = page.locator(".channel-message-avatar .avatar").first();
    await expect(avatar.locator("canvas[data-ready]")).toBeVisible();
    const one = (await bubbles.first().boundingBox())!;
    const face = (await avatar.boundingBox())!;
    expect(face.y).toBeCloseTo(one.y, 0);
    expect(face.height).toBeCloseTo(one.height, 0);
    expect(one.height).toBeLessThan(40);
    await bubbles.first().evaluate(el => el.style.maxWidth = "90px");
    const wrapped = (await bubbles.first().boundingBox())!;
    expect(wrapped.height).toBeGreaterThan(one.height);
    expect((await avatar.boundingBox())!.y).toBeCloseTo(wrapped.y, 0);
    await bubbles.first().evaluate(el => el.style.removeProperty("max-width"));
    const colors = await bubbles.evaluateAll(rows => rows.map(row => getComputedStyle(row).backgroundColor));
    expect(colors).toEqual(Array(2).fill(theme==="dark"?"rgb(30, 30, 32)":"rgb(242, 242, 244)"));
    await expect(page.locator(".channel-user .channel-bubble").first()).toHaveCSS("background-color",colors[0]);
    const names=await page.locator(".channel-author").evaluateAll(rows=>rows.map(row=>getComputedStyle(row).color));
    expect(names[0]).not.toBe(names[1]);
    await page.screenshot({ path: info.outputPath(`${theme}-speakers.png`), animations: "disabled" });
    await expect(page.getByText("近期消息用量")).toHaveCount(0);
    await page.getByRole("button", {name:"查看群聊资料：配色验证"}).click();
    const panel = page.getByRole("complementary", { name:"群聊资料" });
    await panel.getByRole("button", { name:"详情", exact:true }).click();
    await expect(panel.getByText(/接收范围/).first()).toBeHidden();
    await panel.getByText("近期消息用量").click();
    // One addressee posts publicly. The other member reads that post silently.
    await expect(panel.getByText(/接收范围 1 · 群主机运行 2 · 公开回复 1 · Token 未知/)).toHaveCount(2);
    await page.screenshot({ path: info.outputPath(`${theme}-usage.png`), animations: "disabled" });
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
  const { message } = await (await request.post("/api/channels/" + channel.id + "/messages", {
    data: { content: "请核对附件" },
  })).json();
  let status = "IN_PROGRESS";
  let subscribed = true;
  await page.route("**/api/dot/activities", route => route.fulfill({ json: {
    agentId: agent.id, connected: true, subscribed, entries: [
      { id: message.id, scope: "group", target: channel.id, status, retryable: true, failure: status === "FAILED" ? "fake_ip" : undefined },
      { id: "two", scope: "direct", target: "other", status: "DELIVERED" },
    ],
  } }));
  let attempts=0;
  await page.route("**/api/dot/activities/" + message.id + "/retry", route => {
    if(++attempts===1) return route.fulfill({status:503,json:{message:"连接中断"}});
    status = "DELIVERED";
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`/#channels/${channel.id}`);
  const receipt = page.locator(`article[data-message-id="${message.id}"] + .dot-receipt`);
  await expect(receipt).toHaveText("Dot · 处理中");
  await expect(page.locator(".channel-details-toggle .avatar")).toHaveAttribute("data-state", "working");
  await expect(page.locator(".dot-activity-toggle, .dot-activity-dialog")).toHaveCount(0);
  await expect(page.locator(".sidebar-channel.chosen .channel-avatar")).toHaveCSS("outline-style", "none");
  status = "FAILED";
  await receipt.getByRole("button", { name: "重试" }).click();
  await expect(receipt).toContainText("连接中断");
  await expect(receipt).toContainText("Fake-IP");
  await receipt.getByRole("button", { name: "重试" }).click();
  await expect(receipt).toContainText("已送达");
  status = "COMPLETED";
  subscribed = false;
  await expect(page.locator(".dot-receipt.error")).toContainText("尚未订阅", { timeout: 10000 });
  await expect(receipt).toHaveCount(0);
  await expect(page.locator(".channel-details-toggle .avatar")).toHaveAttribute("data-state", "idle");
  await page.screenshot({ path: info.outputPath("dot-activity.png"), animations: "disabled" });
  subscribed = true;
  await expect(page.locator(".dot-receipt")).toHaveCount(0, { timeout: 10000 });
});

test("selects recipients by ID and preserves them on reload", async ({page,request,context},info)=>{
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  async function copyBubble(index: number, expected: string) {
    const bubble = page.locator(".channel-user .channel-bubble").nth(index);
    await bubble.click({button:"right"});
    await page.getByRole("menuitem", {name:"复制消息"}).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  }
  const post = async (path:string,data:object) => (await request.post("/api/"+path,{data})).json();
  const members = await Promise.all(["前端甲","前端乙"].map(async name=>
    (await post("agents",{name,avatarId:name==="前端甲"?"jade":"iris",providerId:"codex-app-server"})).agent));
  const {channel}=await post("channels",{title:"点名验证",memberIds:members.map(m=>m.id)});
  await page.goto("/#channels/"+channel.id);
  const input=page.getByRole("textbox",{name:"群聊消息"});
  const form=page.locator(".channel-compose");
  await expect(form.getByText("知道了")).toBeVisible();
  await expect(input).toHaveCount(0);
  await expect(form.locator(".channel-attach, .send")).toHaveCount(0);
  const height=(await form.boundingBox())!.height;
  await form.getByText("知道了").click();
  await expect(input).toBeFocused();
  expect((await form.boundingBox())!.height).toBe(height);
  await input.fill("@");
  const selected=form.locator('[aria-selected="true"]');
  await expect(selected).toHaveText("@所有人");
  await expect(form.getByRole("listbox")).toHaveCSS("width","220px");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await input.press("ArrowDown");
  await expect(selected).toHaveText("前端甲");
  await expect(selected).toHaveCSS("background-color","rgb(30, 30, 32)");
  await input.press("ArrowUp");
  await expect(selected).toHaveText("@所有人");
  await input.press("Escape");
  await expect(form.getByRole("listbox")).toHaveCount(0);
  await input.fill("@前端");
  await page.screenshot({path:info.outputPath("channel-picker.png")});
  await input.press("Enter");
  await input.press("Backspace");
  await expect(form.locator(".channel-tag")).toHaveCount(0);
  await input.fill("@");
  await form.getByRole("option",{name:"前端乙"}).click();
  await input.pressSequentially("@前端甲");
  await input.press("Enter");
  await expect(input.locator(".channel-tag")).toHaveCount(2);
  await page.reload();
  await expect(input.locator(".channel-tag")).toHaveCount(2);
  await page.screenshot({path:info.outputPath("channel-inline.png")});
  await form.locator(".channel-tag").filter({hasText:"前端乙"}).click();
  await input.pressSequentially("Silent group");
  const sent = page.waitForResponse(r=>r.url().endsWith(channel.id+"/messages") && r.request().method()==="POST");
  await input.press("Enter");
  expect((await (await sent).json()).message.audience.targets.map((m:{id:string})=>m.id)).toEqual([members[0].id]);
  await page.reload();
  const mention = page.locator(".channel-bubble .channel-tag");
  await expect(mention).toHaveText("前端甲");
  await expect(mention).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(mention).toHaveCSS("padding", "0px");
  await copyBubble(0, "Silent group @前端甲");
  const botColor = await mention.evaluate(el => getComputedStyle(el).color);
  await expect(form.locator(".channel-cost")).toHaveCount(0);
  await input.fill("@不存在");
  await expect(form.getByRole("alert")).toBeVisible();
  await input.fill("@");
  await form.getByRole("option",{name:"所有人"}).click();
  await expect(form.locator(".channel-tag")).toHaveText("@所有人");
  await expect(form.locator(".channel-tag .avatar")).toHaveCount(0);
  const sentAll = page.waitForResponse("**/api/channels/" + channel.id + "/messages");
  await input.pressSequentially("Silent group");
  await input.press("Enter");
  expect((await sentAll).ok()).toBe(true);
  await expect(input.locator(".channel-tag")).toHaveCount(0);
  await expect(page.locator(".channel-bubble .channel-tag").last()).toHaveText("@所有人");
  await copyBubble(1, "@所有人 Silent group");
  await expect(page.locator(".channel-bubble .channel-tag").last()).not.toHaveCSS("color", botColor);
  await input.focus();
  await input.evaluate(field=>{
    const data=new DataTransfer();
    data.setData("text/plain","请 @前端甲@前端乙 一起确认");
    field.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:data}));
  });
  await expect(input.locator(".channel-tag")).toHaveCount(2);
  await expect(form.locator(".send")).toBeEnabled();
  await input.press("Enter");
  const pasted = page.locator(".channel-bubble").filter({hasText:"一起确认"}).first();
  await expect(pasted.locator(".channel-tag")).toHaveCount(2);
  await expect(pasted).toContainText("请 前端甲前端乙 一起确认");
  await copyBubble(2, "请 @前端甲@前端乙 一起确认");
  await input.fill("@");
  await form.getByRole("option", { name: "前端甲" }).click();
  await input.pressSequentially("请核对转交");
  await input.press("Enter");
  await copyBubble(3, "@前端甲 请核对转交");
  await input.fill("Stop this discussion");
  await input.press("Enter");
  await expect(page.locator(".channel-bubble").last()).toContainText("Stop this discussion");
  await expect(form.locator(".channel-audience")).toHaveCount(0);
  await expect(page.locator(".channel-progress")).toHaveCount(0);
  const header = page.locator(".channel-details-toggle .avatar").first();
  const group = page.locator(".sidebar-channel.chosen .avatar").first();
  const privateRow = page.locator('.sidebar-agent[aria-label="前端甲"] .avatar');
  for (const avatar of [header, group, privateRow, mention.first().locator(".avatar")]) {
    await expect(avatar).toHaveAttribute("data-state", /^(thinking|working)$/);
  }
  await page.screenshot({path:info.outputPath("channel-bot-active.png")});
  expect(await request.post("/api/channels/"+channel.id+"/stop",{data:{}})).toBeOK();
  await expect(page.getByRole("button",{name:"停止讨论"})).toHaveCount(0);
  for (const avatar of [header, group, privateRow]) await expect(avatar).toHaveAttribute("data-state", "idle");
  await page.getByRole("button",{name:"查看群聊资料：点名验证"}).click();
  const panel=page.getByRole("complementary",{name:"群聊资料"});
  await panel.getByText("群聊选项",{exact:true}).click();
  await panel.getByRole("checkbox").check();
  await panel.getByRole("button",{name:"保存",exact:true}).click();
  await expect.poll(async()=> (await (await request.get("/api/channels/"+channel.id)).json()).channel.filterOpen).toBe(true);
  await panel.getByRole("button",{name:"收起群聊资料"}).click();
  await input.fill("谢谢");
  await expect(form).not.toContainText("已启用筛选");
  await input.press("Enter");
  await expect(page.locator(".channel-bubble").last()).toContainText("谢谢");
});

test("edits duplicate mentions and blocks invalid or stale recipients", async ({page, request}) => {
  const {agent} = await (await request.post("/api/agents", {data: {name: "点名丙", providerId: "codex-app-server"}})).json();
  const {channel} = await (await request.post("/api/channels", {data: {title: "草稿验证", memberIds: [agent.id]}})).json();
  await page.goto("/#channels/" + channel.id);
  const input = page.getByRole("textbox", {name: "群聊消息"});
  const form = page.locator(".channel-compose");
  await input.click();
  await input.pressSequentially("@");
  await expect(form.getByRole("option", {name: "点名丙"})).toBeVisible();
  await form.getByRole("option", {name: "点名丙"}).click();
  await expect(input.locator(".channel-tag")).toHaveCount(1);
  await input.pressSequentially("@");
  await input.press("ArrowDown");
  await expect(form.locator("button[aria-selected=true]")).toHaveText("点名丙");
  await input.press("Enter");
  await expect(input.locator(".channel-tag")).toHaveCount(2);
  await input.press("ArrowLeft");
  await input.press("Delete");
  await expect(input.locator(".channel-tag")).toHaveCount(1);
  await input.pressSequentially(" please @");
  await form.getByRole("option", {name:"点名丙"}).click();
  await input.locator(".channel-tag").last().click();
  await expect(input).toHaveText(/点名丙.*please/);
  await input.pressSequentially("@");
  await form.getByRole("option", {name:"点名丙"}).click();
  const sent = page.waitForRequest("**/api/channels/" + channel.id + "/messages");
  await input.press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({targetAgentIds:[agent.id], content:"@点名丙 please @点名丙"});
  await expect(page.locator(".channel-bubble").first().locator(".channel-tag")).toHaveCount(2);
  await input.evaluate(field => {
    const data = new DataTransfer();
    data.setData("text/plain", "@点名丙 请 @点名丙");
    field.dispatchEvent(new ClipboardEvent("paste", {bubbles:true,cancelable:true,clipboardData:data}));
  });
  await expect(input.locator(".channel-tag")).toHaveCount(2);
  await input.locator(".channel-tag").last().click();
  await input.locator(".channel-tag").click();
  await expect(input.locator(".channel-tag")).toHaveCount(0);
  await input.fill("请 ");
  await input.pressSequentially("@所有人");
  await input.press("Enter");
  await input.pressSequentially(" Silent group");
  const broadcast = page.waitForRequest("**/api/channels/" + channel.id + "/messages");
  await input.press("Enter");
  expect((await broadcast).postDataJSON()).toMatchObject({broadcast: true, content: "请 @所有人 Silent group"});
  await expect(input).toBeEmpty();
  await input.evaluate(field => {
    const data = new DataTransfer();
    data.setData("text/plain", "@不存在 请确认");
    field.dispatchEvent(new ClipboardEvent("paste", {bubbles: true, cancelable: true, clipboardData: data}));
  });
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.locator(".send")).toBeDisabled();
  await page.evaluate(id => sessionStorage.setItem("entra.channelDraft." + id, "\uE000departed\uE001 请确认"), channel.id);
  await page.reload();
  await expect(input.locator(".channel-tag")).toHaveText("已离群");
  await expect(form.locator(".send")).toBeDisabled();
  await input.locator(".channel-tag").click();
  await expect(form.locator(".send")).toBeEnabled();
});

test("shows unavailable remote members and retries only their delivery", async ({page,request})=>{
  const post=async (resource:string,data:object)=>(await request.post("/api/"+resource,{data})).json();
  const {agent}=await post("agents",{name:"本机验收",providerId:"codex-app-server"});
  const {channel}=await post("channels",{title:"跨主机验收",memberIds:[agent.id]});
  const path="channels/"+channel.id;
  const {message}=await post(path+"/messages",{content:"Silent group"});
  await post("agents",{name:"备用验收",providerId:"codex-app-server"}); const remoteId="a".repeat(64)+"~remote";
  let attempts = 0;
  await page.route("**/api/"+path,async route=>{
    const response=await route.fetch();
    const room=await response.json();
    room.channel.memberIds.push(remoteId);
    room.members.push({agentId:remoteId,threadId:"remote-thread"});
    const delivery = {prompt: message.id, agentId: remoteId};
    room.failed = attempts < 2 ? [{...delivery, attempts: 3}] : [];
    room.retryStates = attempts < 2 ? [] : [{...delivery, state: "done"}];
    room.stats[message.id]={started:1,replies:0,tokens:null,partial:true};
    await route.fulfill({response,json:room});
  });
  await page.route("**/api/"+path+"/retry", route => ++attempts === 1
    ? route.fulfill({status: 503, json: {message: "Host unavailable"}})
    : route.fulfill({status: 204}));
  await page.goto("/#"+path);
  await expect(page.locator(".delivery-note")).toBeVisible();
  await expect(page.locator(".channel-usage")).toHaveCount(0);
  const retry=page.waitForRequest("**/api/"+path+"/retry");
  await page.getByRole("alert").getByRole("button",{name:"重试"}).click();
  expect((await retry).postDataJSON()).toEqual({agentId:remoteId,prompt:message.id});
  await expect(page.locator(".delivery-note .error")).toBeVisible();
  await page.getByRole("alert").getByRole("button", {name: "重试"}).click();
  await expect(page.locator(".delivery-note")).toContainText("已送达");
  await expect(page.locator(".delivery-note")).toHaveCount(0);
  expect(attempts).toBe(2);
  await page.getByRole("button",{name:"查看群聊资料：跨主机验收"}).click();
  const panel=page.getByRole("complementary",{name:"群聊资料"});
  await panel.getByRole("button",{name:"成员",exact:true}).click();
  await expect(panel.getByRole("link",{name:remoteId})).toHaveCount(0);
  await expect(panel.getByRole("button",{name:"移除 "+remoteId})).toBeVisible();
  await panel.getByRole("button",{name:"添加成员"}).click();
  const search=panel.getByRole("searchbox");
  await search.fill("no such member 123");
  await search.press("Enter");
  await expect(panel.getByText("没有匹配的 Bot")).toBeVisible();
  await search.press("Escape");
  await expect(panel).toBeVisible();
});

test("群聊按成员处理审批，刷新后可以继续，其他端处理后收起", async ({ page, request }, info) => {
  async function post(resource: string, data: object) {
    const response = await request.post("/api/" + resource, { data });
    await expect(response).toBeOK();
    return response.json();
  }
  const memberIds = [];
  for (const name of ["复核甲", "复核乙"]) {
    const { agent } = await post("agents", { name, providerId: "codex-app-server", modelName: "codex-fast" });
    memberIds.push(agent.id);
  }
  const { channel } = await post("channels", { title: "审批验证", memberIds });
  const room = "channels/" + channel.id;
  await page.goto("/#" + room);
  await expect(page.locator(".channel-feed")).toBeVisible();
  await post(room + "/messages", { content: "Fixture group approval" });
  const cards = page.locator(".channel-approval");
  await expect(cards.locator(".chat-approval")).toHaveCount(2, { timeout: 12000 });
  await page.reload();
  await expect(cards.locator(".chat-approval")).toHaveCount(2);
  await expect(cards.first().locator(".chat-approval")).toBeHidden();
  await page.screenshot({ path: info.outputPath("channel-approval.png") });
  const first = cards.filter({ hasText: "复核甲" });
  await first.locator("summary").first().click();
  await first.getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.locator(".channel-approval-result")).toContainText("复核甲 · 已批准");
  await expect(page.locator(".channel-bubble").filter({ hasText: "Approved group result" })).toHaveCount(1);
  const second = cards.filter({ hasText: "复核乙" });
  await expect(second).toContainText("查看审批");
  const snapshot = await (await request.get("/api/" + room)).json();
  const pending = snapshot.approvalRefs.find((item: { status: string }) => item.status === "pending");
  await post("approvals/" + pending.id + "/resolve", { approved: false });
  await expect(page.locator(".channel-approval-result").filter({hasText:"复核乙"})).toContainText("已拒绝");
  await expect(cards.locator(".chat-approval")).toHaveCount(0);
  expect(JSON.stringify(snapshot.messages)).not.toContain("fixture approval");
  await post(room + "/messages", { content: "Fixture group approval", targetAgentIds: [memberIds[0]] });
  await expect(cards.locator(".chat-approval")).toHaveCount(1);
  await cards.locator("summary").first().click();
  await cards.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(page.locator(".channel-approval-result").filter({hasText:"复核甲 · 已拒绝"})).toHaveCount(1);
  await post(room + "/messages", { content: "Fixture group approval", targetAgentIds: [memberIds[1]] });
  await expect(cards.locator(".chat-approval")).toHaveCount(1);
  await expect(await request.post("/api/" + room + "/stop", { data: {} })).toBeOK();
  await expect(cards).toHaveCount(0);
  await expect(page.locator(".channel-approval-result").filter({hasText:"审批已失效"})).toHaveCount(1);
});

test("shows a single assignment and opens the receiving Bot's workspace", async ({ page, request }, info) => {
  const post = async (path: string, data: object) => (await request.post("/api/" + path, { data })).json();
  const memberIds = [];
  for (const name of ["Lead", "QA"]) {
    const { agent } = await post("agents", { name, providerId: "codex-app-server", modelName: "codex-fast" });
    memberIds.push(agent.id);
  }
  const { channel } = await post("channels", { title: "Handoff", memberIds });
  const path = "channels/" + channel.id;
  await page.goto("/#" + path);
  await post(path + "/messages", { content: "Fixture coordinate", targetAgentIds: [memberIds[0]] });
  const row = page.locator(".group-task").filter({ hasText: "派发任务" });
  await expect(row).toContainText("Review handoff", { timeout: 12000 });
  await expect(page.locator(".group-task").filter({hasText:"收到任务进度"})).toHaveCount(0);
  await expect(row).not.toContainText("Checked two files");
  await expect(page.locator(".group-task-summary")).toHaveCount(0);
  await expect(row.locator(".member-name")).toHaveText("QA");
  const snapshot = await (await request.get("/api/" + path)).json();
  expect(JSON.stringify(snapshot)).not.toContain("Private workspace result.");
  await page.screenshot({ path: info.outputPath("handoff-progress.png") });
  await page.locator(".group-task").filter({ hasText: "派发任务" }).locator("button").click();
  await expect(page).toHaveURL(new RegExp("#chat/" + snapshot.taskActivities[0].workspaceId + "$"));
});

test("shows only the member and task reference for a channel workspace", async ({page,request}, info)=>{
  const post=async (path:string,data:object)=>(await request.post("/api/"+path,{data})).json();
  const {agent}=await post("agents",{name:"发布助手",avatarId:"jade",providerId:"codex-app-server",modelName:"codex-fast"});
  const {channel}=await post("channels",{title:"工作台任务",memberIds:[agent.id]});
  const path="channels/"+channel.id;
  await page.goto("/#"+path);
  await post(path+"/messages",{content:"Fixture channel workspace",targetAgentIds:[agent.id]});
  const tasks=page.locator(".group-task");
  for (const action of ["派发任务","补充任务要求","已交付"]) {
    const row=tasks.filter({hasText:action}).first();
    await expect(row).toContainText("整理发布说明",{timeout:12000});
    await expect(row.locator(".member-name")).toHaveText("发布助手");
    await expect(row.locator(".avatar")).toHaveCount(1);
  }
  await page.reload();
  await expect(tasks.filter({hasText:"已交付"})).toHaveCount(1);
  await expect(tasks).toHaveCount(3);
  const assigned=tasks.filter({hasText:"派发任务"});
  await expect(assigned).toHaveCount(1);
  await assigned.locator("button").hover();
  await expect(assigned.locator("button")).toHaveCSS("border-top-width","0px");
  const snapshot=await (await request.get("/api/"+path)).json();
  expect(JSON.stringify(snapshot)).not.toMatch(/private brief|Private workspace result/);
  await page.screenshot({path:info.outputPath("group-workspace.png")});
  await assigned.locator("button").click();
  await expect(page).toHaveURL(new RegExp("#chat/"+snapshot.taskActivities[0].workspaceId+"$"));
});

test("uses the owning host's member name when dots is absent from the local directory", async ({ page, request }) => {
  const post = async (path: string, data: object) => (await request.post("/api/" + path, { data })).json();
  const { agent } = await post("agents", { name: "本机", providerId: "codex-app-server" });
  const { channel } = await post("channels", { title: "远端成员", memberIds: [agent.id] });
  const { message } = await post("channels/" + channel.id + "/messages", { content: "Silent group" });
  const owner = "b".repeat(64);
  const dot = owner + "~" + agent.id;
  const remote = { ...channel, id: owner + "~" + channel.id, memberIds: [dot] };
  await page.route("**/api/channels?previews=1", route => route.fulfill({ json: { channels: [remote] } }));
  await page.route("**/api/channels/" + remote.id, route => route.fulfill({ json: {
    channel: remote, members: [{ agentId: dot, threadId: "thread", name: "dots" }],
    messages: [{ ...message, authorAgentId: dot, content: "Hello" }], pending: 0,
  } }));
  await page.goto("/#channels/" + remote.id);
  await expect(page.locator(".channel-author")).toHaveText("dots");
});

test("retains authorized offline rooms and clears their local notice after recovery", async ({ page, request }, info) => {
  const post = async (path: string, data: object) => (await request.post("/api/" + path, { data })).json();
  const { agent } = await post("agents", { name: "本机成员", providerId: "codex-app-server" });
  const create = (title: string) => post("channels", { title, memberIds: [agent.id] });
  const { channel } = await create("可用群聊");
  const { message } = await post("channels/" + channel.id + "/messages", { content: "Silent group" });
  const local = (await (await request.get("/api/channels/" + channel.id)).json());
  const owner = "a".repeat(64);
  const remote = { ...channel, id: owner + "~" + channel.id, title: "外部群聊" };
  let state: "online" | "offline" | "replica" | "revoked" = "online";
  await page.route("**/api/channels?previews=1", async route => {
    const result = await (await route.fetch()).json();
    if (state === "online" || state === "replica") result.channels.push(remote);
    if (state === "offline" || state === "replica") result.unavailableHosts = [owner];
    await route.fulfill({ json: result });
  });
  await page.route("**/api/channels/" + remote.id, route => state === "online" || state === "replica"
    ? route.fulfill({ json: { ...local, replica: state === "replica", channel: remote, messages: [{ ...message, content: "断联前的公开消息" }] } })
    : route.fulfill({ status: 503, json: { message: "The target host is offline" } }));
  await page.goto("/#channels/" + remote.id);
  const feed = page.locator(".channel-feed");
  const notice = page.locator(".channel-offline");
  await expect(feed).toContainText("断联前的公开消息");
  await expect(page.getByRole("button", { name: remote.title, exact: true })).toBeVisible();
  state = "offline";
  await create("触发离线刷新");
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "可用群聊", exact: true }).click();
  await expect(feed).toContainText("Silent group");
  await expect(notice).toHaveCount(0);
  const external = page.getByRole("button", { name: remote.title, exact: true });
  await external.click();
  await expect(feed).toContainText("断联前的公开消息");
  await expect(page.locator(".workspace-alert")).toHaveCount(0);
  for (const width of [1180, 960]) {
    await page.setViewportSize({ width, height: 790 });
    await page.getByRole("button", { name: "查看群聊资料：" + remote.title }).click();
    const box = (await notice.boundingBox())!;
    const region = (await feed.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - region.x - region.width / 2)).toBeLessThan(1);
  }
  await page.screenshot({ path: info.outputPath("offline-room.png") });
  const button = await external.elementHandle();
  state = "replica";
  await create("触发副本刷新");
  await expect(external).toHaveCount(1);
  await expect(notice).toContainText("部分主机离线");
  expect(await button?.evaluate(node => node.isConnected)).toBe(true);
  await expect(page.locator(".channel-compose")).toBeVisible();
  state = "online";
  await create("触发恢复刷新");
  await expect(notice).toHaveCount(0);
  await expect(feed).toContainText("断联前的公开消息");
  await expect(page.locator(".channel-compose")).toBeVisible();
  const requests: string[] = [];
  await page.route("**/api/channels/" + remote.id + "/messages", async route => {
    requests.push(route.request().postDataJSON().requestId);
    if (requests.length < 4) return route.fulfill({status:504,json:{message:"Acknowledgement lost"}});
    await route.fulfill({status:202,json:{}});
  });
  const editor=page.getByRole("textbox",{name:"群聊消息",exact:true});
  const send=page.getByRole("button",{name:"发送群聊消息"});
  await editor.fill("核对重试");
  await send.click();
  await expect(notice).toContainText("发送结果尚未确认");
  await send.click();
  await expect(send).toBeEnabled();
  await expect.poll(()=>requests.length).toBe(2);
  expect(requests[1]).toBe(requests[0]);
  await editor.fill("修改后的内容");
  await expect(notice).toHaveCount(0);
  await send.click();
  await expect(notice).toBeVisible();
  expect(requests[2]).not.toBe(requests[0]);
  await send.click();
  await expect(notice).toHaveCount(0);
  expect(requests[3]).toBe(requests[2]);
  state = "revoked";
  await create("触发撤权刷新");
  await expect(external).toHaveCount(0);
  await expect(feed).toHaveCount(0);
});

for (const early of [false, true]) test(early ? "captures the applied wheel position before delayed group layout" : "follows two speakers through delayed layout and preserves the reading anchor", async ({page, request}, info) => {
  const post = async (path: string, data: object) => (await request.post("/api/" + path, {data})).json();
  const memberIds = [];
  for (const name of ["Alpha", "Beta"]) memberIds.push((await post("agents", {name, providerId:"codex-app-server"})).agent.id);
  const {channel} = await post("channels", {title:"Scroll check", memberIds});
  const path = "channels/" + channel.id;
  const send = async (content: string) => {
    await post(path + "/messages", {content, broadcast:true});
    await expect.poll(async () => (await (await request.get("/api/" + path)).json()).pending).toBe(0);
  };
  await send("Older history\n".repeat(85));
  await page.goto("/#channels/" + channel.id);
  const view = page.locator(".channel-feed");
  const rows = view.locator("article[data-message-id]");
  const gap = () => view.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect(rows).toHaveCount(3);
  await send("Confirm receipt");
  await expect(rows).toHaveCount(6);
  await expect.poll(gap).toBeLessThan(2);
  await rows.last().evaluate(el => el.style.paddingBottom = "260px");
  await expect.poll(gap).toBeLessThan(2);
  await view.hover();
  if (early) {
    const drift = await view.evaluate(async el => {
      const rows = el.querySelectorAll<HTMLElement>("article[data-message-id]");
      el.scrollTop -= 240;
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -240 }));
      const before = rows[2].getBoundingClientRect().top;
      rows[0].style.paddingBottom = "160px";
      el.dispatchEvent(new Event("scroll"));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return rows[2].getBoundingClientRect().top - before;
    });
    expect(Math.abs(drift)).toBeLessThan(1);
    return;
  }
  await page.mouse.wheel(0, -240);
  await expect.poll(gap).toBeGreaterThan(180);
  const top = () => rows.nth(2).evaluate(el => el.getBoundingClientRect().top);
  const offset = await top();
  await rows.first().evaluate(el => el.style.paddingBottom = "160px");
  await expect.poll(top).toBeCloseTo(offset, 0);
  await send("Second check");
  await expect(rows).toHaveCount(9);
  await expect.poll(top).toBeCloseTo(offset, 0);
  await page.mouse.wheel(0, 5000);
  await expect.poll(gap).toBeLessThan(2);
  await rows.last().evaluate(el => el.style.paddingBottom = "150px");
  await expect.poll(gap).toBeLessThan(2);
  await send("Fixture group scroll");
  await expect(rows).toHaveCount(12);
  await expect(rows.last().getByText(/Final group marker/)).toBeInViewport();
  for (const n of [10, 11]) {
    await expect(rows.nth(n).locator("strong")).toHaveCount(20);
    await expect(rows.nth(n).locator("code")).toHaveCount(20);
  }
  await expect.poll(gap).toBeLessThan(2);
  await page.screenshot({path: info.outputPath("channel-follow.png")});
});

test("copies both channel mentions and centers clipboard failures on resize", async ({ page, request, context }, info) => {
  const post = async (path: string, data: object) => (await request.post("/api/" + path, { data })).json();
  const ids = [];
  for (const name of ["设计", "开发"]) ids.push((await post("agents", { name, providerId: "codex-app-server" })).agent.id);
  const { channel } = await post("channels", { title: "复制", memberIds: ids });
  const content = "@开发 @设计 请核对\n第二行";
  await post("channels/" + channel.id + "/messages", { content });
  await page.goto("/#channels/" + channel.id);
  const row = page.locator(".channel-user").first();
  const copy = async () => {
    await row.getByRole("button", { name: "消息操作" }).click();
    await page.getByRole("menuitem", { name: "复制消息" }).click();
  };
  await expect(row.locator(".channel-tag")).toHaveCount(2);
  const session = await context.newCDPSession(page);
  const { targetInfo } = await session.send("Target.getTargetInfo");
  await session.send("Browser.setPermission", { permission: { name: "clipboard-write" }, setting: "denied",
    origin: new URL(page.url()).origin, browserContextId: targetInfo.browserContextId });
  await copy();
  const alert = page.locator(".workspace-alert");
  await expect(alert).toContainText("复制失败");
  await expect(row.locator(".copied")).toHaveCount(0);
  for (const width of [1836, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => alert.evaluate(el => {
      const box = el.getBoundingClientRect();
      return Math.abs(box.left + box.right - innerWidth);
    })).toBeLessThan(2);
    expect(await alert.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("clipboard-" + width + ".png") });
  }
  await alert.getByRole("button", { name: "关闭提示" }).click();
  await session.send("Browser.setPermission", { permission: { name: "clipboard-write" }, setting: "granted",
    origin: new URL(page.url()).origin, browserContextId: targetInfo.browserContextId });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await copy();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(content);
});
test("checks mention deletion geometry", async ({page, request}, info) => {
  test.setTimeout(90000);
  const {agent} = await (await request.post("/api/agents", {data: {name: "点名丙", providerId: "codex-app-server"}})).json();
  const {channel} = await (await request.post("/api/channels", {data: {title: "草稿验证", memberIds: [agent.id]}})).json();
  await page.goto("/#channels/" + channel.id);
  const input = page.getByRole("textbox", {name: "群聊消息"});
  const form = page.locator(".channel-compose");
  await input.click();
  for (const width of [650, 740, 1100, 1600]) {
    await page.setViewportSize({width, height:810});
    for (const prefix of ["", "请复核 ", "x".repeat(900)+" "]) for (const key of ["Backspace", "Delete"]) {
      await input.fill(prefix);
      await input.pressSequentially("@");
      await form.getByRole("option", {name:"点名丙"}).click();
      await expect(input.locator(".channel-tag")).toHaveCount(1);
      if(key==="Delete") await input.press("Shift+ArrowLeft");
      const frames = form.evaluate(async el=>{
        const xs = [];
        for(let i=0;i<24;i++){
          const room = el.closest(".channel-room")!;
          const attach = el.querySelector(".channel-attach")!;
          const editor = el.querySelector("textarea:not([hidden]), .inline-draft:not([hidden])")!;
          const nodes = [document.documentElement, room, room.querySelector(".channel-feed")!, el, attach, editor];
          xs.push(nodes.map(node => node.getBoundingClientRect().x));
          for (let node: Element | null = editor; node; node = node.parentElement) {
            if (node.scrollLeft !== 0) throw new Error("Horizontal scroll at " + node.tagName);
          }
          for (const node of [editor, attach]) {
            const rect = node.getBoundingClientRect();
            if (!node.contains(document.elementFromPoint(rect.left + 3, rect.top + 8))) {
              throw new Error("Left edge obscured at " + node.tagName);
            }
          }
          await new Promise(requestAnimationFrame);
        }
        return xs;
      });
      await input.press(key);
      const positions = await frames;
      expect(new Set(positions.map(p=>JSON.stringify(p))).size).toBe(1);
      await expect(input).toHaveValue(prefix);
      await expect(input).toBeFocused();
      expect(await input.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(prefix.length);
      await form.locator(".channel-attach").click({trial:true});
      await page.keyboard.insertText("续");
      await expect(input).toHaveValue(prefix+"续");
    }
    await page.screenshot({path:info.outputPath("delete-"+width+".png")});
  }
});

test("keeps ordered public task states across reload and keyboard navigation",async({page,request})=>{
 const post=async(path:string,data:object)=>(await request.post("/api/"+path,{data})).json();
 const ids:string[]=[];
 for(const name of ["检测","校对"])ids.push((await post("agents",{name,providerId:"codex-app-server"})).agent.id);
 const {channel}=await post("channels",{title:"历史任务",memberIds:ids});
 const path="channels/"+channel.id;
 await page.setViewportSize({width:760,height:800});
 await page.goto("/#"+path);
 await post(path+"/messages",{content:"Fixture channel workspace",targetAgentIds:[ids[0]]});
 const rows=page.locator(".group-task");
 await expect(rows).toHaveCount(3,{timeout:15000});
 const {taskActivities}=await (await request.get("/api/"+path)).json();
 expect(JSON.stringify(taskActivities)).not.toMatch(/private brief|Private workspace result/);
 await expect(rows).toHaveText([/派发任务/,/补充任务要求/,/已交付/]);
 await expect(page.locator(".group-task-summary")).toHaveCount(0);
 await page.reload();
 await expect(rows).toHaveCount(3);
 await rows.first().locator("button").press("Enter");
 await expect(page).toHaveURL(new RegExp("#chat/"+taskActivities[0].workspaceId+"$"));
});
