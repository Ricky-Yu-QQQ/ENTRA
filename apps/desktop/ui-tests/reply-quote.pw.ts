import type { Channel, Conversation, Message, ReplyTarget } from "@entra/contracts";
import { expect, test } from "./fixtures.js";

test("renders semantic workspace quotes, hides empty system notices, and resolves cross-page quotes", async ({ page, request }, info) => {
  const created = await request.post("/api/agents", { data: {
    name: "引用回归助手", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(created).toBeOK();
  const { agent, conversation } = await created.json() as { agent: { id: string; name: string }; conversation: Conversation };
  const side = await request.post(`/api/conversations/${conversation.id}/side-threads`, { data: { title: "发布核对工作台" } });
  await expect(side).toBeOK();
  const { conversation: workspace } = await side.json() as { conversation: Conversation };
  const sideHistory = await (await request.get(`/api/conversations/${workspace.id}/messages`)).json() as { messages: Message[] };
  expect(sideHistory.messages).toHaveLength(0);

  const now = new Date().toISOString();
  const makeMsg = (overrides: Partial<Message> & Pick<Message, "id" | "role" | "content">): Message => ({
    conversationId: conversation.id,
    seq: 1,
    traceSteps: [],
    artifacts: [],
    a2uiSurfaces: [],
    createdAt: now,
    ...overrides,
  });

  const olderUser = makeMsg({ id: "00000000-0000-4000-8000-000000000001", seq: 1, role: "user", content: "跨页原始用户请求" });
  const legacyUser = makeMsg({ id: "00000000-0000-4000-8000-000000000002", seq: 2, role: "user", content: "旧版服务跨页引用目标" });
  const inWinTaskNotice = makeMsg({
    id: "00000000-0000-4000-8000-000000000010",
    seq: 10,
    role: "system",
    content: "← 引用回归助手\n",
    assistantInteraction: {
      requestId: "req-task-in",
      kind: "reply",
      peerAgentId: agent.id,
      peerName: "引用回归助手",
      peerConversationId: workspace.id,
      workspaceTitle: "发布核对工作台",
      taskId: "task-in-1",
      taskTitle: "核对安装包",
      workspaceActivity: "completed",
    },
  });
  const inWinNonTaskNotice = makeMsg({
    id: "00000000-0000-4000-8000-000000000011",
    seq: 11,
    role: "system",
    content: "← 引用回归助手\n",
    assistantInteraction: {
      requestId: "req-ws-titled",
      kind: "reply",
      peerAgentId: agent.id,
      peerName: "引用回归助手",
      peerConversationId: workspace.id,
      workspaceTitle: "发布核对工作台",
      workspaceActivity: "completed",
    },
  });
  const inWinTitledTask = makeMsg({
    id: "00000000-0000-4000-8000-000000000012",
    seq: 12,
    role: "system",
    content: "← 引用回归助手\n",
    assistantInteraction: {
      requestId: "req-user-task-title",
      kind: "reply",
      peerAgentId: agent.id,
      peerName: "引用回归助手",
      taskTitle: "后台构建任务",
      workspaceActivity: "completed",
    },
  });
  const inWinUnnamedAttachment = makeMsg({
    id: "00000000-0000-4000-8000-000000000013",
    seq: 13,
    role: "user",
    content: "",
    artifacts: [{ id: "att-1", name: "", path: "a.txt", kind: "file", mimeType: "text/plain", sizeBytes: 10, createdAt: now }],
  });
  const inWinNamedAttachment = makeMsg({
    id: "00000000-0000-4000-8000-000000000014",
    seq: 14,
    role: "user",
    content: "",
    artifacts: [{ id: "att-2", name: "release.log", path: "release.log", kind: "file", mimeType: "text/plain", sizeBytes: 10, createdAt: now }],
  });
  const inWinEmptySystem = makeMsg({
    id: "00000000-0000-4000-8000-000000000015",
    seq: 15,
    role: "system",
    content: "← 引用回归助手\n",
    assistantInteraction: {
      requestId: "req-empty-sys",
      kind: "reply",
      peerAgentId: agent.id,
      peerName: "引用回归助手",
    },
  });

  const windowMessages: Message[] = [
    inWinTaskNotice,
    inWinNonTaskNotice,
    inWinTitledTask,
    inWinUnnamedAttachment,
    inWinNamedAttachment,
    inWinEmptySystem,
    // Assistant replying to in-window empty task notice -> hidden
    makeMsg({ id: "00000000-0000-4000-8000-000000000020", seq: 20, role: "assistant", content: "隐藏窗口内任务回传引用", replyToMessageId: inWinTaskNotice.id }),
    // Assistant replying to out-of-window empty task notice (no workspaceTitle) -> hidden
    makeMsg({ id: "00000000-0000-4000-8000-000000000021", seq: 21, role: "assistant", content: "隐藏跨页任务回传引用", replyToMessageId: "00000000-0000-4000-8000-000000000003" }),
    // Assistant replying to taskNeedsUserInput target -> hidden
    makeMsg({ id: "00000000-0000-4000-8000-000000000022", seq: 22, role: "assistant", content: "隐藏输入请求引用", replyToMessageId: "00000000-0000-4000-8000-000000000004" }),
    // Assistant replying to empty system notice with no title/workspace -> hidden
    makeMsg({ id: "00000000-0000-4000-8000-000000000023", seq: 23, role: "assistant", content: "隐藏空系统引用", replyToMessageId: inWinEmptySystem.id }),
    // Assistant replying to unresolved id -> hidden
    makeMsg({ id: "00000000-0000-4000-8000-000000000024", seq: 24, role: "assistant", content: "隐藏未知助手引用", replyToMessageId: "00000000-0000-4000-8000-000000000099" }),
    // Assistant replying to non-task workspace reply with title -> semantic link
    makeMsg({ id: "00000000-0000-4000-8000-000000000025", seq: 25, role: "assistant", content: "带标题工作台引用", replyToMessageId: inWinNonTaskNotice.id }),
    // Assistant replying to non-task workspace reply without title -> semantic fallback
    makeMsg({ id: "00000000-0000-4000-8000-000000000026", seq: 26, role: "assistant", content: "无标题工作台引用", replyToMessageId: "00000000-0000-4000-8000-000000000005" }),
    // User quoting empty system notice with taskTitle -> shows taskTitle
    makeMsg({ id: "00000000-0000-4000-8000-000000000027", seq: 27, role: "user", content: "引用任务标题", replyToMessageId: inWinTitledTask.id }),
    // User quoting attachment-only messages (unnamed and named)
    makeMsg({ id: "00000000-0000-4000-8000-000000000028", seq: 28, role: "user", content: "引用无名附件", replyToMessageId: inWinUnnamedAttachment.id }),
    makeMsg({ id: "00000000-0000-4000-8000-000000000029", seq: 29, role: "user", content: "引用有名附件", replyToMessageId: inWinNamedAttachment.id }),
    // User quoting out-of-window message resolved via replyTargets -> shows excerpt and jumps
    makeMsg({ id: "00000000-0000-4000-8000-000000000030", seq: 30, role: "user", content: "跨页引用摘要", replyToMessageId: olderUser.id }),
    // User quoting out-of-window message without replyTargets -> shows "查看更早的引用消息" and jumps
    makeMsg({ id: "00000000-0000-4000-8000-000000000031", seq: 31, role: "user", content: "旧版跨页引用兜底", replyToMessageId: legacyUser.id }),
    // User quoting out-of-window attachment-only target via replyTargets
    makeMsg({ id: "00000000-0000-4000-8000-000000000032", seq: 32, role: "user", content: "跨页附件引用", replyToMessageId: "00000000-0000-4000-8000-000000000006" }),
  ];

  const replyTargets: Record<string, ReplyTarget> = {
    [olderUser.id]: { role: "user", content: olderUser.content },
    "00000000-0000-4000-8000-000000000003": {
      role: "system",
      content: "",
      assistantInteraction: {
        requestId: "req-task-out",
        kind: "reply",
        peerAgentId: agent.id,
        peerName: "引用回归助手",
        taskId: "task-out-1",
      },
    },
    "00000000-0000-4000-8000-000000000004": {
      role: "system",
      content: "",
      assistantInteraction: {
        requestId: "req-input",
        kind: "reply",
        peerAgentId: agent.id,
        peerName: "引用回归助手",
        taskNeedsUserInput: true,
      },
    },
    "00000000-0000-4000-8000-000000000005": {
      role: "system",
      content: "",
      assistantInteraction: {
        requestId: "req-ws-untitled",
        kind: "reply",
        peerAgentId: agent.id,
        peerName: "引用回归助手",
        workspaceActivity: "completed",
      },
    },
    "00000000-0000-4000-8000-000000000006": {
      role: "assistant",
      content: "",
      attachmentCount: 2,
      firstAttachmentName: "summary.pdf",
    },
  };

  await page.route(`**/api/conversations/${conversation.id}/messages*`, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("before")) {
      return route.fulfill({
        json: {
          messages: [olderUser, legacyUser],
          pageStart: 0,
          historyVersion: "0-" + "0".repeat(64),
          replyParts: {},
          replyPositions: {},
          traceRefs: {},
          promptFailures: {},
        },
      });
    }
    return route.fulfill({
      json: {
        messages: windowMessages,
        pageStart: 2,
        historyVersion: "0-" + "0".repeat(64),
        replyParts: {},
        replyPositions: {},
        replyTargets,
        traceRefs: {},
        promptFailures: {},
      },
    });
  });

  await page.goto(`/#chat/${conversation.id}`);
  const row = (text: string) => page.locator("article.message-turn").filter({ hasText: text });

  // No orphan "引用消息" capsules anywhere.
  await expect(page.locator(".message-reply").filter({ hasText: /^引用消息$/u })).toHaveCount(0);

  // Hidden cases.
  for (const hidden of ["隐藏窗口内任务回传引用", "隐藏跨页任务回传引用", "隐藏输入请求引用", "隐藏空系统引用", "隐藏未知助手引用"]) {
    await expect(row(hidden)).toBeVisible();
    await expect(row(hidden).locator(".message-reply")).toHaveCount(0);
  }

  // Meaningful previews.
  await expect(row("带标题工作台引用").locator(".message-reply")).toContainText("查看工作台回复 · 发布核对工作台");
  await expect(row("无标题工作台引用").locator(".message-reply")).toContainText("查看工作台回复");
  await expect(row("引用任务标题").locator(".message-reply")).toContainText("后台构建任务");
  await expect(row("引用无名附件").locator(".message-reply")).toContainText("1 个附件");
  await expect(row("引用有名附件").locator(".message-reply")).toContainText("release.log");
  await expect(row("跨页引用摘要").locator(".message-reply")).toContainText("跨页原始用户请求");
  await expect(row("旧版跨页引用兜底").locator(".message-reply")).toContainText("查看更早的引用消息");
  await expect(row("跨页附件引用").locator(".message-reply")).toContainText("summary.pdf");

  await page.screenshot({ path: info.outputPath("reply-quote-main-chat.png"), animations: "disabled" });

  // Clicking the cross-page quote loads earlier messages and focuses the target.
  await row("跨页引用摘要").locator(".message-reply button").click();
  await expect(page.locator(`article[data-message-id="${olderUser.id}"]`)).toBeFocused();
  await expect(page.locator(`article[data-message-id="${legacyUser.id}"]`)).toBeVisible();

  // Clicking the non-task workspace quote opens the linked workspace.
  await row("带标题工作台引用").locator(".message-reply button").click();
  await expect(page).toHaveURL(new RegExp(`#chat/${workspace.id}$`, "u"));

  // Channel out-of-window replyTargets preview.
  const { channel } = await (await request.post("/api/channels", {
    data: { title: "群引用回归", memberIds: [agent.id], leadAgentId: agent.id },
  })).json() as { channel: Channel };
  const channelOlder = {
    id: "00000000-0000-4000-8000-000000000101",
    channelId: channel.id,
    seq: 1,
    authorAgentId: agent.id,
    content: "群聊跨页原始消息",
    replyToMessageId: null,
    createdAt: now,
    artifacts: [],
  };
  const channelRecent = {
    id: "00000000-0000-4000-8000-000000000102",
    channelId: channel.id,
    seq: 2,
    authorAgentId: null,
    content: "回复群聊跨页消息",
    replyToMessageId: channelOlder.id,
    createdAt: now,
    artifacts: [],
  };
  const channelLegacy = {
    id: "00000000-0000-4000-8000-000000000103",
    channelId: channel.id,
    seq: 3,
    authorAgentId: null,
    content: "回复旧服务群聊消息",
    replyToMessageId: "00000000-0000-4000-8000-000000000100",
    createdAt: now,
    artifacts: [],
  };
  await page.route(`**/api/channels/${channel.id}*`, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("before")) {
      return route.fulfill({
        json: {
          channel,
          messages: [channelOlder],
          members: [{ agentId: agent.id, threadId: conversation.id, name: agent.name }],
          nextBefore: null,
        },
      });
    }
    return route.fulfill({
      json: {
        channel,
        messages: [channelRecent, channelLegacy],
        replyTargets: {
          [channelOlder.id]: { role: "assistant", authorAgentId: agent.id, content: channelOlder.content },
        },
        members: [{ agentId: agent.id, threadId: conversation.id, name: agent.name }],
        nextBefore: 2,
      },
    });
  });
  await page.goto(`/#channels/${channel.id}`);
  const recentRow = page.locator(`article[data-message-id="${channelRecent.id}"]`);
  const legacyRow = page.locator(`article[data-message-id="${channelLegacy.id}"]`);
  await expect(recentRow.locator(".message-reply")).toContainText("群聊跨页原始消息");
  await expect(legacyRow.locator(".message-reply")).toContainText("查看更早的引用消息");
  await page.screenshot({ path: info.outputPath("reply-quote-channel.png"), animations: "disabled" });
});
