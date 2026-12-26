import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuleAssistedDreamProvider } from "@entra/cognition";
import { createEntraServer } from "../../server/src/app.js";

const root = await mkdtemp(join(tmpdir(), "entra-desktop-ui-"));
const dataDir = join(root, "data");
const bin = join(root, "bin");
const localGrok = join(root, "local-grok");
const localCodex = join(root, "local-codex");
const webDir = process.env.ENTRA_UI_TEST_WEB_DIR || fileURLToPath(new URL("../dist/", import.meta.url));
const fixtureFile = new URL("../../server/test/fixtures/runner-device-login.cjs", import.meta.url);
const runtimes = ["codex", "grok", "opencode", "agy"];
const demo = process.argv.includes("--demo");
const port = demo ? 0 : Number(process.env.ENTRA_UI_TEST_PORT || "33727");
const app = createEntraServer({
  dataDir, webDir, port, workspaceName: "Desktop fixture", localDebug: true, simulatedProviders: demo || process.env.ENTRA_UI_TEST_SIMULATED === "1", acpProviders: [],
  worktrees: false, dreamProvider: new RuleAssistedDreamProvider(), dreamOnRunFinished: false,
  dreamIntervalMs: 0, routinePollIntervalMs: 0,
  runnerFetch: async () => new Response(null, { status: 404 }),
  connectors: {
    githubAppId: "123", githubPrivateKeyPath: join(root, "unused-test-key"), githubAppSlug: "entra-fixture",
    githubWebhookSecret: "fixture-webhook-secret", githubClientId: undefined, gmailClientId: undefined,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      switch (url.hostname + url.pathname) {
        case "api.github.com/search/repositories": return Response.json({ total_count: 1, items: [{ full_name: "open/sample", private: false }] });
        case "api.github.com/user/repos": return Response.json([
          { full_name: "Team/Approved", private: true, default_branch: "main" },
          { full_name: "Team/Reference", private: false, default_branch: "dev" },
        ]);
        case "api.github.com/user": return Response.json({ id: 123, login: "entra-browser-fixture" });
        case "oauth2.googleapis.com/token": return Response.json({
          access_token: new URLSearchParams(String(init?.body)).get("code") === "second-fixture" ? "fixture-b" : "fixture-a",
          expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        });
        case "gmail.googleapis.com/gmail/v1/users/me/profile": return Response.json({
          emailAddress: new Headers(init?.headers).get("authorization") === "Bearer fixture-b"
            ? "studio@example.test" : "personal@example.test",
        });
        case "github.com/login/device/code": return Response.json({
          device_code: "browser-device-code-fixture", user_code: "BROW-SER", verification_uri: "https://github.com/login/device",
          expires_in: 60, interval: 1,
        });
        case "github.com/login/oauth/access_token": return Response.json({
          access_token: "github-browser-fixture-token", expires_in: 3600,
        });
        default: return new Response(null, { status: 404 });
      }
    },
  },
});

try {
  await Promise.all([bin, localGrok, localCodex].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const fixture = await readFile(fixtureFile, "utf8");
  await Promise.all(runtimes.map((command) =>
    writeFile(join(bin, command), `#!${process.execPath}\n${fixture}`, { mode: 0o700 }),
  ));
  await writeFile(join(localCodex, "auth.json"), '{"fixture":true}', { mode: 0o600 });
  await writeFile(join(localGrok, "auth.json"), '{"fixture":true,"refresh_token":"fixture-only"}', { mode: 0o600 });
  process.env.PATH = bin;
  process.env.CODEX_HOME = localCodex;
  process.env.GROK_HOME = localGrok;
  process.env.XDG_DATA_HOME = join(root, "xdg-data");
  const url = await app.listen({ host: "127.0.0.1", port });
  if (demo) {
    const response = await fetch(url + "/api/agents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "示例助手", providerId: "simulated" }),
    });
    if (!response.ok) throw new Error(`Demo setup failed (${response.status})`);
    console.log(`ENTRA Demo  ${url}`);
  }
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
    process.send?.(url);
  });
} finally {
  await app.close();
  await rm(root, { recursive: true, force: true });
  if (process.connected) process.disconnect();
}
