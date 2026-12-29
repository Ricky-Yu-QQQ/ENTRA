import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { workspaceItemId } from "@entra/contracts";
import { expect, openChatPicker, returningTab, test } from "./fixtures.js";

const localHost = "1".repeat(64);
const remoteA = "a".repeat(64);
const remoteB = "b".repeat(64);

const usagePayload = (contextUsed: number | null, contextWindow: number | null = 10_000, inputTokens: number | null = 12_000) => ({
  inputTokens,
  outputTokens: inputTokens === null ? null : 300,
  cachedInputTokens: inputTokens === null ? null : Math.floor(inputTokens / 2),
  cacheHitUnavailable: false,
  contextUsed,
  contextWindow,
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

test("opens historical usage before visibility notifications arrive", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "历史用量", providerId: "codex-app-server" } })).json();
  const { conversation } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "历史用量" } })).json();
  await page.addInitScript(() => {
    const observe = IntersectionObserver.prototype.observe;
    IntersectionObserver.prototype.observe = function (element) {
      if (!element.matches(".usage-ring")) observe.call(this, element);
    };
  });
  await page.route(`**/api/conversations/${conversation.id}/usage`, route => route.fulfill({ json: usagePayload(null, null, 185) }));
  await page.goto("/#chat/" + conversation.id);
  const ring = page.locator(".composer .usage-ring");
  await ring.focus();
  await expect(ring).toHaveAttribute("data-usage-state", "ready", { timeout: 4000 });
  await expect(page.getByText("485", { exact: true })).toBeVisible();
  await expect(page.getByText(/暂无上下文数据 · 更新于/)).toBeVisible();
});

test("shows loading, unknown, and shared persisted snapshots across reopen, switch, and reload", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "快照助手", providerId: "codex-app-server" } })).json();
  const { conversation: main } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "快照助手" } })).json();
  const { conversation: side1 } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "工作台一" } })).json();
  const { conversation: side2 } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "工作台二" } })).json();

  const mainGate = deferred();
  const batchGate = deferred();
  let mainValue = usagePayload(null, null, null);
  let mainCalls = 0;
  let batchCalls = 0;
  const batchIds: string[][] = [];

  await page.route(`**/api/conversations/${main.id}/usage`, async (route) => {
    mainCalls++;
    await mainGate.promise;
    await route.fulfill({ json: mainValue });
  });
  await page.route("**/api/conversations/usage", async (route) => {
    batchCalls++;
    const body = route.request().postDataJSON() as { ids: string[] };
    batchIds.push(body.ids);
    await batchGate.promise;
    await route.fulfill({
      json: {
        usages: Object.fromEntries(body.ids.map((id) => [
          id,
          id === side1.id ? usagePayload(2500) : id === side2.id ? usagePayload(7500) : usagePayload(8000),
        ])),
        unavailableConversationIds: [],
      },
    });
  });

  await page.goto("/#chat/" + main.id);
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAttribute("data-usage-state", "loading");
  await expect(ring).toHaveAccessibleName(/加载中/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("正在读取上下文用量…");

  mainGate.resolve();
  await expect(ring).toHaveAccessibleName(/未知/);
  await expect(page.locator(".usage-tip")).toContainText("暂无上下文数据");
  await ring.press("Escape");

  // Open picker with 2 uncached side conversations -> 1 batch POST request.
  const picker = await openChatPicker(page);
  await expect(picker.locator(".usage-ring")).toHaveCount(3);
  await expect.poll(() => batchCalls).toBe(1);
  expect(batchIds[0].sort()).toEqual([side1.id, side2.id].sort());
  batchGate.resolve();
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "工作台一" }).locator(".usage-ring")).toHaveAccessibleName(/25\.0%/);
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "工作台二" }).locator(".usage-ring")).toHaveAccessibleName(/75\.0%/);

  // Close and reopen picker while fresh -> 0 additional requests.
  await page.keyboard.press("Escape");
  const reopened = await openChatPicker(page);
  await expect(reopened.locator(".conversation-option-row").filter({ hasText: "工作台一" }).locator(".usage-ring")).toHaveAccessibleName(/25\.0%/);
  await page.waitForTimeout(100);
  expect(batchCalls).toBe(1);
  expect(mainCalls).toBe(1);

  // Switching to side1 renders snapshot immediately with 0 extra requests.
  await reopened.getByRole("tab", { name: "工作台一" }).click();
  await expect(ring).toHaveAccessibleName(/25\.0%/);
  await page.waitForTimeout(100);
  expect(batchCalls).toBe(1);

  // Reload with stale persisted snapshot shows old value immediately before background refresh completes.
  const staleGate = deferred();
  await page.unroute("**/api/conversations/usage");
  await page.route(`**/api/conversations/${side1.id}/usage`, async (route) => {
    await staleGate.promise;
    await route.fulfill({ json: usagePayload(6200) });
  });
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"))!;
    const saved = JSON.parse(localStorage.getItem(key)!);
    for (const rec of saved.records) rec.snapshot.fetchedAt = Date.now() - 45_000;
    localStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await expect(ring).toHaveAccessibleName(/25\.0%/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("正在刷新 · 上次更新");
  staleGate.resolve();
  await expect(ring).toHaveAccessibleName(/62\.0%/);
  await expect(page.locator(".usage-tip")).toContainText("更新于");
});

