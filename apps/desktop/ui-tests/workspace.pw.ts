import { seedObligation } from "../../server/test/fixtures/legacy-obligation.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceItemId } from "@entra/contracts";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { fixtureLoginUrl } from "../../server/test/fixtures/workspace-tailnet.js";
import { expect, openChatPicker, returningTab, test } from "./fixtures.js";

type Host = { dataDir:string; url: string; token: string; conversationId: string };

async function seedDelegation(request: APIRequestContext, source: Host, targetName: string, message: string) {
  const directory = await request.get(source.url + "/api/workspace");
  await expect(directory).toBeOK();
  const { hosts,hostId } = await directory.json() as { hostId:string; hosts: { id: string; agents: { id: string; name: string }[] }[] };
  const target = hosts.flatMap((host) => host.agents.filter(({ name }) => name === targetName)
    .map(({ id }) => workspaceItemId(host.id, id)))[0];
  expect(target).toBeTruthy();
  const result = await request.post(source.url + "/api/workspace/delegations", {
    data: seedObligation(source.dataDir,hostId,{ requestId: randomUUID(), target, conversationId: source.conversationId, message },targetName),
  });
  expect(result.status()).toBe(202);
}

async function openHost(browser: Browser, host: Host, page = "chat") {
  const context = await browser.newContext({ viewport: { width: 1100, height: 880 }, locale: "zh-CN" });
  try {
    await context.addInitScript(returningTab);
    const response = await context.request.post(host.url + "/api/auth/session", { data: { token: host.token } });
    expect(response.status()).toBe(204);
    const tab = await context.newPage();
    await tab.goto(host.url + "/#" + page);
    return { context, tab };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function startPairedWorkspaceFixture(...args: string[]) {
  const service = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./workspace-server.mts", import.meta.url)), ...args],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  const exited = once(service, "exit");
  const output = createInterface({ input: service.stdout! });
  const close = async () => {
    output.close();
    service.kill("SIGTERM");
    await exited;
  };
  try {
    const hosts = await Promise.race([
      once(output, "line").then(([line]) => JSON.parse(String(line)) as Host[]),
      exited.then(() => { throw new Error("Workspace test service stopped before it accepted connections"); }),
    ]);
    return { hosts, service, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("shows per-host Tailscale latency and routing and refreshes the measurements", async ({ page }, info) => {
  const local = "a".repeat(64), direct = "b".repeat(64), relay = "c".repeat(64), unknown = "d".repeat(64);
  const offline = "e".repeat(64), lan = "f".repeat(64);
  await page.route("**/api/network/tailscale", (route) => route.fulfill({ json: {
    installed: true, running: true, serveTcpActive: true, magicDns: "desktop.example.ts.net",
  } }));
  await page.route("**/api/workspace?cached=1", (route) => route.fulfill({
    json: {
      hostId: local, workspaceId: local, mesh: true, shared: true, selection: null,
      hosts: [
        { id: local, name: "本机", platform: "macos", online: true, agents: [] },
        { id: direct, name: "开发台", platform: "macos", online: true, agents: [] },
        { id: relay, name: "构建机", platform: "linux", online: true, agents: [] },
        { id: unknown, name: "测试机", platform: "linux", online: true, agents: [] },
        { id: offline, name: "离线主机", platform: "linux", online: false, agents: [] },
        { id: lan, name: "局域网主机", platform: "linux", online: true, agents: [] },
      ],
    },
  }));
  let refreshed = false;
  await page.route("**/api/workspace/tailscale", (route) => route.fulfill({ json: { hosts: {
    [direct]: { path: "direct", latencyMs: refreshed ? 0.4 : 24 },
    [relay]: refreshed ? { path: "peer-relay", latencyMs: 31 } : { path: "derp", latencyMs: 86 },
    [unknown]: null,
  } } }));
  try {
    await page.goto("/#devices");
    const row = (name: string) => page.locator(".workspace-host-list li").filter({ has: page.getByText(name, { exact: true }) });
    await expect(row("开发台")).toContainText("24 ms · 直连");
    await expect(row("构建机")).toContainText("86 ms · DERP 中继");
    await expect(row("测试机")).toContainText("暂不可测");
    await expect(row("离线主机").locator("small")).toHaveText("Linux · 离线");
    await expect(row("局域网主机").locator("small")).toHaveText("Linux · 在线");
    await expect(row("本机").locator("small")).toHaveText("macOS · 此电脑");
    await page.screenshot({ path: info.outputPath("workspace-tailscale-connections.png") });

    const refresh = page.getByRole("button", { name: "刷新设备与网络" });
    refreshed = true;
    await refresh.press("Enter");
    await expect(row("构建机")).toContainText("31 ms · 节点中继");
    await expect(row("开发台")).toContainText("<1 ms · 直连");
    await page.route("**/api/workspace/tailscale", (route) => route.fulfill({ status: 404, json: {} }));
    const unavailable = page.waitForResponse((response) => response.url().endsWith("/api/workspace/tailscale") && response.status() === 404);
    await refresh.press("Enter");
    await unavailable;
    await expect(row("构建机").locator("small")).toHaveText("Linux · 在线");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("syncs GitHub browser login before joining any accounts and keeps joining explicit", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--connector-login");
  const owner = await openHost(browser, mac, "connectors/github");
  const peer = await openHost(browser, linux, "connectors/github");
  try {
    const invitation = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    await expect(await peer.context.request.post(linux.url + "/api/workspace/join", {
      data: (await invitation.json()).invite,
    })).toBeOK();
    const panel = (tab: Page) => tab.getByRole("region", { name: "GitHub", exact: true });
    const tab = peer.tab;
    await peer.context.route("https://github.com/login/device", route => route.fulfill({ body: "Fixture GitHub sign-in" }));
    await panel(tab).getByRole("button", { name: "连接账号" }).click();
    const login = tab.getByRole("dialog", { name: "连接 GitHub" });
    await expect(login.getByRole("button", { name: "配置 OAuth" })).toBeVisible();
    await panel(owner.tab).getByText("连接设置", { exact: true }).click();
    await panel(owner.tab).getByRole("button", { name: "配置 OAuth" }).click();
    const form = owner.tab.getByRole("dialog", { name: "配置 GitHub OAuth" });
    await form.getByLabel("客户端 ID").fill("paired-ui-fixture");
    await form.getByRole("button", { name: "保存" }).click();
    const connect = login.getByRole("button", { name: "连接", exact: true });
    await expect(connect).toBeVisible({ timeout: 12000 });
    await tab.screenshot({ path: info.outputPath("shared-github-login.png") });
    const opened = peer.context.waitForEvent("page");
    await connect.click();
    const provider = await opened;
    await expect(provider).toHaveURL("https://github.com/login/device");
    await provider.close();
    await expect(panel(tab).getByText("workspace-fixture", { exact: true })).toBeVisible();
    const join = panel(owner.tab).getByRole("button", { name: "加入连接器" });
    await expect(join).toBeVisible({ timeout: 12000 });
    const settings = async () => (await (await owner.context.request.get(mac.url + "/api/connectors")).json());
    expect((await settings()).accounts).toHaveLength(0);
    await join.click();
    await expect.poll(async () => (await settings()).accounts.length).toBe(1);
    expect((await settings()).grants).toEqual([]);
    await expect(await owner.context.request.delete(mac.url + "/api/connectors/oauth/github")).toBeOK();
    await expect.poll(async () => {
      const state = await (await peer.context.request.get(linux.url + "/api/connectors")).json();
      return [state.signInAvailable.github, state.accounts[0]?.needsSignIn];
    }).toEqual([false, true]);
    await expect(panel(tab).getByText("需要重新登录", { exact: true })).toBeVisible();
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("combines metered replies on both paired hosts and recovers after a failed peer read", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--metered");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const clients = [[owner, mac, 1_000_000_000], [peer, linux, 250_000_000]] as const;
    for (const [{ context }, host, inputTokens] of clients) {
      const content = "Fixture metered reply: " + JSON.stringify({ reply: "已核对", inputTokens, outputTokens: 1500, cachedInputTokens: 500 });
      await expect(await context.request.post(host.url + "/api/conversations/" + host.conversationId + "/prompt", { data: { content } })).toBeOK();
      await expect.poll(async () => (await (await context.request.get(host.url + "/api/usage")).json()).usage[0]?.inputTokens).toBe(inputTokens);
    }
    for (const [{ tab }, host] of clients) {
      await tab.goto(host.url + "/#usage");
      const totals = tab.locator(".usage-totals strong");
      await expect(totals).toHaveText(["1.25b", "1k", "3k", "1.25b", "0%"]);
      await expect(totals.nth(3)).toHaveAttribute("data-hint", "1,250,003,000");
      await tab.getByRole("button", { name: "按主机" }).click();
      const table = tab.locator(".usage-table");
      await expect(table.getByRole("row", { name: /Mac fixture/u })).toContainText("1b");
      await expect(table.getByRole("row", { name: /Linux fixture/u })).toContainText("250m");
      await tab.screenshot({ path: info.outputPath(host === mac ? "mac-usage.png" : "linux-usage.png") });
    }
    const tab = owner.tab;
    await tab.route("**/api/workspace/hosts/*/relay", route => route.request().postDataJSON().resource === "usage?days=365"
      ? route.fulfill({ status: 503, json: { message: "unavailable" } }) : route.continue());
    const refresh = tab.getByRole("button", { name: "刷新用量" });
    await refresh.click();
    await expect(tab.locator(".usage-scope")).toContainText("未计入");
    await expect(tab.locator(".usage-totals strong").first()).toHaveText("1b");
    await tab.unrouteAll({ behavior: "wait" });
    await refresh.click();
    await expect(tab.locator(".usage-totals strong").first()).toHaveText("1.25b");
    // A peer must not attribute its report to an unrelated host.
    await tab.route("**/api/workspace/hosts/*/relay", async route => {
      if (route.request().postDataJSON().resource !== "usage?days=365") return route.continue();
      const response = await route.fetch();
      const report = await response.json();
      report.usage[0].conversationId = workspaceItemId("a".repeat(64), "wrong-host");
      await route.fulfill({ response, json: report });
    });
    await refresh.click();
    await expect(tab.locator(".usage-scope")).toContainText("未计入");
    await tab.unrouteAll({ behavior: "wait" });
    await refresh.click();
    await expect(tab.locator(".usage-totals strong").first()).toHaveText("1.25b");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("redacts cross-host DM-derived workspace usage and keeps visible archived workspaces attributed on both hosts", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--metered");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const macHostId = (await (await owner.context.request.get(mac.url + "/api/workspace")).json()).hostId as string;
    const linuxHostId = (await (await peer.context.request.get(linux.url + "/api/workspace")).json()).hostId as string;
    await expect.poll(async () => {
      const hosts = (await (await owner.context.request.get(mac.url + "/api/workspace")).json()).hosts as { id: string; online: boolean }[];
      return hosts.find((h) => h.id === linuxHostId)?.online;
    }).toBe(true);

    const visibleSide = (await (await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/side-threads`, {
      data: { title: "跨主机可见工作区" },
    })).json()).conversation as { id: string };
    const privateSide = (await (await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/side-threads`, {
      data: { title: "跨主机私密工作区" },
    })).json()).conversation as { id: string };

    const sendMetered = async (conversationId: string, reply: string, inputTokens: number, cachedInputTokens: number, outputTokens: number) => {
      const content = "Fixture metered reply: " + JSON.stringify({ reply, inputTokens, cachedInputTokens, outputTokens });
      await expect(await peer.context.request.post(linux.url + `/api/conversations/${conversationId}/prompt`, { data: { content } })).toBeOK();
      await expect.poll(async () => {
        const { messages } = await (await peer.context.request.get(linux.url + `/api/conversations/${conversationId}/messages`)).json();
        return messages.find((m: { role: string; content: string; traceMetrics?: { inputTokens: number } }) => m.role === "assistant" && m.content === reply)?.traceMetrics?.inputTokens;
      }).toBe(inputTokens);
    };
    await sendMetered(visibleSide.id, "可见工作区计量", 2_000_000, 1_000_000, 200_000);
    await sendMetered(privateSide.id, "私密工作区计量", 11_021_535, 10_881_848, 32_723);
    const intake = await (await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/prompt`, {
      data: { content: "Fixture reply: 跨主机私信入口" },
    })).json() as { runId: string };
    await expect.poll(async () => {
      const { messages } = await (await peer.context.request.get(linux.url + `/api/conversations/${linux.conversationId}/messages`)).json();
      return messages.some((m: { role: string; runId?: string }) => m.role === "assistant" && m.runId === intake.runId);
    }).toBe(true);

    const db = new DatabaseSync(join(linux.dataDir, "entra.sqlite"));
    try {
      const intakeRun = db.prepare("SELECT task_id FROM task_runs WHERE id=?").get(intake.runId) as { task_id: string };
      const privateRun = db.prepare("SELECT task_id FROM task_runs WHERE conversation_id=? ORDER BY started_at DESC LIMIT 1").get(privateSide.id) as { task_id: string };
      db.prepare("INSERT INTO workspace_incoming (host_id, id, task_id, request) VALUES (?, ?, ?, ?)")
        .run(macHostId, randomUUID(), intakeRun.task_id, JSON.stringify({ manual: true }));
      db.prepare("INSERT INTO task_plans (task_id, origin_run_id) VALUES (?, ?)")
        .run(privateRun.task_id, intake.runId);
    } finally {
      db.close();
    }
    // Bump total_changes() on the daemon's own SQLite connection so privateWork reloads the seeded durable origins.
    await expect(await peer.context.request.patch(linux.url + `/api/conversations/${visibleSide.id}/archive`, { data: { archived: false } })).toBeOK();

    const assertBothHosts = async (phase: "active" | "archived") => {
      for (const [{ tab }, host, isRemote] of [[owner, mac, true], [peer, linux, false]] as const) {
        await tab.goto(host.url + "/#usage");
        const totals = tab.locator(".usage-totals strong");
        // Total across visibleSide + privateSide: input 13,021,535; cached 11,881,848; output 232,723; total 13,254,258; hit 91.2%.
        await expect(totals).toHaveText(["13.02m", "11.88m", "232.72k", "13.25m", "91.2%"]);
        const table = tab.locator(".usage-table");
        const visibleRow = table.locator("tbody tr").filter({ hasText: "跨主机可见工作区" });
        const expectedHref = `#chat/${encodeURIComponent(isRemote ? `${linuxHostId}~${visibleSide.id}` : visibleSide.id)}`;
        await expect(visibleRow.getByRole("link", { name: "跨主机可见工作区", exact: true })).toHaveAttribute("href", expectedHref);
        await expect(visibleRow.locator(".usage-row-owner")).toHaveText("Linux 测试 Bot");

        const restrictedRow = table.locator("tbody tr").filter({ hasText: "受限工作区" });
        await expect(restrictedRow).toHaveCount(1);
        await expect(restrictedRow.getByRole("link")).toHaveCount(0);
        await expect(restrictedRow.locator(".usage-row-owner")).toHaveCount(0);
        await expect(table).not.toContainText(privateSide.id);
        await expect(table).not.toContainText("跨主机私密工作区");
        await expect(restrictedRow).not.toContainText("Linux 测试 Bot");
        await expect(restrictedRow.getByRole("cell")).toHaveText(["11.02m", "10.88m", "32.72k", "11.05m", "98.7%"]);

        await tab.getByRole("button", { name: "按助手", exact: true }).click();
        const agentRestricted = table.locator("tbody tr").filter({ hasText: "受限工作区" });
        await expect(agentRestricted).toHaveCount(1);
        await expect(agentRestricted.getByRole("link")).toHaveCount(0);
        await expect(agentRestricted).not.toContainText("Linux 测试 Bot");

        await tab.getByRole("button", { name: "按主机", exact: true }).click();
        await expect(table.getByRole("row", { name: /Linux fixture/u })).toContainText("13.25m");
        await tab.getByRole("button", { name: "按助手会话", exact: true }).click();
        await tab.screenshot({ path: info.outputPath(`usage-privacy-${host === mac ? "mac" : "linux"}-${phase}.png`) });
      }
    };

    await assertBothHosts("active");
    await expect(await peer.context.request.patch(linux.url + `/api/conversations/${visibleSide.id}/archive`, { data: { archived: true } })).toBeOK();
    const archiveDb = new DatabaseSync(join(linux.dataDir, "entra.sqlite"));
    try {
      archiveDb.prepare("UPDATE conversation_threads SET archived_at=? WHERE id=?").run(new Date().toISOString(), privateSide.id);
    } finally {
      archiveDb.close();
    }
    await assertBothHosts("archived");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("shows a remote Bot’s automation and its run in both workspace and Bot views", async ({ browser }) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invitation = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invitation).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invitation.json()).invite })).status()).toBe(204);
    const { agents: [agent] } = await (await peer.context.request.get(linux.url + "/api/agents")).json();
    const goal = await peer.context.request.post(linux.url + "/api/outcomes", { data: {
      agentId: agent.id, title: "发行包可安装", aim: "核对安装和签名",
    } });
    await expect(goal).toBeOK();
    const { outcome } = await goal.json();
    await expect(await peer.context.request.post(linux.url + "/api/routines", { data: {
      agentId: agent.id, outcomeId: outcome.id, title: "远端签名复核", prompt: "Review the installer signature.", intervalMinutes: 60,
    } })).toBeOK();
    const tab = owner.tab;
    await tab.goto(mac.url + "/#routines");
    await expect(tab.getByRole("button", { name: agent.name, exact: true })).toBeVisible();
    await expect(tab.getByRole("button", { name: "新建自动化" })).toHaveCount(0);
    await tab.getByRole("link", { name: /远端签名复核/u }).click();
    const rule = tab.getByRole("dialog", { name: "远端签名复核", exact: true });
    await rule.getByRole("button", { name: "立即运行", exact: true }).click();
    await expect(rule.locator(".work-result")).toContainText("已完成");
    await rule.getByRole("link", { name: "查看目标", exact: true }).click();
    await expect(tab.getByRole("dialog", { name: "发行包可安装", exact: true })).toContainText("远端签名复核");

    await tab.getByRole("dialog", { name: "发行包可安装", exact: true }).getByRole("button", { name: "关闭", exact: true }).click();
    await tab.getByRole("button", { name: agent.name, exact: true }).click();
    await tab.getByRole("button", { name: `查看助手资料：${agent.name}`, exact: true }).click();
    const detail = tab.getByRole("complementary", { name: "助手资料", exact: true });
    await detail.getByRole("button", { name: "自动化", exact: true }).click();
    await tab.locator(".context").getByRole("button", { name: /远端签名复核/u }).click();
    await expect(tab.locator(".context .work-result")).toContainText("已完成");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("warms remote planning before opening it and restores task input after disconnect", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const request = peer.context.request;
    const { agents: [agent] } = await (await request.get(linux.url + "/api/agents")).json();
    const seed = async (title: string) => expect(await request.post(linux.url + "/api/tasks", { data: {
      agentId: agent.id, title, description: "检查所有平台的安装包。\n" + "核对签名和文件名。".repeat(20),
    } })).toBeOK();
    const invitation = await request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(await owner.context.request.post(mac.url + "/api/workspace/join", {
      data: (await invitation.json()).invite,
    })).toBeOK();
    const tab = owner.tab;
    await seed("远端缓存验收");
    await expect(await request.post(linux.url + "/api/outcomes", { data: {
      agentId: agent.id, title: "缓存目标", aim: "任务断线可读",
    } })).toBeOK();
    await expect(await request.post(linux.url + "/api/routines", { data: {
      agentId: agent.id, title: "缓存自动化", prompt: "检查任务", intervalMinutes: 60,
    } })).toBeOK();
    const warmed = () => tab.evaluate(() => Object.keys(localStorage).some(k =>
      k.endsWith(".remoteRecords.v1") && ["远端缓存验收", "缓存目标", "缓存自动化"].every(name => localStorage.getItem(k)?.includes(name))));
    await tab.goto(mac.url + "/#chat");
    await expect.poll(warmed).toBeTruthy();
    let offline = true;
    await tab.route("**/api/workspace/hosts/*/relay", route => {
      const path = route.request().postDataJSON().resource;
      if (offline && /^(?:tasks|outcomes|routines)(?:\/|$)/u.test(path))
        return route.fulfill({ status: 503, json: { message: "The host connection closed" } });
      return route.fallback();
    });
    await tab.reload();
    await tab.getByRole("button", { name: agent.name, exact: true }).click();
    await tab.getByRole("button", { name: "查看助手资料：" + agent.name, exact: true }).click();
    const panel = tab.locator(".context");
    for (const section of ["目标", "自动化"]) {
      await panel.getByRole("button", { name: section, exact: true }).click();
      await expect(panel.locator(".planning-list")).toContainText("缓存" + section);
      await expect(panel.getByRole("alert")).toContainText("正在显示缓存");
      await panel.getByRole("button", { name: "返回助手资料" }).click();
    }
    await panel.getByRole("button", { name: "任务", exact: true }).click();
    const cached = panel.getByRole("button", { name: /远端缓存验收/u });
    await expect(cached).toBeVisible();
    await expect(panel.getByRole("alert")).toContainText("正在显示缓存");
    const notice = panel.getByRole("alert");
    const expectNoticeAbove = async (selector: string) => {
      await expect(notice).toBeInViewport();
      const bounds = await notice.boundingBox();
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual((await panel.locator(selector).boundingBox())!.y + 1);
    };
    await expectNoticeAbove(".planning-list");
    await cached.click();
    await expect(panel).toContainText("检查所有平台的安装包。");
    await expect(panel).not.toContainText("核对签名和文件名");
    await expect(panel.getByRole("alert")).toContainText("正在显示缓存");
    await expect(panel.getByRole("button", { name: "开始", exact: true })).toBeDisabled();
    await expectNoticeAbove(".context-record > h3");
    await tab.screenshot({ path: info.outputPath("remote-task-summary.png") });
    await panel.getByRole("button", { name: "展开详情" }).click();
    await expect(panel).toContainText("核对签名和文件名");
    await panel.locator(".context-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(notice).toBeInViewport();
    await panel.getByRole("button", { name: "返回列表" }).click();
    await expect(cached).toBeVisible();
    await expect(notice).toContainText("正在显示缓存");
    const retry = panel.getByRole("button", { name: "重试", exact: true });
    await expect(retry).toBeVisible();
    await seed("恢复后新增任务");
    offline = false;
    await retry.click();
    await expect(panel).toContainText("恢复后新增任务");
    await expect(panel.getByRole("alert")).toHaveCount(0);
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("sets and runs a remote workspace model through the owning daemon", async ({ browser, request }) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const { agents: [agent] } = await (await peer.context.request.get(linux.url + "/api/agents")).json();
    const codex = { providerId: "codex-app-server" };
    await expect(await peer.context.request.patch(linux.url + `/api/agents/${agent.id}/provider`, {
      data: { ...codex, modelName: "codex-fast" },
    })).toBeOK();
    const created = await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/side-threads`, {
      data: { title: "远端模型工作区" },
    });
    await expect(created).toBeOK();
    const { conversation } = await created.json();
    const resource = `conversations/${conversation.id}/runtime`;
    const relay = mac.url + `/api/workspace/hosts/${hostId}/relay`;
    const selection = { runtime: { ...codex, modelName: "codex-deep", reasoningEffort: "high" } };
    const patch = (resource: string) => ({ method: "PATCH", resource, body: selection });
    expect((await request.post(relay, { data: patch(resource) })).status()).toBe(401);
    expect((await request.patch(linux.url + "/api/" + resource, { data: selection })).status()).toBe(401);
    await expect.poll(async () => (await owner.context.request.post(relay, {
      data: patch(`conversations/${mac.conversationId}/runtime`),
    })).status()).toBe(404);
    expect((await owner.context.request.post(relay, {
      data: patch(`conversations/${linux.conversationId}/runtime`),
    })).status()).toBe(409);

    const tab = owner.tab;
    const chat = tab.getByRole("button", { name: "切换运行时", exact: true });
    const picker = tab.getByRole("dialog", { name: "切换运行时" });
    await tab.getByRole("button", { name: agent.name, exact: true }).click();
    await (await openChatPicker(tab)).getByRole("tab", { name: "远端模型工作区", exact: true }).click();
    await expect(chat).toContainText("codex-fast");
    await chat.click();
    await picker.getByRole("button", { name: "Codex Deep", exact: true }).click();
    await picker.getByRole("slider", { name: "推理强度" }).press("End");
    const apply = picker.getByRole("button", { name: "应用", exact: true });
    const legacy = [
      { status: 403, message: "This operation is outside the workspace connection" },
      { status: 503, message: "Model save unavailable" },
      { status: 404, message: `Route PATCH /api/${resource} not found` },
    ];
    const releaseModels = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    await tab.route(relay, async (route) => {
      const sent = route.request().postDataJSON();
      if (sent.resource.startsWith("providers")) await releaseModels.promise;
      if (sent.method !== "PATCH" || sent.resource !== resource) return route.continue();
      expect(sent).toEqual(patch(resource));
      const failure = legacy.shift();
      if (!failure) await releaseSave.promise;
      return failure ? route.fulfill({ status: failure.status, json: { message: failure.message } }) : route.continue();
    });
    for (const status of [403, 503, 404]) {
      const response = tab.waitForResponse((entry) => entry.url() === relay && entry.request().postDataJSON().resource === resource);
      await apply.click();
      expect((await response).status()).toBe(status);
      await expect(picker).toBeHidden();
      await expect(tab.locator(".workspace-alert")).toContainText(status === 503 ? "保存模型失败" : "升级工作区守护进程");
      await expect(chat).toContainText("codex-fast");
      await tab.getByRole("button", { name: "关闭提示" }).click();
      await chat.click();
      await picker.getByRole("button", { name: "Codex Deep", exact: true }).click();
      await picker.getByRole("slider", { name: "推理强度" }).press("End");
    }
    await apply.click();
    await expect(picker).toBeHidden();
    await expect(chat).toContainText("codex-deep");
    await expect(chat).toBeDisabled();
    releaseSave.resolve();
    releaseModels.resolve();
    await expect(chat).toBeEnabled();
    const composer = tab.locator(".composer textarea");
    await composer.fill("Report your workspace model.");
    await composer.press("Enter");
    await expect(tab.locator(".transcript")).toContainText("codex-deep:high");
    const unavailable=await owner.context.request.post(relay,{data:{
      ...patch(resource),body:{runtime:{...codex,modelName:"absent-from-owner"}}
    }});
    expect(unavailable.status()).toBe(400);
    expect(await unavailable.text()).toContain("unavailable");
    const { conversations } = await (await peer.context.request.get(linux.url + "/api/conversations")).json();
    expect(conversations).toContainEqual(expect.objectContaining({ id: conversation.id, runtimeOverride: selection.runtime }));
    const local = await (await owner.context.request.get(mac.url + "/api/conversations")).json();
    expect(local.conversations).not.toContainEqual(expect.objectContaining({ id: conversation.id }));
    await tab.route(relay, route => route.request().postDataJSON().resource.startsWith("providers")
      ? route.fulfill({ status: 503, json: { message: "Offline" } }) : route.fallback());
    await tab.reload();
    await expect(chat).toContainText("codex-deep");
    await chat.click();
    await expect(picker.getByRole("button", { name: "Codex Deep", exact: true })).toBeVisible();
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("creates on the selected host and retries a lost confirmation without duplicating the Bot", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const tab = owner.tab;
    let offline = true, hiddenAgent = "", hiddenChat = "";
    await tab.route("**/api/workspace?cached=1", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const target = data.hosts.find(({ id }: { id: string }) => id === hostId);
      if (target) {
        if (offline) target.online = false;
        target.agents = target.agents.filter(({ id }: { id: string }) => id !== hiddenAgent);
      }
      await route.fulfill({ response, json: data });
    });
    await tab.reload();
    await expect(tab.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeVisible();
    const openForm = async () => {
      await tab.getByRole("button", { name: "新建", exact: true }).click();
      await tab.getByRole("button", { name: "新建助手", exact: true }).click();
    };
    await openForm();
    const form = tab.getByRole("dialog", { name: "新建助手" });
    const name = form.getByRole("textbox", { name: "助手名称" });
    await name.fill("远端创建验收");
    const host = form.getByRole("combobox", { name: "所在主机" });
    await expect(host).toContainText("Mac fixture");
    const hostArrow = (await host.locator("svg:last-child").boundingBox())!;
    const runtimeArrow = (await form.locator(".runtime-select-row").first().locator("svg").boundingBox())!;
    expect(Math.abs(hostArrow.x + hostArrow.width - runtimeArrow.x - runtimeArrow.width)).toBeLessThan(1);
    const selectHost = async (label: string) => {
      await host.click();
      const option = tab.getByRole("option", { name: label, exact: true });
      await expect(option).toBeInViewport();
      await option.click();
    };
    await selectHost("Linux fixture · 离线");
    await expect(form.getByRole("alert")).toContainText("目标主机离线");
    await expect(form.getByRole("button", { name: "创建助手" })).toBeDisabled();
    await expect(name).toHaveValue("远端创建验收");
    offline = false;
    const relay = `**/api/workspace/hosts/${hostId}/relay`;
    let failedProviders = false;
    await tab.route(relay, (route) => {
      if (failedProviders || route.request().postDataJSON().resource !== "providers") return route.fallback();
      failedProviders = true;
      return route.fulfill({ status: 503, json: { message: "The host connection closed" } });
    });
    await tab.reload();
    await expect(host).toContainText("Linux fixture");
    await expect(form.getByRole("status")).toHaveText(/读取主机运行时失败/u);
    await form.getByRole("button", { name: "重试", exact: true }).click();
    const runtime = form.getByRole("button", { name: "运行时和模型" });
    const deep = form.getByRole("button", { name: "Codex Deep", exact: true });
    await runtime.click();
    await form.getByRole("button", { name: "Grok", exact: true }).click();
    await expect(form.getByText("请在所选主机上配置此运行时。")).toBeVisible();
    await form.getByRole("button", { name: "Codex", exact: true }).click();
    await deep.click();
    await selectHost("Linux fixture");
    await expect(runtime).toContainText("Codex Deep");
    await selectHost("Mac fixture");
    await expect(runtime).toContainText("选择模型");
    await selectHost("Linux fixture");
    await runtime.click();
    await deep.click();
    const effort = form.getByRole("slider", { name: "推理强度" });
    await effort.press("End");
    await expect(effort).toHaveAttribute("aria-valuetext", "高");
    await tab.screenshot({ path: info.outputPath("remote-create-host-and-model.png") });

    let sent = "", rejected = false, replayed = false;
    const loseConfirmation = Promise.withResolvers<void>();
    await tab.route(relay, async (route) => {
      const request = route.request().postDataJSON();
      if (hiddenChat && request.resource.startsWith("conversations?")) {
        const response = await route.fetch();
        const data = await response.json();
        data.conversations = data.conversations.filter(({ id }: { id: string }) => id !== hiddenChat);
        data.threads = data.threads.filter(({ id }: { id: string }) => id !== hiddenChat);
        return route.fulfill({ response, json: data });
      }
      if (request.resource !== "agents/workspace-create") return route.fallback();
      if (!rejected) {
        rejected = true;
        return route.fulfill({ status: 403, json: { message: "This operation is outside the workspace connection" } });
      }
      if (sent) {
        expect(request.body.requestId).toBe(sent);
        replayed = true;
        return route.continue();
      }
      sent = request.body.requestId;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const { agent, conversation } = await response.json();
      hiddenAgent = agent.id;
      hiddenChat = conversation.id;
      await loseConfirmation.promise;
      await route.abort("connectionclosed");
    });
    const create = form.getByRole("button", { name: "创建助手" });
    await create.click();
    await expect(form.getByRole("alert")).toContainText("请更新两台主机的守护进程");
    await expect(name).toBeEnabled();
    try {
      await create.click();
      await expect(create).toHaveText("正在创建…");
      await expect(name).toBeDisabled();
      await tab.keyboard.press("Escape");
      await expect(form).toBeVisible();
    } finally { loseConfirmation.resolve(); }
    await expect(form.getByRole("alert")).toContainText("未确认");
    await expect(name).toHaveValue("远端创建验收");
    await tab.screenshot({ path: info.outputPath("remote-create-unconfirmed.png") });
    await tab.reload();
    await expect(form.getByRole("alert")).toContainText("未确认");
    await expect(name).toHaveValue("远端创建验收");
    await form.locator(".agent-create-actions").getByRole("button", { name: "关闭" }).click();
    await openForm();
    await expect(form.getByRole("alert")).toContainText("未确认");
    const staleIndex = tab.waitForResponse((response) => replayed && response.url().endsWith("/relay") &&
      response.request().postDataJSON().resource.startsWith("conversations?"));
    await form.getByRole("button", { name: "重试创建" }).click();
    await staleIndex;
    await expect(form).toBeHidden();
    await expect(tab.getByRole("button", { name: "远端创建验收", exact: true })).toBeVisible();
    await expect(tab.locator(".transcript")).toContainText("你好！有什么我可以帮你的吗？");
    const readBots = async (ctx: APIRequestContext, url: string) =>
      (await (await ctx.get(url + "/api/agents")).json()).agents.filter(({ name }: { name: string }) => name === "远端创建验收");
    const bots = await readBots(peer.context.request, linux.url);
    expect(bots).toEqual([expect.objectContaining({ providerId: "codex-app-server", modelName: "codex-deep", reasoningEffort: "high" })]);
    expect(await readBots(owner.context.request, mac.url)).toHaveLength(0);
    const { conversations } = await (await peer.context.request.get(linux.url + "/api/conversations")).json();
    const [main] = conversations.filter(({ agentId }: { agentId: string }) => agentId === bots[0].id);
    expect(decodeURIComponent(tab.url())).toContain(workspaceItemId(hostId, main.id));
    const editor = tab.locator(".composer").getByRole("textbox");
    await editor.fill("请检查远端运行时");
    await editor.press("Enter");
    await expect(tab.locator(".transcript")).toContainText("codex-deep:high");
    await expect(peer.tab.getByRole("button", { name: "远端创建验收", exact: true })).toBeVisible();
    await tab.screenshot({ path: info.outputPath("remote-create-main-chat.png") });
    hiddenAgent = hiddenChat = "";
    const rename = await peer.context.request.patch(linux.url + `/api/workspace/hosts/${hostId}`, {
      data: { name: "Linux 已同步" },
    });
    await expect(rename).toBeOK();
    await expect(tab.getByRole("button", { name: "远端创建验收", exact: true }).locator(".sidebar-agent-host"))
      .toHaveText("Linux 已同步");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("imports an invitation and keeps peer chats working after the first host stops", async ({ browser }, info) => {
  test.setTimeout(60_000);
  const { hosts: [mac, linux, spare], service, close } = await startPairedWorkspaceFixture();
  const read = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
  try {
    const left = await openHost(browser, mac), right = await openHost(browser, linux, "devices");
    try {
      const macBot = read(left.tab, "Mac 开发 Bot");
      await expect(macBot.locator(".sidebar-agent-host")).toHaveText("Mac fixture");
      await read(left.tab, "查看助手资料：Mac 开发 Bot").click();
      const details = left.tab.getByRole("complementary", { name: "助手资料" });
      await expect(details.locator(".context-host")).toHaveText(/Mac fixture.*此电脑/u);
      await left.tab.screenshot({ path: info.outputPath("workspace-bot-host.png") });
      await left.tab.goto(mac.url + "/#devices");
      await read(left.tab, "改名 Mac fixture").click();
      const rename = left.tab.getByRole("dialog", { name: "重命名主机" });
      const name = rename.getByRole("textbox", { name: "主机名称" });
      await expect(name).toHaveValue("Mac fixture");
      await left.tab.screenshot({ path: info.outputPath("workspace-host-rename.png") });
      await name.fill("  ");
      await read(left.tab, "保存").click();
      await expect(rename.getByRole("alert")).toBeVisible();
      await name.fill("Mac 开发台");
      await read(left.tab, "保存").click();
      await expect(rename).toBeHidden();
      await expect(read(left.tab, "改名 Mac 开发台")).toBeVisible();

      await read(left.tab, "邀请主机").click();
      await read(left.tab, "生成邀请二维码").click();
      const inviteDialog = left.tab.getByRole("dialog", { name: "邀请主机" });
      const magicDnsEndpoint = `http://workspace-fixture-0.example.ts.net:${new URL(mac.url).port}`;
      await expect(inviteDialog.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      const invitation = JSON.parse(await inviteDialog.getByRole("textbox", { name: "邀请内容" }).inputValue());
      expect(invitation.endpoint).toBe(magicDnsEndpoint);
      const qr = left.tab.getByRole("img", { name: "工作区邀请二维码" });
      const url = await qr.getAttribute("src");
      expect(url).toMatch(/^data:image\/png;base64,/u);
      const image = Buffer.from(url!.slice(url!.indexOf(",") + 1), "base64");

      await read(right.tab, "加入工作区").click();
      const join = right.tab.getByRole("dialog", { name: "加入工作区" });
      const [chooser] = await Promise.all([
        right.tab.waitForEvent("filechooser"),
        join.getByRole("button", { name: "扫码登录", exact: true }).click(),
      ]);
      await chooser.setFiles({ name: "workspace-notes.txt", mimeType: "text/plain", buffer: Buffer.from("not an image") });
      await expect(join.getByRole("alert")).toHaveText("请选择 12 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。");
      const picker = join.getByLabel("二维码图片", { exact: true });
      await picker.setInputFiles({ name: "invalid.png", mimeType: "image/png", buffer: Buffer.from("not a PNG") });
      await expect(join.getByRole("alert")).toBeVisible();
      await picker.setInputFiles({ name: "workspace-invite.png", mimeType: "image/png", buffer: image });
      await expect(join).toContainText("Mac 开发台");
      await expect(join.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      await right.tab.screenshot({ path: info.outputPath("workspace-join-image.png") });
      await read(right.tab, "确认加入").click();
      const login = join.getByRole("link", { name: "打开 Tailscale 登录" });
      await expect(login).toHaveAttribute("href", fixtureLoginUrl);
      await read(right.tab, "取消加入").click();
      await expect(join).toBeHidden();
      await read(right.tab, "加入工作区").click();
      await right.tab.setViewportSize({ width: 390, height: 844 });
      await join.getByRole("button", { name: "粘贴邀请信息登录", exact: true }).click();
      await right.tab.getByRole("textbox", { name: "邀请内容" }).evaluate((element, data) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(data), (value) => value.charCodeAt(0))], "screenshot.png", { type: "image/png" }));
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
      }, image.toString("base64"));
      await expect(join).toContainText("Mac 开发台");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-paste-narrow.png") });
      await read(right.tab, "换一个邀请").click();
      await join.getByRole("textbox", { name: "邀请内容" }).fill(`\`\`\`json\n${JSON.stringify({
        ...invitation, endpoint: `[${magicDnsEndpoint}](${magicDnsEndpoint})`,
      })}\n\`\`\``);
      await read(right.tab, "读取邀请").click();
      await expect(join.getByText(magicDnsEndpoint, { exact: true })).toBeVisible();
      await right.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({
        status: 202, json: { id: randomUUID(), phase: "failed", failure: {
          status: 503, code: "WORKSPACE_JOIN_IDENTITY_NO_RESPONSE", message: "Connection closed before an HTTP response",
        } },
      }), { times: 1 });
      await read(right.tab, "确认加入").click();
      await expect(join.getByRole("alert")).toContainText("主机身份校验失败。 连接在收到 HTTP 响应前关闭。");
      await expect(join.getByRole("alert")).toContainText("请先在加入端");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-no-response.png") });
      await right.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({
        status: 202, json: { id: randomUUID(), phase: "failed", failure: {
          status: 504, code: "WORKSPACE_JOIN_IDENTITY_TIMEOUT", message: "Host identity check timed out",
        } },
      }), { times: 1 });
      await read(right.tab, "确认加入").click();
      await expect(join.getByRole("alert")).toContainText("主机身份校验失败。 等待响应超时");
      await read(right.tab, "确认加入").click();
      await expect(login).toHaveAttribute("href", fixtureLoginUrl);
      await expect(join.getByRole("status")).toContainText("入网后会自动继续");
      await right.tab.screenshot({ path: info.outputPath("workspace-join-tailnet-login.png") });
      await right.context.route(fixtureLoginUrl, async (route) => {
        service.send("signed-in");
        await route.fulfill({ contentType: "text/html", body: "<title>Tailscale sign-in fixture</title>" });
      });
      const loginPage = right.tab.waitForEvent("popup");
      await login.click();
      await expect(await loginPage).toHaveTitle("Tailscale sign-in fixture");
      await expect(join).toBeHidden();
      await expect(right.tab.getByRole("heading", { name: "工作区主机" })).toBeVisible();
      await expect(right.tab.locator(".workspace-host-list")).toContainText("Mac 开发台");
      await left.tab.getByRole("dialog", { name: "邀请主机" }).getByRole("button", { name: "关闭", exact: true }).click();
      await read(left.tab, "改名 Linux fixture").click();
      await name.fill("Linux 回归机");
      await read(left.tab, "保存").click();
      await expect(read(right.tab, "改名 Linux 回归机")).toBeVisible();
      await right.tab.screenshot({ path: info.outputPath("workspace-renamed-hosts-narrow.png") });
      await right.tab.setViewportSize({ width: 1100, height: 880 });
      await left.tab.goto(mac.url + "/#chat/" + mac.conversationId);
      await expect(macBot.locator(".sidebar-agent-host")).toHaveText("Mac 开发台");
      const linuxBot = read(left.tab, "Linux 测试 Bot");
      await expect(linuxBot.locator(".sidebar-agent-host")).toHaveText("Linux 回归机");
      await linuxBot.click();
      let delayedReply = true;
      const relay = "**/api/workspace/hosts/*/relay";
      await left.tab.route(relay, async (route) => {
        const { resource } = route.request().postDataJSON();
        if (!delayedReply || resource !== `conversations/${linux.conversationId}/prompt`) return route.fallback();
        delayedReply = false;
        // Drop only the acknowledgement, after the remote transaction has committed.
        expect((await route.fetch()).ok()).toBe(true);
        return route.fulfill({ status: 503, json: { message: "The host did not respond" } });
      });
      const message = left.tab.getByRole("textbox", { name: "消息", exact: true });
      await message.fill("Check the Linux conversation");
      await read(left.tab, "发送").click();
      await expect(left.tab.getByRole("status").filter({ hasText: "未收到发送确认" })).toBeVisible();
      await expect(message).toHaveValue("Check the Linux conversation");
      await expect(left.tab.locator(".toast[role=alert]")).toHaveCount(0);
      await left.tab.unroute(relay);
      await read(left.tab, "发送").click();
      await expect(left.tab.getByRole("tabpanel", { name: "Linux 测试 Bot" }).getByText("Check the Linux conversation", { exact: true })).toBeVisible();
      await expect(left.tab.getByText("未收到发送确认", { exact: false })).toHaveCount(0);
      const saved = await right.context.request.get(linux.url + "/api/conversations/" + linux.conversationId + "/messages");
      expect((await saved.json()).messages.filter((m: { content: string }) => m.content === "Check the Linux conversation")).toHaveLength(1);
      await read(left.tab, "Mac 开发 Bot").click();
      const refreshHistory = Promise.withResolvers<void>();
      await left.tab.route(relay, async (route) => {
        const { resource } = route.request().postDataJSON();
        if (resource.startsWith(`conversations/${linux.conversationId}/messages?replyParts=1`)) await refreshHistory.promise;
        await route.fallback();
      });
      try {
        await linuxBot.click();
        await expect(left.tab.locator(".transcript").getByText("Check the Linux conversation", { exact: true })).toBeVisible();
      } finally {
        refreshHistory.resolve();
        await left.tab.unroute(relay);
      }
      await read(left.tab, "Mac 开发 Bot").click();
      await expect(left.tab.locator(".composer").getByRole("button", { name: "委派任务" })).toHaveCount(0);
      await seedDelegation(left.context.request, mac, "Linux 测试 Bot", "Run Linux regression with approval");
      await left.tab.getByRole("button", { name: /已发消息给.*Linux 测试 Bot/u }).click();
      const exchange = left.tab.getByRole("region", { name: "Bot 私聊记录" });
      await expect(exchange.getByText("Run Linux regression with approval", { exact: true })).toBeVisible();
      await expect(exchange.locator(".workspace-delegation")).toHaveCount(0);
      await left.tab.getByRole("button", { name: "关闭聊天" }).click();
      await left.tab.locator(".message-activity").getByRole("button", { name: "消息详情" }).click();
      const card = left.tab.locator(".workspace-delegation");
      await expect(card.getByRole("status")).toContainText("等待审批");
      await read(left.tab, "批准").click();
      await expect(card.getByRole("status")).toContainText("已完成", { timeout: 12_000 });
      await left.tab.screenshot({ path: info.outputPath("workspace-completed-delegation.png") });
      const reopened = await openHost(browser, linux);
      try {
        await expect(read(reopened.tab, "Mac 开发 Bot")).toHaveAttribute("aria-current", "true");
        await reopened.tab.getByRole("button", { name: /已发消息给.*Linux 测试 Bot/u }).click();
        await expect(reopened.tab.getByRole("region", { name: "Bot 私聊记录" })).toContainText("Run Linux regression");
      } finally { await reopened.context.close(); }
      await card.getByRole("link", { name: "查看任务" }).click();
      const received = left.tab.getByRole("button", { name: /消息来自.*Mac 开发 Bot/u });
      await expect(left.tab.locator(".transcript").getByText("Run Linux regression with approval", { exact: true })).toHaveCount(0);
      await received.click();
      await expect(exchange.getByText("Run Linux regression with approval", { exact: true })).toBeVisible();

      await right.tab.goto(linux.url + "/#devices");
      await expect(read(right.tab, "邀请主机")).toBeVisible();
      const invitationFromLinux = await right.context.request.post(linux.url + "/api/workspace/invites", {
        data: { endpoint: linux.url },
      });
      expect(invitationFromLinux.status()).toBe(201);
      const third = await openHost(browser, spare);
      try {
        const joined = await third.context.request.post(spare.url + "/api/workspace/join", { data: (await invitationFromLinux.json()).invite });
        expect(joined.status()).toBe(204);
        await expect(right.tab.locator(".workspace-host-list")).toContainText("备用机 fixture");
        service.send("stop-first");
        // An interrupted peer connection may spend 22 seconds reconnecting before it is marked offline.
        await expect(right.tab.locator(".workspace-host-list li").filter({ hasText: "Mac 开发台" })).toContainText("离线", { timeout: 30_000 });
        await right.tab.screenshot({ path: info.outputPath("workspace-first-host-offline.png") });
        await right.tab.goto(linux.url + "/#chat");
        const offlineBot = read(right.tab, "Mac 开发 Bot");
        const offlineLabel = offlineBot.locator(".sidebar-agent-host");
        await expect(offlineLabel).toHaveText(/Mac 开发台 · (正在重连|离线)/u);
        await expect(offlineLabel).toHaveClass(/\bhost-unreachable\b/u);
        for (const name of ["Linux 测试 Bot", "备用机 Bot"]) {
          await expect(read(right.tab, name).locator(".sidebar-agent-host")).not.toHaveClass(/\bhost-unreachable\b/u);
        }
        await offlineBot.click();
        await read(right.tab, "查看助手资料：Mac 开发 Bot").click();
        const offlineDetails = right.tab.getByRole("complementary", { name: "助手资料" });
        await expect(offlineDetails.locator(".context-host .host-unreachable")).toHaveText("Mac 开发台");
        const draft = right.tab.getByRole("textbox", { name: "消息", exact: true });
        await draft.fill("Keep this unsent while the Mac is offline");
        await read(right.tab, "发送").click();
        await expect(right.tab.getByRole("status").filter({ hasText: "未收到发送确认" })).toContainText("Mac 开发台");
        await expect(draft).toHaveValue("Keep this unsent while the Mac is offline");
        await expect(right.tab.locator(".toast[role=alert]")).toHaveCount(0);
        await right.tab.screenshot({ path: info.outputPath("workspace-offline-bot.png") });

        await read(right.tab, "备用机 Bot").click();
        await expect(right.tab.getByText("未收到发送确认", { exact: false })).toHaveCount(0);
        await expect(right.tab.locator(".toast[role=alert]")).toHaveCount(0);
        await right.tab.getByRole("textbox", { name: "消息", exact: true }).fill("Check after Mac goes offline");
        await read(right.tab, "发送").click();
        const panel = right.tab.getByRole("tabpanel", { name: "备用机 Bot" });
        await expect(panel.getByText("Check after Mac goes offline", { exact: true })).toBeVisible();
        await expect(panel.locator("article.message-turn.assistant").getByText(/The simulated review is complete/u)).toBeVisible();
        await right.tab.screenshot({ path: info.outputPath("workspace-peer-chat-after-outage.png") });

        await read(right.tab, "Linux 测试 Bot").click();
        await seedDelegation(right.context.request, linux, "Mac 开发 Bot", "Queue a review on the offline Mac");
        await right.tab.getByRole("button", { name: /等待发送给.*Mac 开发 Bot/u }).click();
        await right.tab.getByRole("button", { name: "关闭聊天" }).click();
        await right.tab.locator(".message-activity").getByRole("button", { name: "消息详情" }).last().click();
        const queued = right.tab.locator(".workspace-delegation").last();
        await expect(queued.getByRole("status")).toContainText(/等待送达.*主机离线/u);
        await queued.getByRole("button", { name: "取消任务" }).click();
        await expect(queued.getByRole("status")).toContainText("等待确认取消");
        await expect(queued.getByRole("button", { name: "取消任务" })).toBeHidden();

        await right.tab.goto(linux.url + "/#devices");
        const hosts = right.tab.locator(".workspace-host-list");
        const oldHost = hosts.locator("li").filter({ hasText: "Mac 开发台" });
        await oldHost.getByRole("button", { name: "移除", exact: true }).click();
        const remove = right.tab.getByRole("dialog", { name: "移除工作区主机 · Mac 开发台" });
        await remove.getByRole("button", { name: "移除", exact: true }).click();
        await expect(oldHost).toHaveCount(0);
        await expect(hosts).toContainText("备用机 fixture");
        await read(right.tab, "退出工作区").click();
        const leave = right.tab.getByRole("dialog", { name: "退出工作区" });
        await leave.getByRole("button", { name: "退出", exact: true }).click();
        await expect(read(right.tab, "加入工作区")).toBeVisible();
        await expect(hosts.locator("li")).toHaveCount(1);
        await expect(hosts).toContainText("Linux 回归机");
        await expect.poll(() => right.tab.evaluate(() => Object.keys(localStorage)
          .some(key => key.endsWith(".remoteRecords.v1")))).toBe(false);
        await expect(read(right.tab, "退出工作区")).toBeHidden();
        await right.tab.screenshot({ path: info.outputPath("workspace-after-leaving.png") });
      } finally { await third.context.close(); }
    } finally {
      await Promise.all([left.context.close(), right.context.close()]);
    }
  } finally {
    await close();
  }
});

