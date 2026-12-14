import { expect, test } from "./fixtures.js";

test("allows a failed desktop startup probe to be recovered by connecting to the correct port", async ({ page }, info) => {
  const attempts: number[] = [];
  await page.exposeFunction("recordFixturePort", (port: number) => { attempts.push(port); });
  await page.addInitScript(() => {
    const recordPort = Reflect.get(window, "recordFixturePort") as (port: number) => Promise<void>;
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
      transformCallback: () => 1,
      async invoke(command: string, args: { path: string; method: string; port: number }) {
        if (command === "connection_info") throw "本地守护进程没有响应";
        if (command === "connect") {
          await recordPort(args.port);
          if (args.port !== Number(location.port)) throw new Error("该端口没有 ENTRA 守护进程");
          return { version: "1.1.2", canRestart: false, restartError: null };
        }
        if (command === "plugin:app|version") return "1.1.2";
        if (command === "desktop_update_check") return { status: "current" };
        if (command === "api_request") {
          const response = await fetch(args.path, { method: args.method });
          return { status: response.status, body: await response.text() };
        }
      },
    } });
  });

  await page.goto("/#devices");
  await expect(page.getByRole("heading", { name: "连接本地工作区" })).toBeVisible();
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("本地守护进程没有响应");
  const port = page.getByRole("spinbutton", { name: "守护进程端口" });
  await expect(port).toHaveValue("3192");
  const actual = Number(new URL(page.url()).port);
  const wrong = actual === 43192 ? 43193 : 43192;
  await port.fill(String(wrong));
  const connect = page.getByRole("button", { name: "连接", exact: true });
  await connect.click();
  await expect(alert).toHaveText("该端口没有 ENTRA 守护进程");
  await expect(port).toHaveValue(String(wrong));
  await page.screenshot({ path: info.outputPath("desktop-connect-invalid-port.png") });
  await port.fill(String(actual));
  await connect.click();
  await expect(page.getByRole("heading", { name: "设备与配对" })).toBeVisible();
  await expect(port).toBeHidden();
  expect(attempts).toEqual([wrong, actual]);
});