test("isolates snapshots across hosts, workspaces, access scopes, and ignores foreign peer keys", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "本地隔离", providerId: "codex-app-server" } })).json();
  const { conversation: localMain } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "同名会话" } })).json();
  const sharedId = localMain.id;
  const now = new Date().toISOString();
  const remoteBotA = { ...agent, id: "bot-a", name: "远端A" };
  const remoteBotB = { ...agent, id: "bot-b", name: "远端B" };

  let workspaceId = "ws-alpha";
  let accessScope = "admin";
  let hostsOnline = true;
  let remoteHosts = [
    { id: localHost, name: "本地", platform: "macos", online: true, agents: [agent] },
    { id: remoteA, name: "主机A", platform: "linux", online: hostsOnline, agents: [remoteBotA] },
    { id: remoteB, name: "主机B", platform: "linux", online: hostsOnline, agents: [remoteBotB] },
  ];

  await page.route("**/api/workspace?cached=1", (route) => route.fulfill({
    json: {
      hostId: localHost,
      workspaceId,
      accessScope,
      mesh: true,
      shared: true,
      selection: null,
      hosts: remoteHosts.map((h) => h.id === localHost ? h : { ...h, online: hostsOnline }),
    },
  }));
  await page.route(`**/api/conversations/${sharedId}/usage`, (route) => route.fulfill({ json: usagePayload(1000) }));
  await page.route("**/api/workspace/hosts/*/relay", async (route) => {
    const url = route.request().url();
    const hostId = url.includes(remoteA) ? remoteA : remoteB;
    const req = route.request().postDataJSON() as { method: string; resource: string; body?: { ids?: string[] } };
    if (req.resource.startsWith("conversations?replies=1")) {
      return route.fulfill({
        json: {
          conversations: [
            { id: sharedId, title: "同名会话", agentId: hostId === remoteA ? "bot-a" : "bot-b", workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now },
            ...(hostId === remoteA ? [
              { id: "side-a", title: "侧栏A", agentId: "bot-a", workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now },
              { id: "side-a2", title: "侧栏A2", agentId: "bot-a", workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now },
            ] : []),
          ],
          threads: [
            { id: sharedId, spaceId: "s", kind: "main", parentThreadId: null, branchMessageId: null, archivedAt: null },
            ...(hostId === remoteA ? [
              { id: "side-a", spaceId: "s", kind: "side", parentThreadId: sharedId, branchMessageId: null, archivedAt: null },
              { id: "side-a2", spaceId: "s", kind: "side", parentThreadId: sharedId, branchMessageId: null, archivedAt: null },
            ] : []),
          ],
          previews: {},
        },
      });
    }
    if (req.resource.includes("/messages?")) {
      return route.fulfill({ json: { messages: [], historyVersion: "0-" + "0".repeat(64), pageStart: 0, from: 0, replyParts: {}, replyPositions: {}, traceRefs: {}, promptFailures: {} } });
    }
    if (req.resource === "conversations/usage") {
      if (hostId === remoteA) {
        return route.fulfill({
          json: {
            usages: {
              [sharedId]: usagePayload(3000),
              "side-a": usagePayload(4500),
              "side-a2": usagePayload(5500),
              [workspaceItemId(remoteB, sharedId)]: usagePayload(9900),
            },
            unavailableConversationIds: [],
          },
        });
      }
      return route.fulfill({ json: { usages: { [sharedId]: usagePayload(6000) }, unavailableConversationIds: [] } });
    }
    if (req.resource.startsWith(`conversations/${sharedId}/usage`)) {
      return route.fulfill({ json: hostId === remoteA ? usagePayload(3000) : usagePayload(6000) });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto("/#chat/" + sharedId);
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAccessibleName(/10\.0%/);

  await page.getByRole("button", { name: "远端A", exact: true }).click();
  await expect(ring).toHaveAccessibleName(/30\.0%/);
  const pickerA = await openChatPicker(page);
  await expect(pickerA.locator(".conversation-option-row").filter({ hasText: "侧栏A2" }).locator(".usage-ring")).toHaveAccessibleName(/55\.0%/);
  await expect(pickerA.locator(".conversation-option-row").filter({ hasText: "侧栏A" }).first().locator(".usage-ring")).toHaveAccessibleName(/45\.0%/);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "远端B", exact: true }).click();
  await expect(ring).toHaveAccessibleName(/60\.0%/);

  // Confirm foreign key 99% never leaked into storage.
  const storedRaw = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"))!;
    return localStorage.getItem(key) ?? "";
  });
  expect(storedRaw).not.toContain("9900");

  // Changing accessScope clears admin records immediately.
  accessScope = "device:dev-1";
  await page.reload();
  await page.getByRole("button", { name: "远端B", exact: true }).click();
  await expect.poll(async () => {
    const key = await page.evaluate(() => Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1")) ?? "");
    const raw = await page.evaluate((k) => k ? localStorage.getItem(k) ?? "" : "", key);
    return raw.includes('"admin"') ? "leaked" : "clean";
  }).toBe("clean");

  // Changing workspaceId clears previous workspace records.
  workspaceId = "ws-beta";
  await page.reload();
  await expect.poll(async () => {
    const raw = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"));
      return key ? localStorage.getItem(key) ?? "" : "";
    });
    return raw.includes("ws-alpha") ? "leaked" : "clean";
  }).toBe("clean");
});

