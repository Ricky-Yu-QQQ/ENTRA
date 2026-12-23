import { expect, test } from "./fixtures.js";

test("follows the saved reply after a late layout scroll and preserves manual reading", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "本地聊天滚动", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation } = await created.json();
  await page.goto(`/#chat/${conversation.id}`);

  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const transcript = page.locator(".transcript");
  const saved = transcript.locator("article.assistant");
  const streamed = transcript.locator(".streaming");
  const finalMarker = "Final local scroll marker";
  const offset = () => transcript.evaluate((node) => node.scrollTop);
  const remaining = () => transcript.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);

  await editor.fill("Fixture reply: History seeded\n\n" + "Earlier message for scroll history.\n\n".repeat(32));
  await editor.press("Enter");
  await expect(saved.getByText("History seeded", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  await editor.fill("Fixture long streamed reply");
  await editor.press("Enter");
  await expect(streamed.getByText("Stream paragraph 14.", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  await expect(saved.getByText(finalMarker, { exact: true })).toBeInViewport();
  await expect(streamed).toHaveCount(0);

  // WebKit may restore an older offset after the persisted reply has already settled.
  await transcript.evaluate((node) => new Promise<void>((resolve) => {
    setTimeout(() => {
      node.scrollTop -= 585;
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }, 300);
  }));
  await expect.poll(remaining).toBeLessThan(2);
  await expect(saved.getByText(finalMarker, { exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("saved-after-stream.png") });

  const submitted = page.waitForResponse(`**/api/conversations/${conversation.id}/prompt`);
  await editor.fill("Fixture long streamed reply\nFixture wait before ending stream");
  await editor.press("Enter");
  const { taskId } = await (await submitted).json();
  await expect(transcript.locator(".chat-approval")).toContainText("Finish streamed reply");
  const { events } = await (await request.get(`/api/tasks/${taskId}/events`)).json();
  const approvalId = events.find(({ type }: { type: string }) => type === "approval_requested").payload.approvalId;
  await expect(streamed.getByText("Stream paragraph 14.", { exact: true })).toBeVisible();
  await expect.poll(remaining).toBeLessThan(2);
  const box = (await transcript.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -520);
  await expect.poll(remaining).toBeGreaterThan(300);
  // Wait through the reading input window so WebKit's wheel animation can settle.
  await expect.poll(async () => {
    const before = await offset();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return await offset() - before;
  }).toBe(0);
  await expect(streamed).toHaveCount(1);
  const readingOffset = await offset();
  // Reproduce a backwards WebKit layout scroll inside the active downward input window.
  await transcript.evaluate(node => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    node.scrollTop -= 400;
    node.dispatchEvent(new Event("scroll"));
  });
  expect(await offset()).toBe(readingOffset);
  await page.mouse.wheel(0, 80);
  await expect.poll(offset).toBeGreaterThan(readingOffset);
  const advanced = await offset();
  // Release the fixture from the daemon without moving focus to the offscreen card.
  await expect(await request.post(`/api/approvals/${approvalId}/resolve`, { data: { approved: true } })).toBeOK();
  await expect(saved.getByText(finalMarker, { exact: true })).toHaveCount(2);
  await expect(streamed).toHaveCount(0);
  expect(await offset()).toBe(advanced);
});

test("keeps following through fast approval and preserves wheel reading during delayed approval", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "审批滚动验收", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { conversation: main } = await created.json();
  const createdWorkspace = await request.post(`/api/conversations/${main.id}/side-threads`, { data: { title: "审批工作区" } });
  await expect(createdWorkspace).toBeOK();
  const { conversation: workspace } = await createdWorkspace.json();
  const transcript = page.locator(".transcript");
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  const card = transcript.locator(".chat-approval");
  const approve = card.getByRole("button", { name: "批准", exact: true });
  const final = transcript.locator("article.assistant").getByText("Final approval scroll marker", { exact: true });
  const remaining = () => transcript.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
  const offset = () => transcript.evaluate((node) => node.scrollTop);
  const startApproval = async (id: string) => {
    await page.goto(`/#chat/${id}`);
    await editor.fill("Fixture scroll approval\n\n" + "Prompt history before the streamed reply.\n".repeat(28));
    await editor.press("Enter");
    await expect(approve).toBeInViewport();
    await expect.poll(remaining).toBeLessThan(2);
  };

  await startApproval(main.id);
  await transcript.evaluate((node) => {
    // Emulate WebKit restoring the old offset when a focused approval button is removed.
    const removal = new MutationObserver(() => {
      if (node.querySelector(".chat-approval")) return;
      removal.disconnect();
      node.scrollTop -= 585;
      node.dispatchEvent(new Event("scroll"));
      node.dataset.approvalScrollRestored = "true";
    });
    removal.observe(node, { childList: true, subtree: true });
  });
  await approve.press(" ");
  await expect(card).toHaveCount(0);
  await expect(transcript).toHaveAttribute("data-approval-scroll-restored", "true");
  await expect(final).toBeInViewport();
  await expect.poll(remaining).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("bottom-after-fast-approval.png") });

  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/approvals/*/resolve", async (route) => {
    pending.resolve();
    await release.promise;
    await route.continue();
  });
  await startApproval(workspace.id);
  try {
    await approve.click();
    await pending.promise;
    const box = (await transcript.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -530);
    await expect.poll(remaining).toBeGreaterThan(360);
    await expect.poll(async () => {
      const before = await offset();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return await offset() - before;
    }).toBe(0);
    const readingOffset = await offset();
    release.resolve();
    await expect(final).toHaveCount(1);
    expect(Math.abs(await offset() - readingOffset)).toBeLessThan(2);
  } finally {
    release.resolve();
  }
});

test("clears the Dot draft before acknowledgement, preserves new input and locks its runtime", async ({ page, request }, info) => {
  const { agent, conversation } = await (await request.post("/api/agents", { data: {
    name: "云端测试", providerId: "codex-app-server", avatarId: "ocean", greetingLanguage: "zh-CN",
  } })).json();
  await page.addInitScript(() => localStorage.setItem("entra.theme", "light"));
  await page.route("**/api/agents", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.agents.find((item: { id: string }) => item.id === agent.id).providerId = "external-dot-mcp";
    await route.fulfill({ response, json: data });
  });
  const prompt = "**/api/conversations/*/prompt";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(prompt, async route => {
    await gate;
    await route.continue();
  }, {times:1});
  await page.goto("/#chat/" + conversation.id);
  const editor = page.getByRole("textbox", {name:"消息",exact:true});
  const submitted = page.waitForRequest(prompt);
  const accepted = page.waitForResponse(prompt);
  await editor.fill("Fixture reply: 云端消息");
  await editor.press("Enter");
  await submitted;
  try {
    await expect(editor).toHaveValue("");
    await editor.fill("下一条消息");
  } finally { release(); }
  await accepted;
  await expect(page.locator(".message-turn.user .bubble").first()).toHaveCSS("background-color","rgb(17, 109, 210)");
  await expect(editor).toHaveValue("下一条消息");
  await page.getByRole("button", {name:/^查看助手资料：/u}).click();
  const panel = page.getByRole("complementary", {name:"助手资料"});
  await expect(panel).toContainText("OpenAI Dot · 云端");
  await expect(page.locator(".conversation-switcher, .dot-activity-toggle")).toHaveCount(0);
  await expect(panel.locator(".context-workbench-links")).toHaveCount(0);
  await page.keyboard.press("Control+n");
  await expect(page.getByRole("dialog", { name:"新建工作区" })).toHaveCount(0);
  await expect(panel.getByRole("button", {name:"切换运行时与模型"})).toHaveCount(0);
  await page.screenshot({path:info.outputPath("dot-light.png")});
  await page.route(prompt, route => route.fulfill({status:503,json:{message:"Offline"}}), {times:1});
  const failed = page.waitForResponse(prompt);
  await editor.press("Enter");
  await failed;
  await expect(editor).toHaveValue("下一条消息");
});