test("keeps saved remote history until that conversation has refreshed", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const { tab } = owner;
    let offline = false, historyError = 403, afterOutage = false, holdHistory = false;
    const staleRead = Promise.withResolvers<void>();
    const releaseStaleRead = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    await tab.route((url) => url.pathname === "/api/workspace", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      if (offline) data.hosts.find(({ id }: { id: string }) => id === hostId).online = false;
      await route.fulfill({ response, json: data });
    });
    await tab.route(`**/api/workspace/hosts/${hostId}/relay`, async (route) => {
      const { resource } = route.request().postDataJSON();
      if (!resource.startsWith(`conversations/${linux.conversationId}/messages`)) return route.continue();
      if (holdHistory) {
        holdHistory = false;
        staleRead.resolve();
        await releaseStaleRead.promise;
        return route.fulfill({ json: { messages: [] } });
      }
      if (afterOutage) {
        if (historyError) return route.fulfill({ status: historyError, json: { message: "History unavailable" } });
        entered.resolve();
        await release.promise;
      }
      return route.continue();
    });
    try {
      await tab.reload();
      const remote = tab.getByRole("button", { name: "Linux 测试 Bot", exact: true });
      const local = tab.getByRole("button", { name: "Mac 开发 Bot", exact: true });
      const editor = tab.getByRole("textbox", { name: "消息", exact: true });
      const first = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let attempts = 0;
      await tab.route(`**/api/workspace/hosts/${hostId}/relay`, async (route) => {
        if (!route.request().postDataJSON().resource.startsWith(`conversations/${linux.conversationId}/messages`)) return route.fallback();
        if (++attempts > 2) return route.fallback();
        first.resolve();
        await resume.promise;
        return route.fulfill({ status: 503, json: { message: "Host timed out" } });
      });
      await remote.click();
      await first.promise;
      await local.click();
      await remote.click();
      resume.resolve();
      const failed = tab.getByText("会话读取失败", { exact: false });
      await expect(failed).toBeVisible();
      await expect(tab.getByText("正在读取会话…")).toBeHidden();
      await failed.getByRole("button", { name: "重试" }).click();
      await expect(failed).toBeHidden();
      expect(attempts).toBeGreaterThanOrEqual(3);
      await editor.fill("Saved history fixture");
      const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=", "base64");
      const choosing = tab.waitForEvent("filechooser");
      await tab.getByRole("button", { name: "附加文件", exact: true }).click();
      await (await choosing).setFiles(Array.from({ length: 5 }, (_, index) => ({
        name: `remote-${index + 1}.png`, mimeType: "image/png", buffer,
      })));
      await expect(tab.getByRole("button", { name: /移除附件 remote-/u })).toHaveCount(5);
      const accepted = tab.waitForResponse((response) => response.request().method() === "POST"
        && response.url().endsWith("/relay") && response.request().postDataJSON().resource?.endsWith("/prompt"));
      await editor.press("Enter");
      const { runId } = await (await accepted).json();
      await expect.poll(async () => {
        const trace = await peer.context.request.get(linux.url + `/api/runs/${runId}/trace`);
        return (await trace.json()).run?.status;
      }).toBe("COMPLETED");
      const transcript = tab.locator(".transcript");
      await expect(transcript).toContainText("Saved history fixture");
      await expect(transcript.locator(".message-file-tile")).toHaveCount(5);
      await transcript.getByRole("button", { name: "remote-5.png" }).click();
      const viewer = tab.getByRole("region", { name: /remote-/u });
      await expect(viewer.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
      await viewer.getByRole("button", { name: "上一张", exact: true }).click();
      await expect(viewer.getByRole("img")).toHaveAccessibleName("remote-4.png");
      await viewer.getByRole("button", { name: "关闭预览", exact: true }).click();

      async function signalWorkspaceChange(name: string) {
        await expect(await owner.context.request.post(mac.url + "/api/agents", { data: { name, providerId: "simulated" } })).toBeOK();
      }
      await expect(transcript.locator("article.assistant").last()).toContainText("simulated review is complete");
      const cachedRead = tab.waitForResponse(response => response.url().endsWith("/relay") &&
        /historyVersion=\d+-[a-f0-9]{64}/u.test(response.request().postDataJSON().resource));
      await local.click();
      await remote.click();
      const delta = await (await cachedRead).json();
      expect(delta.from).toBeGreaterThan(0);
      expect(delta.messages).toEqual([]);
      await expect(tab.locator(".chat-dock")).not.toContainText(/正在刷新消息|已是最新|正在显示已保存/u);
      holdHistory = true;
      await local.click();
      await remote.click();
      await staleRead.promise;
      offline = true;
      await signalWorkspaceChange("Offline test marker");
      const dock = tab.locator(".chat-dock");
      const saved = dock.getByText("正在显示已保存的消息", { exact: true });
      const current = dock.getByText("已是最新", { exact: true });
      await expect(saved).toBeVisible();
      const obsolete = tab.waitForResponse((response) =>
        response.url().endsWith("/relay") && response.request().postDataJSON().resource.startsWith(`conversations/${linux.conversationId}/messages?replyParts=1`));
      releaseStaleRead.resolve();
      await (await obsolete).finished();
      await expect(transcript).toContainText("Saved history fixture");
      await tab.screenshot({ path: info.outputPath("saved-remote-messages.png") });

      afterOutage = true;
      const missed = "Message written on the peer during the outage";
      const prompt = await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/prompt`, {
        data: { content: missed },
      });
      expect(prompt.status()).toBe(202);
      await expect(transcript).not.toContainText(missed);

      offline = false;
      await signalWorkspaceChange("Online test marker");
      await expect(dock.getByText("刷新消息失败")).toBeVisible();
      await expect(saved).toBeVisible();
      await expect(current).toBeHidden();

      historyError = 503;
      await signalWorkspaceChange("Retry test marker");
      await expect(dock.getByText("暂时无法刷新，正在自动重试")).toBeVisible();
      await expect(saved).toBeVisible();
      await expect(current).toBeHidden();

      await editor.fill("等待同步后再发送");
      await editor.press("Enter");
      await expect(tab.locator(".workspace-alert")).toContainText("有新消息尚未同步");
      await expect(editor).toHaveValue("等待同步后再发送");
      await editor.fill("");
      historyError = 0;
      await entered.promise;
      await local.click();
      await expect(saved).toBeHidden();
      release.resolve();
      await expect(current).toBeHidden();
      await remote.click();
      await expect(current).toBeHidden();
      await expect(transcript).toContainText("Saved history fixture");
      await expect(transcript).toContainText(missed);
      await tab.screenshot({ path: info.outputPath("refreshed-remote-messages.png") });
      await expect(current).toHaveCount(0);
    } finally {
      releaseStaleRead.resolve();
      release.resolve();
    }
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("queues input during a remote Codex turn and queues retryable follow-ups on a remote simulated runner", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    await owner.tab.reload();
    await owner.tab.getByRole("button", { name: "Linux 测试 Bot", exact: true }).click();
    const live = owner.tab.getByRole("textbox", { name: "消息", exact: true });
    const release = Promise.withResolvers<void>();
    let holdHistory = false;
    await owner.tab.route("**/relay", async route => {
      const { resource } = route.request().postDataJSON();
      if (resource.endsWith("/prompt")) holdHistory = true;
      if (holdHistory && resource.includes("/messages?")) await release.promise;
      await route.fallback();
    });
    await live.fill("Fixture ack during refused steer");
    await live.press("Enter");
    const posted = owner.tab.locator(".transcript article.user").filter({ hasText: "Fixture ack during refused steer" });
    try {
      await expect(live).toBeEmpty();
      await expect(posted).toBeVisible({ timeout: 2000 });
    } finally {
      holdHistory = false;
      release.resolve();
    }
    const follow = owner.tab.getByRole("button", { name: "优先发送", exact: true });
    await expect(owner.tab.getByRole("button", { name: "停止生成" })).toBeVisible();
    const remotePrompt = owner.tab.waitForResponse((response) =>
      response.url().endsWith("/relay") && response.request().postDataJSON().resource?.endsWith("/prompt"));
    await live.fill("Fixture reply: Remote queued reply");
    await follow.click();
    expect(await (await remotePrompt).json()).toMatchObject({ delivery: "queued" });
    await expect(posted).toHaveCount(1);
    await expect(owner.tab.locator(".queued-chat-prompts")).toContainText("Remote queued reply");
    await owner.tab.getByRole("button", { name: "批准", exact: true }).click();
    await expect(owner.tab.locator(".transcript")).toContainText("此时 Bot B 应该知道完整的上下文。");
    await expect(owner.tab.locator(".transcript article.assistant").last()).toContainText("Remote queued reply");

    const created = await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/side-threads`,
      { data: { title: "远端排队验证" } });
    await expect(created).toBeOK();
    await (await openChatPicker(owner.tab)).getByRole("tab", { name: "远端排队验证", exact: true }).click();
    await live.fill("Fixture hold for follow-up");
    await live.press("Enter");
    await expect(owner.tab.getByRole("button", { name: "停止生成" })).toBeVisible();
    await live.fill("Remote queued message");
    await owner.tab.getByRole("button", { name: "排队发送" }).click();
    await owner.tab.getByRole("button", { name: "改为追加" }).click();
    await expect(owner.tab.locator(".transcript article.assistant").last()).toContainText("Remote queued message");
    await expect(owner.tab.locator(".queued-chat-prompts")).toHaveCount(0);

    await peer.tab.reload();
    await peer.tab.getByRole("button", { name: "Mac 开发 Bot", exact: true }).click();
    const editor = peer.tab.getByRole("textbox", { name: "消息", exact: true });
    await editor.fill("Request approval for a fixture");
    await editor.press("Enter");
    await expect(peer.tab.getByRole("button", { name: "批准", exact: true })).toBeVisible();

    await peer.tab.route("**/api/workspace/hosts/*/relay", async (route) => {
      const { resource, body } = route.request().postDataJSON();
      if (!resource.endsWith("/prompt") || body.content !== "First remote follow-up") return route.fallback();
      const accepted = await route.fetch();
      expect((await accepted.json()).delivery).toBe("queued");
      await route.fulfill({ status: 503, json: { message: "The host did not respond" } });
    });
    await editor.fill("First remote follow-up");
    await editor.press("Enter");
    await expect(peer.tab.getByText("未收到发送确认，草稿已保留。", { exact: false })).toBeVisible();
    await expect(editor).toHaveValue("First remote follow-up");
    await peer.tab.unroute("**/api/workspace/hosts/*/relay");
    await editor.press("Enter");
    await expect(editor).toBeEmpty();
    await editor.fill("Second remote follow-up");
    await editor.press("Enter");
    const pending = peer.tab.getByRole("list", { name: "待处理的消息" });
    await expect(pending.getByRole("listitem")).toHaveText([
      "First remote follow-up当前回复结束后优先处理撤回", "Second remote follow-up当前回复结束后优先处理撤回",
    ]);
    await peer.tab.screenshot({ path: info.outputPath("chat-followups-queued.png") });
    await peer.tab.getByRole("button", { name: "停止生成", exact: true }).click();
    const transcript = peer.tab.locator(".transcript article.user");
    await expect(transcript).toHaveText([/^Request approval for a fixture/u, /^First remote follow-up/u, /^Second remote follow-up/u]);
    await expect(pending).toBeHidden();
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("restores read peer history after reopening while the host is offline", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const remote = await openHost(browser, mac);
  const local = await openHost(browser, linux);
  try {
    const invite = await remote.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    await expect(invite).toBeOK();
    const joined = await local.context.request.post(linux.url + "/api/workspace/join", { data: (await invite.json()).invite });
    expect(joined.status()).toBe(204);
    const { hostId } = await (await remote.context.request.get(mac.url + "/api/workspace")).json();
    const { hostId: localHostId } = await (await local.context.request.get(linux.url + "/api/workspace?cached=1")).json();
    const title = "离线历史工作区";
    const created = await remote.context.request.post(mac.url + `/api/conversations/${mac.conversationId}/side-threads`, { data: { title } });
    await expect(created).toBeOK();
    const { conversation: savedWorkspace } = await created.json();
    const savedChat = workspaceItemId(hostId, savedWorkspace.id);
    let offline = false;
    await local.context.route("**/api/workspace?cached=1", async (route) => {
      const response = await route.fetch();
      const directory = await response.json();
      if (offline) directory.hosts = directory.hosts.map((host: { id: string }) => host.id === hostId
        ? { ...host, online: false, reconnecting: false } : host);
      await route.fulfill({ response, json: directory });
    });
    await local.context.route((url) => url.pathname === `/api/workspace/hosts/${hostId}/relay` ||
      url.pathname === `/api/workspace/hosts/${hostId}/events`, (route) =>
      offline ? route.fulfill({ status: 503, json: { error: "Fixture host offline" } }) : route.continue());
    const prompt = async (content: string) => {
      const response = await remote.context.request.post(mac.url + `/api/conversations/${savedWorkspace.id}/prompt`, { data: { content } });
      expect(response.status()).toBe(202);
      const { runId } = await response.json();
      await expect.poll(async () => (await (await remote.context.request.get(mac.url + `/api/runs/${runId}/trace`)).json()).run.status)
        .toBe("COMPLETED");
    };
    const announce = async (name: string) => {
      await expect(await local.context.request.post(linux.url + "/api/agents", { data: { name, providerId: "simulated" } })).toBeOK();
    };
    const botButton = (tab: Page, name: string) => tab.getByRole("button", { name, exact: true });
    await prompt("Earlier remote history stays readable");
    await local.tab.reload();
    const first = local.tab;
    await botButton(first, "Mac 开发 Bot").click();
    await (await openChatPicker(first)).getByRole("tab", { name: title, exact: true }).click();
    const transcript = (tab: Page) => tab.locator(".transcript");
    const header = (tab: Page) => tab.getByRole("button", { name: "查看助手资料：Mac 开发 Bot", exact: true });
    const latest = "The simulated review is complete. I found one follow-up item and added it to the summary.";
    const expectCachedPreview = async (tab: Page) => {
      await expect(botButton(tab, "Mac 开发 Bot").locator(".sidebar-agent-preview")).toContainText(latest);
      const picker = await openChatPicker(tab);
      await picker.getByRole("searchbox", { name: "搜索工作区" }).fill("simulated review is complete");
      const entry = picker.getByRole("tab", { name: title, exact: true });
      await expect(entry).toBeVisible();
      await expect(entry).toContainText(latest);
      await tab.keyboard.press("Escape");
      await expect(picker).toBeHidden();
    };
    await expect(transcript(first)).toContainText(latest);
    await expect(header(first).locator(".status-dot")).toHaveCount(0);
    await expect(header(first).locator(".avatar")).toHaveCSS("filter", "none");
    await expectCachedPreview(first);
    offline = true;
    await announce("Offline history transition");
    await expect(first.locator(".sidebar-agent-host").filter({ hasText: "Mac fixture · 离线" })).toBeVisible();
    await expect(header(first).locator(".avatar")).toHaveCSS("filter", "grayscale(1)");
    await expect(header(first).locator(".avatar")).toHaveAttribute("data-state", "sleep");
    await expect(botButton(first, "Mac 开发 Bot").locator(".avatar")).toHaveCSS("filter", "grayscale(1)");
    await expect(botButton(first, "Linux 测试 Bot").locator(".avatar")).toHaveCSS("filter", "none");
    await expect(transcript(first)).toContainText("Earlier remote history stays readable");
    await first.close();

    const reopened = await local.context.newPage();
    const relatedReads = new Set<string>();
    reopened.on("request", (request) => {
      if (new URL(request.url()).pathname !== `/api/workspace/hosts/${hostId}/relay` || request.method() !== "POST") return;
      const resource = request.postDataJSON()?.resource?.split("?")[0];
      if (resource === "tasks" || resource === "memories") relatedReads.add(resource);
    });
    await reopened.goto(linux.url + "/#chat");
    await expect(reopened).toHaveURL(new RegExp(`${savedWorkspace.id}$`, "u"));
    await expect(transcript(reopened)).toContainText("Earlier remote history stays readable");
    await expect(transcript(reopened)).toContainText(latest);
    await expect(header(reopened)).toContainText("离线");
    await expect(header(reopened).locator(".status-dot")).toHaveCount(0);
    await expect(header(reopened).locator(".avatar")).toHaveCSS("filter", "grayscale(1)");
    await expect(botButton(reopened, "Mac 开发 Bot").locator(".status-dot.offline")).toBeVisible();
    await expect(reopened.getByRole("status").filter({ hasText: "正在显示已保存的消息" })).toBeVisible();
    await expectCachedPreview(reopened);
    await reopened.getByRole("textbox", { name: "消息", exact: true }).fill("Keep this remote draft");
    const send = reopened.getByRole("button", { name: "发送", exact: true });

    const linuxBot = botButton(reopened, "Linux 测试 Bot");
    await linuxBot.hover();
    await reopened.mouse.down();
    try {
      // A background roster refresh can land between pressing and releasing the button.
      const name = "Linux 刷新验收";
      const renamed = await local.context.request.patch(linux.url + `/api/workspace/hosts/${localHostId}`, { data: { name } });
      await expect(renamed).toBeOK();
      await expect(linuxBot.locator(".sidebar-agent-host")).toHaveText(name);
    } finally {
      await reopened.mouse.up();
    }
    await expect(reopened).toHaveURL(new RegExp(`${linux.conversationId}$`, "u"));
    await expect(transcript(reopened)).not.toContainText("Earlier remote history stays readable");
    await botButton(reopened, "Mac 开发 Bot").click();
    await expect(reopened).toHaveURL(new RegExp(`${savedWorkspace.id}$`, "u"));
    await expect(transcript(reopened)).toContainText("Earlier remote history stays readable");
    await expect(reopened.locator(".workspace-alert")).toHaveCount(0);
    expect(relatedReads.size).toBe(0);
    const notice = reopened.locator(".chat-dock > .chat-connection-notice");
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText("正在显示已保存的消息");
    const checkNotice = async () => {
      const pill = (await notice.boundingBox())!;
      const input = (await reopened.locator(".chat-dock > .composer").boundingBox())!;
      expect(pill.y + pill.height).toBeLessThanOrEqual(input.y);
      expect(pill.width).toBeLessThanOrEqual(input.width);
      expect(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth && parseFloat(getComputedStyle(el).borderRadius) >= 18)).toBe(true);
    };
    await checkNotice();
    await reopened.screenshot({ path: info.outputPath("offline-history-after-reopen.png") });
    const viewport = reopened.viewportSize()!;
    await reopened.setViewportSize({ width: 390, height: 844 });
    await checkNotice();
    await reopened.screenshot({ path: info.outputPath("offline-history-narrow.png") });
    await reopened.setViewportSize(viewport);

    await prompt("New remote history after reconnect");
    offline = false;
    await announce("Online history transition");
    await expect(transcript(reopened)).toContainText("New remote history after reconnect");
    await expect.poll(() => relatedReads.size).toBe(2);
    await expect(header(reopened).locator(".status-dot")).toHaveCount(0);
    await expect(reopened.locator(".chat-connection-host")).toHaveCount(0);
    await expect(header(reopened).locator(".avatar")).toHaveCSS("filter", "none");
    await expect(botButton(reopened, "Mac 开发 Bot").locator(".avatar")).toHaveCSS("filter", "none");
    await expect(reopened.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("Keep this remote draft");
    await expect(send).toBeEnabled();

    offline = true;
    await announce("Second offline history transition");
    await expect(header(reopened)).toContainText("离线");
    expect((await local.context.request.delete(linux.url + `/api/workspace/hosts/${hostId}`)).status()).toBe(204);
    await announce("Revoked offline history transition");
    await expect(reopened.getByRole("button", { name: "Mac 开发 Bot", exact: true })).toHaveCount(0);
    await reopened.goto(`${linux.url}/#chat/${encodeURIComponent(savedChat)}`);
    await reopened.reload();
    await expect(reopened.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeVisible();
    await expect(reopened.getByText("Earlier remote history stays readable", { exact: true })).toHaveCount(0);
  } finally {
    await Promise.all([remote.context.close(), local.context.close()]);
    await close();
  }
});

test("drops a settled remote approval after reconnect and restores an approval still pending", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    await expect(invite).toBeOK();
    const joined = await peer.context.request.post(linux.url + "/api/workspace/join", { data: (await invite.json()).invite });
    expect(joined.status()).toBe(204);
    const directory = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const remoteId = directory.hostId as string;
    let offline = false;
    await owner.tab.route((url) => url.pathname === "/api/workspace", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      if (offline) data.hosts = data.hosts.map((host: { id: string }) => host.id === remoteId ? { ...host, online: false } : host);
      await route.fulfill({ response, json: data });
    });
    await owner.tab.route((url) => url.pathname === `/api/workspace/hosts/${remoteId}/events`, (route) =>
      offline ? route.fulfill({ json: { reset: false, events: [] } }) : route.continue());
    // The directory can prefetch an index between pairing and the reload.
    // Exercise the uncached path independently of that background request.
    await owner.context.route(`**/api/workspace/hosts/${remoteId}/chat-cache**`,route=>route.fulfill({json:{}}));
    await owner.tab.evaluate(()=>{
      for(const key of Object.keys(localStorage))if(key.endsWith(".remoteChats.v1"))localStorage.removeItem(key);
    });
    const index = Promise.withResolvers<void>();
    const relay = `**/api/workspace/hosts/${remoteId}/relay`;
    await owner.context.route(relay, async (route) => {
      const { resource } = route.request().postDataJSON();
      if (resource.startsWith("conversations?")) await index.promise;
      await route.continue();
    });
    await owner.tab.reload();
    const deepLink = await owner.context.newPage();
    try {
      await deepLink.goto(`${mac.url}/#chat/${encodeURIComponent(workspaceItemId(remoteId, linux.conversationId))}`);
      await expect(deepLink.getByRole("status").filter({ hasText: "正在读取会话" })).toBeVisible();
      await owner.tab.getByRole("button", { name: "Linux 测试 Bot", exact: true }).click();
      await expect(owner.tab.getByRole("status").filter({ hasText: "正在读取会话" })).toBeVisible();
    } finally {
      index.resolve();
      await owner.context.unrouteAll({ behavior: "wait" });
    }
    await expect(owner.tab).toHaveURL(new RegExp(`${linux.conversationId}$`, "u"));
    await expect(deepLink.getByRole("tabpanel", { name: "Linux 测试 Bot" })).toBeVisible();
    await deepLink.close();
    const waiting = owner.tab.locator(".conversation-switcher .waiting-dot");
    const card = owner.tab.locator(".chat-approval");
    const prompt = await peer.context.request.post(linux.url + `/api/conversations/${linux.conversationId}/prompt`, {
      data: { content: "Request approval for the fixture inspection" },
    });
    expect(prompt.status()).toBe(202);
    const { runId, taskId } = await prompt.json();
    await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
    await expect(waiting).toBeVisible();
    const { events } = await (await peer.context.request.get(linux.url + `/api/tasks/${taskId}/events`)).json();
    const approval = events.find((event: { type: string }) => event.type === "approval_requested").payload.approvalId;

    async function announceHostChange(name: string) {
      const update = await owner.context.request.post(mac.url + "/api/agents", { data: { name, providerId: "simulated" } });
      await expect(update).toBeOK();
    }
    offline = true;
    await announceHostChange("Offline fixture marker");
    await expect(card.getByRole("button", { name: "批准", exact: true })).toBeDisabled();
    await expect(waiting).toHaveCount(0);
    const resolved = await peer.context.request.post(linux.url + `/api/approvals/${approval}/resolve`, { data: { approved: false } });
    await expect(resolved).toBeOK();
    await expect.poll(async () => (await (await peer.context.request.get(linux.url + `/api/runs/${runId}/trace`)).json()).run.status)
      .toBe("COMPLETED");
    const second = await peer.context.request.post(linux.url + "/api/agents", {
      data: { name: "Linux 持续审批 Bot", providerId: "simulated", greetingLanguage: "zh-CN" },
    });
    await expect(second).toBeOK();
    const { conversation: other } = await second.json();
    const otherPrompt = await peer.context.request.post(linux.url + `/api/conversations/${other.id}/prompt`, {
      data: { content: "Request approval for the second fixture inspection" },
    });
    expect(otherPrompt.status()).toBe(202);
    const otherRun = (await otherPrompt.json()).runId;
    await expect.poll(async () => (await (await peer.context.request.get(linux.url + `/api/runs/${otherRun}/trace`)).json()).run.status)
      .toBe("WAITING_APPROVAL");

    offline = false;
    await announceHostChange("Online fixture marker");
    await expect(owner.tab.locator(".transcript").getByText("The workspace inspection was declined.", { exact: false })).toBeVisible();
    await expect(card).toHaveCount(0);
    await owner.tab.getByRole("button", { name: "Linux 持续审批 Bot", exact: true }).click();
    await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
    await expect(waiting).toBeVisible();
    await owner.tab.screenshot({ path: info.outputPath("reconnected-pending-approval.png") });
    await card.getByRole("button", { name: "批准", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect(waiting).toHaveCount(0);
  } finally {
    // The final approval can trigger a workspace refresh through the page route.
    await owner.tab.unrouteAll({ behavior: "wait" });
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("waits for the target host memory preview before offering delegation approval", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  try {
    const invite = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    await expect(invite).toBeOK();
    const joined = await peer.context.request.post(linux.url + "/api/workspace/join", { data: (await invite.json()).invite });
    expect(joined.status()).toBe(204);
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    await owner.tab.route("**/api/workspace/delegations?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      for (const delegation of data.delegations) {
        delegation.approvals = delegation.approvals?.map((approval: object) => ({
          ...approval, toolName: "entra.forget_memory", summary: "Forget memory?", commandOrArgs: "",
        }));
      }
      await route.fulfill({ response, json: data });
    });
    let previewReads = 0;
    await owner.tab.route(`**/api/workspace/hosts/${hostId}/relay`, (route) => {
      const { method, resource } = route.request().postDataJSON();
      if (method !== "GET" || !/^approvals\/[^/]+\/memory$/u.test(resource)) return route.continue();
      previewReads++;
      return previewReads === 1 ? route.fulfill({ status: 503, json: { message: "Fixture preview not available" } })
        : route.fulfill({ json: { title: "测试记忆", content: "等待用户核对的内容。" } });
    });
    await owner.tab.goto(mac.url + "/#chat/" + mac.conversationId);
    await seedDelegation(owner.context.request, mac, "Linux 测试 Bot", "Request approval for the delegated fixture");
    await owner.tab.locator(".message-activity").getByRole("button", { name: "消息详情" }).click();
    const card = owner.tab.locator(".workspace-delegation .chat-approval");
    const approve = card.getByRole("button", { name: "批准", exact: true });
    await expect(card.getByRole("status")).toContainText("无法读取待遗忘的记忆");
    await expect(approve).toBeDisabled();
    await card.getByRole("button", { name: "重试", exact: true }).click();
    await expect(card.getByText("测试记忆", { exact: true })).toBeVisible();
    await expect(card.getByText("等待用户核对的内容。", { exact: true })).toBeVisible();
    await expect(approve).toBeEnabled();
    await owner.tab.screenshot({ path: info.outputPath("delegation-memory-approval.png") });
    await approve.click();
    await expect(owner.tab.locator(".workspace-delegation").getByRole("status")).toContainText("已完成");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("reports expired invitations and allows the host to generate a fresh invitation", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  try {
    const owner = await openHost(browser, mac, "devices");
    const guest = await openHost(browser, linux, "devices");
    try {
      await owner.tab.clock.install();
      await owner.tab.getByRole("button", { name: "邀请主机", exact: true }).click();
      const dialog = owner.tab.getByRole("dialog", { name: "邀请主机" });
      const generate = dialog.getByRole("button", { name: "生成邀请二维码" });
      const address = dialog.getByRole("textbox", { name: "工作区地址" });
      await address.fill(mac.url);
      await owner.tab.route("**/api/workspace/invites", (route) => route.fulfill({
        status: 503, json: { message: "暂时无法创建邀请" },
      }), { times: 1 });
      await generate.click();
      await expect(dialog.getByRole("alert")).toHaveText("暂时无法创建邀请");
      await expect(address).toHaveValue(mac.url);
      await generate.click();
      const contents = dialog.getByRole("textbox", { name: "邀请内容" });
      await expect(contents).toBeVisible();
      const first = JSON.parse(await contents.inputValue());
      const expiresIn = Date.parse(first.expiresAt) - await owner.tab.evaluate(() => Date.now());
      const downloaded = owner.tab.waitForEvent("download");
      await dialog.getByRole("link", { name: "保存二维码图片" }).click();
      expect((await downloaded).suggestedFilename()).toBe("entra-workspace-invite.png");
      await owner.tab.clock.fastForward(expiresIn + 1000);
      await expect(dialog.getByRole("alert")).toHaveText("邀请码已过期，请重新生成。");
      await owner.tab.screenshot({ path: info.outputPath("workspace-invite-expired.png") });

      await guest.tab.getByRole("button", { name: "加入工作区", exact: true }).click();
      const join = guest.tab.getByRole("dialog", { name: "加入工作区" });
      await join.getByRole("button", { name: "粘贴邀请信息登录", exact: true }).click();
      const text = join.getByRole("textbox", { name: "邀请内容" });
      const read = join.getByRole("button", { name: "读取邀请" });
      await expect(read).toBeDisabled();
      await text.fill("malformed fixture invitation");
      await read.click();
      await expect(join.getByRole("alert")).toHaveText("需要 ENTRA 的工作区邀请。");
      await text.fill(JSON.stringify({ ...first, expiresAt: new Date(Date.now() - 10_000).toISOString() }));
      await read.click();
      await expect(join.getByRole("alert")).toHaveText("邀请码已过期，请让工作区主机重新生成。");

      await owner.tab.clock.setSystemTime(Date.now());
      await generate.click();
      await expect(contents).toBeVisible();
      const renewed = JSON.parse(await contents.inputValue());
      expect(renewed.pairCode).not.toBe(first.pairCode);
      await text.fill(JSON.stringify(renewed));
      await read.click();
      await expect(join.getByText(renewed.name, { exact: true })).toBeVisible();
      const confirm = join.getByRole("button", { name: "确认加入" });
      const failures = [
        { code: "WORKSPACE_JOIN_EXPIRED", message: "邀请码无效或已过期，请让工作区主机重新生成" },
        { code: "WORKSPACE_TAILNET_DOWNLOAD", message: "无法下载或验证 Tailscale 组件" },
        { code: "WORKSPACE_TAILNET_LOGIN", message: "ENTRA 内置 Tailscale 暂未就绪" },
        { code: "WORKSPACE_TAILNET_SERVE", message: "内置 Tailscale 无法提供本机的 ENTRA 端口" },
        { code: "WORKSPACE_JOIN_REDEEM_INVALID_CODE", message: "邀请兑换失败。 邀请码无效、已过期或已使用" },
        { code: "WORKSPACE_JOIN_REDEEM_INVALID_RESPONSE", message: "邀请地址返回的内容无法识别" },
        { code: "WORKSPACE_JOIN_REDEEM_DECLINED", message: "邀请主机拒绝了请求（HTTP 503）" },
        { code: "WORKSPACE_JOIN_IDENTITY_IDENTITY_MISMATCH", message: "服务器身份与邀请不符" },
        { code: "WORKSPACE_JOIN_UNKNOWN", message: "Fixture join failure" },
        { code: "WORKSPACE_JOIN_IDENTITY_REFUSED", message: "主机身份校验失败。 目标端口拒绝连接", canSwitchTailnet: true },
      ];
      for (const { code, message, canSwitchTailnet } of failures) {
        await guest.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({
          status: 202, json: { id: randomUUID(), phase: "failed", canSwitchTailnet, failure: { status: 503, code, message: "Fixture join failure" } },
        }), { times: 1 });
        await confirm.click();
        await expect(join.getByRole("alert")).toContainText(message);
      }
      const signIn = join.getByRole("button", { name: "重新登录 Tailscale" });
      await expect(signIn).toBeVisible();
      await expect(join.getByRole("alert")).toContainText("请确认 Tailscale 登录时选中了邀请主机所在的 Tailnet");
      const id = randomUUID();
      await guest.tab.route("**/api/workspace/join/attempts", (route) => {
        expect(route.request().postDataJSON()).toMatchObject({ switchTailnet: true });
        return route.fulfill({ status: 202, json: { id, phase: "preparing_tailnet" } });
      }, { times: 1 });
      let cancelAttempts = 0;
      const steps = [
        { phase: "preparing_tailnet", step: "starting" },
        { phase: "preparing_tailnet", step: "connecting" },
        { phase: "checking", step: "identity" },
      ];
      await guest.tab.route(`**/api/workspace/join/attempts/${id}`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { id, ...(steps.shift() ?? { phase: "approval" }) } });
        if (++cancelAttempts === 1) return route.fulfill({ status: 503, json: { message: "暂时无法取消加入" } });
        return route.fulfill({ status: 204 });
      });
      await signIn.click();
      await expect(join.getByRole("status")).toHaveText("正在准备 ENTRA 内置 Tailscale…");
      await expect(join.getByRole("status")).toContainText("正在启动 ENTRA 内置 Tailscale");
      await expect(join.getByRole("status")).toContainText("正在连接 Tailnet");
      await expect(join.getByRole("status")).toContainText("正在校验邀请主机身份");
      await expect(join.getByRole("status")).toContainText("正在等待 Tailnet 管理员批准这台电脑");
      const cancel = join.getByRole("button", { name: "取消加入" });
      await cancel.click();
      await expect(join.getByRole("alert")).toHaveText("暂时无法取消加入");
      await cancel.click();
      await expect(join).toBeHidden();
      expect(cancelAttempts).toBe(2);

      await guest.tab.getByRole("button", { name: "加入工作区", exact: true }).click();
      await join.getByRole("button", { name: "粘贴邀请信息登录", exact: true }).click();
      await text.fill(JSON.stringify(renewed));
      await read.click();
      const delayedId = randomUUID();
      const delivered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await guest.tab.route("**/api/workspace/join/attempts", async (route) => {
        delivered.resolve();
        await release.promise;
        await route.fulfill({ status: 202, json: { id: delayedId, phase: "checking" } });
      }, { times: 1 });
      await guest.tab.route(`**/api/workspace/join/attempts/${delayedId}`, (route) => route.fulfill({ status: 204 }));
      const discarded = guest.tab.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith(delayedId));
      try {
        await confirm.click();
        await delivered.promise;
        await cancel.click();
        await expect(join).toBeHidden();
      } finally { release.resolve(); }
      await discarded;
      await expect(join).toBeHidden();

      await guest.tab.getByRole("button", { name: "加入工作区", exact: true }).click();
      await join.getByRole("button", { name: "粘贴邀请信息登录", exact: true }).click();
      await text.fill(JSON.stringify(renewed));
      await read.click();
      await guest.tab.route("**/api/workspace/join/attempts", (route) => route.fulfill({ status: 404 }), { times: 1 });
      const fallback = guest.tab.waitForResponse((response) => response.url().endsWith("/api/workspace/join"));
      await confirm.click();
      expect((await fallback).status()).toBe(204);
      await expect(join).toBeHidden();
      await expect(guest.tab.locator(".workspace-host-list")).toContainText(renewed.name);
    } finally {
      await Promise.all([owner.context.close(), guest.context.close()]);
    }
  } finally {
    await close();
  }
});

