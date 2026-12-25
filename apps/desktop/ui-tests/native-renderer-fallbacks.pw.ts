import type { ProviderProfile } from "@entra/contracts";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

type Connection = { port: number; token: string | null };
type NativeControls = {
  interruptStream(): void;
  resumeStream(): void;
  sendLateFrame(): void;
  openedStreams: number[];
  closedStreams: number[];
};
type NativeTestWindow = Window & {
  nativeRenderer: NativeControls;
  readNativeClipboard(): Promise<string | null>;
  tryNativeConnect(args: Connection): Promise<void>;
  pickNativeCli(title: string): Promise<{ path?: string; error?: string }>;
  openNativeUrl(url: string): Promise<string | undefined>;
};

async function mockNativeBridge(page: Page) {
  await page.addInitScript(() => {
    const testWindow = window as unknown as NativeTestWindow;
    let endStream: () => void;
    let sendPrevious: (frame: string) => void;
    let holdJournal = false;
    let maximized = false;
    let callbackId = 0;
    const journal = JSON.stringify({ type: "journal", journalGeneration: "native-renderer-fixture", maxSeq: 0 });
    testWindow.nativeRenderer = {
      interruptStream() {
        holdJournal = true;
        endStream();
      },
      resumeStream() {
        holdJournal = false;
        sendPrevious(journal);
      },
      sendLateFrame: () => sendPrevious(journal), openedStreams: [], closedStreams: [],
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => ++callbackId,
        async invoke(command: string, args: Connection & {
          path: string; method: string; body: object | null; title: string; id: number; url: string;
          frames: { onmessage(frame: string): void };
        }) {
          switch (command) {
            case "plugin:window|is_maximized": return maximized;
            case "plugin:window|toggle_maximize": maximized = !maximized; return;
            case "plugin:window|minimize":
            case "plugin:window|close": document.body.dataset.windowCommand = command; return;
            case "read_clipboard_image": return testWindow.readNativeClipboard();
            case "notification_denied": return sessionStorage.grant === "deny";
            case "connection_info": return [Number(location.port), true];
            case "connect": {
              await testWindow.tryNativeConnect({ port: args.port, token: args.token });
              return { version: "1.1.2", canRestart: false, restartError: null };
            }
            case "plugin:app|version": return "1.1.2";
            case "api_request": {
              const response = await fetch(args.path, {
                method: args.method,
                headers: args.body === null ? undefined : { "Content-Type": "application/json" },
                body: args.body === null ? undefined : JSON.stringify(args.body),
              });
              return { status: response.status, body: await response.text() };
            }
            case "stream_events":
              testWindow.nativeRenderer.openedStreams.push(args.id);
              sendPrevious = args.frames.onmessage;
              if (!holdJournal) sendPrevious(journal);
              return new Promise((resolve) => { endStream = () => resolve(undefined); });
            case "close_stream":
              testWindow.nativeRenderer.closedStreams.push(args.id);
              endStream();
              return;
            case "pick_runner_executable": {
              const picked = await testWindow.pickNativeCli(args.title);
              if (picked.error) throw picked.error;
              return picked.path ?? null;
            }
            case "desktop_update_check": return { status: "current" };
            case "plugin:opener|open_url": {
              const error = await testWindow.openNativeUrl(args.url);
              if (error) throw error;
              return;
            }
          }
          throw new Error(`Unexpected native command: ${command}`);
        },
      },
    });
  });
}

test("keeps conversation navigation in the native header without a share action", async ({ page, request }) => {
  const bot = await request.post("/api/agents", { data: {
    name: "原生会话助手", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "zh-CN",
  } });
  const { conversation } = await bot.json();
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await mockNativeBridge(page);
  await page.goto(`/#chat/${conversation.id}`);
  await expect(page.locator(".native-chat-header .conversation-switcher")).toBeVisible();
  await expect(page.getByRole("button", { name: "分享会话" })).toHaveCount(0);
});

