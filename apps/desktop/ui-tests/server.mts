import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuleAssistedDreamProvider } from "@entra/cognition";
import { EntraDatabase } from "@entra/storage";
import { createEntraServer } from "../../server/src/app.js";

const root = await mkdtemp(join(tmpdir(), "entra-desktop-ui-"));
const dataDir = join(root, "data");
const bin = join(root, "bin");
const localGrok = join(root, "local-grok");
const codexProfile = join(dataDir, "homes", "codex-app-server", ".profile");
const webDir = fileURLToPath(new URL("../dist/", import.meta.url));
const fixtureFile = new URL("../../server/test/fixtures/runner-device-login.cjs", import.meta.url);
const runtimes = [
  { id: "codex-app-server", command: "codex", args: ["app-server"] },
  { id: "grok-acp", command: "grok", args: ["agent", "stdio"] },
  { id: "opencode-acp", command: "opencode", args: ["acp"] },
] as const;
const port = Number(process.env.ENTRA_UI_TEST_PORT || "33727");
const app = createEntraServer({
  dataDir, webDir, port, localDebug: true, simulatedProviders: process.env.ENTRA_UI_TEST_SIMULATED === "1", acpProviders: [],
  worktrees: false, dreamProvider: new RuleAssistedDreamProvider(), dreamOnRunFinished: false,
  dreamIntervalMs: 0, routinePollIntervalMs: 0,
});

try {
  await Promise.all([bin, localGrok, codexProfile].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const fixture = await readFile(fixtureFile, "utf8");
  await Promise.all(runtimes.map(({ command }) =>
    writeFile(join(bin, command), `#!${process.execPath}\n${fixture}`, { mode: 0o700 }),
  ));
  await writeFile(join(codexProfile, "auth.json"), '{"fixture":true}', { mode: 0o600 });
  await writeFile(join(localGrok, "auth.json"), '{"fixture":true,"refresh_token":"fixture-only"}', { mode: 0o600 });
  process.env.PATH = bin;
  process.env.CODEX_HOME = join(root, "local-codex");
  process.env.GROK_HOME = localGrok;
  process.env.XDG_DATA_HOME = join(root, "xdg-data");
  const database = new EntraDatabase(join(dataDir, "entra.sqlite"));
  try {
    for (const runtime of runtimes) {
      database.upsertProvider({
        ...runtime, args: [...runtime.args], name: runtime.command === "opencode" ? "OpenCode" : runtime.command,
        kind: runtime.id, isolatedHomeDir: join(dataDir, "homes", runtime.id, ".profile"), isolationMode: "l1-home",
        status: "unavailable", updatedAt: new Date().toISOString(),
        capabilities: {
          nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
          supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
        },
      });
    }
  } finally {
    database.close();
  }

  await app.listen({ host: "127.0.0.1", port });
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
} finally {
  await app.close();
  await rm(root, { recursive: true, force: true });
}
