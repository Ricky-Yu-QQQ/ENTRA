import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TailscaleService } from "@entra/core";
import { createEntraServer } from "../../server/src/app.js";

const root = await mkdtemp(join(tmpdir(), "entra-paired-workspaces-ui-"));
const webDir = fileURLToPath(new URL("../dist/", import.meta.url));
const hosts = ["Mac fixture", "Linux fixture"].map((name, index) => createEntraServer({
  dataDir: join(root, String(index)), workspaceName: name, simulatedProviders: true, webDir,
  worktrees: false, dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
  tailscale: new TailscaleService({ exec: async (_command, args) => ({ stdout: args[0] === "status"
    ? JSON.stringify({ BackendState: "Running", Self: { DNSName: "workspace-fixture.example.ts.net." } }) : "{}" }) }),
}));
try {
  const endpoints = await Promise.all(hosts.map(async (host, index) => {
    const url = await host.listen({ host: "127.0.0.1", port: 0 });
    const response = await host.inject({
      method: "POST", url: "/api/agents", headers: { authorization: `Bearer ${host.authToken}` },
      payload: { name: index ? "Linux 测试 Bot" : "Mac 开发 Bot", providerId: "simulated", greetingLanguage: "zh-CN" },
    });
    if (response.statusCode !== 201) throw new Error("Could not prepare the workspace Bot");
    return { url, token: host.authToken, conversationId: response.json().conversation.id };
  }));
  process.stdout.write(JSON.stringify(endpoints) + "\n");
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
} finally {
  await Promise.allSettled(hosts.map((host) => host.close()));
  await rm(root, { recursive: true, force: true });
}