test("retries a failed follow-up and restarts a cancelled task from the two-Bot chat", async ({ browser }, info) => {
  test.setTimeout(45_000);
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  try {
    const owner = await openHost(browser, mac);
    const peer = await openHost(browser, linux);
    const tab = peer.tab;
    const button = (name: string) => tab.getByRole("button", { name, exact: true });
    try {
      const invited = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
      await expect(invited).toBeOK();
      const paired = await peer.context.request.post(linux.url + "/api/workspace/join", { data: (await invited.json()).invite });
      expect(paired.status()).toBe(204);
      await button("Mac 开发 Bot").click();

      const brief = "Review the handover after approval";
      await seedDelegation(owner.context.request, mac, "Linux 测试 Bot", brief);
      await tab.getByRole("button", { name: /已发消息给.*Linux 测试 Bot/u }).click();
      const exchange = tab.getByRole("region", { name: "Bot 私聊记录" });
      await expect(exchange).toContainText(brief);
      await expect(exchange.locator(".workspace-delegation")).toHaveCount(0);
      await tab.getByRole("button", { name: "关闭聊天" }).click();
      await expect(tab.locator(".transcript summary").filter({ hasText: "委派任务" })).toHaveCount(0);
      const details = tab.locator(".message-activity").filter({ hasText: "已发消息给" }).getByRole("button", { name: "消息详情" });
      await details.press("Enter");
      await expect(details).toHaveAttribute("aria-expanded", "true");
      const card = tab.locator(".workspace-delegation");
      await expect(card.getByRole("status")).toContainText("等待审批");
      const peerEvents = (url: URL) => /^\/api\/workspace\/hosts\/[^/]+\/events$/u.test(url.pathname);
      let resetSent = false;
      const refresh = tab.waitForResponse((response) => resetSent && response.url().endsWith("/relay") &&
        response.request().postDataJSON()?.resource?.includes("&cursor=1"));
      await tab.route(peerEvents, (route) => {
        resetSent = true;
        return route.fulfill({ json: { reset: true, events: [] } });
      }, { times: 1 });
      expect((await refresh).ok()).toBe(true);
      await expect(card.getByRole("status")).toContainText("等待审批");
      await card.getByRole("button", { name: "补充说明" }).click();
      const send = card.getByRole("button", { name: "发送补充" });
      await expect(send).toBeDisabled();
      const note = "Include the latest summary in the handover.";
      const editor = card.getByRole("textbox", { name: "补充说明" });
      await editor.fill(note);
      let failed = false;
      await tab.route("**/api/workspace/hosts/*/relay", (route) => {
        const request = route.request().postDataJSON();
        if (failed || !request.resource?.endsWith("/follow-up") || request.method !== "POST") return route.continue();
        failed = true;
        return route.fulfill({ status: 503, json: { message: "对端暂时无法接收补充" } });
      });
      await send.click();
      await expect(card.getByRole("alert")).toBeVisible();
      await expect(editor).toHaveValue(note);
      const followUp = tab.waitForResponse((response) => response.url().endsWith("/relay") &&
        response.request().postDataJSON()?.resource?.endsWith("/follow-up"));
      await send.click();
      expect((await followUp).ok()).toBe(true);
      await expect(send).toBeHidden();

      await card.getByRole("button", { name: "取消任务" }).click();
      await expect(card.getByRole("status")).toContainText("已取消", { timeout: 12_000 });
      await expect(card.getByRole("button", { name: "补充说明" })).toBeHidden();
      await card.getByRole("button", { name: "重试" }).click();
      await expect(card.getByRole("status")).toContainText("等待审批", { timeout: 12_000 });
      await card.getByRole("button", { name: "拒绝" }).click();
      await expect(card.getByRole("status")).toContainText("已完成", { timeout: 12_000 });
      await tab.screenshot({ path: info.outputPath("workspace-delegation-retried.png") });
    } finally {
      await Promise.all([owner.context.close(), peer.context.close()]);
    }
  } finally {
    await close();
  }
});

