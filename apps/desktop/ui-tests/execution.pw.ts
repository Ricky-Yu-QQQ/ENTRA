import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

test("reads delayed execution history through the desktop composer", async ({
  page,
}) => {
  const id = randomUUID();
  await page.addInitScript(() => sessionStorage.setItem("entra.launched", "1"));
  const child = fork(
    fileURLToPath(new URL("./execution-daemon.mts", import.meta.url)),
    [id],
    { execArgv: ["--import", "tsx"] },
  );
  const exited = once(child, "exit");
  try {
    const [{ url, token }] = await Promise.race([
      once(child, "message"),
      exited.then(() => {
        throw Error("Execution server exited");
      }),
    ]);
    const frames: string[] = [];
    page.on("websocket", (socket) =>
      socket.on("framereceived", (frame) => {
        const value = JSON.parse(String(frame.payload));
        if (value.event?.type === "message_added")
          frames.push(value.event.payload.message.content);
      }),
    );
    const session = await page.request.post(url + "/api/auth/session", {
      data: { token },
    });
    expect(session.status()).toBe(204);
    expect(
      (
        await page.request.get(url + "/api/conversations/side/messages")
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.get(url + "/api/agents", {
          headers: { origin: "https://untrusted.invalid" },
        })
      ).status(),
    ).toBe(403);
    const snapshot = await (
      await page.request.get(url + "/api/conversations?cursor=1")
    ).json();
    expect(snapshot.conversations.map((c: { id: string }) => c.id)).toEqual([
      id,
    ]);
    await page.goto(url + "/#chat/" + id);
    const editor = page.locator(".composer textarea");
    await editor.fill("Review this");
    await editor.press("Enter");
    const feed = page.locator(".transcript");
    await expect(feed).toContainText("Accepted for review");
    child.send("finish");
    await expect(feed).toContainText("Reviewed without a business task");
    await expect
      .poll(() => frames)
      .toEqual([
        "Review this",
        "Accepted for review",
        "Reviewed without a business task",
      ]);
    await page.reload();
    await expect(
      feed.getByText("Reviewed without a business task", { exact: true }),
    ).toHaveCount(1);
  } finally {
    child.kill();
    await exited;
  }
});