test("shows Gmail fields and only saves an explicit persistent decision", async ({ page, request }, info) => {
  const { conversation } = await (await request.post("/api/agents", {data:{
    name:"邮件测试", providerId:"codex-app-server", greetingLanguage:"zh-CN",
  }})).json();
  const approval = { id:crypto.randomUUID(), status:"pending", summary:"Send Gmail message", toolName:"gmail_send",
    commandOrArgs:JSON.stringify({connector:"gmail",account:"test@example.test",operation:"send",
      exact:"recipient@example.test\n项目进度\n\n第一阶段完成，周五演示。"}) };
  const messageId = crypto.randomUUID();
  await page.route("**/api/conversations/*/messages?*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.approvals = [approval];
    data.messages.push({id:messageId,role:"assistant",conversationId:conversation.id,content:"邮件",createdAt:new Date().toISOString(),
      assistantInteraction:{kind:"received",peerName:"邮件测试",approvalId:approval.id}});
    await route.fulfill({response,json:data});
  });
  await page.goto("/#chat/" + conversation.id);
  const card = page.locator(".chat-approval");
  await expect(card.getByText("recipient@example.test",{exact:true})).toBeVisible();
  await expect(card.getByText("项目进度",{exact:true})).toBeVisible();
  await expect(card.getByRole("button",{name:"仅允许这次"})).toBeVisible();
  await card.getByRole("checkbox").check();
  await page.screenshot({path:info.outputPath("gmail-approval.png")});
  const resolve = "**/api/approvals/*/resolve";
  await page.route(resolve, route => route.fulfill({json:{approval:{...approval,status:"approved"}}}));
  const decision = page.waitForResponse(resolve);
  await card.getByRole("button",{name:"允许并保存规则"}).click();
  const response = await decision;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toEqual({approved:true,rememberConnector:true});
  // The decision can trigger a messages refresh while its route is still fetching.
  await page.unrouteAll({ behavior: "wait" });
});