test("prunes expired/corrupt entries, evicts deleted conversations, blocks late write-back, and wipes on 401", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "失效助手", providerId: "codex-app-server" } })).json();
  const { conversation: localMain } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "主会话" } })).json();
  const { conversation: sideDel } = await (await request.post("/api/conversations/" + localMain.id + "/side-threads", { data: { title: "将删除" } })).json();
  const now = new Date().toISOString();
  const remoteBot = { ...agent, id: "bot-r", name: "远端失效" };
  let includeRemote = true;
  const slowGate = deferred();
  let slowStarted = deferred();

  await page.route("**/api/workspace?cached=1", (route) => route.fulfill({
    json: {
      hostId: localHost,
      workspaceId: "ws-inv",
      accessScope: "admin",
      mesh: true,
      shared: includeRemote,
      selection: null,
      hosts: [
        { id: localHost, name: "本地", platform: "macos", online: true, agents: [agent] },
        ...(includeRemote ? [{ id: remoteA, name: "远端", platform: "linux", online: true, agents: [remoteBot] }] : []),
      ],
    },
  }));
  await page.route(`**/api/conversations/${localMain.id}/usage`, (route) => route.fulfill({ json: usagePayload(2000) }));
  await page.route(`**/api/conversations/${sideDel.id}/usage`, (route) => route.fulfill({ status: 404, json: { message: "Conversation unavailable." } }));
  await page.route("**/api/workspace/hosts/*/relay", async (route) => {
    const req = route.request().postDataJSON() as { resource: string; body?: { ids?: string[] } };
    if (req.resource.startsWith("conversations?replies=1")) {
      return route.fulfill({
        json: {
          conversations: [{ id: "r-conv", title: "远端会话", agentId: "bot-r", workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now }],
          threads: [{ id: "r-conv", spaceId: "s", kind: "main", parentThreadId: null, branchMessageId: null, archivedAt: null }],
          previews: {},
        },
      });
    }
    if (req.resource.includes("/messages?")) {
      return route.fulfill({ json: { messages: [], historyVersion: "0-" + "0".repeat(64), pageStart: 0, from: 0, replyParts: {}, replyPositions: {}, traceRefs: {}, promptFailures: {} } });
    }
    if (req.resource.startsWith("conversations/r-conv/usage")) {
      slowStarted.resolve();
      await slowGate.promise;
      return route.fulfill({ json: usagePayload(9500) });
    }
    return route.fulfill({ json: {} });
  });

  // Pre-seed corrupt/expired/revoked records before first load.
  await page.addInitScript(({ localHost, remoteB, mainId, sideId }) => {
    const scopeKey = Object.keys(localStorage).find((k) => k.endsWith(".conversation"));
    if (scopeKey) {
      const prefix = scopeKey.slice(0, -".conversation".length);
      localStorage.setItem(prefix + ".usageSnapshots.v1", JSON.stringify({
        version: 1,
        records: [
          { accessScope: "admin", workspaceId: "ws-inv", hostId: localHost, conversationId: mainId, snapshot: { data: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5, cacheHitUnavailable: false, contextUsed: 1000, contextWindow: 10000 }, fetchedAt: Date.now() - 25 * 3600 * 1000 } },
          { accessScope: "admin", workspaceId: "ws-inv", hostId: remoteB, conversationId: "revoked-c", snapshot: { data: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5, cacheHitUnavailable: false, contextUsed: 2000, contextWindow: 10000 }, fetchedAt: Date.now() } },
          { accessScope: "admin", workspaceId: "ws-inv", hostId: localHost, conversationId: sideId, snapshot: { data: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5, cacheHitUnavailable: false, contextUsed: 3000, contextWindow: 10000 }, fetchedAt: Date.now() } },
          { bad: true },
        ],
      }));
    }
  }, { localHost, remoteB, mainId: localMain.id, sideId: sideDel.id });

  let sendWs: ((data: unknown) => void) | undefined;
  let seq = 1;
  await page.routeWebSocket("**/ws*", (ws) => {
    sendWs = (data) => ws.send(JSON.stringify(data));
    ws.send(JSON.stringify({ type: "journal", maxSeq: 0, journalGeneration: "gen-inv" }));
  });

  await page.goto("/#chat/" + localMain.id);
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAccessibleName(/20\.0%/);

  // Opening picker hits 404 on sideDel and evicts it.
  const picker = await openChatPicker(page);
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "将删除" }).locator(".usage-ring")).toHaveAccessibleName(/未知/);
  await page.keyboard.press("Escape");

  // Start slow remote request, revoke host while in flight, then resolve slow response -> must not write back.
  await page.getByRole("button", { name: "远端失效", exact: true }).click();
  await slowStarted.promise;
  includeRemote = false;
  sendWs?.({
    event: {
      id: "00000000-0000-4000-8000-000000000010",
      seq: seq++,
      type: "workspace_updated",
      payload: {},
      createdAt: new Date().toISOString(),
    },
  });
  await page.waitForTimeout(200);
  slowGate.resolve();
  await page.waitForTimeout(200);
  const afterRevoke = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"));
    return key ? localStorage.getItem(key) ?? "" : "";
  });
  expect(afterRevoke).not.toContain("9500");
  expect(afterRevoke).not.toContain("revoked-c");

  // Simulate HTTP 401 unauthorized event -> wipes localStorage snapshots completely.
  await page.evaluate(() => window.dispatchEvent(new Event("entra-unauthorized")));
  await expect.poll(async () => page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"));
    return key ? localStorage.getItem(key) : null;
  })).toBeNull();
});

