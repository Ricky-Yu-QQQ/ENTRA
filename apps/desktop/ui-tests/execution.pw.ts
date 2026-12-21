import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixtures.js";

test("reads delayed execution history through the desktop composer", async ({
  page,
  request,
}) => {
  const created = await request.post("/api/agents", {
    data: {
      name: "Review",
      providerId: "codex-app-server",
      greetingLanguage: "en",
    },
  });
  const {
    conversation: { id },
  } = await created.json();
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
    // The regular fixture provides navigation. Forward both conversation
    // endpoints to the isolated scheduler without exposing its token to JS.
    await page.route(
      new RegExp("/api/conversations/" + id + "/(prompt|messages)(\\?|$)"),
      async (route) => {
        const target = new URL(route.request().url());
        const response = await route.fetch({
          url: url + target.pathname + target.search,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + token,
          },
          maxRedirects: 0,
        });
        await route.fulfill({ response });
      },
    );
    await page.goto("/#chat/" + id);
    const editor = page.locator(".composer textarea");
    await editor.fill("Review this");
    await editor.press("Enter");
    const feed = page.locator(".transcript");
    await expect(feed).toContainText("Accepted for review");
    child.send("finish");
    await expect(feed).toContainText("Reviewed without a business task");
    await page.reload();
    await expect(
      feed.getByText("Reviewed without a business task", { exact: true }),
    ).toHaveCount(1);
  } finally {
    child.kill();
    await exited;
  }
});