test("previews GitHub write targets and separates connector decisions from runtime commands", async ({ page, request }, info) => {
  const { conversation } = await (await request.post("/api/agents", { data: {
    name: "仓库权限检查", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } })).json();
  const repository = "demo/release";
  const github = (operation: string, toolName: string, summary: string, exact: string) => ({
    summary, toolName, commandOrArgs: JSON.stringify({ connector: "github", account: "fixture", repository, operation, exact }),
  });
  const cases = [
    github("issues", "github_write_issue", "Create GitHub issue", "第一条问题"),
    github("issues", "github_write_issue", "Close GitHub issue #42", "已修复"),
    github("pulls", "github_write_issue", "Close GitHub PR #18", "不再使用"),
    github("issues", "github_write_issue", "Comment on #4", "已更新"),
    github("pulls", "github_pull_request", "GitHub · create", 'POST /repos/demo/release/pulls\n{"title":"审核候选版本","draft":true}'),
    github("merge", "github_merge", "GitHub · merge", 'PUT /repos/demo/release/pulls/6/merge\n{"merge_method":"merge"}'),
    github("deleteBranch", "github_delete_branch", "Delete branch", '{"branch":"feature/test","sha":"abc123"}'),
    github("code", "github_attach_file", "Upload attachment", '{"path":"demo.txt"}'),
    { toolName: "commandExecution", summary: "Run Git", commandOrArgs: '{"command":"git diff --stat"}' },
    { toolName: "fileChange", summary: "Edit", commandOrArgs: '{"path":"README.md"}' },
    { toolName: "permissions", summary: "Access", commandOrArgs: '{}' },
  ].map(item => ({ ...item, id: crypto.randomUUID(), status: "pending" }));
  await page.route("**/api/conversations/*/messages?*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.approvals = cases;
    data.messages.push(...cases.map(item => ({
      id: crypto.randomUUID(), role: "assistant", conversationId: conversation.id,
      content: item.summary, createdAt: new Date().toISOString(),
      assistantInteraction: { kind: "received", peerName: "仓库权限检查", approvalId: item.id },
    })));
    await route.fulfill({ response, json: data });
  });
  await page.goto("/#chat/" + conversation.id);
  const cards = page.locator(".chat-approval");
  await expect(cards.locator("header strong")).toHaveText([
    "创建 Issue", "关闭 Issue", "关闭 PR", "发表评论", "创建 PR", "合并 PR", "删除远端分支", "Upload attachment",
    "需要批准", "需要批准", "需要批准",
  ]);
  await expect(cards.nth(1).locator("dd").last()).toHaveText("#42");
  await expect(cards.nth(4)).toContainText("审核候选版本");
  await expect(cards.nth(5)).toContainText("/pulls/6/merge");
  const deletion = cards.nth(6);
  await expect(deletion.getByRole("checkbox")).not.toBeChecked();
  await expect(deletion.locator("label")).toContainText("demo/release · 删除远端分支");
  await expect(deletion.locator("dd").first()).toHaveText("feature/test");
  // Use a real reading gesture. Automatic scrollIntoView is undone by bottom-following in WebKit.
  const summary = deletion.locator("summary");
  const transcript = page.locator(".transcript");
  // The transcript can briefly remount after the first approval snapshot.
  const measure = async (locator: typeof transcript) => {
    let box: Awaited<ReturnType<typeof locator.boundingBox>>;
    await expect.poll(async () => (box = await locator.boundingBox())).not.toBeNull();
    return box!;
  };
  const viewport = await measure(transcript);
  const target = await measure(summary);
  if (target.y < viewport.y + 72 || target.y + target.height > viewport.y + viewport.height) {
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, target.y - viewport.y - viewport.height / 2);
    await expect(summary).toBeInViewport();
  }
  await summary.click();
  await expect(deletion.locator("code")).toContainText("github_delete_branch");
  await page.screenshot({ path: info.outputPath("branch-approval.png") });
  await expect(cards.nth(8)).toContainText("查看代码差异");
  await expect(cards.nth(8).getByRole("checkbox")).toHaveCount(0);
  await expect(cards.nth(9)).toContainText("修改文件");
  await expect(cards.nth(10)).toContainText("申请额外权限");
});