test("retains old snapshot on offline and 503 failure, shows explicit status, and refreshes on reconnect", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "离线测试", providerId: "codex-app-server" } })).json();
  const { conversation: localMain } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "本地" } })).json();
  const now = new Date().toISOString();
  const remoteBot = { ...agent, id: "bot-off", name: "远端离线" };
  let peerOnline = true;
  let usageStatus: 200 | 503 | "conn" = 200;
  let usageValue = 4200;

  await page.route("**/api/workspace?cached=1", (route) => route.fulfill({
    json: {
      hostId: localHost,
      workspaceId: "ws-off",
      accessScope: "admin",
      mesh: true,
      shared: true,
      selection: null,
      hosts: [
        { id: localHost, name: "本地", platform: "macos", online: true, agents: [agent] },
        { id: remoteA, name: "远端主机", platform: "linux", online: peerOnline, agents: [remoteBot] },
      ],
    },
  }));
  await page.route(`**/api/conversations/${localMain.id}/usage`, (route) => route.fulfill({ json: usagePayload(1000) }));
  await page.route("**/api/workspace/hosts/*/relay", (route) => {
    const req = route.request().postDataJSON() as { resource: string };
    if (req.resource.startsWith("conversations?replies=1")) {
      return route.fulfill({
        json: {
          conversations: [{ id: "off-conv", title: "远端聊天", agentId: "bot-off", workspacePath: ".", compactionEpoch: 0, createdAt: now, updatedAt: now }],
          threads: [{ id: "off-conv", spaceId: "s", kind: "main", parentThreadId: null, branchMessageId: null, archivedAt: null }],
          previews: {},
        },
      });
    }
    if (req.resource.includes("/messages?")) {
      return route.fulfill({ json: { messages: [], historyVersion: "0-" + "0".repeat(64), pageStart: 0, from: 0, replyParts: {}, replyPositions: {}, traceRefs: {}, promptFailures: {} } });
    }
    if (req.resource.startsWith("conversations/off-conv/usage")) {
      if (usageStatus === 503) return route.fulfill({ status: 503, json: { message: "Backend error" } });
      if (usageStatus === "conn") return route.fulfill({ status: 503, json: { message: "The target host is offline" } });
      return route.fulfill({ json: usagePayload(usageValue) });
    }
    return route.fulfill({ json: {} });
  });

  let sendWs: ((data: unknown) => void) | undefined;
  let seq = 1;
  await page.routeWebSocket("**/ws*", (ws) => {
    sendWs = (data) => ws.send(JSON.stringify(data));
    ws.send(JSON.stringify({ type: "journal", maxSeq: 0, journalGeneration: "gen-off" }));
  });
  const emitWorkspaceUpdated = () => sendWs?.({
    event: {
      id: `00000000-0000-4000-8000-00000000010${seq}`,
      seq: seq++,
      type: "workspace_updated",
      payload: {},
      createdAt: new Date().toISOString(),
    },
  });

  await page.goto("/#chat/" + localMain.id);
  await page.getByRole("button", { name: "远端离线", exact: true }).click();
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAccessibleName(/42\.0%/);

  // Remote host drops offline -> main chat ring stays visible with stale-offline status.
  peerOnline = false;
  emitWorkspaceUpdated();
  await expect(ring).toBeVisible();
  await expect(ring).toHaveAttribute("data-usage-state", "stale-offline");
  await expect(ring).toHaveAccessibleName(/42\.0% · 离线/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("离线 · 上次更新");
  await ring.press("Escape");

  // Remote host reconnects -> auto-refreshes to 55.0%.
  usageValue = 5500;
  peerOnline = true;
  emitWorkspaceUpdated();
  await expect(ring).toHaveAccessibleName(/55\.0%/);
  await expect(ring).toHaveAttribute("data-usage-state", "ready");

  // Reload with expired snapshot and transient 503 error -> retains snapshot after fresh failure? Test no snapshot error and conn error!
  usageStatus = 503;
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"))!;
    const saved = JSON.parse(localStorage.getItem(key)!);
    for (const rec of saved.records) rec.snapshot.fetchedAt = Date.now() - 45_000;
    localStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await expect(ring).toHaveAttribute("data-usage-state", "stale-error");
  await expect(ring).toHaveAccessibleName(/55\.0% · 刷新失败/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("刷新失败 · 上次更新");
  await ring.press("Escape");

  // Relay RemoteHostConnectionError with retained snapshot.
  usageStatus = "conn";
  await page.reload();
  await expect(ring).toHaveAttribute("data-usage-state", "stale-offline");

  // No snapshot + error / offline states.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"));
    if (key) localStorage.removeItem(key);
  });
  usageStatus = 503;
  await page.reload();
  await expect(ring).toHaveAttribute("data-usage-state", "error");
  await expect(ring).toHaveAccessibleName(/刷新失败/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("刷新失败，暂无可用快照");
  await ring.press("Escape");

  peerOnline = false;
  await page.reload();
  await expect(ring).toHaveAttribute("data-usage-state", "offline");
  await expect(ring).toHaveAccessibleName(/离线/);
  await ring.focus();
  await expect(page.locator(".usage-tip")).toContainText("离线，暂无可用快照");
});

