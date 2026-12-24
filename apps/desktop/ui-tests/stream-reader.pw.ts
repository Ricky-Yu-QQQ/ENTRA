import { test, expect } from "./fixtures.js";
import type { WebSocketRoute } from "@playwright/test";

test("keeps the expanded tool reader anchored during two live Markdown streams", async ({
  page,
  request,
  browserName,
}) => {
  const post = async (path: string, data: object) => {
    const r = await request.post("/api/" + path, { data });
    expect(r.ok()).toBe(true);
    return r.json();
  };
  const { conversation } = await post("agents", {
    name: "Reader",
    providerId: "codex-app-server",
    greetingLanguage: "zh-CN",
  });
  const ids: string[] = [];
  for (const title of ["First", "Second"])
    ids.push(
      (
        await post("conversations/" + conversation.id + "/side-threads", {
          title,
        })
      ).conversation.id,
    );
  const runs = ids.map(() => crypto.randomUUID());
  let seq = 0;
  const ready = Promise.withResolvers<WebSocketRoute>();
  await page.routeWebSocket(/\/ws\?/u, (ws) => {
    const url = new URL(ws.url());
    seq = Number(url.searchParams.get("lastSeq"));
    ws.send(
      JSON.stringify({
        type: "journal",
        maxSeq: seq,
        journalGeneration:
          url.searchParams.get("journalGeneration") ?? "fixture",
      }),
    );
    ready.resolve(ws);
  });
  await page.goto("/#chat/" + ids[0]);
  await expect(page.locator(".composer textarea")).toBeVisible();
  const ws = await ready.promise;
  function emit(type: string, payload: object) {
    ids.forEach((conversationId, i) =>
      ws.send(
        JSON.stringify({
          event: {
            conversationId,
            runId: runs[i],
            id: crypto.randomUUID(),
            seq: ++seq,
            type,
            payload,
            createdAt: new Date().toISOString(),
          },
        }),
      ),
    );
  }
  const tool = (i: number) =>
    emit("tool_call", {
      step: {
        id: "tool" + i,
        label: "Inspect " + i,
        kind: "tool",
        startedAt: new Date().toISOString(),
        durationMs: 1,
        status: "completed",
      },
    });
  const append = (delta: string) =>
    emit("message_delta", { itemId: "answer", delta });
  emit("run_started", {});
  emit("tool_call", {
    step: {
      id: "note",
      kind: "commentary",
      label: "context",
      detail: "Earlier line\n".repeat(9),
      startedAt: new Date().toISOString(),
      durationMs: 1,
      status: "completed",
    },
  });
  for (let i = 0; i < 22; i++) tool(i);
  append("**Stable paragraph**");
  const feed = page.locator(".transcript"),
    group = feed.locator(".process-group").first(),
    root = feed.locator(".streaming .markdown");
  await expect(root).toContainText("Stable paragraph");
  await group.press("Enter");
  await expect(feed.locator(".trace-step")).toHaveCount(22);
  append("\n\n[reference][doc]\n\n" + "Body line\n".repeat(22) + "\nLive tail");
  await expect(root).toContainText("Live tail");
  const box = (await feed.boundingBox())!;
  console.log(browserName, "feed", box);
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  const top = () => feed.evaluate((e) => e.scrollTop);
  const offset = await root.evaluate(
    (e) =>
      e.getBoundingClientRect().top -
      e.closest(".transcript")!.getBoundingClientRect().top,
  );
  await page.mouse.wheel(0, Math.round(offset - box.height * 0.37));
  await expect.poll(top).toBeGreaterThan(120);
  await page.waitForTimeout(400);
  // Positive control: force layout while the body is absent, then restore
  // the same nodes and offset before the undisturbed frame sample.
  const control = await root.evaluate((el) => {
    const view = el.closest(".transcript")!;
    const y = view.scrollTop,
      height = view.scrollHeight,
      viewport = view.clientHeight;
    const fragment = document.createDocumentFragment();
    while (el.firstChild) fragment.append(el.firstChild);
    const reduced = view.scrollHeight,
      clamped = view.scrollTop;
    el.append(fragment);
    const restored = view.scrollHeight;
    view.scrollTop = y;
    return { y, height, viewport, reduced, clamped, restored };
  });
  console.log(browserName, "geometry", control);
  expect(control.height).toBe(control.restored);
  expect(control.y - control.clamped).toBeGreaterThan(100);
  expect(
    Math.abs(control.clamped - Math.max(0, control.reduced - control.viewport)),
  ).toBeLessThan(2);
  const initial = await root.evaluate((el) => {
    const view = el.closest(".transcript")!;
    const anchor = view.querySelectorAll(".trace-step")[9];
    const heading = view.querySelector(".process-group")!;
    const start = anchor.getBoundingClientRect().top;
    const y = view.scrollTop;
    const stable = el.firstChild!,
      tail = el.lastElementChild!.firstChild!;
    const stats = {
      frames: 0,
      jumps: 0,
      drift: 0,
      replaced: 0,
      heading: 0,
      min: y,
      max: y,
      height: view.scrollHeight,
      viewport: view.clientHeight,
    };
    let running = true;
    const prop = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollTop",
    )!;
    Object.defineProperty(view, "scrollTop", {
      configurable: true,
      get: prop.get,
      set(value) {
        if (value - view.scrollTop > 100) stats.jumps++;
        prop.set!.call(view, value);
      },
    });
    function sample() {
      if (!running) return;
      stats.frames++;
      stats.min = Math.min(stats.min, view.scrollTop);
      stats.max = Math.max(stats.max, view.scrollTop);
      stats.drift = Math.max(
        stats.drift,
        Math.abs(start - anchor.getBoundingClientRect().top),
      );
      if (!stable.isConnected || !tail.isConnected) stats.replaced++;
      if (
        heading.getBoundingClientRect().bottom >
        view.getBoundingClientRect().top
      )
        stats.heading++;
      requestAnimationFrame(sample);
    }
    sample();
    Object.assign(window, {
      stopSampling: () => {
        running = false;
        Reflect.deleteProperty(view, "scrollTop");
        return { ...stats, endHeight: view.scrollHeight };
      },
    });
    return { start, y };
  });
  expect(initial.start).toBeGreaterThan(box.y);
  expect(initial.start).toBeLessThan(box.y + box.height);
  for (let i = 1; i <= 69; i++) {
    await page.waitForTimeout(130);
    append(" token" + i);
    if (i % 12 === 0) tool(22 + i / 12);
  }
  await expect(root).toContainText("token69");
  await expect(feed.locator(".run-process")).toHaveCount(2);
  await expect(feed.locator(".run-process").first().locator(".trace-step")).toHaveCount(22);
  await expect(feed.locator(".run-process").last().locator(".process-group")).toContainText("Inspect 27");
  const stats = await page.evaluate(() =>
    (
      window as unknown as { stopSampling: () => Record<string, number> }
    ).stopSampling(),
  );
  console.log(browserName, initial, stats);
  expect(stats.frames).toBeGreaterThan(69);
  expect(stats.endHeight).toBeGreaterThan(stats.height);
  expect.soft(stats).toMatchObject({ heading: 0, replaced: 0, jumps: 0 });
  expect.soft(stats.drift).toBeLessThan(1);
  expect.soft(stats.max - stats.min).toBeLessThan(1);
  await expect(group).toHaveAttribute("aria-expanded", "true");
  append(
    "\n\n[doc]: https://example.org/\n\nTitle\n---\n\n<script>bad()</script>",
  );
  await expect(root.locator("a")).toHaveAttribute(
    "href",
    "https://example.org/",
  );
  await expect(root.locator("h2")).toHaveText("Title");
  await expect(root.locator("script")).toHaveCount(0);
  await page.mouse.wheel(0, -110);
  await expect.poll(top).toBeLessThan(initial.y - 20);
  await page.mouse.wheel(0, 4000);
  const gap = () =>
    feed.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  await expect.poll(gap).toBeLessThan(2);
  append("\n\n" + "Follow again\n".repeat(12));
  await expect(root).toContainText("Follow again");
  await expect.poll(gap).toBeLessThan(2);
  await feed.locator(".run-process").last().locator(".process-group").click();
  await expect(feed.locator(".trace-step")).toHaveCount(27);
});
