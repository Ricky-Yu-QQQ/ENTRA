import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EntraDatabase } from "@entra/storage";
import { vi } from "vitest";

export async function nativeRunnerFixture(root: string, { supportsForks = false, isolated = true, antigravity = false } = {}) {
  const dataDir = join(root, "data");
  const bin = join(root, "bin");
  const fixture = await readFile(new URL("./fixtures/runner-device-login.cjs", import.meta.url), "utf8");
  const install = (command: string) =>
    writeFile(join(bin, command), `#!${process.execPath}\nconst fixtureSupportsForks = ${supportsForks};\n${fixture}`, { mode: 0o700 });
  const drivers = [
    { id: "codex-app-server", command: "codex", args: ["app-server"] },
    { id: "grok-acp", command: "grok", args: ["agent", "stdio"] },
    ...(antigravity ? [{ id: "antigravity-acp", command: "agy", args: ["acp", "--include-default-customizations=false"] } as const] : []),
  ] as const;
  await mkdir(bin);
  if (isolated) {
    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      for (const driver of drivers) {
        db.upsertProvider({
          ...driver, command: join(bin, driver.command), kind: driver.id, name: driver.command, args: [...driver.args],
          isolatedHomeDir: join(dataDir, "homes", driver.id, ".profile"), isolationMode: "l1-home", status: "unavailable",
          updatedAt: new Date().toISOString(), capabilities: {
            nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
            supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
          },
        });
      }
    } finally {
      db.close();
    }
  }
  vi.stubEnv("PATH", bin);
  const options = {
    dataDir, simulatedProviders: false, worktrees: false, dreamOnRunFinished: false,
    dreamIntervalMs: 0, routinePollIntervalMs: 0, acpProviders: [],
  };
  return { dataDir, drivers, install, options };
}