for (const reverse of [false, true]) test(reverse ? "backwards layout during upward input" : "small upward wheel releases bottom follow", async ({page, request}) => {
  const {conversation} = await (await request.post("/api/agents",{data:{name:"Reading",providerId:"codex-app-server",greetingLanguage:"zh-CN"}})).json();
  await page.goto("/#chat/"+conversation.id);
  const editor = page.locator(".composer textarea");
  await editor.fill("Fixture reply: History seeded\n\n"+"Earlier message.\n\n".repeat(50));
  await editor.press("Enter");
  const view=page.locator(".transcript");
  await expect(view.locator("article.assistant").getByText("History seeded",{exact:true})).toBeVisible();
  await expect.poll(()=>view.evaluate(el=>el.scrollTop)).toBeGreaterThan(300);
  const {before, after} = await view.evaluate(async (el,reverse) => {
    const frame=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
    await frame();
    el.dispatchEvent(new WheelEvent("wheel",{deltaY:-35}));
    el.scrollTop-=reverse?220:35;
    el.dispatchEvent(new Event("scroll"));
    const before=el.scrollTop;
    if(reverse) {
      el.scrollTop+=85;
      el.dispatchEvent(new Event("scroll"));
    } else { const block=document.createElement("div"); block.style.height="170px"; el.querySelector(".feed")!.append(block); }
    await frame(); await frame();
    return {before,after:el.scrollTop};
  },reverse);
  expect(after).toBe(before);
});

test("a downward wheel reaching the bottom before its scroll event keeps following growth", async ({page,request})=>{
  const {conversation}=await (await request.post("/api/agents",{data:{name:"Bottom",providerId:"codex-app-server",greetingLanguage:"zh-CN"}})).json();
  await page.goto("/#chat/"+conversation.id);
  const editor=page.locator(".composer textarea");
  await editor.fill("Fixture reply: Seeded\n\n"+"Earlier message.\n\n".repeat(50));
  await editor.press("Enter");
  const view=page.locator(".transcript");
  await expect(view.locator("article.assistant").getByText("Seeded",{exact:true})).toBeVisible();
  await expect.poll(()=>view.evaluate(el=>el.scrollTop)).toBeGreaterThan(300);
  const gap=await view.evaluate(async el=>{
    const frame=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
    await frame();
    el.dispatchEvent(new WheelEvent("wheel",{deltaY:-200}));
    el.scrollTop-=200;
    el.dispatchEvent(new Event("scroll"));
    el.dispatchEvent(new WheelEvent("wheel",{deltaY:5000}));
    el.scrollTop=el.scrollHeight;
    const block=document.createElement("div");
    block.style.height="150px";
    el.querySelector(".feed")!.append(block);
    el.dispatchEvent(new Event("scroll"));
    await frame();await frame();
    return el.scrollHeight-el.clientHeight-el.scrollTop;
  });
  expect(gap).toBeLessThan(2);
});

test("loads older history when WebKit changes offset before passive wheel delivery", async ({page,request})=>{
  const {conversation}=await (await request.post("/api/agents",{data:{name:"Boundary",providerId:"codex-app-server",greetingLanguage:"zh-CN"}})).json();
  const message={id:crypto.randomUUID(),conversationId:conversation.id,createdAt:new Date().toISOString(),
    role:"assistant",seq:2,content:"Earlier row.\n\n".repeat(60),traceSteps:[],artifacts:[]};
  let reads=0;
  await page.route("**/conversations/"+conversation.id+"/messages?*",route=>{
    if(route.request().url().includes("before=")){
      reads++;
      return route.fulfill({json:{pageStart:0,messages:[]}});
    }
    return route.fulfill({json:{pageStart:1,messages:[message]}});
  });
  await page.goto("/#chat/"+conversation.id);
  const view=page.locator(".transcript");
  await expect.poll(()=>view.evaluate(el=>el.scrollTop)).toBeGreaterThan(300);
  await view.evaluate(el=>{
    el.scrollTop=0;
    el.dispatchEvent(new WheelEvent("wheel",{deltaY:-10000}));
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(view.getByRole("button",{name:"读取失败，重试"})).toBeVisible();
  expect(reads).toBe(1);
});
