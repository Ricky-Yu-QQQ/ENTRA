import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TailscaleService } from "@entra/core";
import { createEntraServer } from "../../server/src/app.js";
import { createTailnetFixture } from "../../server/test/fixtures/workspace-tailnet.js";

const root = await mkdtemp(join(tmpdir(), "entra-paired-workspaces-ui-"));
const tailnet = await createTailnetFixture(join(root, "tailnet"));
const webDir = process.env.ENTRA_UI_TEST_WEB_DIR || fileURLToPath(new URL("../dist/", import.meta.url));
const metered = process.argv.includes("--metered");
const remoteMemory = process.argv.includes("--remote-memory");
const remoteCreate = metered || remoteMemory || process.argv.includes("--remote-create");
const useCodex = (index: number) => metered || remoteCreate && index === 1;
if (remoteCreate) {
  const bin = join(root, "bin"), home = join(root, "codex-home");
  await Promise.all([mkdir(bin), mkdir(home)]);
  const fixture = await readFile(new URL("../../server/test/fixtures/runner-device-login.cjs", import.meta.url), "utf8");
  await writeFile(join(bin, "codex"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
  process.env.PATH = bin;
  process.env.CODEX_HOME = home;
}
const macDns = "workspace-fixture-0.example.ts.net";
const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (typeof input === "string" && URL.parse(input)?.hostname === macDns && !init?.dispatcher) {
    return Promise.reject(new TypeError("Direct Tailnet unavailable", { cause: Object.assign(new Error(), { code: "ENOTFOUND" }) }));
  }
  return send(input, init);
};
const hosts = ["Mac fixture", "Linux fixture", "备用机 fixture"].map((name, index) => {
  const host: ReturnType<typeof createEntraServer> = createEntraServer({
    dataDir: join(root, String(index)), workspaceName: name, simulatedProviders: !useCodex(index), webDir,
    memoryAdapters: remoteMemory && index === 1 ? new Map([["codex-app-server", () => ({ proposeChanges: async () => [] })]]) : undefined,
    runnerFetch: async () => new Response(null, { status: 404 }),
    connectors: process.argv.includes("--connector-login") ? { fetch: async (input, init) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return Response.json({ id: 101, login: "workspace-fixture" });
      if (new URLSearchParams(String(init?.body)).get("client_id") !== "paired-ui-fixture") return new Response(null, { status: 400 });
      if (url === "https://github.com/login/device/code") return Response.json({
        device_code: "paired-fixture", user_code: "PAIR-TEST", verification_uri: "https://github.com/login/device",
        expires_in: 60, interval: 1,
      });
      if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "paired-test-token" });
      return new Response(null, { status: 404 });
    } } : undefined,
    worktrees: false, dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
    workspaceTailnet: index === 1 ? tailnet.create() : undefined,
    tailscale: new TailscaleService({ exec: async (_command, args) => {
      if (args[0] === "status") return { stdout: JSON.stringify({
        BackendState: index === 2 ? "Stopped" : "Running", TailscaleIPs: [`100.64.0.${index + 1}`],
        Self: { DNSName: `workspace-fixture-${index}.example.ts.net.` }, CurrentTailnet: { MagicDNSEnabled: true },
      }) };
      const address = host.server.address();
      if (!address || typeof address === "string") return { stdout: "{}" };
      return { stdout: JSON.stringify({ TCP: { [address.port]: { TCPForward: `127.0.0.1:${address.port}` } } }) };
    } }),
  });
  return host;
});
try {
  const endpoints = await Promise.all(hosts.map(async (host, index) => {
    const url = await host.listen({ host: "127.0.0.1", port: 0 });
    const response = await host.inject({
      method: "POST", url: "/api/agents", headers: { authorization: `Bearer ${host.authToken}` },
      payload: { name: ["Mac 开发 Bot", "Linux 测试 Bot", "备用机 Bot"][index], providerId: useCodex(index) ? "codex-app-server" : "simulated", greetingLanguage: "zh-CN" },
    });
    if (response.statusCode !== 201) throw new Error("Could not prepare the workspace Bot");
    if (index === 1 && process.argv.includes("--history-pages")) {
      const db = new DatabaseSync(join(root, String(index), "entra.sqlite"));
      try {
        const insert = db.prepare("INSERT INTO messages(id, conversation_id, seq, role, content, created_at) VALUES(?,?,?,'user',?,?)");
        for (let i = 1; i <= 65; i++) insert.run(crypto.randomUUID(), response.json().conversation.id, i + 1,
          "History row " + String(i).padStart(2, "0"), new Date().toISOString());
      } finally { db.close(); }
    }
    return { url, dataDir: join(root,String(index)), token: host.authToken, conversationId: response.json().conversation.id };
  }));
  await tailnet.target(endpoints[0].url.replace("127.0.0.1", macDns));
  process.on("message", (message) => {
    if (message === "signed-in") void tailnet.login();
    if (message === "stop-first") void hosts[0].close();
    if (message === "stop-second") void hosts[1].close();
  });
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
    if (process.argv.includes("--ipc-endpoints")) {
      process.send?.(endpoints.map((endpoint, index) => ({ ...endpoint, dataDir: join(root, String(index)) })));
    } else {
      process.stdout.write(JSON.stringify(endpoints) + "\n");
    }
  });
} finally {
  await Promise.allSettled(hosts.map((host) => host.close()));
  await rm(root, { recursive: true, force: true });
  if (process.connected) process.disconnect();
}
// A finished fixture can still have an idle HTTP connection to one of its listeners.
process.exit(0);
