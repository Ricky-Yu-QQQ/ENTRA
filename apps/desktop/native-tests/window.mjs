import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { saveArtifact, waitFor } from "./fixtures.mjs";

const prefix = "ENTRA_NATIVE_UI ";
// The control socket and child-process waits in ManagedDaemon.stop can take up to 30 seconds.
const shutdownTimeout = 35_000;

export function nativeWindow(child) {
  let id = 0;
  let stderr = "";
  const outstanding = new Map();
  let exitStatus;
  let processError;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", text => { stderr = (stderr + text).slice(-8000); });
  function disconnect(error) {
    processError = error;
    for (const wait of outstanding.values()) wait.reject(error);
    outstanding.clear();
  }
  child.once("error", disconnect);
  child.once("exit", (code, signal) => {
    exitStatus = { code, signal };
    disconnect(new Error(`Native app exited (${code ?? signal})\n${stderr}`));
  });
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", line => {
    if (!line.startsWith(prefix)) return;
    const message = JSON.parse(line.slice(prefix.length));
    const wait = outstanding.get(message.id);
    if (!wait) return;
    outstanding.delete(message.id);
    if (message.error) wait.reject(new Error(message.error));
    else wait.resolve(message.value);
  });

  async function call(action, args) {
    if (processError) throw processError;
    const current = ++id;
    const response = Promise.withResolvers();
    outstanding.set(current, response);
    const timer = setTimeout(() => response.reject(new Error(`AppKit did not respond to ${action}\n${stderr}`)), 4000);
    try {
      child.stdin.write(JSON.stringify({ id: current, action, ...args }) + "\n");
      return await response.promise;
    } finally {
      clearTimeout(timer);
      outstanding.delete(current);
    }
  }

  function evaluate(fn, ...args) {
    return call("evaluate", { expression: `(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})` });
  }

  function read(selector, property) {
    return evaluate((selector, property) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      if (property === "focused") return document.activeElement === element;
      if (property === "visible") return element.getBoundingClientRect().width > 0 && getComputedStyle(element).visibility === "visible";
      return property in element ? element[property] : element.getAttribute(property);
    }, selector, property);
  }

  async function text(selector, expected) {
    await waitFor(`${selector} to show ${expected}`, async () => (await read(selector, "textContent"))?.includes(expected));
  }

  async function click(name, { root = "body", selector = "button" } = {}) {
    const locate = () => evaluate((root, selector, name, probe) => {
      if (!document.hasFocus()) return null;
      const elements = [...(document.querySelector(root)?.querySelectorAll(selector) ?? [])];
      const control = elements.find(element => {
        const rect = element.getBoundingClientRect();
        return (name === null || (element.getAttribute("aria-label") ?? element.textContent).trim() === name)
          && rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === "visible" && !element.disabled;
      });
      if (!control) return null;
      control.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const { left, top, width, height } = control.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      const topElement = document.elementFromPoint(x, y);
      if (!control.contains(topElement)) return null;
      // DOM hit testing can see a newly opened popup before WKWebView presents it.
      // Require the same control and position across a paint before dispatching once.
      const previous = globalThis.entraNativeTarget;
      if (previous?.probe !== probe || previous.control !== control || previous.x !== x || previous.y !== y) {
        const target = { probe, control, x, y, ready: false };
        globalThis.entraNativeTarget = target;
        requestAnimationFrame(() => requestAnimationFrame(() => { target.ready = true; }));
        return null;
      }
      if (!previous.ready) return null;
      delete globalThis.entraNativeTarget;
      globalThis.entraNativeInput?.abort();
      const observer = new AbortController();
      globalThis.entraNativeInput = observer;
      globalThis.entraNativeClick = { pressed: false, trusted: false, events: [] };
      for (const type of ["pointerdown", "pointerup", "click"]) {
        document.addEventListener(type, event => {
          const target = event.target;
          globalThis.entraNativeClick.events.push([type, event.clientX, event.clientY, target.closest("button")?.getAttribute("aria-label") ?? target.tagName]);
          if (control.contains(target) && event.isTrusted) {
            if (type === "pointerdown") globalThis.entraNativeClick.pressed = true;
            if (type === "click") globalThis.entraNativeClick.trusted = true;
          }
        }, { capture: true, signal: observer.signal });
      }
      return { x, y };
    }, root, selector, name, probe);

    const probe = id + 1;
    let target;
    const deadline = Date.now() + 15_000;
    for (;;) {
      const timeout = deadline - Date.now();
      assert.ok(timeout > 0, `AppKit never became ready to press ${name}`);
      target = await waitFor(`focused WKWebView showing ${root} ${selector} ${name}`, async () => {
        if (!await call("focusWindow")) return null;
        return locate();
      }, { timeout });
      // Only repeat when AppKit explicitly skipped dispatch before creating an event.
      if (await call("mouse", { ...target, down: true })) break;
    }
    // WebKit can resolve the mouse hit target asynchronously while the text system changes focus.
    try {
      await waitFor(`AppKit mouse-down on ${name}`, async () => {
        const { pressed, events } = await evaluate(() => globalThis.entraNativeClick);
        assert.ok(pressed, `Expected mouse-down at ${JSON.stringify(target)}. Observed ${JSON.stringify(events)}`);
        return true;
      });
    } catch (error) {
      await call("mouse", { x: -1, y: -1, down: false }).catch(() => undefined);
      throw error;
    }
    await call("mouse", { ...target, down: false });
    await waitFor(`trusted WebKit click on ${name}`, async () => {
      const { trusted, events } = await evaluate(() => globalThis.entraNativeClick);
      assert.ok(trusted, `Expected click at ${JSON.stringify(target)}. Observed ${JSON.stringify(events)}`);
      return true;
    });
  }

  async function key(characters, code = 0, flags = {}) {
    await call("key", { characters, code, ...flags });
  }

  async function type(text) {
    for (const character of text) await key(character);
  }

  async function replaceText(selector, value) {
    await waitFor(`focus on ${selector}`, () => read(selector, "focused"));
    await key("a", 0, { command: true });
    await type(value);
    await waitFor(`${selector} to contain ${value}`, async () => {
      assert.equal(await read(selector, "value"), value);
      return true;
    });
  }

  async function exit(action) {
    if (action === "close") {
      await requestClose();
    } else {
      await waitFor("AppKit window to receive Command+Q", () => call("focusWindow"));
      await key("q", 12, { command: true });
    }
    let status;
    try {
      status = await waitFor(`AppKit ${action} to exit`, () => exitStatus, { timeout: shutdownTimeout });
    } catch (error) {
      const dialog = await call("nativeDialog").catch(() => "unavailable");
      throw new Error(`${error.message}\nAppKit dialog open: ${dialog}\n${stderr}`, { cause: error });
    }
    assert.deepEqual(status, { code: 0, signal: null }, stderr);
  }

  async function requestClose() {
    await waitFor("AppKit window to receive Close", () => call("focusWindow"));
    return call("close");
  }

  async function dismissNativeDialog(keyName = "\u001b", code = 53) {
    await waitFor("native AppKit dialog", () => call("nativeDialog"));
    await key(keyName, code);
    await waitFor("native AppKit dialog to close", async () => !(await call("nativeDialog")));
  }

  async function cancelFilePanel() {
    await waitFor("native AppKit file panel", () => call("nativeDialog"));
    await call("cancelFilePanel");
    await waitFor("native AppKit file panel to close", async () => !(await call("nativeDialog")));
    await waitFor("AppKit window to regain focus after the file panel", () => call("focusWindow"));
  }

  return {
    evaluate, read, click, key, text, type, replaceText, requestClose, exit, dismissNativeDialog, cancelFilePanel,
    async nativeState() {
      if (!await call("focusWindow")) return null;
      return evaluate(() => {
        if (!document.hasFocus() || document.visibilityState !== "visible") return null;
        if (!window.__TAURI_INTERNALS__?.invoke) return { native: false };
        if (!window.entraConnectionProbe) {
          window.entraConnectionProbe = { pending: true };
          window.__TAURI_INTERNALS__.invoke("connection_info").then(([port]) => {
            window.entraConnectionProbe = {port};
          }, () => { window.entraConnectionProbe = {port: null}; });
        }
        if (window.entraConnectionProbe.pending) return null;
        return { native: true, visible: true, focused: true, port: window.entraConnectionProbe.port };
      });
    },
    async screenshot(name) {
      await saveArtifact(`${name}.png`, Buffer.from(await call("screenshot"), "base64"));
    },
  };
}
