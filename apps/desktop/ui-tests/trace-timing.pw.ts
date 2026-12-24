import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

async function workspace(request: APIRequestContext, name: string) {
  const response = await request.post("/api/agents", { data: {
    name, providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation } = await response.json();
  const side = await request.post("/api/conversations/" + conversation.id + "/side-threads", { data: { title: "验证执行过程" } });
  await expect(side).toBeOK();
  return (await side.json()).conversation.id as string;
}

test("workspace reads 300 continuous steps, retries, and only fetches a selected output chunk", async ({ page, request }, info) => {
  const id = await workspace(request, "过程分页");
  const endpoint = "/api/conversations/" + id;
  const { runId } = await (await request.post(endpoint + "/prompt", { data: { content: "Fixture process pages" } })).json();
  await expect.poll(async () => (await (await request.get(endpoint + "/messages?limit=10&replyParts=1")).json()).messages
    .some((m: {runId:string;role:string}) => m.runId === runId && m.role === "assistant"), {timeout:15000}).toBe(true);
  const reads: URL[] = [];
  page.on("request", req => { if (req.url().includes("/trace?version=")) reads.push(new URL(req.url())); });
  await page.route("**/trace?version=*&page=0", route => route.fulfill({ status:502, body:"unavailable" }), {times:1});
  await page.goto("/#chat/" + id);
  const process = page.locator(".run-process").last();
  const toggle = process.locator(".process-toggle").first();
  await expect(toggle).toHaveText(/^用时 [^步]+$/u);
  await expect(page.locator(".transcript")).toContainText("检查完成。");
  expect(reads).toHaveLength(0);
  await toggle.click();
  await expect(process.getByRole("alert")).toHaveText("HTTP 502");
  const response = page.waitForResponse(r => r.url().endsWith("&page=0"));
  await process.getByText("重试").click();
  const payload = await (await response).json();
  expect(payload.steps).toHaveLength(50);
  expect(JSON.stringify(payload)).not.toMatch(/private-output|echo check-/);
  await expect(process.locator(".process-comment")).toContainText("正在核对构建结果。");
  await expect(process.locator(".trace-step")).toHaveCount(0);
  await expect(process.getByText("最后一页")).toHaveCount(0);
  await process.locator(".process-group").click();
  await expect(process.locator(".trace-step")).toHaveCount(299);
  await expect(process.locator("pre")).toHaveCount(0);
  expect(reads.map(url => url.searchParams.get("page"))).toEqual(["0","0","1","2","3","4","5"]);
  await process.locator(".trace-step").last().click();
  await expect(process.locator("pre")).toContainText("$ echo check-299");
  expect(reads.at(-1)!.searchParams.get("step")).toBe("299");
  expect((await process.locator("pre").innerText()).length).toBeLessThanOrEqual(8192);
  await process.getByText("下一段").click();
  await expect(process.locator("pre")).toContainText("output-end");
  await page.screenshot({path:info.outputPath("workspace-details.png")});
  await toggle.click();
  await expect(process.locator(".trace-timeline, pre, .process-comment")).toHaveCount(0);
});

test("workspace stays interactive during tool bursts and preserves selected output on completion", async ({ page, request }, info) => {
  const id = await workspace(request, "连续调用");
  const endpoint = "/api/conversations/" + id;
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  const {runId} = await (await request.post(endpoint + "/prompt", {data:{content:"Fixture trace load"}})).json();
  const row = page.locator(".live-message").filter({hasText:"Trace workload"});
  await expect(row).toBeVisible();
  await expect(row.locator(".bubble")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const length = (await row.innerText()).length;
  await expect.poll(async () => (await row.innerText()).length).toBeGreaterThan(length + 5);
  const groups = page.locator(".process-group");
  await expect(groups).toHaveCount(2);
  const group = groups.last();
  const picker = page.getByRole("button", { name:"会话列表", exact:true });
  await page.evaluate(() => {
    let last = performance.now();
    let maxGap = 0;
    window.setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      document.documentElement.dataset.maxGap = String(maxGap);
      last = now;
    }, 20);
  });
  for (let i=0; i<10; i++) {
    await picker.click();
    await expect(page.locator(".conversation-search input")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await group.click();
    await expect(page.locator(".trace-step").first()).toBeVisible();
    await group.click();
  }
  await expect(group).toContainText("Load 149", {timeout:15000});
  await groups.first().click();
  await group.click();
  await expect(page.locator(".trace-step")).toHaveCount(150);
  for (const n of [0, 49, 50, 84, 98, 100, 149]) await expect(page.locator(".trace-step").nth(n)).toContainText("Load " + n);
  await page.locator(".trace-step").last().click();
  await expect(page.locator(".trace-step-detail pre")).toHaveText("ok");
  await page.screenshot({ path: info.outputPath("workspace-live.png") });
  const follow = await request.post(endpoint + "/prompt", {data:{content:"Finish",allowFollowUp:true}});
  expect((await follow.json()).delivery).toBe("steered");
  await expect.poll(async () => (await (await request.get("/api/runs/"+runId+"/trace")).json()).run.status, {timeout:15000}).toBe("COMPLETED");
  await expect(page.locator(".live-message")).toHaveCount(0);
  await expect(page.locator(".trace-step-detail pre")).toHaveText("ok");
  await expect(page.locator(".trace-step").last()).toHaveAttribute("aria-expanded","true");
  await expect(page.locator(".trace-step")).toHaveCount(150);
  const saved = page.locator(".run-process > .process-toggle:not(.process-group, .process-compact)");
  await expect(saved).toHaveCount(2);
  const order = await page.locator(".feed > .run-process, .feed > .message-turn").evaluateAll(nodes =>
    nodes.map(node => node.classList.contains("run-process") ? "process"
      : node.classList.contains("user") ? "user:" + (node.querySelector(".bubble")?.textContent ?? "").trim()
      : "assistant:" + (node.querySelector(".bubble")?.textContent ?? "").trim()));
  expect(order.map(item => item.startsWith("assistant:Trace workload") ? "assistant:Trace workload"
    : item.endsWith("Load finished") ? "assistant:Load finished" : item))
    .toEqual(["user:Fixture trace load", "process", "assistant:Trace workload", "process", "user:Finish", "assistant:Load finished"]);
  for (const summary of await saved.all()) await summary.click();
  await expect(page.locator(".transcript")).toContainText("Load finished");
  await expect(page.locator(".run-process")).toHaveText([/^用时 [^步]+$/u, /^用时 [^步]+$/u]);
  await page.locator(".composer textarea").fill("Still responsive");
  await expect(page.locator(".composer textarea")).toHaveValue("Still responsive");
  expect(errors).toEqual([]);
  expect(Number(await page.locator("html").getAttribute("data-max-gap"))).toBeLessThan(1500);
});

test("parallel calls refresh in place, restore after reload and abort an open read when leaving", async ({ page, request }, info) => {
  const id = await workspace(request, "实时输出");
  const endpoint = "/api/conversations/" + id;
  const prompt = (content: string) => request.post(endpoint + "/prompt", {data:{content,allowFollowUp:true}});
  const details: string[] = [];
  page.on("request", req => { if (req.url().includes("&step=")) details.push(req.url()); });
  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  await prompt("Fixture streaming output");
  const group = page.locator(".process-group");
  await expect(group).toContainText("并行执行 2 项");
  await page.reload();
  await expect(page.locator(".process-comment")).toContainText("正在检查两组测试。");
  await group.click();
  expect(details).toHaveLength(0);
  await page.locator(".trace-step").first().click();
  const output = page.locator(".trace-step-detail pre");
  await expect(output).toContainText("first chunk");
  await prompt("Update");
  await expect(output).toContainText("first chunk second chunk");
  await expect(group).toContainText("1 项失败");
  await expect(page.locator(".trace-step")).toHaveCount(2);
  await page.screenshot({path:info.outputPath("parallel-live.png")});
  await prompt("Finish");
  await expect(page.locator(".transcript")).toContainText("测试结束。");
  const toggle = page.locator(".run-process .process-toggle").filter({hasText:"用时"});
  await expect(toggle).toHaveAttribute("aria-expanded","true");
  await expect(output).toContainText("first chunk second chunk");
  await page.locator(".trace-step").first().click();
  await expect(output).toHaveCount(0);
  await page.locator(".trace-step").last().click();
  await expect(output).toHaveText("$ rg test\nNo matches");
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route("**/trace?version=*&step=1&*", async route => {
    started.resolve();
    await pending.promise;
    await route.continue();
  });
  const aborted = page.waitForEvent("requestfailed", req => req.url().includes("&step=1&"));
  try {
    await page.locator(".trace-step").first().click();
    await started.promise;
    await page.getByRole("button", {name:"会话列表", exact:true}).click();
    await page.getByRole("tab", {name:"实时输出", exact:true}).click();
    await aborted;
    await expect(page.locator(".run-process")).toHaveCount(0);
  } finally { pending.resolve(); }
});

test("workspace aligns commentary with reply text and distinguishes operations without a step count", async ({page, request}, info) => {
  const id = await workspace(request, "操作图标");
  const endpoint = "/api/conversations/" + id;
  await expect(await request.post(endpoint + "/prompt", { data: { content: "Fixture process icons" } })).toBeOK();
  await page.goto("/#chat/" + id);
  const process = page.locator(".run-process");
  const toggle = process.locator(".process-toggle").first();
  await expect(toggle).toHaveText(/^用时 [^步]+$/u);
  await toggle.click();
  await process.locator(".process-group").click();
  const icons = process.locator(".process-compact .process-icon, .trace-step .process-icon");
  await expect(icons).toHaveCount(4);
  expect(await icons.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-operation"))))
    .toEqual(["compact", "image", "read", "command"]);
  await expect(process.locator(".process-compact")).toHaveText("压缩上下文");
  await expect(process.locator(".trace-step-label")).toHaveText(["查看图片","读取文件","运行命令"]);
  const primary = process.locator(":scope > .process-toggle, :scope > .process-comment");
  const gaps = (nodes: Element[]) => nodes.slice(1).map((el, i) =>
    Math.round(el.getBoundingClientRect().top - nodes[i].getBoundingClientRect().bottom));
  expect(await primary.evaluateAll(gaps)).toEqual([14,14,14]);
  expect(await process.locator(".trace-timeline li").evaluateAll(gaps)).toEqual([6,6]);
  for (const mode of ["on", "off"]) {
    await page.evaluate(value => document.documentElement.dataset.replyBackground = value, mode);
    await expect(page.locator(".run-process + .message-turn .bubble")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const [comment, reply, panel, turn] = await Promise.all([
      process.locator(".process-comment").boundingBox(),
      page.locator(".run-process + .message-turn .bubble .markdown").boundingBox(),
      process.boundingBox(), page.locator(".run-process + .message-turn").boundingBox(),
    ]);
    expect(Math.abs(comment!.x - reply!.x)).toBeLessThan(1);
    expect(turn!.y - panel!.y - panel!.height).toBeCloseTo(14, 0);
    await page.screenshot({path:info.outputPath("operations-" + mode + ".png")});
  }
});

test("Codex action summaries survive completion and reload without fetching tool details", async ({page, request}) => {
  const id = await workspace(request, "命令分类");
  const endpoint = "/api/conversations/" + id;
  const reads: string[] = [];
  page.on("request", req => { if (req.url().includes("&step=")) reads.push(req.url()); });
  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  await expect(await request.post(endpoint + "/prompt", { data: { content: "Fixture command actions" } })).toBeOK();
  const toggle = page.locator(".run-process > .process-toggle:not(.process-group, .process-compact)");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  const groups = page.locator(".process-group");
  await expect(groups).toHaveCount(3);
  for (const group of await groups.all()) await group.click();
  await expect(page.locator(".trace-step-label")).toHaveText([
    "查看图片", "读取文件 chat.tsx", "列出目录 src、搜索文件 RunProcess",
    "查询 GitHub Issue #208", "搜索 Gmail 邮件", "运行测试", "检查构建", "运行命令",
  ]);
  await expect(page.locator(".run-process")).not.toContainText(/private-fixture|layout-report|\/demo\//u);
  expect(reads).toHaveLength(0);
  await page.locator(".trace-step").last().click();
  await expect(page.locator(".trace-step-detail pre")).toContainText("node layout-report.mjs");
  expect(reads).toHaveLength(1);
  await page.setViewportSize({width: 480, height: 800});
  const output = page.locator(".trace-step-detail pre");
  await expect(output).toContainText("layout.json");
  expect(await output.evaluate(el => el.scrollHeight > parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
  expect(await page.locator(".run-process, .run-process *").evaluateAll(nodes => nodes
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => [el.className,el.clientWidth,el.scrollWidth,el.textContent?.slice(0,35)].join(" ")))).toEqual([]);
});

test("opening a compacted context keeps the clicked row still in a bottom-following transcript", async ({ page, request }) => {
  const id = await workspace(request, "展开定位");
  const endpoint = "/api/conversations/" + id;
  await request.post(endpoint + "/prompt", { data: { content: "Fixture command actions" } });
  await page.goto("/#chat/" + id);
  const toggle = page.locator(".run-process > .process-toggle:not(.process-group, .process-compact)");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // Simulate a long preceding message without waiting for extra runs.
  await page.locator(".run-process").evaluate(el => { el.style.paddingBlock = "1100px 370px"; });
  const feed = page.locator(".transcript");
  await expect.poll(() => feed.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
  const top = async () => (await toggle.boundingBox())!.y;
  const y = await top();
  await toggle.click();
  const group = page.locator(".process-group").nth(1);
  await group.click();
  const row = page.locator(".process-compact");
  await expect(row).toBeVisible();
  const before = (await row.boundingBox())!.y;
  await row.click();
  await expect(page.locator(".trace-step-detail pre")).toContainText("保留复现步骤");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(Math.abs((await row.boundingBox())!.y - before)).toBeLessThan(1);
  expect(Math.abs(await top() - y)).toBeLessThan(1);
  await row.click();
  await expect(page.locator(".trace-step-detail")).toHaveCount(0);
  expect(Math.abs((await row.boundingBox())!.y - before)).toBeLessThan(1);
});

test("a rolling tool group keeps the previous paragraph still at the bottom of a long chat", async ({page, request}) => {
  const id = await workspace(request, "滚动稳定");
  await page.goto("/#chat/" + id);
  const editor = page.locator(".composer textarea");
  await page.addStyleTag({content: ".feed { max-width: 330px }"});
  await editor.fill("Fixture reply: Earlier\n\n" + "Earlier paragraph.\n\n".repeat(30));
  await editor.press("Enter");
  await expect(page.locator("article.assistant").last()).toContainText("Earlier");
  await editor.fill("Fixture rolling tools");
  await editor.press("Enter");
  const group = page.locator(".process-group").last();
  const frames = await group.evaluate(async el => {
    const feed = el.closest(".transcript")!;
    const samples: [string, number, number, number][] = [];
    while (el.isConnected && samples.length < 40) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      // ResizeObserver follows the bottom after rAF. Start at the first anchored frame.
      if (!samples.length && feed.scrollHeight - feed.clientHeight - feed.scrollTop > 1) continue;
      const label = el.textContent ?? "";
      if (label.includes("查看图片") && !samples.length) continue;
      const y = el.previousElementSibling!.getBoundingClientRect().top;
      if (samples.at(-1)?.[0] !== label || samples.at(-1)?.[1] !== y)
        samples.push([label, y, el.clientHeight, feed.scrollTop]);
      if (label.includes("核对结果") && !el.querySelector(".run-spinner")) break;
    }
    return samples;
  }, undefined, {timeout: 8000});
  expect(frames.length).toBeGreaterThan(3);
  expect(frames.at(-1)?.[0]).toContain("核对结果");
  const wrapped = frames.findIndex(([label]) => label.includes("很长的文件路径"));
  expect(wrapped).toBeGreaterThan(2);
  const positions = frames.slice(0, wrapped).map(([, y]) => y);
  expect(Math.max(...positions) - Math.min(...positions), JSON.stringify(frames)).toBeLessThan(1);
  // A genuinely long tool can grow the row once. A shorter successor must not shrink it.
  expect(frames[wrapped][2]).toBeGreaterThan(frames[0][2]);
  expect(frames.at(-1)![2]).toBe(frames[wrapped][2]);
  expect(frames.at(-1)![3]).toBeGreaterThan(frames[0][3]);
  await request.post("/api/conversations/" + id + "/prompt", {data:{content:"Finish",allowFollowUp:true}});
  await expect(page.locator(".transcript")).toContainText("工具刷新检查完成。");
});

test("main chat keeps its own reply background preference", async ({page, request}) => {
  const {conversation} = await (await request.post("/api/agents", {data:{
    name:"主聊天背景", providerId:"codex-app-server", greetingLanguage:"zh-CN",
  }})).json();
  await page.goto("/#chat/" + conversation.id);
  const bubble = page.locator(".message-turn.assistant .bubble").first();
  await expect(bubble).toBeVisible();
  for (const mode of ["on", "off", "on"]) {
    await page.evaluate(mode => document.documentElement.dataset.replyBackground = mode, mode);
    expect(await bubble.evaluate(el => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)")).toBe(mode === "off");
  }
});

test("saved trace replaces the same live process before run_finished", async ({ page, request }) => {
  const id = await workspace(request, "过程交接");
  const terminal = Promise.withResolvers<() => void>();
  await page.routeWebSocket(/\/ws\?/u, socket => {
    const remote = socket.connectToServer();
    const delayed: (string | Buffer)[] = [];
    remote.onMessage(frame => {
      const event = JSON.parse(String(frame)).event;
      if (delayed.length || (event?.conversationId === id && event.type === "run_finished")) {
        delayed.push(frame);
        terminal.resolve(() => { for (const item of delayed.splice(0)) socket.send(item); });
      } else socket.send(frame);
    });
  });
  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  const endpoint = "/api/conversations/" + id;
  await request.post(endpoint + "/prompt", { data: { content: "Fixture command actions" } });
  const toggle = page.locator(".run-process > .process-toggle:not(.process-group, .process-compact)");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const release = await terminal.promise;
  await expect(toggle.filter({hasText:/用时/})).toHaveCount(1);
  await expect(toggle).toHaveCount(1);
  release();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

async function delayFinish(page: Page, id: string) {
  let armed=false; const terminal = Promise.withResolvers<() => void>();
  await page.routeWebSocket(/\/ws\?/u, socket => {
    const remote = socket.connectToServer();
    const delayed: (string | Buffer)[] = [];
    remote.onMessage(frame => {
      const event = JSON.parse(String(frame)).event;
      if (delayed.length || (armed && event?.conversationId === id && event.type === "run_finished")) {
        delayed.push(frame);
        terminal.resolve(() => { for (const item of delayed.splice(0)) socket.send(item); });
      } else socket.send(frame);
    });
  });
  return { arm: () => { armed=true; }, promise: terminal.promise };
}

for (const scenario of ["reading", "expired", "closed", "bottom"]) {
  test("trace handoff while history leads the terminal event: " + scenario, async ({page, request}) => {
    const id = await workspace(request, "阅读接替");
    const terminal = await delayFinish(page, id);
    const prompt = (content: string) => request.post("/api/conversations/"+id+"/prompt", {data:{content,allowFollowUp:true}});
    await page.goto("/#chat/" + id);
    await expect(page.locator(".composer textarea")).toBeVisible();
    await prompt("Fixture reply: Seeded\n\n"+"Earlier history.\n\n".repeat(35));
    await expect(page.locator("article.assistant").getByText("Seeded", {exact:true})).toBeVisible();
    terminal.arm();
    await prompt("Fixture streaming output");
    const group = page.locator(".process-group"), row = page.locator(".trace-step").first();
    await group.click();
    await row.click();
    const output = page.locator(".trace-step-detail pre");
    await expect(output).toContainText("first chunk");
    await prompt("Update");
    await expect(output).toContainText("second chunk");
    const closed = scenario === "closed" || scenario === "bottom";
    if (scenario === "bottom") {
      await row.evaluate(button => {
        const el = button.closest(".transcript")!;
        el.dispatchEvent(new WheelEvent("wheel",{deltaY:1000}));
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event("scroll"));
        (button as HTMLButtonElement).click();
      });
      await expect(output).toHaveCount(0);
    } else if (closed) await row.click();
    if (scenario === "expired") await page.route("**/trace?version=*&page=0", route =>
      route.fulfill({status:409,body:"Expired"}), {times:1});
    await page.evaluate((closed) => {
      const view=document.querySelector(".transcript")!;
      const stats={frames:0, lost:0, duplicate:0, drift:0, positions:[] as string[]};
      const anchor=()=>document.querySelectorAll(".trace-step")[1]?.getBoundingClientRect().top;
      const y=anchor();
      let active=true;
      function sample(){
        if(!active) return;
        stats.frames++;
        if(document.querySelectorAll(".run-process:has(.trace-step)").length!==1 || document.querySelectorAll(".trace-step").length!==2 ||
          document.querySelectorAll(".trace-step-detail pre").length!==(closed?0:1)) stats.lost++;
        if([...document.querySelectorAll(".transcript .bubble")].filter(x=>x.textContent?.includes("测试结束。")).length>1) stats.duplicate++;
        const position=[anchor(),view.scrollTop,view.scrollHeight,document.querySelector(".trace-step-detail")?.clientHeight,document.querySelector(".run-process")?.getBoundingClientRect().top].join("/");
        if(stats.positions.at(-1)!==position) stats.positions.push(position);
        stats.drift=Math.max(stats.drift,Math.abs((anchor()??0)-y));
        requestAnimationFrame(sample);
      }
      sample();
      Object.assign(window,{finishReading:()=>{active=false;return stats;}});
    },closed);
    await prompt("Finish");
    const release=await terminal.promise;
    await expect(page.locator(".transcript")).toContainText("测试结束。");
    if (scenario==="expired") {
      await expect(page.locator(".trace-error")).toBeVisible();
      // Retry without moving the reader to an off-screen button.
      await page.locator(".trace-error button").evaluate(button => (button as HTMLButtonElement).click());
      await expect(page.locator(".trace-error")).toHaveCount(0);
    }
    await page.waitForTimeout(1500);
    release();
    await expect(page.locator(".live-message")).toHaveCount(0);
    await expect(page.locator(".run-process:has(.trace-step)")).toHaveCount(1);
    await expect(output).toHaveCount(closed?0:1);
    const stats=await page.evaluate(()=>(window as unknown as {finishReading:()=>Record<string,number>}).finishReading());
    console.log(scenario,stats);
    expect(stats.frames).toBeGreaterThan(5);
    expect(stats).toMatchObject({lost:0,duplicate:0});
    expect(stats.drift).toBeLessThan(1);
  });
}

for (const stale of [false, true]) test("reader fixture keeps body and tool during wheel input and handoff, stale=" + stale, async ({ page, request }) => {
  const id = await workspace(request, "Reader workspace");
  const terminal = await delayFinish(page, id);
  const prompt = (content: string) => request.post("/api/conversations/" + id + "/prompt",
    { data: { content, allowFollowUp: true } });
  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  await prompt("Fixture reply: Reader history\n\n" + "Earlier message.\n\n".repeat(36));
  await expect(page.locator("article.assistant").getByText("Reader history",{exact:true})).toBeVisible();
  const history = "/api/conversations/" + id + "/messages?replyParts=1&compact=1";
  const old = await (await request.get(history)).json();
  terminal.arm();
  await prompt("Fixture timed reader");
  await page.locator(".process-group").filter({hasText:"Reader B"}).click();
  const step = page.locator(".trace-step").filter({hasText:"Reader A"});
  await step.click();
  const detail = page.locator(".trace-step-detail pre");
  await expect(detail).toContainText("Reader detail");
  const view = page.locator(".transcript");
  const samples = await view.evaluate(el => {
    const points: number[] = [];
    const offsets: number[] = [];
    let active = true;
    function sample() {
      points.push(el.scrollTop);
      const body = el.querySelector(".live-message .bubble p");
      offsets.push((body?.getBoundingClientRect().top ?? 0) + el.scrollTop);
      if (active) requestAnimationFrame(sample);
    }
    sample();
    Object.assign(window,{finishWheel:()=>{active=false;return {points,offsets};}});
    return points[0];
  });
  await page.mouse.wheel(0,-85);
  await expect.poll(()=>view.evaluate(e=>e.scrollTop)).toBeLessThan(samples);
  await page.waitForTimeout(800);
  const {points, offsets} = await page.evaluate(()=>(window as unknown as {
    finishWheel:()=>{ points:number[]; offsets:number[] }
  }).finishWheel());
  expect(Math.max(...offsets)-Math.min(...offsets)).toBeLessThanOrEqual(1);
  expect(points.length).toBeGreaterThan(5);
  expect(points.slice(1).every((n,i)=>n<=points[i]+1)).toBe(true);
  const y = async () => (await step.boundingBox())!.y;
  const before = await y();
  let served = false;
  if (stale) await page.route("**/conversations/"+id+"/messages?*", route => {
    served = true;
    return route.fulfill({json:old});
  }, {times:1});
  await view.evaluate(el=>{
    const body=()=>[...el.querySelectorAll(".bubble p")].filter(n=>n.textContent==="Reading position.");
    const y=body()[0].getBoundingClientRect().top;
    const stats={frames:0,wrong:0,drift:0,changes:[] as string[]};
    let active=true;
    function sample(){
      if(!active) return;
      stats.frames++;
      const paragraphs=body();
      if(paragraphs.length!==8) stats.wrong++;
      const top=paragraphs[0]?.getBoundingClientRect().top ?? 0;
      stats.drift=Math.max(stats.drift,Math.abs(top-y));
      const process=el.querySelector(".run-process:has(.trace-step)");
      const rows=[...el.querySelectorAll("[data-message-id]")].map(e=>e.getAttribute("data-message-id")?.slice(0,6));
      const sizes=[...process?.children??[]].map(e=>e.className+":"+e.getBoundingClientRect().height+"+"+getComputedStyle(e).marginTop);
      const line=[top,el.scrollTop,process?.getBoundingClientRect().height,process?.querySelector(".trace-step")?.getBoundingClientRect().top,rows,sizes].join("/");
      if(stats.changes.at(-1)!==line) stats.changes.push(line);
      requestAnimationFrame(sample);
    }
    sample();
    Object.assign(window,{endBody:()=>{active=false;return stats;}});
  });
  const release=await terminal.promise;
  await page.waitForTimeout(1500);
  release();
  await expect(page.locator(".transcript")).toContainText("Reader finished");
  await expect(page.locator(".live-message")).toHaveCount(0);
  await expect(detail).toContainText("Reader detail");
  await page.waitForTimeout(300);
  const stats=await page.evaluate(()=>(window as unknown as {endBody:()=>Record<string,number>}).endBody());
  console.log("body",stale,stats);
  expect(stats.frames).toBeGreaterThan(5);
  expect(stats.wrong).toBe(0);
  expect(stats.drift).toBeLessThanOrEqual(1);
  expect(served).toBe(stale);
  expect(Math.abs(await y()-before)).toBeLessThanOrEqual(1);
  const summary = page.locator(".run-process:has(.trace-step) > .process-toggle").first();
  await summary.click();
  await expect(step).toHaveCount(0);
  await page.locator(".run-process > .process-toggle").last().click();
  await expect(page.locator(".trace-metrics")).toContainText("首字延迟");
});

test("partial history keeps the selected live tool and its original output index", async ({page,request}) => {
  const id=await workspace(request,"Partial history");
  const runId=crypto.randomUUID(), createdAt=new Date().toISOString();
  const steps=["one","two"].map(label=>({id:label,label,kind:"tool",status:"completed",hasDetail:true,durationMs:1,startedAt:createdAt}));
  let saved=false;
  const message={id:crypto.randomUUID(),conversationId:id,runId,createdAt,seq:1,role:"assistant",content:"Saved prefix",traceSteps:[{...steps[0],detail:"first"}],artifacts:[]};
  await page.route("**/conversations/"+id+"/messages?*",route=>route.fulfill({json:{messages:saved?[message]:[]}}));
  await page.route("**/runs/"+runId+"/trace?*",route=>route.fulfill({json:{detail:new URL(route.request().url()).searchParams.get("step")==="1"?"second":"first",next:null}}));
  const ready=Promise.withResolvers<(type:string,payload?:object)=>void>();
  await page.routeWebSocket(/\/ws\?/u,ws=>{
    const url=new URL(ws.url());
    let seq=Number(url.searchParams.get("lastSeq"));
    ws.send(JSON.stringify({type:"journal",maxSeq:seq,journalGeneration:url.searchParams.get("journalGeneration")??"test"}));
    ready.resolve((type,payload={})=>ws.send(JSON.stringify({event:{conversationId:id,runId,createdAt,type,payload,id:crypto.randomUUID(),seq:++seq}})));
  });
  await page.goto("/#chat/"+id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  const emit=await ready.promise;
  emit("run_started");
  for(const step of steps) emit("tool_call",{step});
  await page.locator(".process-group").click();
  await page.locator(".trace-step").last().click();
  const output=page.locator(".trace-step-detail pre");
  await expect(output).toHaveText("second");
  saved=true;
  emit("message_added");
  await expect(page.locator(".transcript")).toContainText("Saved prefix");
  await expect(page.locator(".trace-step")).toHaveCount(2);
  await expect(output).toHaveText("second");
});

test("segments live and saved tool steps across progress messages and updates cross-message completions in place", async ({ page, request }) => {
  const id = await workspace(request, "分段进度");
  const releaseToolB = Promise.withResolvers<() => void>();
  const releaseFinish = Promise.withResolvers<() => void>();
  let liveHold = true;
  await page.route("**/api/conversations/" + id + "/messages?*", async route => {
    if (!liveHold) return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    return route.fulfill({
      response: res,
      json: { ...body, messages: body.messages.filter((m: { role: string }) => m.role === "user"), traceRefs: {}, replyPositions: {} },
    });
  });
  await page.routeWebSocket(/\/ws\?/u, socket => {
    const remote = socket.connectToServer();
    const afterToolB: (string | Buffer)[] = [];
    const afterFinish: (string | Buffer)[] = [];
    let phase: "pass" | "holdToolB" | "holdFinish" = "pass";
    remote.onMessage(frame => {
      const event = JSON.parse(String(frame)).event;
      const isTarget = event?.conversationId === id;
      if (phase === "pass" && isTarget && event.type === "tool_update" && event.payload?.step?.id === "tool-b" && event.payload.step.status === "completed") {
        phase = "holdToolB";
        afterToolB.push(frame);
        releaseToolB.resolve(() => {
          phase = "holdFinish";
          let held = false;
          for (const item of afterToolB.splice(0)) {
            const parsed = JSON.parse(String(item)).event;
            if (!held && parsed?.conversationId === id && parsed.type === "run_finished") held = true;
            if (held) afterFinish.push(item);
            else socket.send(item);
          }
          if (held) releaseFinish.resolve(() => { for (const f of afterFinish.splice(0)) socket.send(f); });
        });
        return;
      }
      if (phase === "holdToolB") {
        afterToolB.push(frame);
        return;
      }
      if (phase === "holdFinish" || (isTarget && event.type === "run_finished")) {
        phase = "holdFinish";
        afterFinish.push(frame);
        releaseFinish.resolve(() => { for (const f of afterFinish.splice(0)) socket.send(f); });
        return;
      }
      socket.send(frame);
    });
  });

  await page.goto("/#chat/" + id);
  await expect(page.locator(".composer textarea")).toBeVisible();
  await request.post("/api/conversations/" + id + "/prompt", { data: { content: "Fixture progress segments" } });
  const liveFinish = await releaseToolB.promise;
  const sequence = () => page.locator(".feed > .run-process, .feed > .message-turn").evaluateAll(nodes =>
    nodes.map(node => node.classList.contains("run-process") ? "process"
      : node.classList.contains("user") ? "user:" + (node.querySelector(".bubble")?.textContent ?? "").trim()
      : "assistant:" + (node.querySelector(".bubble")?.textContent ?? "").trim()));

  await expect.poll(sequence).toEqual([
    "user:Fixture progress segments", "process", "assistant:进度消息 1", "process", "assistant:进度消息 2",
  ]);
  const processes = page.locator(".feed > .run-process");
  await expect(processes).toHaveCount(2);
  await processes.nth(0).locator(".process-group").click();
  await processes.nth(1).locator(".process-group").click();
  await expect(processes.nth(0).locator(".trace-step")).toHaveCount(1);
  await expect(processes.nth(0).locator(".trace-step").first()).toContainText("工具 A");
  await expect(processes.nth(1).locator(".trace-step")).toHaveCount(2);
  await expect(processes.nth(1).locator(".trace-step").nth(0)).toContainText("工具 B");
  await expect(processes.nth(1).locator(".trace-step").nth(0).locator("..")).toHaveAttribute("data-status", "running");
  await expect(processes.nth(1).locator(".trace-step").nth(1)).toContainText("工具 C");
  await expect(processes.nth(1).locator(".trace-step").nth(1).locator("..")).toHaveAttribute("data-status", "completed");

  liveFinish();
  const doneFinish = await releaseFinish.promise;
  await expect(processes.nth(1).locator(".trace-step").nth(0).locator("..")).toHaveAttribute("data-status", "completed");
  await expect(processes.nth(0).locator(".trace-step")).toHaveCount(1);
  await expect(processes.nth(1).locator(".trace-step")).toHaveCount(2);
  expect(await sequence()).toEqual([
    "user:Fixture progress segments", "process", "assistant:进度消息 1", "process", "assistant:进度消息 2",
  ]);

  liveHold = false;
  doneFinish();
  await expect(page.locator(".live-message")).toHaveCount(0);
  expect(await sequence()).toEqual([
    "user:Fixture progress segments", "process", "assistant:进度消息 1", "process", "assistant:进度消息 2",
  ]);
  await expect(processes.nth(0).locator(".trace-step")).toHaveCount(1);
  await expect(processes.nth(1).locator(".trace-step")).toHaveCount(2);

  await page.reload();
  await expect.poll(sequence).toEqual([
    "user:Fixture progress segments", "process", "assistant:进度消息 1", "process", "assistant:进度消息 2",
  ]);
  await processes.nth(0).locator(".process-toggle").first().click();
  await processes.nth(0).locator(".process-group").click();
  await processes.nth(1).locator(".process-toggle").first().click();
  await processes.nth(1).locator(".process-group").click();
  await expect(processes.nth(0).locator(".trace-step")).toHaveCount(1);
  await expect(processes.nth(0).locator(".trace-step").first()).toContainText("工具 A");
  await expect(processes.nth(1).locator(".trace-step")).toHaveCount(2);
  await expect(processes.nth(1).locator(".trace-step").nth(0)).toContainText("工具 B");
  await expect(processes.nth(1).locator(".trace-step").nth(1)).toContainText("工具 C");
  await processes.nth(1).locator(".trace-step").nth(0).click();
  await expect(processes.nth(1).locator(".trace-step-detail pre")).toContainText("result-b");
});

test("segments pre-steer commands before steered user message across live, finished, and reloaded history", async ({ page, request }) => {
  const id = await workspace(request, "追加分段");
  const releaseFinish = Promise.withResolvers<() => void>();
  let liveHold = true;
  await page.route("**/api/conversations/" + id + "/messages?*", async route => {
    if (!liveHold) return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    return route.fulfill({
      response: res,
      json: {
        ...body,
        messages: body.messages
          .filter((m: { role: string }) => m.role === "user")
          .map((m: Record<string, unknown>) => ({ ...m, traceSteps: [] })),
        traceRefs: {},
        replyPositions: {},
      },
    });
  });
  await page.routeWebSocket(/\/ws\?/u, socket => {
    const remote = socket.connectToServer();
    const delayed: (string | Buffer)[] = [];
    remote.onMessage(frame => {
      const event = JSON.parse(String(frame)).event;
      if (delayed.length || (event?.conversationId === id && event.type === "run_finished")) {
        delayed.push(frame);
        releaseFinish.resolve(() => { for (const f of delayed.splice(0)) socket.send(f); });
        return;
      }
      socket.send(frame);
    });
  });

  await page.goto("/#chat/" + id);
  const editor = page.locator(".composer textarea");
  await expect(editor).toBeVisible();
  await editor.fill("Fixture steer command segments");
  await editor.press("Enter");
  await expect(page.locator(".process-group")).toBeVisible();
  await expect.poll(async () => {
    const conv = (await (await request.get("/api/conversations?threads=1")).json()).conversations
      .find((item: { id: string }) => item.id === id);
    if (!conv?.activeRunId) return 0;
    const trace = await (await request.get(`/api/runs/${conv.activeRunId}/trace`)).json();
    return trace.traceSteps.filter((s: { status: string }) => s.status === "completed").length;
  }).toBe(6);

  await editor.fill("请汇报刚才 6 条命令的结果");
  await editor.press("Control+Enter");
  const sequence = () => page.locator(".feed > .run-process, .feed > .message-turn").evaluateAll(nodes =>
    nodes.map(node => node.classList.contains("run-process") ? "process"
      : node.classList.contains("user") ? "user:" + (node.querySelector(".bubble")?.textContent ?? "").trim()
      : "assistant:" + (node.querySelector(".bubble")?.textContent ?? "").trim()));

  await expect.poll(sequence).toEqual([
    "user:Fixture steer command segments",
    "assistant:先执行 6 条检查命令。",
    "process",
    "user:请汇报刚才 6 条命令的结果",
    "assistant:收到，6 条命令都已通过。",
  ]);
  const proc = page.locator(".feed > .run-process");
  await expect(proc).toHaveCount(1);
  await expect(proc.locator(".process-group")).toContainText("运行命令 × 6");
  await proc.locator(".process-group").click();
  await expect(proc.locator(".trace-step")).toHaveCount(6);

  const doneFinish = await releaseFinish.promise;
  liveHold = false;
  doneFinish();
  await expect(page.locator(".live-message")).toHaveCount(0);
  expect(await sequence()).toEqual([
    "user:Fixture steer command segments",
    "assistant:先执行 6 条检查命令。",
    "process",
    "user:请汇报刚才 6 条命令的结果",
    "assistant:收到，6 条命令都已通过。",
  ]);
  await expect(proc.locator(".process-toggle").first()).toHaveText(/^用时 /u);
  await expect(proc.locator(".trace-step")).toHaveCount(6);

  await page.reload();
  await expect.poll(sequence).toEqual([
    "user:Fixture steer command segments",
    "assistant:先执行 6 条检查命令。",
    "process",
    "user:请汇报刚才 6 条命令的结果",
    "assistant:收到，6 条命令都已通过。",
  ]);
  await proc.locator(".process-toggle").first().click();
  await proc.locator(".process-group").click();
  await expect(proc.locator(".trace-step")).toHaveCount(6);
  await proc.locator(".trace-step").last().click();
  await expect(proc.locator(".trace-step-detail pre")).toContainText("$ echo step-6");
});

test("renders legacy history without segmentation metadata gracefully", async ({ page, request }) => {
  const id = await workspace(request, "兼容历史");
  const runId = crypto.randomUUID();
  const createdAt = "2026-12-20T08:00:00.000Z";
  const step = { id: "legacy-1", kind: "command", label: "commandExecution", status: "completed", startedAt: createdAt, durationMs: 5, detail: "$ echo legacy\nok" };
  await page.route("**/api/conversations/" + id + "/messages?*", route => route.fulfill({
    json: {
      messages: [
        { id: "m1", conversationId: id, runId, seq: 1, role: "user", content: "Old prompt", createdAt, traceSteps: [], artifacts: [] },
        { id: "m2", conversationId: id, runId, seq: 2, role: "user", content: "Old steer", createdAt, traceSteps: [], artifacts: [] },
        { id: "m3", conversationId: id, runId, seq: 3, role: "assistant", content: "Old reply", createdAt, traceSteps: [step], artifacts: [] },
      ],
    },
  }));
  await page.goto("/#chat/" + id);
  await expect(page.locator(".feed > .run-process")).toHaveCount(1);
  await expect(page.locator(".transcript")).toContainText("Old steer");
  await expect(page.locator(".transcript")).toContainText("Old reply");
  await page.locator(".run-process .process-toggle").first().click();
  await page.locator(".run-process .process-group").click();
  await expect(page.locator(".trace-step")).toHaveCount(1);
  await page.locator(".trace-step").click();
  await expect(page.locator(".trace-step-detail pre")).toContainText("$ echo legacy");
});