test("reconnects the native event stream and restores sign-in after token expiry", async ({ page }, info) => {
  const attempts: Connection[] = [];
  const token = "fixture-access-token";
  await page.exposeFunction("tryNativeConnect", (args: Connection) => {
    attempts.push(args);
  });
  let expired = false;
  await page.route("**/api/providers/local-auth", (route) => expired
    ? route.fulfill({ status: 401, json: { code: "SESSION_EXPIRED", message: "连接已失效" } })
    : route.continue());
  await mockNativeBridge(page);
  await page.goto("/#chat");

  const port = page.getByRole("spinbutton", { name: "守护进程端口" });
  const secret = page.getByLabel("本地访问令牌");
  const connect = page.getByRole("button", { name: "连接", exact: true });
  const daemonPort = Number(new URL(page.url()).port);

  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const indicator = settings.locator(".settings-daemon .status-dot.online");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByRole("button", { name: "设备与配对", exact: true }).click();
  const endpoint = `127.0.0.1:${daemonPort}`;
  await expect(settings.getByRole("status", { name: endpoint, exact: true })).toHaveText(endpoint);
  await expect(indicator).toHaveCount(1);
  await page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.interruptStream());
  await expect(indicator).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("native-stream-disconnected.png") });
  await expect.poll(() => page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.openedStreams)).toEqual([1, 2]);
  await page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.resumeStream());
  await expect(indicator).toHaveCount(1);

  expired = true;
  await settings.getByRole("button", { name: "运行时", exact: true }).click();
  await expect(connect).toBeVisible();
  await expect(port).toHaveValue(String(daemonPort));
  await expect(secret).toBeEmpty();
  await page.screenshot({ path: info.outputPath("native-session-expired.png") });
  await page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.sendLateFrame());
  expect(await page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.closedStreams)).toEqual([2]);
  expired = false;
  await secret.fill(token);
  await secret.press("Enter");
  await expect(page.getByRole("button", { name: "设置", exact: true })).toBeVisible();
  expect(attempts).toEqual([{ port: daemonPort, token: null }, { port: daemonPort, token }]);
});

test("retries the native CLI picker and preserves its selection until the daemon saves it", async ({ page }, info) => {
  const selected = "/fixture/bin/codex";
  const attempts: string[] = [];
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await page.exposeFunction("pickNativeCli", (title: string) => {
    attempts.push(title);
    if (attempts.length === 1) return {};
    if (attempts.length === 2) return { error: "系统文件选择器暂不可用" };
    return { path: selected };
  });
  let saved = false;
  await page.route("**/api/providers", async (route) => {
    const response = await route.fetch();
    const { providers }: { providers: ProviderProfile[] } = await response.json();
    await route.fulfill({ response, json: { providers: providers.map((runner) => runner.id === "codex-app-server"
      ? { ...runner, command: saved ? selected : "codex", executableSource: saved ? "configured" : "path" }
      : runner) } });
  });
  const requests: unknown[] = [];
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/providers/codex-app-server/executable", async (route) => {
    expect(route.request().method()).toBe("PATCH");
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return route.fulfill({ status: 503, json: { message: "守护进程暂时无法检查文件" } });
    await finish.promise;
    saved = true;
    await route.fulfill({ status: 204 });
  });
  await mockNativeBridge(page);
  await page.goto("/#providers");
  await page.getByRole("link", { name: /^Codex/u }).click();
  const provider = page.getByRole("dialog", { name: "Codex", exact: true });
  await provider.getByRole("button", { name: "配置 CLI", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "配置 Codex CLI", exact: true });
  const path = dialog.getByRole("textbox", { name: "守护进程主机上的可执行文件路径" });
  const browse = dialog.getByRole("button", { name: "浏览文件" });
  const save = dialog.getByRole("button", { name: "保存并检查" });

  await browse.click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(path).toBeEmpty();
  await expect(save).toBeDisabled();
  await browse.click();
  await expect(dialog.getByRole("alert")).toHaveText("系统文件选择器暂不可用");
  await page.screenshot({ path: info.outputPath("native-cli-picker-retry.png") });
  await browse.click();
  await expect(path).toHaveValue(selected);
  await path.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText("守护进程暂时无法检查文件");
  await expect(path).toHaveValue(selected);

  try {
    await save.click();
    await expect(dialog.getByRole("status")).toHaveText("正在配置并检查运行时…");
    await expect(browse).toBeDisabled();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(dialog).toBeVisible();
  } finally {
    finish.resolve();
  }
  await expect(dialog).toBeHidden();
  await expect(provider.getByText("指定的可执行文件", { exact: true })).toBeVisible();
  expect(requests).toEqual([{ command: selected }, { command: selected }]);
  expect(attempts).toEqual(Array(3).fill("选择 CLI 可执行文件"));
});

