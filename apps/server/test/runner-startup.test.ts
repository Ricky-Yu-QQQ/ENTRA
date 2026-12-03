import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ProviderProfileSchema } from "@entra/contracts";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import * as resolver from "../../../packages/providers/src/runner-executable.js";
import * as sandbox from "../../../packages/providers/src/sandbox.js";
import { createEntraServer } from "../src/app.js";
import { installOpenCode } from "../src/opencode-install.js";

it("starts built-in runners directly by default and still diagnoses explicitly configured Linux L2", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-linux-runners-")));
  const bin = join(root, "nvm", "bin");
  const packages = join(root, "nvm", "lib", "node_modules", "@openai");
  const launcher = join(packages, "codex", "bin", "codex.js");
  const platform = join(packages, "codex-linux-x64");
  const target = join(platform, "vendor", "x86_64-unknown-linux-musl");
  const native = join(target, "bin", "codex");
  const support = join(target, "codex-path", "rg");
  const bwrap = join(bin, "bwrap");
  const bwrapArgs = join(root, "bwrap.json");
  const openCode = join(root, "selected-opencode");
  const fixture = await readFile(new URL("./fixtures/runner-device-login.cjs", import.meta.url), "utf8");
  const writeExecutable = (file: string, code: string) =>
    writeFile(file, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  const spawnFixture = `
    const args = process.argv.slice(2);
    require("node:fs").writeFileSync(${JSON.stringify(bwrapArgs)}, JSON.stringify(args));
    const [executable, ...argv] = args.slice(args.indexOf("--") + 1);
    require("node:child_process").spawn(executable, argv, { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1));
  `;

  const resolveExecutable = resolver.resolveRunnerExecutable;
  const buildSandbox = sandbox.buildSandboxCommand;
  const executableMock = vi.spyOn(resolver, "resolveRunnerExecutable").mockImplementation(
    (command, cwd, path, runner, linuxSandbox) => resolveExecutable(command, cwd, path, runner, linuxSandbox, "linux", "x64"),
  );
  const sandboxMock = vi.spyOn(sandbox, "buildSandboxCommand").mockImplementation(
    (paths, command, _platform, files) => buildSandbox(paths, command, "linux", files),
  );
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CODEX_HOME", join(root, "host-codex"));
  vi.stubEnv("GROK_HOME", join(root, "host-grok"));
  vi.stubEnv("XDG_DATA_HOME", join(root, "host-xdg-data"));
  const options = {
    dataDir: join(root, "data"), simulatedProviders: false, worktrees: false, acpProviders: [],
    dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
  };
  let app = createEntraServer(options);
  async function api(id: string, action: "check" | "executable", payload?: object, status = 200) {
    const response = await app.inject({
      method: action === "check" ? "POST" : "PATCH", url: `/api/providers/${id}/${action}`,
      headers: { authorization: `Bearer ${app.authToken}` }, payload,
    });
    expect(response.statusCode, response.body).toBe(status);
    expect(response.body).not.toContain("fixture-secret");
    return status === 200 ? ProviderProfileSchema.parse(response.json().provider) : undefined;
  }

  try {
    await Promise.all([bin, dirname(launcher), dirname(native), dirname(support)].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(join(packages, "codex", "package.json"), '{"name":"@openai/codex"}');
    await writeFile(join(platform, "package.json"), '{"name":"@openai/codex","version":"0.170.0-linux-x64"}');
    await writeExecutable(launcher, `
      require("node:child_process").spawn(${JSON.stringify(native)}, process.argv.slice(2), {stdio: "inherit"})
        .on("exit", (code) => process.exit(code ?? 1));
    `);
    await writeExecutable(native, `const fixtureSupportsForks = false;\n${fixture}`);
    await writeExecutable(support, "process.exit(0);");
    await writeExecutable(join(bin, "grok"), `const fixtureSupportsForks = false;\n${fixture}`);
    await symlink(launcher, join(bin, "codex"));
    await writeExecutable(bwrap, `
      process.stderr.write("bwrap: setting up uid map:");
      setTimeout(() => { process.stderr.write(" Permission denied\\nfixture-secret\\n"); process.exitCode = 1; }, 20);
    `);
    await app.ready();
    for (const id of ["codex-app-server", "grok-acp"]) {
      expect(await api(id, "check")).toMatchObject({
        status: "auth_required", diagnostic: null, isolationMode: "host",
      });
    }
    expect(await api("opencode-acp", "check")).toMatchObject({ isolationMode: "host", diagnostic: "executable_missing" });
    expect((await readdir(join(options.dataDir, "homes"))).sort()).toEqual([".host", "simulated"]);
    expect(sandboxMock).not.toHaveBeenCalled();
    await app.close();
    const database = new EntraDatabase(join(options.dataDir, "entra.sqlite"));
    try {
      database.sqlite.exec("UPDATE providers SET isolation_mode = 'l2-sandbox' WHERE kind IN ('codex-app-server', 'grok-acp', 'opencode-acp')");
    } finally {
      database.close();
    }
    app = createEntraServer(options);
    await app.ready();
    for (const id of ["codex-app-server", "grok-acp"]) {
      expect(await api(id, "check")).toMatchObject({
        status: "unavailable", diagnostic: "sandbox_userns_denied", isolationMode: "l2-sandbox",
      });
    }
    expect(await api("opencode-acp", "check")).toMatchObject({ status: "unavailable", diagnostic: "executable_missing" });
    await rm(bwrap);
    expect(await api("grok-acp", "check")).toMatchObject({ status: "unavailable", diagnostic: "sandbox_missing" });
    await writeExecutable(bwrap, spawnFixture);
    expect(await api("codex-app-server", "check")).toMatchObject({
      status: "auth_required", diagnostic: null, executableSource: "codex_npm", isolationMode: "l2-sandbox",
    });
    const args: string[] = JSON.parse(await readFile(bwrapArgs, "utf8"));
    expect(args).toContain("--unshare-all");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([native, "app-server"]);
    for (const file of [native, support]) {
      expect(args.slice(args.indexOf(file) - 1, args.indexOf(file) + 2)).toEqual(["--ro-bind", file, file]);
    }
    expect(args).not.toContain(packages);
    expect(args).not.toContain(launcher);
    await rm(native);
    expect(await api("codex-app-server", "check")).toMatchObject({ diagnostic: "launcher_dependency_missing" });
    expect(await api("grok-acp", "check")).toMatchObject({ status: "auth_required", diagnostic: null });
    await api("opencode-acp", "executable", { command: "opencode" }, 422);
    await writeExecutable(openCode, `
      require("node:readline").createInterface({input: process.stdin}).on("line", (line) => {
        const {id} = JSON.parse(line);
        console.log(JSON.stringify({jsonrpc: "2.0", id, result: {protocolVersion: 1, agentInfo: {version: "1.2.3"}}}));
      });
    `);
    expect(await api("opencode-acp", "executable", { command: openCode })).toMatchObject({
      status: "ready", command: openCode, executableSource: "configured", version: "1.2.3", isolationMode: "l2-sandbox",
    });
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    expect(await api("opencode-acp", "check")).toMatchObject({ status: "ready", version: "1.2.3" });
    expect(await api("opencode-acp", "executable", { command: null })).toMatchObject({
      status: "unavailable", diagnostic: "executable_missing", command: "opencode", version: null,
    });
  } finally {
    await app.close();
    executableMock.mockRestore();
    sandboxMock.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch))(
  "rejects an OpenCode asset with the wrong digest and cleans up the download", async () => {
    const root = await mkdtemp(join(tmpdir(), "entra-opencode-integrity-"));
    const { platform, arch } = process;
    const name = `opencode-${platform}-${arch}${arch === "x64" ? "-baseline" : ""}.${platform === "darwin" ? "zip" : "tar.gz"}`;
    try {
      await expect(installOpenCode(root, vi.fn()
        .mockResolvedValueOnce(Response.json({ tag_name: "v1.2.3", assets: [{ name, size: 1, digest: `sha256:${"0".repeat(64)}` }] }))
        .mockResolvedValueOnce(new Response("x")))).rejects.toThrow("could not be downloaded and verified");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