test("deduplicates in-flight reads, falls back on legacy peers, incrementally refreshes running chats, and stops idle polling", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "增量助手", providerId: "codex-app-server" } })).json();
  const { conversation: main } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "主会话" } })).json();
  const { conversation: r1 } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "运行中A" } })).json();
  const { conversation: r2 } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "运行中B" } })).json();

  const mainGate = deferred();
  const counts = new Map<string, number>();
  let batchFallbackCount = 0;
  let r1Value = 1500;
  const bump = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);

  await page.route(`**/api/conversations/${main.id}/usage`, async (route) => {
    bump(main.id);
    await mainGate.promise;
    await route.fulfill({ json: usagePayload(1000) });
  });
  await page.route("**/api/conversations/usage", async (route) => {
    batchFallbackCount++;
    await route.fulfill({ status: 404, json: { message: "Route POST:/api/conversations/usage not found" } });
  });
  await page.route(`**/api/conversations/${r1.id}/usage`, (route) => {
    bump(r1.id);
    return route.fulfill({ json: usagePayload(r1Value) });
  });
  await page.route(`**/api/conversations/${r2.id}/usage`, (route) => {
    bump(r2.id);
    return route.fulfill({ json: usagePayload(3500) });
  });

  // Intercept WebSocket to emit targeted trace_metrics and run_finished events.
  let sendWs: ((data: unknown) => void) | undefined;
  let seq = 1;
  await page.routeWebSocket("**/ws*", (ws) => {
    sendWs = (data) => ws.send(JSON.stringify(data));
    ws.send(JSON.stringify({ type: "journal", maxSeq: 0, journalGeneration: "gen-1" }));
  });

  await page.goto("/#chat/" + main.id);
  await expect.poll(() => counts.get(main.id) ?? 0).toBe(1);

  // Open picker while main is still in flight -> main must NOT duplicate, and r1+r2 batch falls back cleanly to GET.
  const picker = await openChatPicker(page);
  await expect(picker.locator(".usage-ring")).toHaveCount(3);
  await expect.poll(() => batchFallbackCount).toBe(1);
  await expect.poll(() => counts.get(r1.id) ?? 0).toBe(1);
  await expect.poll(() => counts.get(r2.id) ?? 0).toBe(1);
  expect(counts.get(main.id)).toBe(1);
  mainGate.resolve();
  await expect(page.locator(".composer .usage-ring")).toHaveAccessibleName(/10\.0%/);

  // Emit trace_metrics ONLY for r1 -> only r1 refreshes; r2 stays at 1.
  r1Value = 4800;
  sendWs?.({
    event: {
      id: "00000000-0000-4000-8000-000000000001",
      seq: seq++,
      type: "trace_metrics",
      conversationId: r1.id,
      runId: "run-r1",
      payload: { metrics: { inputTokens: 4800, cachedInputTokens: 1000, outputTokens: 100, ttftMs: 1, durationMs: 1, outputTokensPerSec: 1, cacheHitRate: 0.2, contextUsed: 4800, contextWindow: 10000 } },
      createdAt: new Date().toISOString(),
    },
  });
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "运行中A" }).locator(".usage-ring")).toHaveAccessibleName(/48\.0%/);
  expect(counts.get(r2.id)).toBe(1);

  // Emit run_finished for r1 -> final value synced immediately.
  r1Value = 5100;
  sendWs?.({
    event: {
      id: "00000000-0000-4000-8000-000000000002",
      seq: seq++,
      type: "run_finished",
      conversationId: r1.id,
      runId: "run-r1",
      payload: {},
      createdAt: new Date().toISOString(),
    },
  });
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "运行中A" }).locator(".usage-ring")).toHaveAccessibleName(/51\.0%/);
  const finishedCount = counts.get(r1.id)!;

  // No idle polling for finished unchanged conversations.
  await page.waitForTimeout(5500);
  expect(counts.get(r1.id)).toBe(finishedCount);
  expect(counts.get(r2.id)).toBe(1);
});