test("opens Gmail in the system browser and retries the same authorization after an opener failure",
  { tag: "@fresh-daemon" }, async ({ page, request }) => {
    await expect(await request.patch("/api/connectors/oauth/gmail", {
      data: { clientId: "gmail-ui-fixture", secret: "fixture-only" },
    })).toBeOK();
    const opened: string[] = [];
    await page.exposeFunction("tryNativeConnect", () => undefined);
    await page.exposeFunction("openNativeUrl", (url: string) => {
      opened.push(url);
      return opened.length === 1 ? "系统浏览器暂不可用" : undefined;
    });
    await mockNativeBridge(page);
    await page.goto("/#connectors");
    await page.getByRole("button", { name: "连接 Gmail", exact: true }).click();
    await page.getByRole("dialog", { name: "连接 Gmail" }).getByRole("button", { name: "连接", exact: true }).click();
    const login = page.getByRole("dialog", { name: "登录 Gmail" });
    await expect(login.getByRole("alert")).toContainText("浏览器未打开");
    expect(new URL(opened[0]).origin).toBe("https://accounts.google.com");
    await login.getByRole("link", { name: "打开登录页" }).click();
    await expect(login.getByRole("alert")).toHaveCount(0);
    expect(opened).toEqual([opened[0], opened[0]]);
    let offline = true;
    await page.route("**/api/connectors/logins/*", (route) =>
      offline && route.request().method() === "DELETE" ? route.fulfill({ status: 503 }) : route.continue());
    await login.getByRole("button", { name: "取消登录" }).click();
    await expect(login.getByRole("alert")).toContainText("未能取消登录");
    await expect(login.getByRole("button", { name: "仅关闭窗口" })).toBeVisible();
    offline = false;
    await login.getByRole("button", { name: "取消登录" }).click();
    await expect(login).toBeHidden();
    expect((await (await request.get("/api/connectors")).json()).accounts).toEqual([]);
  });

test("lets a native Grok device-code sign-in continue after clipboard and browser failures", async ({ page }, info) => {
  const login = { status: "pending", verificationUrl: "https://signin.example.test/device", userCode: "FIXTURE-CODE" };
  const opened: string[] = [];
  const cancelled: string[] = [];
  const copied: string[] = [];
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await page.exposeFunction("openNativeUrl", (url: string) => {
    opened.push(url);
    return opened.length === 1 ? "系统浏览器暂不可用" : undefined;
  });
  await page.exposeFunction("copyNativeCode", (code: string) => { copied.push(code); });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await page.route("**/api/providers", async (route) => {
    const response = await route.fetch();
    const { providers }: { providers: ProviderProfile[] } = await response.json();
    await route.fulfill({ response, json: { providers: providers.map((runner) => runner.id === "grok-acp"
      ? { ...runner, isolationMode: "host", status: "auth_required" }
      : runner) } });
  });
  await page.route("**/api/providers/grok-acp/login", (route) => {
    if (route.request().method() === "DELETE") {
      cancelled.push(route.request().method());
      return route.fulfill({ json: { status: "idle" } });
    }
    return route.fulfill({ json: login });
  });
  await mockNativeBridge(page);
  await page.goto("/#providers");
  await page.getByRole("button", { name: "连接 Grok", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "连接 Grok", exact: true });
  const code = dialog.getByText(login.userCode, { exact: true });
  await expect(code).toBeVisible();
  const copy = dialog.getByRole("button", { name: "复制设备码" });
  const openBrowser = dialog.getByRole("link", { name: "在浏览器继续" });
  await copy.click();
  await expect(dialog.getByRole("alert")).toHaveText("复制失败，可以选中设备码手动复制。");
  await openBrowser.click();
  await expect(dialog.getByRole("alert")).toHaveText("系统浏览器暂不可用");
  await page.screenshot({ path: info.outputPath("native-device-browser-retry.png"), mask: [code] });

  await page.evaluate(() => {
    const testWindow = window as unknown as Window & { copyNativeCode(code: string): Promise<void> };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: testWindow.copyNativeCode } });
  });
  await copy.click();
  await expect(dialog.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(copied).toEqual([login.userCode]);
  await openBrowser.click();
  await expect.poll(() => opened).toEqual([login.verificationUrl, login.verificationUrl]);
  expect(page.context().pages()).toHaveLength(1);
  await dialog.getByRole("button", { name: "取消登录" }).click();
  await expect(dialog).toBeHidden();
  expect(cancelled).toEqual(["DELETE"]);
});

