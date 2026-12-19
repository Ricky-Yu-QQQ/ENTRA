import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as playwright, type Page } from "@playwright/test";

export { expect } from "@playwright/test";

export const chatPicker = (page: Page) => page.getByRole("button", { name: "会话列表", exact: true });
export async function openChatPicker(page: Page) {
  await chatPicker(page).press("ArrowDown");
  return page.locator(".conversation-switcher > .workspace-popover-panel");
}

export function returningTab() {
  sessionStorage.setItem("entra.launched", "1");
}

async function withDaemon(use: (url: string) => Promise<void>) {
  const daemon = fork(fileURLToPath(new URL("./server.mts", import.meta.url)), {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, ENTRA_UI_TEST_PORT: "0" },
  });
  const exited = once(daemon, "exit");
  try {
    const url = await Promise.race([
      once(daemon, "message").then(([message]) => {
        if (typeof message !== "string") throw new Error("Invalid isolated UI daemon address");
        return message;
      }),
      exited.then(([code]) => { throw new Error(`Isolated UI daemon stopped during startup (${code})`); }),
    ]);
    await use(url);
  } finally {
    daemon.kill("SIGTERM");
    await exited;
  }
}

// Each worker owns its workspace. Tests that need a clean database still opt in separately.
export const test = playwright.extend<{}, { workerURL: string }>({
  workerURL: [async ({}, use) => withDaemon(use), { scope: "worker" }],
  context: async ({ context }, use, info) => {
    // Most scenarios exercise a workspace after its first launch in this tab.
    if (!info.tags.includes("@launch")) {
      await context.addInitScript(returningTab);
    }
    await use(context);
  },
  baseURL: async ({ workerURL }, use, info) => {
    if (info.tags.includes("@fresh-daemon")) return withDaemon(use);
    await use(workerURL);
  },
  browser: [async ({ browser }, use) => {
    const directory = process.env.ENTRA_UI_V8_DIRECTORY;
    if (!directory) return use(browser);
    const captureFile = () => join(directory, `${randomUUID()}.json`);

    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...options) => {
      const context = await newContext(...options);
      const captures = new Map<Page, { started: Promise<void>; save: () => Promise<void> }>();

      function capture(page: Page) {
        const previous = captures.get(page);
        if (previous) return previous;
        const session = context.newCDPSession(page);
        const started = session.then(async (profiler) => {
          await profiler.send("Profiler.enable");
          await profiler.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
        });
        async function snapshot() {
          await started;
          const { result } = await (await session).send("Profiler.takePreciseCoverage");
          const scripts = result.flatMap(({ url, functions }) => {
            const pathname = URL.parse(url)?.pathname;
            return pathname && /^\/assets\/[^/]+\.js$/u.test(pathname) ? [{ pathname, functions }] : [];
          });
          if (scripts.length > 0) await writeFile(captureFile(), JSON.stringify(scripts));
        }

        // The old document's JavaScript can be garbage-collected during a reload or navigation.
        function snapshotBefore<Options extends unknown[], Result>(navigate: (...options: Options) => Promise<Result>) {
          return async (...options: Options) => {
            await snapshot();
            return navigate(...options);
          };
        }
        page.goto = snapshotBefore(page.goto.bind(page));
        page.reload = snapshotBefore(page.reload.bind(page));
        page.goBack = snapshotBefore(page.goBack.bind(page));
        page.goForward = snapshotBefore(page.goForward.bind(page));
        let saved: Promise<void> | undefined;
        const save = () => saved ??= snapshot();

        const closePage = page.close.bind(page);
        page.close = async (...options) => {
          try { await save(); }
          finally { await closePage(...options); }
        };
        const result = { started, save };
        captures.set(page, result);
        return result;
      }

      const newPage = context.newPage.bind(context);
      context.newPage = async (...options) => {
        const page = await newPage(...options);
        await capture(page).started;
        return page;
      };

      const closeContext = context.close.bind(context);
      context.close = async (...options) => {
        try {
          await Promise.all([...captures.entries()].filter(([page]) => !page.isClosed()).map(([, capture]) => capture.save()));
        } finally {
          await closeContext(...options);
        }
      };
      return context;
    };
    try { await use(browser); }
    finally { browser.newContext = newContext; }
  }, { scope: "worker" }],
});