test("batches remote usage across two real paired daemons and retains snapshot when peer stops", async ({ browser }) => {
  const service = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./workspace-server.mts", import.meta.url)), "--metered"],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  const exited = once(service, "exit");
  const output = createInterface({ input: service.stdout! });
  let hosts: { dataDir: string; url: string; token: string; conversationId: string }[] = [];
  const close = async () => {
    output.close();
    service.kill("SIGTERM");
    await exited;
  };
  const ownerCtx = await browser.newContext({ viewport: { width: 1100, height: 880 }, locale: "zh-CN" });
  const peerCtx = await browser.newContext({ viewport: { width: 1100, height: 880 }, locale: "zh-CN" });
  try {
    await ownerCtx.addInitScript(returningTab);
    await peerCtx.addInitScript(returningTab);
    hosts = await Promise.race([
      once(output, "line").then(([line]) => JSON.parse(String(line))),
      exited.then(() => { throw new Error("Workspace fixture exited early"); }),
    ]);
    const [mac, linux] = hosts;
    await ownerCtx.request.post(mac.url + "/api/auth/session", { data: { token: mac.token } });
    await peerCtx.request.post(linux.url + "/api/auth/session", { data: { token: linux.token } });
    const inviteRes = await peerCtx.request.post(linux.url + "/api/workspace/invites", { data: { endpoint: linux.url } });
    expect((await ownerCtx.request.post(mac.url + "/api/workspace/join", { data: (await inviteRes.json()).invite })).status()).toBe(204);
    const { conversation: linuxSide } = await (await peerCtx.request.post(linux.url + "/api/conversations/" + linux.conversationId + "/side-threads", { data: { title: "远端批处理" } })).json();

    // Generate real metered turns on both Linux conversations via the fixture provider.
    for (const [cid, inputTokens] of [[linux.conversationId, 3300], [linuxSide.id, 6600]] as const) {
      const content = "Fixture metered reply: " + JSON.stringify({ reply: "已核对", inputTokens, outputTokens: 200, cachedInputTokens: 400 });
      expect((await peerCtx.request.post(linux.url + "/api/conversations/" + cid + "/prompt", { data: { content } })).status()).toBe(202);
      await expect.poll(async () => (await (await peerCtx.request.get(linux.url + "/api/conversations/" + cid + "/usage")).json()).inputTokens).toBe(inputTokens);
    }

    const tab = await ownerCtx.newPage();
    const relayUsageCalls: { resource: string; body?: { ids?: string[] } }[] = [];
    tab.on("request", (req) => {
      if (req.url().includes("/relay") && req.method() === "POST") {
        const data = req.postDataJSON() as { resource?: string; body?: { ids?: string[] } };
        if (data?.resource?.includes("usage")) relayUsageCalls.push({ resource: data.resource, body: data.body });
      }
    });
    await tab.goto(mac.url + "/#chat");
    await tab.getByRole("button", { name: "Linux 测试 Bot", exact: true }).click();
    const ring = tab.locator(".composer .usage-ring");
    await ring.focus();
    await expect(tab.locator(".usage-tip")).toContainText("3,500");
    await ring.press("Escape");
    const picker = await openChatPicker(tab);
    await expect(picker.locator(".conversation-option-row").filter({ hasText: "远端批处理" }).locator(".usage-ring")).toHaveAttribute("data-usage-state", "ready");
    await tab.keyboard.press("Escape");

    // Reload restores immediately from persisted snapshot.
    await tab.reload();
    await ring.focus();
    await expect(tab.locator(".usage-tip")).toContainText("3,500");
    await ring.press("Escape");

    // Stop Linux daemon -> ring stays visible with saved total and offline status.
    service.send("stop-second");
    await expect(ring).toBeVisible();
    await expect(ring).toHaveAttribute("data-usage-state", "stale-offline", { timeout: 10_000 });
    await ring.hover();
    await expect(tab.locator(".usage-tip")).toContainText("3,500");
    await expect(tab.locator(".usage-tip")).toContainText("离线 · 上次更新");
    expect(relayUsageCalls.length).toBeGreaterThanOrEqual(1);
  } finally {
    await Promise.allSettled([ownerCtx.close(), peerCtx.close()]);
    await close();
  }
});