test("uses the Linux clipboard bridge for an empty WebView paste without replacing text", async ({ page, request }) => {
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await mockNativeBridge(page);
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Linux x86_64" }));
  let reads = 0;
  await page.exposeFunction("readNativeClipboard", () => {
    reads++;
    if (reads === 1) return null;
    if (reads === 2) throw new Error("读取剪贴板暂时失败");
    return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=";
  });
  const result = await request.post("/api/agents", { data: {
    name: "Linux 剪贴板测试", providerId: "codex-app-server", greetingLanguage: "zh-CN",
  } });
  await expect(result).toBeOK();
  await page.goto(`/#chat/${(await result.json()).conversation.id}`);
  const editor = page.getByRole("textbox", { name: "消息", exact: true });
  await editor.fill("保留文字");
  const emptyPaste = () => editor.evaluate((field) => {
    field.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true }));
  });
  await emptyPaste();
  await expect.poll(() => reads).toBe(1);
  await emptyPaste();
  await expect(page.getByRole("alert")).toContainText("读取剪贴板暂时失败");
  await editor.dispatchEvent("keydown", { key: "v", ctrlKey: true, bubbles: true });
  await expect(page.getByRole("button", { name: /^移除附件 图片 \d{2}-\d{2}-\d{2} \d{8}\.png$/ })).toBeVisible();
  await expect(editor).toHaveValue("保留文字");
});

test("keeps Linux web chat flush with the window edge", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Linux x86_64" }));
  await page.goto("/#chat");
  await expect(page.locator(".shell")).toHaveCSS("padding-right", "0px");
});

