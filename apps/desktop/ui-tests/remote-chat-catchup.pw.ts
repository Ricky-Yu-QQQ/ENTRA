import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, returningTab, test } from "./fixtures.js";

type Host = { dataDir: string; url: string; token: string; conversationId: string };
type RelayBody = { method: string; resource: string; body?: unknown };
type TimingEntry = {
  scenario: string;
  event: string;
  ms: number;
  detail?: string;
};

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
    return { hosts, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function openHost(browser: Browser, host: Host, viewport = { width: 1100, height: 880 }) {
  const context = await browser.newContext({ viewport, locale: "zh-CN" });
  try {
    await context.addInitScript(returningTab);
    const response = await context.request.post(host.url + "/api/auth/session", { data: { token: host.token } });
    expect(response.status()).toBe(204);
    const tab = await context.newPage();
    await tab.goto(host.url + "/#chat");
    return { context, tab };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function pairHosts(ownerRequest: APIRequestContext, peerRequest: APIRequestContext, mac: Host, linux: Host) {
  const invite = await peerRequest.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
  await expect(invite).toBeOK();
  expect((await ownerRequest.post(mac.url + "/api/workspace/join", { data: (await invite.json()).invite })).status()).toBe(204);
  const { hostId } = await (await peerRequest.get(linux.url + "/api/workspace")).json() as { hostId: string };
  return hostId;
}

async function seedCompletedReply(request: APIRequestContext, host: Host, reply: string) {
  const response = await request.post(host.url + `/api/conversations/${host.conversationId}/prompt`, {
    data: { content: `Fixture reply: ${reply}` },
  });
  expect(response.status()).toBe(202);
  const { runId } = await response.json() as { runId: string };
  await expect.poll(async () => {
    const trace = await request.get(host.url + `/api/runs/${runId}/trace`);
    return (await trace.json() as { run?: { status?: string } }).run?.status;
  }).toBe("COMPLETED");
}

async function readServerHistory(request: APIRequestContext, host: Host) {
  const response = await request.get(
    host.url + `/api/conversations/${host.conversationId}/messages?replyParts=1&limit=30&historyVersion=0`,
  );
  await expect(response).toBeOK();
  return await response.json() as {
    historyVersion: string;
    from: number;
    pageStart: number;
    messages: Array<{ id: string; conversationId: string; seq?: number; content: string }>;
    replyParts: Record<string, string[]>;
    replyPositions: Record<string, unknown>;
    traceRefs: Record<string, unknown>;
    promptFailures: Record<string, string>;
  };
}

function previewSeq(indexJson: { previews?: Record<string, { seq?: number }>; replySeqs?: Record<string, number> }, conversationId: string) {
  return Math.max(indexJson.previews?.[conversationId]?.seq ?? 0, indexJson.replySeqs?.[conversationId] ?? 0);
}

async function setVisibility(tab: Page, hidden: boolean) {
  await tab.evaluate((isHidden) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => isHidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (isHidden ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function waitForDomText(tab: Page, selector: string, needle: string) {
  return tab.evaluate(({ selector, needle }) => new Promise<number>((resolve, reject) => {
    const check = () => {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (node.textContent?.includes(needle)) {
          resolve(Date.now());
          return true;
        }
      }
      return false;
    };
    if (check()) return;
    const observer = new MutationObserver(() => {
      if (check()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timed out waiting for ${selector} to include ${needle}`));
    }, 15_000);
  }), { selector, needle });
}

const remotePreviewSelector = 'button[aria-label="Linux 测试 Bot"] .sidebar-agent-preview';
const savedAssistantSelector = ".transcript article.message-turn.assistant[data-message-id]";

test("auto-catches up stale HTTP 200 remote snapshots incrementally, guards regressions, and stops once synced", async ({ browser }) => {
  test.setTimeout(60_000);
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  const timings: TimingEntry[] = [];
  let scenario = "baseline";
  let t0 = Date.now();
  const mark = (event: string, detail?: string, at = Date.now()) => {
    timings.push({ scenario, event, ms: at - t0, ...(detail ? { detail } : {}) });
  };
  try {
    const hostId = await pairHosts(owner.context.request, peer.context.request, mac, linux);
    await seedCompletedReply(peer.context.request, linux, "基线消息 A");
    const historyA = await readServerHistory(peer.context.request, linux);

    const { tab } = owner;
    await tab.reload();
    const remoteButton = tab.getByRole("button", { name: "Linux 测试 Bot", exact: true });
    const transcript = tab.locator(".transcript");
    await remoteButton.click();
    await expect(transcript).toContainText("基线消息 A");

    const requestedResources: string[] = [];
    let staleRemaining = 0;
    let partialOnce: typeof historyA | undefined;
    let mismatchOnce = false;
    let regressiveOnce = false;
    await tab.route(`**/api/workspace/hosts/${hostId}/relay`, async (route) => {
      const payload = route.request().postDataJSON() as RelayBody;
      if (payload.method === "GET" && payload.resource.startsWith("conversations?")) {
        const response = await route.fetch();
        const body = await response.json() as { previews?: Record<string, { seq?: number }>; replySeqs?: Record<string, number> };
        mark("index-response", `seq=${previewSeq(body, linux.conversationId)}`);
        await route.fulfill({ response, json: body });
        return;
      }
      if (payload.method !== "GET" || !payload.resource.startsWith(`conversations/${linux.conversationId}/messages`)) {
        return route.continue();
      }
      requestedResources.push(payload.resource);
      mark("history-request", payload.resource);
      if (mismatchOnce) {
        mismatchOnce = false;
        mark("history-response", "200 cross-conversation");
        return route.fulfill({
          json: {
            ...historyA,
            from: 0,
            messages: historyA.messages.map((message) => ({ ...message, conversationId: "other-conversation" })),
          },
        });
      }
      if (regressiveOnce) {
        regressiveOnce = false;
        mark("history-response", "200 lower-seq");
        return route.fulfill({
          json: { ...historyA, from: 0, messages: historyA.messages.slice(0, 1) },
        });
      }
      if (staleRemaining > 0) {
        staleRemaining--;
        mark("history-response", `200 stale-A (remaining=${staleRemaining})`);
        return route.fulfill({ json: { ...historyA, from: 0 } });
      }
      if (partialOnce) {
        const snapshot = partialOnce;
        partialOnce = undefined;
        mark("history-response", "200 partial-B");
        return route.fulfill({ json: { ...snapshot, from: 0 } });
      }
      const response = await route.fetch();
      mark("history-response", `200 live (${response.status()})`);
      await route.fulfill({ response });
    });

    // Scenario 1: cross-conversation + lower-seq regression + 2x stale HTTP 200 -> auto catch-up to B -> stop.
    scenario = "stale-200-catchup";
    requestedResources.length = 0;
    mismatchOnce = true;
    regressiveOnce = true;
    staleRemaining = 2;
    t0 = Date.now();
    const sidebarB = waitForDomText(tab, remotePreviewSelector, "远端新消息 B");
    const transcriptB = waitForDomText(tab, savedAssistantSelector, "远端新消息 B");
    await seedCompletedReply(peer.context.request, linux, "远端新消息 B");
    mark("sidebar-dom", "B visible", await sidebarB);
    await expect(tab.locator(savedAssistantSelector).filter({ hasText: "基线消息 A" })).toHaveCount(1);
    mark("transcript-dom", "B visible", await transcriptB);
    expect(requestedResources.length).toBeGreaterThanOrEqual(5);
    expect(requestedResources.slice(0, 5).every((resource) => resource.includes(`historyVersion=${historyA.historyVersion}&limit=30`))).toBe(true);
    expect(requestedResources.some((resource) => resource.includes("historyVersion=0"))).toBe(false);

    // Let any trailing 1s pollHosts() event settle before asserting catch-up stops completely.
    await tab.waitForTimeout(1_100);
    const countAfterB = requestedResources.length;
    await tab.waitForTimeout(1_200);
    expect(requestedResources.length).toBe(countAfterB);
    await expect(tab.locator(savedAssistantSelector).filter({ hasText: "基线消息 A" })).toHaveCount(1);
    await expect(tab.locator(savedAssistantSelector).filter({ hasText: "远端新消息 B" })).toHaveCount(1);
    mark("idle-check", `no extra requests (${requestedResources.length - countAfterB})`);

    // Scenario 2: partial advance (B -> C) continues catch-up until C arrives.
    const historyB = await readServerHistory(peer.context.request, linux);
    scenario = "partial-advance-catchup";
    requestedResources.length = 0;
    partialOnce = historyB;
    t0 = Date.now();
    const sidebarC = waitForDomText(tab, remotePreviewSelector, "远端后续消息 C");
    const transcriptC = waitForDomText(tab, savedAssistantSelector, "远端后续消息 C");
    await seedCompletedReply(peer.context.request, linux, "远端后续消息 C");
    mark("sidebar-dom", "C visible", await sidebarC);
    mark("transcript-dom", "C visible", await transcriptC);
    expect(requestedResources.length).toBeGreaterThanOrEqual(2);
    // Let any trailing 1s pollHosts() event settle before asserting catch-up stops completely.
    await tab.waitForTimeout(1_100);
    const countAfterC = requestedResources.length;
    await tab.waitForTimeout(1_200);
    expect(requestedResources.length).toBe(countAfterC);

    console.info("DESKTOP_CATCHUP_TIMINGS", JSON.stringify(timings));
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("revalidates remote chats on foreground visibilitychange, in-flight stale reads, slow 800ms, 503 recovery, and reconnect", async ({ browser }) => {
  test.setTimeout(90_000);
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac);
  const peer = await openHost(browser, linux);
  const timings: TimingEntry[] = [];
  let scenario = "baseline";
  let t0 = Date.now();
  const mark = (event: string, detail?: string, at = Date.now()) => {
    timings.push({ scenario, event, ms: at - t0, ...(detail ? { detail } : {}) });
  };
  const heldStarted = Promise.withResolvers<void>();
  const releaseHeld = Promise.withResolvers<void>();
  try {
    const hostId = await pairHosts(owner.context.request, peer.context.request, mac, linux);
    await seedCompletedReply(peer.context.request, linux, "恢复基线 A");
    let baseline = await readServerHistory(peer.context.request, linux);

    const { tab } = owner;
    let simulateOffline = false;
    await tab.route((url) => url.pathname === "/api/workspace", async (route) => {
      const response = await route.fetch();
      const data = await response.json() as { hosts: Array<{ id: string; online: boolean }> };
      if (simulateOffline) data.hosts.find((host) => host.id === hostId)!.online = false;
      await route.fulfill({ response, json: data });
    });

    await tab.reload();
    const remoteButton = tab.getByRole("button", { name: "Linux 测试 Bot", exact: true });
    const localButton = tab.getByRole("button", { name: "Mac 开发 Bot", exact: true });
    const transcript = tab.locator(".transcript");
    await remoteButton.click();
    await expect(transcript).toContainText("恢复基线 A");

    let mode: "live" | "always-stale" | "hold-stale" | "slow-800" | "fail-503-once" = "live";
    let readCount = 0;
    let latestIndexSeq = 0;
    let readsForLatestSeq = 0;
    let lastReadAt = 0;
    let holdActive = false;
    let failed503 = false;
    await tab.route(`**/api/workspace/hosts/${hostId}/relay`, async (route) => {
      const payload = route.request().postDataJSON() as RelayBody;
      if (payload.method === "GET" && payload.resource.startsWith("conversations?")) {
        const response = await route.fetch();
        const body = await response.json() as { previews?: Record<string, { seq?: number }>; replySeqs?: Record<string, number> };
        const seq = previewSeq(body, linux.conversationId);
        if (seq > latestIndexSeq) {
          latestIndexSeq = seq;
          readsForLatestSeq = 0;
        }
        mark("index-response", `seq=${seq}`);
        await route.fulfill({ response, json: body });
        return;
      }
      if (payload.method !== "GET" || !payload.resource.startsWith(`conversations/${linux.conversationId}/messages`)) {
        return route.continue();
      }
      readCount++;
      readsForLatestSeq++;
      lastReadAt = Date.now();
      mark("history-request", `${mode} #${readCount} (seq=${latestIndexSeq}, n=${readsForLatestSeq})`);
      if (mode === "always-stale") {
        mark("history-response", `200 stale #${readCount}`);
        return route.fulfill({ json: { ...baseline, from: 0 } });
      }
      if (mode === "hold-stale" && holdActive) {
        holdActive = false;
        heldStarted.resolve();
        await releaseHeld.promise;
        mark("history-response", "200 released stale");
        return route.fulfill({ json: { ...baseline, from: 0 } });
      }
      if (mode === "slow-800") {
        await tab.waitForTimeout(800);
        const response = await route.fetch();
        mark("history-response", "200 slow-800");
        await route.fulfill({ response });
        return;
      }
      if (mode === "fail-503-once" && !failed503) {
        failed503 = true;
        mark("history-response", "503 transient");
        return route.fulfill({ status: 503, json: { message: "Temporary relay outage" } });
      }
      const response = await route.fetch();
      mark("history-response", `200 live #${readCount}`);
      await route.fulfill({ response });
    });

    // Scenario 1: Exhaust all 5 bounded retries for the final seq, confirm stop, then recover via visibilitychange.
    scenario = "exhaust-then-visibility";
    mode = "always-stale";
    readCount = 0;
    readsForLatestSeq = 0;
    t0 = Date.now();
    await seedCompletedReply(peer.context.request, linux, "耗尽后可见恢复 C");
    const seqC = (await readServerHistory(peer.context.request, linux)).messages.at(-1)!.seq!;
    await expect.poll(() => latestIndexSeq >= seqC, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => readsForLatestSeq >= 6 && Date.now() - lastReadAt >= 1_400, { timeout: 20_000 }).toBe(true);
    expect(readsForLatestSeq).toBeLessThanOrEqual(7);
    await expect(tab.locator(savedAssistantSelector).filter({ hasText: "耗尽后可见恢复 C" })).toHaveCount(0);
    const countBeforeVisibility = readCount;
    mode = "live";
    const transcriptC = waitForDomText(tab, savedAssistantSelector, "耗尽后可见恢复 C");
    await setVisibility(tab, true);
    await setVisibility(tab, false);
    mark("transcript-dom", "C visible after visibilitychange", await transcriptC);
    expect(readCount).toBe(countBeforeVisibility + 1);

    // Scenario 2: visibilitychange during an in-flight stale read forces immediate follow-up.
    baseline = await readServerHistory(peer.context.request, linux);
    scenario = "inflight-stale-visibility";
    mode = "hold-stale";
    holdActive = true;
    readCount = 0;
    t0 = Date.now();
    await seedCompletedReply(peer.context.request, linux, "在途旧请求恢复 D");
    await heldStarted.promise;
    await setVisibility(tab, true);
    await setVisibility(tab, false);
    mode = "live";
    const transcriptD = waitForDomText(tab, savedAssistantSelector, "在途旧请求恢复 D");
    releaseHeld.resolve();
    mark("transcript-dom", "D visible after in-flight stale", await transcriptD);
    expect(readCount).toBe(2);

    // Scenario 3: Slow 800ms response updates DOM immediately upon arrival with no redundant retry.
    scenario = "slow-800ms";
    mode = "slow-800";
    readCount = 0;
    t0 = Date.now();
    const sidebarE = waitForDomText(tab, remotePreviewSelector, "慢响应消息 E");
    const transcriptE = waitForDomText(tab, savedAssistantSelector, "慢响应消息 E");
    await seedCompletedReply(peer.context.request, linux, "慢响应消息 E");
    mark("sidebar-dom", "E visible", await sidebarE);
    mark("transcript-dom", "E visible", await transcriptE);
    await tab.waitForTimeout(1_100);
    const countAfterE = readCount;
    expect(countAfterE).toBeGreaterThanOrEqual(1);
    await tab.waitForTimeout(1_000);
    expect(readCount).toBe(countAfterE);

    // Scenario 4: First 503 failure -> foreground visibilitychange clears retry state and recovers.
    scenario = "first-503-recovery";
    mode = "fail-503-once";
    failed503 = false;
    readCount = 0;
    t0 = Date.now();
    const transcriptF = waitForDomText(tab, savedAssistantSelector, "首错恢复消息 F");
    await seedCompletedReply(peer.context.request, linux, "首错恢复消息 F");
    await expect(tab.locator(".chat-dock")).toContainText("暂时无法刷新，正在自动重试");
    await setVisibility(tab, true);
    await setVisibility(tab, false);
    mark("transcript-dom", "F visible", await transcriptF);
    await expect(tab.locator(".chat-dock")).not.toContainText("暂时无法刷新");

    // Scenario 5: Peer offline -> online reconnect revalidates current remote chat.
    scenario = "reconnect-revalidation";
    mode = "live";
    readCount = 0;
    t0 = Date.now();
    simulateOffline = true;
    await expect(await owner.context.request.post(mac.url + "/api/agents", { data: { name: "OfflineMarker", providerId: "simulated" } })).toBeOK();
    await expect(tab.locator(".chat-dock")).toContainText("正在显示已保存的消息");
    await seedCompletedReply(peer.context.request, linux, "重连补读消息 G");
    simulateOffline = false;
    const transcriptG = waitForDomText(tab, savedAssistantSelector, "重连补读消息 G");
    await expect(await owner.context.request.post(mac.url + "/api/agents", { data: { name: "OnlineMarker", providerId: "simulated" } })).toBeOK();
    mark("transcript-dom", "G visible after reconnect", await transcriptG);
    await expect(tab.locator(".chat-dock")).not.toContainText("正在显示已保存的消息");

    // Cover local chat visibilitychange revalidation branch as well.
    await localButton.click();
    await setVisibility(tab, true);
    await setVisibility(tab, false);
    await expect(transcript).toBeVisible();

    console.info("DESKTOP_RECOVERY_TIMINGS", JSON.stringify(timings));
  } finally {
    releaseHeld.resolve();
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});

test("catches up remote chat in 390x844 mobile viewport across stale 200, slow 800ms, and 503 recovery", async ({ browser }, info) => {
  test.setTimeout(60_000);
  const { hosts: [mac, linux], close } = await startPairedWorkspaceFixture("--remote-create");
  const owner = await openHost(browser, mac, { width: 390, height: 844 });
  const peer = await openHost(browser, linux);
  const timings: TimingEntry[] = [];
  let scenario = "mobile-stale-initial";
  let t0 = Date.now();
  const mark = (event: string, detail?: string, at = Date.now()) => {
    timings.push({ scenario, event, ms: at - t0, ...(detail ? { detail } : {}) });
  };
  try {
    const hostId = await pairHosts(owner.context.request, peer.context.request, mac, linux);
    await seedCompletedReply(peer.context.request, linux, "手机基线 A");
    const historyA = await readServerHistory(peer.context.request, linux);
    await seedCompletedReply(peer.context.request, linux, "手机新消息 B");

    const { tab } = owner;
    let mode: "stale-once" | "slow-800" | "fail-503-once" | "live" = "stale-once";
    let staleSent = false;
    let failed503 = false;
    let readCount = 0;
    await tab.route(`**/api/workspace/hosts/${hostId}/relay`, async (route) => {
      const payload = route.request().postDataJSON() as RelayBody;
      if (payload.method === "GET" && payload.resource.startsWith("conversations?")) {
        const response = await route.fetch();
        const body = await response.json() as { previews?: Record<string, { seq?: number }>; replySeqs?: Record<string, number> };
        mark("index-response", `seq=${previewSeq(body, linux.conversationId)}`);
        await route.fulfill({ response, json: body });
        return;
      }
      if (payload.method !== "GET" || !payload.resource.startsWith(`conversations/${linux.conversationId}/messages`)) {
        return route.continue();
      }
      readCount++;
      mark("history-request", `${mode} #${readCount}`);
      if (mode === "stale-once" && !staleSent) {
        staleSent = true;
        mark("history-response", "200 stale-A initial");
        return route.fulfill({ json: { ...historyA, from: 0 } });
      }
      if (mode === "slow-800") {
        await tab.waitForTimeout(800);
        const response = await route.fetch();
        mark("history-response", "200 slow-800");
        await route.fulfill({ response });
        return;
      }
      if (mode === "fail-503-once" && !failed503) {
        failed503 = true;
        mark("history-response", "503 transient");
        return route.fulfill({ status: 503, json: { message: "Mobile relay unavailable" } });
      }
      const response = await route.fetch();
      mark("history-response", `200 live #${readCount}`);
      await route.fulfill({ response });
    });

    await tab.reload();
    const remoteButton = tab.getByRole("button", { name: "Linux 测试 Bot", exact: true });
    await expect(remoteButton.locator(".sidebar-agent-preview")).toContainText("手机新消息 B");
    t0 = Date.now();
    const transcriptB = waitForDomText(tab, savedAssistantSelector, "手机新消息 B");
    await remoteButton.click();
    mark("transcript-dom", "B visible after stale initial 200", await transcriptB);
    expect(readCount).toBeGreaterThanOrEqual(2);
    await tab.screenshot({ path: info.outputPath("mobile-remote-chat-catchup.png"), animations: "disabled" });

    scenario = "mobile-slow-800ms";
    mode = "slow-800";
    readCount = 0;
    t0 = Date.now();
    const transcriptC = waitForDomText(tab, savedAssistantSelector, "手机慢响应 C");
    await seedCompletedReply(peer.context.request, linux, "手机慢响应 C");
    mark("transcript-dom", "C visible", await transcriptC);
    await tab.waitForTimeout(1_100);
    const countAfterC = readCount;
    expect(countAfterC).toBeGreaterThanOrEqual(1);
    await tab.waitForTimeout(1_000);
    expect(readCount).toBe(countAfterC);

    scenario = "mobile-503-visibility";
    mode = "fail-503-once";
    failed503 = false;
    readCount = 0;
    t0 = Date.now();
    const transcriptD = waitForDomText(tab, savedAssistantSelector, "手机首错恢复 D");
    await seedCompletedReply(peer.context.request, linux, "手机首错恢复 D");
    await expect(tab.locator(".chat-dock")).toContainText("暂时无法刷新，正在自动重试");
    await setVisibility(tab, true);
    await setVisibility(tab, false);
    mark("transcript-dom", "D visible", await transcriptD);
    await tab.screenshot({ path: info.outputPath("mobile-remote-chat-recovered.png"), animations: "disabled" });

    console.info("MOBILE_CATCHUP_TIMINGS", JSON.stringify(timings));
  } finally {
    await Promise.all([owner.context.close(), peer.context.close()]);
    await close();
  }
});