test("keeps remote profile editors usable during slow saves and failed requests", async ({ browser }, info) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  try {
    const owner = await openHost(browser, mac);
    const { context, tab } = await openHost(browser, linux);
    const invitation = await owner.context.request.post(mac.url + "/api/workspace/invites", { data: { endpoint: mac.url } });
    expect(invitation.status()).toBe(201);
    const joined = await context.request.post(linux.url + "/api/workspace/join", { data: (await invitation.json()).invite });
    expect(joined.status()).toBe(204);
    const macBot = tab.getByRole("button", { name: "Mac 开发 Bot", exact: true });
    const indexStarted = Promise.withResolvers<void>();
    const releaseIndex = Promise.withResolvers<void>();
    const relayPattern = "**/api/workspace/hosts/*/relay";
    await tab.route(relayPattern, async (route) => {
      const request = route.request().postDataJSON();
      if (request.method === "GET" && request.resource.startsWith("conversations?")) {
        indexStarted.resolve();
        await releaseIndex.promise;
      }
      await route.continue();
    });
    try {
      await tab.reload();
      await indexStarted.promise;
      await expect(macBot).toBeVisible();
      await expect(tab.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeEnabled();
      await tab.screenshot({ path: info.outputPath("workspace-while-remote-index-loads.png") });
    } finally {
      releaseIndex.resolve();
    }
    await macBot.click();
    await tab.getByRole("button", { name: "查看助手资料：Mac 开发 Bot", exact: true }).click();
    const details = tab.getByRole("complementary", { name: "助手资料" });
    await expect(details.locator(".context-host")).toContainText("Mac fixture");
    const editName = details.getByRole("button", { name: "修改助手名称" });
    const name = details.getByRole("textbox", { name: "助手名称" });
    await expect(details.getByRole("button", { name: "修改描述" })).toHaveCount(0);
    const editAvatar = details.getByRole("button", { name: "编辑助手形象" });
    const avatar = details.getByRole("region", { name: "编辑助手形象" });
    const save = avatar.getByRole("button", { name: "保存", exact: true });
    const cat = avatar.getByRole("button", { name: "猫头", exact: true });

    const releaseName = Promise.withResolvers<void>();
    const nameRequest = Promise.withResolvers<void>();
    const releaseAvatar = Promise.withResolvers<void>();
    const avatarRequest = Promise.withResolvers<void>();
    let avatarAttempts = 0;
    await tab.route(relayPattern, async (route) => {
      const request = route.request().postDataJSON();
      if (request.method !== "PATCH" || !/^agents\/[\w-]+$/u.test(request.resource)) return route.continue();
      if (request.body.name === "延迟的名称") {
        nameRequest.resolve();
        await releaseName.promise;
        return route.fulfill({ status: 503, json: { message: "远端名称保存超时" } });
      }
      if (request.body.avatarDesign && ++avatarAttempts === 1) {
        return route.fulfill({ status: 503, json: { message: "远端头像暂时无法保存" } });
      }
      if (request.body.avatarDesign) {
        avatarRequest.resolve();
        await releaseAvatar.promise;
      }
      return route.continue();
    });

    try {
      await tab.evaluate(() => {
        const focus = HTMLElement.prototype.focus;
        let firstNameFocus = true;
        HTMLElement.prototype.focus = function (options) {
          if (firstNameFocus && this.getAttribute("aria-label") === "助手名称") {
            firstNameFocus = false;
            return;
          }
          focus.call(this, options);
        };
      });
      const retryFocus = tab.waitForRequest((request) => request.url().endsWith("/api/workspace/diagnostics/profile-editor") &&
        request.postDataJSON()?.phase === "focus_retried");
      await editName.click();
      await expect(name).toBeFocused();
      expect((await retryFocus).postDataJSON()).toMatchObject({ field: "name", focused: true });
      await name.fill("延迟的名称");
      await name.press("Enter");
      await nameRequest.promise;
      await name.press("Escape");
      await expect(name).toBeHidden();
      await expect(editName).toBeFocused();
      const avatarOpened = tab.waitForResponse((response) => {
        if (!response.url().endsWith("/api/workspace/diagnostics/profile-editor")) return false;
        const data = response.request().postDataJSON();
        return data?.field === "avatar" && data.phase === "opened";
      });
      await editAvatar.click();
      await expect(avatar).toBeVisible();
      const openedDiagnostic = await avatarOpened;
      expect(openedDiagnostic.status()).toBe(204);
      expect(openedDiagnostic.request().postDataJSON()).toMatchObject({ focused: true, visible: true });
      releaseName.resolve();
      await expect(avatar).toBeVisible();
      await cat.click();
      await save.click();
      await expect(avatar.getByRole("alert")).toHaveText("远端头像暂时无法保存");
      await expect(cat).toHaveAttribute("aria-pressed", "true");
      await expect(save).toBeEnabled();
      await save.click();
      await avatarRequest.promise;
      await tab.screenshot({ path: info.outputPath("remote-avatar-saving.png") });
      await tab.keyboard.press("Escape");
      await expect(avatar).toBeHidden();
      await expect(editAvatar).toBeFocused();
      await editAvatar.click();
      await expect(avatar).toBeVisible();
      releaseAvatar.resolve();
      await expect(macBot.locator(".avatar")).toHaveAttribute("data-shape", "cat");
      await expect(avatar).toBeVisible();
      await avatar.getByRole("button", { name: "取消", exact: true }).click();
      await expect(avatar).toBeHidden();
      await details.getByRole("button", { name: "附件", exact: true }).click();
      await expect(details.getByText("暂无附件")).toBeVisible();
      await details.getByRole("button", { name: "信息", exact: true }).click();

      const releaseRefresh = Promise.withResolvers<void>();
      let refreshing = false;
      await tab.route((url) => url.pathname === "/api/workspace", async (route) => {
        if (refreshing) await releaseRefresh.promise;
        return route.continue();
      });
      try {
        await editName.click();
        await name.fill("Mac 资料管家");
        refreshing = true;
        await name.press("Enter");
        await expect(name).toBeHidden();
        await expect(details.getByRole("heading", { name: "Mac 资料管家", exact: true })).toBeVisible();
      } finally { releaseRefresh.resolve(); }
      const { agents } = await (await owner.context.request.get(mac.url + "/api/agents")).json();
      expect(agents).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Mac 资料管家", avatarDesign: expect.objectContaining({ shape: "cat" }) })]));
      const hiddenStyle = await tab.addStyleTag({ content: ".context-avatar-editor { visibility: hidden }" });
      const invisibleEditorOpened = tab.waitForRequest((request) => request.url().endsWith("/api/workspace/diagnostics/profile-editor") &&
        request.postDataJSON()?.field === "avatar" && request.postDataJSON()?.phase === "opened");
      await editAvatar.click();
      await expect(editAvatar).toHaveAttribute("aria-expanded", "true");
      expect((await invisibleEditorOpened).postDataJSON()).toMatchObject({ focused: false, visible: false });
      const avatarClosed = tab.waitForRequest((request) => request.url().endsWith("/api/workspace/diagnostics/profile-editor") &&
        request.postDataJSON()?.field === "avatar" && request.postDataJSON()?.phase === "closed");
      const attachments = details.getByRole("button", { name: "附件", exact: true });
      await attachments.click();
      await expect(details.getByText("暂无附件")).toBeVisible();
      await expect(details.locator(".context-avatar-editor")).toHaveCount(0);
      expect((await avatarClosed).postDataJSON()).toMatchObject({ focused: false, visible: false });
      await hiddenStyle.evaluate((style) => { style.parentNode?.removeChild(style); });
      await details.getByRole("button", { name: "信息", exact: true }).click();
      await editName.click();
      await expect(name).toBeFocused();
      await name.press("Escape");
      await details.getByRole("button", { name: "收起助手资料" }).click();
      await expect(details).toBeHidden();
      await tab.getByRole("button", { name: "Linux 测试 Bot", exact: true }).click();
      await expect(tab.getByRole("textbox", { name: "消息", exact: true })).toBeEditable();
    } finally {
      releaseName.resolve();
      releaseAvatar.resolve();
    }
    await Promise.all([owner.context.close(), context.close()]);
  } finally { await close(); }
});

