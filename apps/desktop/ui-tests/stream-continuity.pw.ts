import { expect, test } from "./fixtures.js";
import type { WebSocketRoute } from "@playwright/test";

for (const scenario of [
  "ack",
  "progress",
  "partial",
  "missing300",
  "missing700",
  "stale",
  "replay",
  "normal",
  "duplicate",
  "reconnect",
]) {
  test("stream continuity " + scenario, async ({ page, request }) => {
    const { conversation } = await (
      await request.post("/api/agents", {
        data: {
          name: "Stream",
          providerId: "codex-app-server",
          greetingLanguage: "zh-CN",
        },
      })
    ).json();
    const conversationId = conversation.id,
      runId = crypto.randomUUID(),
      first = crypto.randomUUID(),
      second = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const position = { afterMessageSeq: 1, createdAt };
    const message = (
      id: string,
      seq: number,
      content: string,
      role = "assistant",
    ) => ({
      id,
      seq,
      role,
      runId,
      conversationId,
      content,
      createdAt,
      traceSteps: [],
      artifacts: [],
    });
    const base = message(crypto.randomUUID(), 1, "base", "user");
    // Match the incident's aggregate lengths and event counts without using chat text.
    const multi = ["ack", "progress", "partial"].includes(scenario);
    const firstBody = "**Alpha308** end".padEnd(multi ? 534 : 16, "甲");
    const secondBody = "Beta308 end".padEnd(861, "乙");
    const one = message(first, 4, firstBody);
    const two = message(second, 5, secondBody);
    let rows = [base],
      reads = 0;
    await page.route(
      "**/api/conversations/" + conversationId + "/messages?*",
      async (route) => {
        const messages = rows;
        if (scenario === "normal" && rows.length === 2)
          await new Promise((r) => setTimeout(r, 400));
        reads++;
        await route.fulfill({
          json: {
            messages,
            replyPositions: {
              [first]: position,
              [second]: { ...position, afterMessageSeq: 3 },
            },
          },
        });
      },
    );
    let socket: WebSocketRoute,
      seq = 0,
      connections = 0;
    await page.routeWebSocket(/\/ws\?/u, (ws) => {
      socket = ws;
      const url = new URL(ws.url());
      seq = Number(url.searchParams.get("lastSeq"));
      const replay = connections++ > 0 && scenario === "replay";
      ws.send(
        JSON.stringify({
          type: "journal",
          journalGeneration:
            url.searchParams.get("journalGeneration") ?? "test",
          maxSeq: seq + Number(replay),
        }),
      );
      if (replay) emit("run_finished");
    });
    function emit(type: string, payload: object = {}) {
      const frame = JSON.stringify({
        event: {
          id: crypto.randomUUID(),
          seq: ++seq,
          conversationId,
          runId,
          type,
          payload,
          createdAt,
        },
      });
      socket.send(frame);
      if (scenario === "duplicate") socket.send(frame);
    }
    const delta = (messageId: string, delta: string) =>
      emit("message_delta", {
        itemId: messageId,
        messageId,
        delta,
        replyPosition:
          messageId === first ? position : { ...position, afterMessageSeq: 3 },
      });
    await page.goto("/#chat/" + conversationId);
    const feed = page.locator(".transcript");
    await expect(feed).toContainText("base");
    await expect.poll(() => connections).toBe(1);
    emit("run_started");
    delta(first, "**Alpha308**");
    await expect(feed).toContainText("Alpha308");
    await page.evaluate(() => {
      const stats = {
        frames: 0,
        missing: 0,
        duplicate: 0,
        beta: false,
        order: 0,
      };
      Object.assign(window, { stats });
      function sample() {
        const texts = Array.from(
          document.querySelectorAll(".transcript .bubble"),
          (e) => e.textContent ?? "",
        );
        stats.frames++;
        if (texts.some((t) => t.includes("Beta308"))) stats.beta = true;
        for (const word of stats.beta
          ? ["Alpha308", "Beta308"]
          : ["Alpha308"]) {
          const n = texts.filter((t) => t.includes(word)).length;
          if (!n) stats.missing++;
          if (n > 1) stats.duplicate++;
        }
        if (
          stats.beta &&
          texts.findIndex((t) => t.includes("Alpha308")) >
            texts.findIndex((t) => t.includes("Beta308"))
        )
          stats.order++;
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    const refresh = async () => {
      const before = reads;
      emit("message_added");
      await expect.poll(() => reads).toBeGreaterThan(before);
      await page.waitForTimeout(90);
    };
    function finishSegment(id: string, tail: string, count: number) {
      for (let i = 0; i < count; i++)
        delta(
          id,
          tail.slice(
            Math.floor((i * tail.length) / count),
            Math.floor(((i + 1) * tail.length) / count),
          ),
        );
    }
    if (multi) {
      rows = [base, message(crypto.randomUUID(), 2, "followup", "user")];
      await refresh();
      finishSegment(first, firstBody.slice("**Alpha308**".length), 310);
      await expect(feed).toContainText(firstBody.replaceAll("**", ""));
      rows = [...rows, message(crypto.randomUUID(), 3, scenario)];
      await refresh();
      delta(second, "Beta308");
      await expect.soft(feed).toContainText("Beta308", { timeout: 500 });
      rows = [...rows, one];
      await refresh();
      await expect
        .soft(feed.locator("article").filter({ hasText: "Alpha308 end" }))
        .toHaveCount(1, { timeout: 300 });
      finishSegment(second, secondBody.slice("Beta308".length), 458);
      await expect.soft(feed).toContainText(secondBody, { timeout: 2000 });
    } else delta(first, " end");
    await refresh();
    const complete = multi ? [...rows, two] : [base, one];
    if (["replay", "reconnect"].includes(scenario)) {
      rows = complete;
      await socket!.close({ code: 1012 });
      await expect.poll(() => connections).toBe(2);
    }
    if (scenario !== "replay") emit("run_finished");
    if (scenario === "partial") {
      rows = complete.filter((m) => m.id !== first);
      await refresh();
      rows = complete;
      await refresh();
    } else if (scenario.startsWith("missing")) {
      await page.waitForTimeout(Number(scenario.slice(7)));
      rows = complete;
      if (scenario === "missing300") await refresh();
    } else rows = complete;
    await expect
      .soft(feed.locator("article").filter({ hasText: "Alpha308 end" }))
      .toHaveCount(1, { timeout: 2500 });
    if (scenario === "stale") {
      rows = [base];
      await refresh();
      await page.waitForTimeout(300);
      rows = complete;
      await refresh();
    }
    await page.waitForTimeout(150);
    const stats = await page.evaluate(
      () => (window as unknown as { stats: Record<string, number> }).stats,
    );
    console.log(scenario, stats);
    expect(stats.frames).toBeGreaterThan(3);
    expect(stats).toMatchObject({ missing: 0, duplicate: 0, order: 0 });
    await expect(feed.locator(".streaming")).toHaveCount(0);
    await page.reload();
    await expect(feed).toContainText("Alpha308 end");
    if (multi) {
      await expect(feed).toContainText(/Alpha308 end.*followup.*Beta308 end/s);
      await expect(feed).toContainText(firstBody.replaceAll("**", ""));
      await expect(feed).toContainText(secondBody);
    }
  });
}