test("uses Linux titlebar controls and requests a guarded close", async ({ page }, info) => {
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await mockNativeBridge(page);
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Linux x86_64" }));
  await page.goto("/#chat");
  const bar = page.locator(".linux-titlebar");
  await expect(bar).toHaveAttribute("data-tauri-drag-region", "deep");
  await expect(page.locator(".shell")).toHaveCSS("padding-right", "4px");
  await bar.getByRole("button", { name: "最大化" }).press("Enter");
  await expect(page.locator(".linux-edge")).toHaveCount(0);
  await expect(page.locator(".shell")).toHaveCSS("padding-right", "4px");
  await bar.getByRole("button", { name: "还原" }).click();
  await expect(page.locator(".linux-edge")).toHaveCount(8);
  await bar.getByRole("button", { name: "最小化" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-window-command", "plugin:window|minimize");
  await bar.getByRole("button", { name: "关闭窗口" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-window-command", "plugin:window|close");
  await page.screenshot({ path: info.outputPath("linux-window.png"), animations: "disabled" });
});

for (const group of [false, true]) {
  test(`Linux WebKit restores deleted plain text in ${group ? "channel" : "private"} drafts`, async ({ page, request }) => {
    await page.exposeFunction("tryNativeConnect", () => undefined);
    await mockNativeBridge(page);
    await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Linux x86_64" }));
    const post = async (path: string, data: object) => (await request.post("/api/" + path, { data })).json();
    const { agent, conversation } = await post("agents", { name: group ? "撤销群" : "撤销私聊", greetingLanguage: "zh-CN", providerId: "codex-app-server" });
    const route = group ? "channels/" + (await post("channels", { title: "草稿", memberIds: [agent.id] })).channel.id
      : "chat/" + conversation.id;
    await page.goto("/#" + route);
    const field = page.locator(group ? ".channel-compose textarea" : ".composer textarea");
    await field.click();
    const sends: string[] = [];
    page.on("request", r => {
      if (r.method() === "POST" && /\/(messages|prompt)$/u.test(r.url())) sends.push(r.url());
    });
    for (const text of ["abcd", "中文测试"]) {
      for (const [keys, after] of [
        [["Backspace"], text.slice(0, 3)],
        [[process.platform === "darwin" ? "Meta+ArrowLeft" : "Home", "Delete"], text.slice(1)],
        [["Shift+ArrowLeft", "Shift+ArrowLeft", "Backspace"], text.slice(0, 2)],
        [["Backspace", "Backspace", "Backspace"], text.slice(0, 1)],
        [["ControlOrMeta+a", "Delete"], ""],
      ] as const) {
        await field.fill("");
        if (text === "abcd") await field.pressSequentially(text);
        else await page.keyboard.insertText(text);
        for (const key of keys) await page.keyboard.press(key);
        expect(await field.inputValue()).toBe(after);
        for (let i = 0; i < (after.length === 1 ? 3 : 1) && await field.inputValue() !== text; i++) {
          await page.keyboard.press("Control+z");
        }
        expect(await field.inputValue()).toBe(text);
        await expect(field).toBeFocused();
      }
    }
    await page.reload();
    await expect(field).toHaveValue("中文测试");
    expect(sends).toEqual([]);
  });
}

test("Linux honors saved denial when WebKit reports default after restart @fresh-daemon", async ({page}) => {
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await mockNativeBridge(page);
  await page.addInitScript(() => {
    sessionStorage.grant = "deny";
    Object.defineProperty(navigator, "platform", { value:"Linux x86_64" });
    Object.defineProperty(window, "Notification", { value: class {
      static permission = "default";
      static async requestPermission() { sessionStorage.prompted = "yes"; return "denied"; }
    }});
  });
  await page.goto("/#settings");
  for (const mode of ["标准", "积极"]) {
    const settings = page.getByRole("dialog", {name:"设置", exact:true});
    await expect(settings.getByText("已拒绝系统通知。")).toBeVisible();
    await settings.getByRole("combobox", {name:"系统通知"}).click();
    await page.getByRole("listbox", {name:"系统通知"}).getByRole("option", {name:mode, exact:true}).click();
    expect(await page.evaluate(() => sessionStorage.prompted)).toBeUndefined();
    await page.reload();
  }
});

test("Linux keeps the second channel action registered across a delayed NotificationClosed @fresh-daemon", async ({page, request}) => {
  await page.exposeFunction("tryNativeConnect", () => undefined);
  await mockNativeBridge(page);
  const post = async (path:string, data:object) => (await request.post("/api/" + path, {data})).json();
  const {agent, conversation} = await post("agents", {name:"通知测试", providerId:"codex-app-server", greetingLanguage:"zh-CN"});
  const {channel} = await post("channels", {title:"通知测试群", memberIds:[agent.id]});
  let progress = false;
  await page.route("**/api/channels?previews=1", async route => {
    const response = await route.fetch();
    const result = {messageId:"result", seq:1, version:1};
    const active = progress ? {messageId:"progress", seq:2, version:1} : result;
    await route.fulfill({response, json:{...await response.json(), notifications:{
      [channel.id]:{...active, count:active.seq, candidates:{standard:result, active}},
    }}});
  });
  const shown:string[] = [];
  await page.route("**/notifications/delivery", route => {
    const {messageId, result} = route.request().postDataJSON();
    if (result === "shown") shown.push(messageId);
    return route.fulfill({json:{decision:result ?? "deliver"}});
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {value:"Linux x86_64"});
    localStorage.setItem("entra.notificationMode", "active");
    // WebKitGTK 2.52.6 NotificationService transfers a matching tag's bus
    // ID to the new registration. Cancel does not remove it until Closed.
    const registrations = new Map<number, Banner>();
    const closing:number[] = [];
    let next = 0;
    class Banner {
      static permission = "granted";
      onclick?: () => void;
      id:number;
      constructor(_:string, readonly options:NotificationOptions) {
        const previous = options.tag && [...registrations.values()].find(b => b.options.tag === options.tag);
        this.id = previous ? previous.id : ++next;
        registrations.set(this.id, this);
      }
      close() { closing.push(this.id); }
    }
    Object.defineProperty(window, "Notification", {value:Banner});
    window.addEventListener("bus-action", () => {
      for (const id of closing) registrations.delete(id);
      registrations.get(next)?.onclick?.();
    });
  });
  await page.goto("/#chat/" + conversation.id);
  await expect.poll(() => shown).toEqual(["result"]);
  progress = true;
  await page.evaluate(() => (window as unknown as NativeTestWindow).nativeRenderer.resumeStream());
  await expect.poll(() => shown).toEqual(["result","progress"]);
  await expect(page.locator(".channel-unread-count")).toHaveText("2");
  await page.evaluate(() => window.dispatchEvent(new Event("bus-action")));
  await expect(page).toHaveURL(new RegExp("#channels/" + channel.id + "$"));
});