test("开屏期间已连接事件流并从配对主机取回会话", { tag: "@launch" }, async ({ page, request }) => {
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture();
  try {
    await expect(await request.post(linux.url + "/api/auth/session", { data: { token: linux.token } })).toBeOK();
    await expect(await page.request.post(mac.url + "/api/auth/session", { data: { token: mac.token } })).toBeOK();
    const invite = await request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    const joined = await page.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite });
    await expect(joined).toBeOK();
    const { hostId } = await (await request.get(linux.url + "/api/workspace")).json();

    await page.setViewportSize({ width: 480, height: 360 });
    const [remote] = await Promise.all([
      page.waitForResponse((res) => res.url() === mac.url + "/api/workspace/hosts/" + hostId + "/relay"
        && res.request().postDataJSON().resource.startsWith("conversations?")),
      page.waitForEvent("websocket", { predicate: (socket) => new URL(socket.url()).pathname === "/ws" }),
      page.goto(mac.url + "/#chat"),
    ]);
    expect(remote.ok()).toBe(true);
    expect((await remote.json()).conversations).toContainEqual(expect.objectContaining({ id: linux.conversationId }));
    await expect(page.locator(".entra-launch canvas")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".entra-launch")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeVisible();
  } finally {
    await close();
  }
});

test("pages remote history, keeps main chat process details unloaded and restores SQLite snapshots", async ({ browser }, info) => {
  const { hosts: [mac, linux], service, close } = await startPairedWorkspaceFixture("--history-pages");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  const { tab } = owner;
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    const joined = await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite });
    expect(joined.status()).toBe(204);
    const path = "conversations/" + linux.conversationId;
    const prompt = await peer.context.request.post(linux.url + "/api/" + path + "/prompt", { data: { content: "Inspect this fixture" } });
    const { runId } = await prompt.json();
    await expect.poll(async () => (await (await peer.context.request.get(linux.url + "/api/runs/" + runId + "/trace")).json()).run.status).toBe("COMPLETED");
    const log: string[] = [];
    tab.on("request", req => { if (req.url().endsWith("/relay")) log.push(req.postDataJSON().resource); });
    await tab.reload();
    const remote = tab.getByRole("button", { name: "Linux 测试 Bot", exact: true });
    const first = tab.waitForResponse(r => r.url().endsWith("/relay") && r.request().postDataJSON().resource.startsWith(path + "/messages?"));
    await remote.click();
    const page = await (await first).json();
    expect(page.messages.length).toBe(30);
    expect(page.messages.every((m: { traceSteps: unknown[] }) => !m.traceSteps.length)).toBe(true);
    expect(Object.keys(page.traceRefs).length).toBeGreaterThan(0);
    const feed = tab.locator(".transcript");
    await expect(feed).toContainText("History row 65");
    await expect(feed).not.toContainText("History row 01");
    expect(log.some(resource => resource.includes("/trace?version="))).toBe(false);
    const traceRow = page.messages.find((m: { id: string }) => page.traceRefs[m.id]);
    const checkMain = async () => {
      const row = feed.locator('[data-message-id$="' + traceRow.id + '"]').first();
      await expect(row).toBeVisible();
      await expect(feed.locator(".run-process")).toHaveCount(0);
      expect(log.some(resource => resource.includes("/trace?version="))).toBe(false);
    };
    await checkMain();
    const older = feed.getByRole("button", { name: "查看更早消息" });
    // A wheel gesture can cross both boundaries before the next click. Hold
    // the first boundary with a bad page and verify explicit recovery.
    let invalidPage = true;
    await tab.route("**/relay", async route => {
      const { resource } = route.request().postDataJSON();
      if (invalidPage && resource.startsWith(path + "/messages?") && resource.includes("before=")) {
        invalidPage = false;
        return route.fulfill({ json: { messages: [], pageStart: 0 } });
      }
      return route.continue();
    });
    await feed.hover();
    await tab.mouse.wheel(0, -10000);
    const retry = feed.getByRole("button", { name: "读取失败，重试" });
    await expect(retry).toBeVisible();
    await expect(feed).not.toContainText("History row 20");
    await retry.click();
    await expect(feed).toContainText("History row 20");
    await feed.evaluate(element => element.querySelector<HTMLButtonElement>(".earlier-messages")?.click());
    await expect(feed.getByText("History row 01", { exact: true })).toHaveCount(1);
    await expect(older).toBeHidden();
    await tab.screenshot({ path: info.outputPath("older-remote-history.png") });
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const cache = await owner.context.request.get(mac.url + "/api/workspace/hosts/" + hostId + "/chat-cache?conversation=" + linux.conversationId);
    expect((await cache.json()).cached.messages).toHaveLength(30);
    await tab.evaluate(() => {
      for (const key of Object.keys(localStorage)) if (key.endsWith(".remoteChats.v1")) localStorage.removeItem(key);
    });
    service.send("stop-second");
    await expect.poll(async () => {
      const response = await owner.context.request.get(mac.url + "/api/workspace?cached=1");
      return (await response.json()).hosts.find((host: { id: string }) => host.id === hostId)?.online;
    }).toBe(false);
    await tab.reload();
    await expect(feed).toContainText("History row 65");
    await expect(tab.getByText("正在显示已保存的消息")).toBeVisible();
    await checkMain();
    await older.click();
    await expect(feed).toContainText("History row 20");
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("configures remote memory runtime from another host without leaking local candidates", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-memory");
  const owner = await openHost(browser, mac), peer = await openHost(browser, linux);
  try {
    const invite = await peer.context.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    await expect(invite).toBeOK();
    expect((await owner.context.request.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
    const { hostId } = await (await peer.context.request.get(linux.url + "/api/workspace")).json();
    const tab = owner.tab;
    await tab.reload();
    await expect(tab.getByRole("button", { name: "Linux 测试 Bot", exact: true })).toBeVisible();

    await tab.getByRole("button", { name: "新建", exact: true }).click();
    await tab.getByRole("button", { name: "新建助手", exact: true }).click();
    const form = tab.getByRole("dialog", { name: "新建助手" });
    await form.getByRole("textbox", { name: "助手名称" }).fill("远端记忆验收");

    // Local host (Mac fixture) does not support memory runtimes.
    const localMem = form.getByRole("button", { name: "记忆整理模型", exact: true });
    await expect(localMem).toContainText("当前平台不支持");
    await localMem.click();
    await expect(form.locator(".memory-runtime-status-panel")).toContainText("暂不支持隔离后台记忆整理");

    // Switching to Linux host lists only Linux host's memory runtime candidates.
    await form.getByRole("combobox", { name: "所在主机" }).click();
    await tab.getByRole("option", { name: "Linux fixture", exact: true }).click();
    await form.getByRole("button", { name: "运行时和模型" }).click();
    await form.getByRole("button", { name: "Codex Deep", exact: true }).click();
    await form.getByRole("button", { name: "新工作区默认模型", exact: true }).click();
    await form.getByRole("button", { name: "Codex Fast", exact: true }).click();
    const memTrigger = form.getByRole("button", { name: "记忆整理模型", exact: true });
    await memTrigger.click();
    await form.locator(".runtime-picker-panel").getByRole("button", { name: "Codex Fast", exact: true }).click();
    await expect(memTrigger).toContainText("Codex Fast");
    await tab.screenshot({ path: info.outputPath("remote-create-memory-picker.png"), animations: "disabled" });

    await form.getByRole("button", { name: "创建助手", exact: true }).click();
    await expect(form).toBeHidden();

    // Verify all 3 models persisted on Host 1 (Linux fixture) and NOT on Host 0.
    const readPeerBot = async () =>
      (await (await peer.context.request.get(linux.url + "/api/agents")).json()).agents
        .find((a: { name: string }) => a.name === "远端记忆验收");
    await expect.poll(readPeerBot).toMatchObject({
      providerId: "codex-app-server",
      modelName: "codex-deep",
      workspaceRuntime: { providerId: "codex-app-server", modelName: "codex-fast" },
      memoryRuntime: { providerId: "codex-app-server", modelName: "codex-fast" },
    });

    // Open remote Bot details from Host 0, switch A -> B -> Off, verifying Host 1 matches each step.
    const relay = `**/api/workspace/hosts/${hostId}/relay`;
    await tab.getByRole("button", { name: "查看助手资料：远端记忆验收" }).click();
    const details = tab.getByRole("complementary", { name: "助手资料" });
    const memRow = details.getByRole("button", { name: "记忆整理模型", exact: true });
    await expect(memRow).toContainText("Codex Fast");
    await memRow.click();
    const popup = tab.getByRole("dialog", { name: "记忆整理模型" });
    await popup.getByRole("button", { name: "Codex Deep", exact: true }).click();
    await popup.getByRole("slider", { name: "推理强度" }).press("End");
    await tab.route(relay, (route) => {
      const req = route.request().postDataJSON();
      if (req.method !== "PATCH" || !req.resource.endsWith("/memory-runtime")) return route.fallback();
      return route.fulfill({ status: 503, json: { message: "The target host is offline" } });
    });
    await popup.getByRole("button", { name: "应用", exact: true }).click();
    await expect(popup.getByRole("alert")).toContainText("目标主机离线，原配置已保留");
    await tab.unroute(relay);
    await popup.getByRole("button", { name: "应用", exact: true }).click();
    await expect(popup).toBeHidden();
    await expect(memRow).toContainText(/Codex Deep.*高/);
    await expect.poll(readPeerBot).toMatchObject({
      modelName: "codex-deep",
      workspaceRuntime: { providerId: "codex-app-server", modelName: "codex-fast" },
      memoryRuntime: { providerId: "codex-app-server", modelName: "codex-deep", reasoningEffort: "high" },
    });

    // Simulate admin denied, unsupported older daemon, and offline host: never leak local candidates and preserve saved value.
    let mode: "none" | "forbidden" | "old_daemon" = "forbidden";
    await tab.route(relay, (route) => {
      const req = route.request().postDataJSON();
      if (mode === "none" || req.resource !== "memory-runtimes") return route.fallback();
      return route.fulfill({
        status: 403,
        json: { message: mode === "forbidden" ? "Admin credentials required" : "This operation is outside the workspace connection" },
      });
    });
    await tab.reload();
    await expect(memRow).toContainText(/codex-deep.*高.*无管理权限/);
    await memRow.click();
    await expect(popup.locator(".memory-runtime-saved")).toContainText("已保留");
    await popup.getByRole("button", { name: "取消", exact: true }).click();

    mode = "old_daemon";
    await tab.reload();
    await expect(memRow).toContainText(/codex-deep.*高.*目标主机不支持/);
    await tab.unroute(relay);

    await tab.route("**/api/workspace?cached=1", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const target = data.hosts.find((h: { id: string }) => h.id === hostId);
      if (target) target.online = false;
      return route.fulfill({ response, json: data });
    });
    await tab.reload();
    await expect(memRow).toContainText(/codex-deep.*高.*主机离线/);
    await tab.unroute("**/api/workspace?cached=1");

    await tab.reload();
    await expect(memRow).toContainText(/Codex Deep.*高/);
    await memRow.click();
    await popup.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(popup).toBeHidden();
    await expect(memRow).toContainText("关闭");
    await expect.poll(readPeerBot).toMatchObject({
      modelName: "codex-deep",
      workspaceRuntime: { providerId: "codex-app-server", modelName: "codex-fast" },
      memoryRuntime: null,
    });
  } finally {
    await Promise.allSettled([owner.context.close(), peer.context.close()]);
    await close();
  }
});