test("covers batch unavailable eviction, delete reconciliation, retry recovery, invalid payloads, and journal reset", async ({ page, request }) => {
  const { agent } = await (await request.post("/api/agents", { data: { name: "边界助手", providerId: "codex-app-server" } })).json();
  const { conversation: main } = await (await request.post("/api/conversations", { data: { agentId: agent.id, title: "主会话" } })).json();
  const { conversation: gone } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "批缺失" } })).json();
  const { conversation: missingKey } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "漏字段" } })).json();
  const { conversation: delLocal } = await (await request.post("/api/conversations/" + main.id + "/side-threads", { data: { title: "列表删除" } })).json();

  let mainMode: "invalid" | "fail" | "ok" = "invalid";
  let mainValue = 2000;
  let batchMode: "fail" | "partial" = "fail";
  let hideDeleted = false;
  let sendWs: ((data: unknown) => void) | undefined;
  let wsClose: (() => void) | undefined;

  await page.routeWebSocket("**/ws*", (ws) => {
    sendWs = (data) => ws.send(JSON.stringify(data));
    wsClose = () => ws.close();
    ws.send(JSON.stringify({ type: "journal", maxSeq: 0, journalGeneration: "gen-edge" }));
  });
  await page.route("**/api/conversations?replies=1*", async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    if (hideDeleted) {
      json.conversations = json.conversations.filter((c: { id: string }) => c.id !== delLocal.id);
      json.threads = json.threads?.filter((t: { id: string }) => t.id !== delLocal.id);
    }
    await route.fulfill({ response: res, json });
  });
  await page.route(`**/api/conversations/${main.id}/usage`, (route) => {
    if (mainMode === "invalid") return route.fulfill({ json: { inputTokens: -1 } });
    if (mainMode === "fail") return route.fulfill({ status: 503, json: { message: "temp" } });
    return route.fulfill({ json: usagePayload(mainValue) });
  });
  await page.route("**/api/conversations/usage", (route) => {
    if (batchMode === "fail") return route.fulfill({ status: 503, json: { message: "batch fail" } });
    return route.fulfill({
      json: {
        usages: { [delLocal.id]: usagePayload(3000) },
        unavailableConversationIds: [gone.id],
      },
    });
  });

  // Seed corrupt JSON in localStorage before boot to cover JSON parse error handling.
  await page.addInitScript(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".conversation"));
    if (key) localStorage.setItem(key.slice(0, -".conversation".length) + ".usageSnapshots.v1", "{bad");
  });

  await page.goto("/#chat/" + main.id);
  const ring = page.locator(".composer .usage-ring");
  await expect(ring).toHaveAttribute("data-usage-state", "error");

  // Retry timer fires after 5s and recovers automatically.
  mainMode = "ok";
  await expect(ring).toHaveAccessibleName(/20\.0%/, { timeout: 8_000 });

  // Open picker: first batch 503 sets error on uncached rows, retry returns partial with unavailableConversationIds + missingKey.
  const picker = await openChatPicker(page);
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "批缺失" }).locator(".usage-ring")).toHaveAttribute("data-usage-state", "error");
  batchMode = "partial";
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "列表删除" }).locator(".usage-ring")).toHaveAccessibleName(/30\.0%/, { timeout: 8_000 });
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "批缺失" }).locator(".usage-ring")).toHaveAttribute("data-usage-state", "unknown");
  await expect(picker.locator(".conversation-option-row").filter({ hasText: "漏字段" }).locator(".usage-ring")).toHaveAttribute("data-usage-state", "error");

  // Reconcile deletion removes delLocal snapshot from localStorage.
  hideDeleted = true;
  sendWs?.({ event: { id: "00000000-0000-4000-8000-000000000201", seq: 1, type: "workspace_updated", payload: {}, createdAt: new Date().toISOString() } });
  await expect.poll(async () => page.evaluate((id) => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(".usageSnapshots.v1"));
    return key ? (localStorage.getItem(key) ?? "").includes(id) : false;
  }, delLocal.id)).toBe(false);

  // Journal reset (sync_required) triggers markAllStale() and refreshes main.
  mainValue = 4400;
  sendWs?.({ type: "sync_required", maxSeq: 0, journalGeneration: "gen-edge-2" });
  await expect(ring).toHaveAccessibleName(/44\.0%/, { timeout: 8_000 });

  // Closing WS transitions daemon online -> offline -> ring shows stale-offline.
  wsClose?.();
  await expect(ring).toHaveAttribute("data-usage-state", "stale-offline");
});
