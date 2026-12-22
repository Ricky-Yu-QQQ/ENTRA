import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { ManagedRunnerIdSchema, ProviderProfileSchema, RunnerUpdateSchema, type ManagedRunnerId } from "@entra/contracts";
import { EntraDatabase } from "@entra/storage";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import * as resolver from "../../../packages/providers/src/runner-executable.js";
import * as sandbox from "../../../packages/providers/src/sandbox.js";
import { installRunner } from "../src/runner-install.js";
import { createEntraServer } from "../src/app.js";

const fixture = await readFile(new URL("./fixtures/runner-device-login.cjs", import.meta.url), "utf8");
const runnerNames = { "codex-app-server": "codex", "grok-acp": "grok", "opencode-acp": "opencode", "antigravity-acp": "agy" } as const;
const options = { simulatedProviders: false, worktrees: false, acpProviders: [],
  dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0 };

function request(app: FastifyInstance, url: string, method: "GET" | "POST" | "PATCH" = "GET", payload?: object) {
  return app.inject({ method, url: `/api/${url}`, payload, headers: { authorization: `Bearer ${app.authToken}` } });
}

function fixtureExecutable(version?: string) {
  return `#!${process.execPath}\n${version ? fixture.replace(/1\.5\.4|0\.179\.0|1\.0\.98|1\.19\.6/gu, version) : fixture}`;
}

async function fixtureEnvironment(root: string) {
  const bin = join(root, "bin");
  await mkdir(bin);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CODEX_HOME", join(root, "host-codex"));
  vi.stubEnv("GROK_HOME", join(root, "host-grok"));
  vi.stubEnv("XDG_DATA_HOME", join(root, "host-xdg-data"));
  const resolve = resolver.resolveRunnerExecutable;
  vi.spyOn(resolver, "resolveRunnerExecutable").mockImplementation((command, cwd, path, runner, isolated) =>
    resolve(command, cwd, path, runner, isolated, "linux", "x64"));
  return bin;
}

it("migrates legacy L2 runners and keeps their Bot, conversation and authorization", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-linux-runners-")));
  const dataDir = join(root, "data");
  let app = createEntraServer({ ...options, dataDir });
  try {
    const bin = await fixtureEnvironment(root);
    const buildSandbox = vi.spyOn(sandbox, "buildSandboxCommand");
    for (const name of Object.values(runnerNames)) {
      await writeFile(join(bin, name), fixtureExecutable(), { mode: 0o700 });
    }
    const hostAuth = join(root, "host-codex", "auth.json");
    await mkdir(dirname(hostAuth));
    await writeFile(hostAuth, '{"fixture":true}', { mode: 0o600 });
    await app.ready();
    const created = await request(app, "agents", "POST", { name: "Existing Bot", providerId: "codex-app-server" });
    expect(created.statusCode, created.body).toBe(201);
    const { agent } = created.json();
    const chat = await request(app, "conversations", "POST", { agentId: agent.id, title: "Existing conversation" });
    expect(chat.statusCode, chat.body).toBe(201);
    const { conversation } = chat.json();
    expect((await request(app, `conversations/${conversation.id}/prompt`, "POST", { content: "Keep this conversation." })).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await request(app, `conversations/${conversation.id}/messages`)).json().messages)
      .toContainEqual(expect.objectContaining({ role: "user", content: "Keep this conversation." })));
    await app.close();

    for (const id of ["codex-app-server", "grok-acp", "opencode-acp"]) {
      const home = join(dataDir, "homes", id, ".profile");
      await mkdir(home, { recursive: true });
      if (id !== "opencode-acp") await writeFile(join(home, "auth.json"), '{"fixture":true}', { mode: 0o600 });
    }
    await rm(hostAuth);
    const database = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      database.sqlite.exec("UPDATE providers SET isolation_mode = 'l2-sandbox' WHERE id IN ('codex-app-server', 'grok-acp', 'opencode-acp')");
    } finally { database.close(); }

    app = createEntraServer({ ...options, dataDir });
    await app.ready();
    const providers = (await request(app, "providers")).json().providers;
    for (const id of ["codex-app-server", "grok-acp", "opencode-acp"]) {
      expect(providers.find((profile: { id: string }) => profile.id === id)).toMatchObject({
        isolationMode: "host", status: "ready", diagnostic: null,
      });
    }
    expect((await request(app, `conversations/${conversation.id}/messages`)).json().messages)
      .toContainEqual(expect.objectContaining({ role: "user", content: "Keep this conversation." }));
    expect((await request(app, "agents")).json().agents).toContainEqual(expect.objectContaining({ id: agent.id }));
    expect(await readFile(join(dataDir, "homes", "codex-app-server", ".profile", "auth.json"), "utf8")).toBe('{"fixture":true}');
    expect(await readFile(join(dataDir, "homes", ".host", "codex-app-server", ".legacy-auth", "auth.json"), "utf8")).toBe('{"fixture":true}');
    expect(buildSandbox).not.toHaveBeenCalled();
    await expect(readFile(hostAuth)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch))(
  "installs all four official package layouts, announces an update, and keeps the working runner after a bad download", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "entra-runner-updates-")));
    const dataDir = join(root, "data");
    const { platform, arch } = process;
    const npmPackages = {
      "grok-acp": [`@xai-official/grok-${platform}-${arch}`, "@xai-official/grok"],
      "opencode-acp": [`@opencode/cli-${platform}-${arch}${arch === "x64" ? "-baseline" : ""}`, "@opencode/cli"],
    } as const;
    const codexAsset = `codex-package-${arch === "arm64" ? "aarch64" : "x86_64"}-${platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}.tar.gz`;
    async function release(id: ManagedRunnerId, version: string) {
      const packageRoot = await mkdtemp(join(root, "package-"));
      const agy = id === "antigravity-acp";
      const npm = id === "codex-app-server" || agy ? undefined : npmPackages[id];
      const prefix = npm ? "package/" : "";
      const member = agy ? "antigravity" : `${prefix}bin/${runnerNames[id]}${id === "grok-acp" ? ".br" : ""}`;
      const manifest = npm ? "package/package.json" : "codex-package.json";
      const executable = join(packageRoot, member);
      const source = fixtureExecutable(version);
      await mkdir(dirname(executable), { recursive: true });
      await writeFile(executable, id === "grok-acp" ? brotliCompressSync(source) : source, { mode: 0o700 });
      await writeFile(join(packageRoot, manifest), JSON.stringify({ name: npm?.[0], version }));
      const bytes = gzipSync(execFileSync("/usr/bin/tar", ["-cf", "-", "-C", packageRoot, member, ...(agy ? [] : [manifest])]));
      const digest = createHash(npm ? "sha512" : "sha256").update(bytes).digest(npm ? "base64" : "hex");
      const url = agy ? `https://github.com/google-antigravity/antigravity-cli/releases/download/${version}/agy_cli_${platform === "darwin" ? "mac" : "linux"}_${arch}.tar.gz`
        : npm ? `https://registry.npmjs.org/${npm[0]}/-/${npm[0].split("/")[1]}-${version}.tgz`
        : `https://github.com/openai/codex/releases/download/rust-v${version}/${codexAsset}`;
      return { version, bytes, digest, url, npm };
    }
    const fixtures = new Map<ManagedRunnerId, Awaited<ReturnType<typeof release>>>();
    let corruptUpdate = false;
    let downloadGate: Promise<void> | undefined;
    let releaseDownload: (() => void) | undefined;
    const runnerFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      for (const [id, artifact] of fixtures) {
        const { version, digest, bytes, npm } = artifact;
        if (url.href === artifact.url) {
          if (id === "opencode-acp") await downloadGate;
          return new Response(corruptUpdate && id === "opencode-acp" ? "corrupt" : new Uint8Array(bytes));
        }
        if (id === "antigravity-acp" && path === "/repos/google-antigravity/antigravity-cli/releases/latest") {
          return Response.json({ tag_name: version, assets: [{ name: artifact.url.split("/").pop(), size: bytes.length, digest: `sha256:${digest}` }] });
        }
        if (id === "codex-app-server" && path === "/repos/openai/codex/releases/latest") {
          return Response.json({ tag_name: `rust-v${version}`, assets: [{ name: codexAsset, size: bytes.length, digest: `sha256:${digest}` }] });
        }
        if (npm && path === `/${npm[1]}/latest`) {
          return Response.json({ name: npm[1], version, optionalDependencies: { [npm[0]]: version } });
        }
        if (npm && path === `/${npm[0]}/${version}`) {
          return Response.json({ name: npm[0], version, dist: { tarball: artifact.url, integrity: `sha512-${digest}` } });
        }
      }
      throw new Error(`Unexpected runner request ${url.href}`);
    };
    let app = createEntraServer({ ...options, dataDir, runnerFetch });
    const updates = async () => {
      const response = await request(app, "providers/updates");
      expect(response.statusCode, response.body).toBe(200);
      return RunnerUpdateSchema.array().parse(response.json().updates);
    };
    const install = async (id: ManagedRunnerId) => {
      const response = await request(app, `providers/${id}/install`, "POST");
      expect(response.statusCode, response.body).toBe(202);
    };
    const profile = async (id: ManagedRunnerId) => ProviderProfileSchema.array().parse((await request(app, "providers")).json().providers)
      .find((provider) => provider.id === id)!;
    try {
      await fixtureEnvironment(root);
      for (const id of ManagedRunnerIdSchema.options) fixtures.set(id, await release(id, "2.5.0"));
      await app.ready();
      expect((await app.inject({ method: "POST", url: "/api/providers/opencode-acp/install" })).statusCode).toBe(401);
      await Promise.all(ManagedRunnerIdSchema.options.map(install));
      await vi.waitFor(async () => {
        for (const id of ManagedRunnerIdSchema.options) {
          expect(await profile(id)).toMatchObject({ version: "2.5.0", executableSource: "configured" });
        }
      }, { timeout: 10_000 });
      const original = await profile("opencode-acp");
      expect((await updates()).find(({ id }) => id === original.id)?.updateAvailable).toBe(false);
      await app.close();

      fixtures.set("opencode-acp", await release("opencode-acp", "2.5.1"));
      app = createEntraServer({ ...options, dataDir, runnerFetch });
      await app.ready();
      expect((await updates()).find(({ id }) => id === original.id)).toMatchObject({ latestVersion: "2.5.1", updateAvailable: true });
      corruptUpdate = true;
      await install("opencode-acp");
      await vi.waitFor(async () => expect((await updates()).find(({ id }) => id === original.id))
        .toMatchObject({ phase: "failed", downloadedBytes: 7, error: expect.stringContaining("integrity") }));
      expect(await profile("opencode-acp")).toMatchObject({ version: original.version, command: original.command, status: "ready" });
      corruptUpdate = false;
      downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
      await install("opencode-acp");
      await vi.waitFor(async () => expect((await updates()).find(({ id }) => id === original.id)?.phase).toBe("downloading"));
      const alternate = join(root, "alternate", "opencode");
      await mkdir(dirname(alternate));
      await writeFile(alternate, fixtureExecutable("2.5.0"), { mode: 0o700 });
      expect((await request(app, "providers/opencode-acp/executable", "PATCH", { command: alternate })).statusCode).toBe(200);
      releaseDownload?.();
      await vi.waitFor(async () => expect((await updates()).find(({ id }) => id === original.id))
        .toMatchObject({ phase: "failed", error: expect.stringContaining("configuration changed") }));
      expect(await profile("opencode-acp")).toMatchObject({ command: alternate });
      await install("opencode-acp");
      await vi.waitFor(async () => {
        expect(await profile("opencode-acp")).toMatchObject({ version: "2.5.1", status: "ready" });
        expect((await updates()).find(({ id }) => id === original.id)).toMatchObject({ updateAvailable: false, phase: "idle" });
      }, { timeout: 10_000 });
    } finally {
      releaseDownload?.();
      await app.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 25_000,
);

it("does not multiply agy configuration retries in channel delivery", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-agy-room-")));
  const app = createEntraServer({ ...options, dataDir: join(root,"data") });
  try {
    const bin = await fixtureEnvironment(root);
    await writeFile(join(bin,"agy"), fixtureExecutable(), { mode: 0o700 });
    const auth = join(bin,"agy.fixture");
    await writeFile(auth,'{"fixture":true}');
    await app.ready();
    expect((await request(app,"providers/antigravity-acp/check","POST")).json().provider.status).toBe("ready");
    const {agent} = (await request(app,"agents","POST",{name:"Probe",providerId:"antigravity-acp",
      modelName:"gemini-4-hydrogen",reasoningEffort:"high"})).json();
    const {channel} = (await request(app,"channels","POST",{title:"Retry",memberIds:[agent.id]})).json();
    const path = "channels/" + channel.id;
    await writeFile(auth+".failure","empty");
    const {message} = (await request(app,path+"/messages","POST",{content:"Review",broadcast:true})).json();
    const retry = {agentId:agent.id,prompt:message.id};
    await vi.waitFor(async () => expect((await request(app,path)).json().failed).toHaveLength(1),{timeout:10000});
    expect((await request(app,path)).json().failed).toEqual([{...retry,attempts:1}]);
    await rm(auth+".failure");
    expect((await request(app,path+"/retry","POST",retry)).statusCode).toBe(204);
    await vi.waitFor(async () => expect((await request(app,path)).json().retryStates)
      .toContainEqual({...retry,state:"done"}),{timeout:6000});
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
},20000);

it("checks agy host login, cancels and retries Google authorization, then runs Hydrogen", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-agy-")));
  const app = createEntraServer({ ...options, dataDir: join(root, "data") });
  try {
    const bin = await fixtureEnvironment(root);
    await writeFile(join(bin, "agy"), fixtureExecutable(), { mode: 0o700 });
    await app.ready();
    const providerId = "antigravity-acp";
    const modelName = "gemini-4-hydrogen";
    const check = async () => (await request(app, "providers/antigravity-acp/check", "POST")).json().provider;
    expect(await check()).toMatchObject({ status: "auth_required", version: "1.5.4" });
    const auth = join(root, "host-xdg-data", "agy-fixture.json");
    await mkdir(join(root, "host-xdg-data"), { recursive: true });
    const endpoint = "providers/antigravity-acp/login";
    const begin = async () => (await request(app, endpoint, "POST")).json();
    const first = await begin();
    expect(first.status).toBe("authorization");
    expect(new URL(first.verificationUrl).hostname).toBe("accounts.google.com");
    expect((await app.inject({ method: "DELETE", url: "/api/" + endpoint,
      headers: { authorization: `Bearer ${app.authToken}` } })).json().status).toBe("idle");
    const second = await begin();
    const submit = (attemptId: string, code: string) => request(app, endpoint, "POST", { attemptId, code });
    expect((await submit(first.attemptId, "4/fixture-only")).statusCode).toBe(409);
    expect((await submit(second.attemptId, "bad\ninput")).statusCode).toBe(400);
    expect((await submit(second.attemptId, "wrong")).json().status).toBe("starting");
    await vi.waitFor(async () => expect((await request(app, endpoint)).json().status).toBe("failed"));
    const third = await begin();
    expect((await submit(third.attemptId, "4/fixture-only")).json().status).toBe("starting");
    expect((await submit(third.attemptId, "4/fixture-only")).statusCode).toBe(409);
    await vi.waitFor(async () => expect((await request(app, endpoint)).json().status).toBe("ready"));
    expect(await check()).toMatchObject({ status: "ready", capabilities: { nativeSystemPrompt: true, supportsResume: true } });
    const models = (await request(app, "providers/antigravity-acp/models")).json().models;
    expect(models[1]).toMatchObject({ id: modelName, name: "Gemini 4 Hydrogen" });
    expect(models[1]).toMatchObject({ defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] });
    for (const reasoningEffort of ["high", "low"]) {
      const { agent } = (await request(app, "agents", "POST", {
        name: "Probe " + reasoningEffort, providerId, modelName, reasoningEffort,
      })).json();
      await writeFile(auth + ".require-tools", "1");
      const { conversation } = (await request(app, "conversations", "POST", { agentId: agent.id, title: "Probe" })).json();
      const path = "conversations/" + conversation.id;
      expect((await request(app, path + "/prompt", "POST", { content: "Report model" })).statusCode).toBe(202);
      await vi.waitFor(async () => {
        expect((await request(app, path + "/messages")).json().messages.at(-1))
          .toMatchObject({ role: "assistant", content: modelName + ":" + reasoningEffort });
      });
      if (reasoningEffort === "high") {
        const readHistory = async () => (await request(app, path + "/messages?replyParts=1")).json();
        const content = "Recover the same model";
        const db = new EntraDatabase(join(root, "data", "entra.sqlite"));
        try {
          const initial = db.getTaskRun((await readHistory()).messages.at(-1).runId)!.sessionId;
          let previous: { id: string; runId: string } | undefined;
          for (const mode of ["EOF", "empty", "removed", "recovered"]) {
            if (mode === "recovered") await writeFile(auth + ".failure", "once");
            else await writeFile(auth + ".failure", mode);
            const result = previous
              ? await request(app, path + "/messages/" + previous.id + "/reprocess", "POST", { expectedRunId: previous.runId, content })
              : await request(app, path + "/prompt", "POST", { content });
            expect(result.statusCode).toBe(202);
            const { runId } = result.json();
            await vi.waitFor(() => expect(db.getTaskRun(runId)?.status).toBe(mode === "recovered" ? "COMPLETED" : "FAILED"), { timeout: 6000 });
            expect(db.getTaskRun(runId)?.sessionId).toBe(initial);
            const { messages, promptFailures } = await readHistory();
            const sent = messages.filter((m: { content: string }) => m.content === content);
            expect(sent).toHaveLength(1);
            if (mode === "recovered") {
              expect(messages.at(-1).content).toBe(modelName + ":" + reasoningEffort);
              expect(db.getTaskRun(runId)?.traceMetrics).toMatchObject({inputTokens:90482578, cachedInputTokens:75314780,
                outputTokens:613999, contextUsed:157705, contextWindow:1048576});
              expect(db.listEventsSince(0,{runId}).some(e => e.payload.startupRecovery)).toBe(true);
            }
            else expect(promptFailures[sent[0].id]).toBe(mode === "removed" ? "agy_missing" : "agy_config");
            previous = sent[0];
          }
        } finally { db.close(); }
        const policy = "providers/antigravity-acp/auto-approval";
        expect((await request(app, policy)).json()).toEqual({ enabled: false });
        for (const enabled of [true, false]) {
          expect((await request(app, policy, "PATCH", { enabled })).json()).toEqual({ enabled });
          expect((await request(app, path + "/prompt", "POST", { content: "Fixture approval mode" })).statusCode).toBe(202);
          await vi.waitFor(async () => {
            expect((await request(app, path + "/messages")).json().messages.at(-1))
              .toMatchObject({ role: "assistant", content: enabled ? "automatic" : "manual" });
          });
        }
      }
    }
    await rm(auth);
    expect(await check()).toMatchObject({ status: "auth_required" });
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
},20000);

it("reads account windows from authorized runtimes without exposing provider responses", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-quota-")));
  const app = createEntraServer({ ...options, dataDir: join(root, "data") });
  try {
    const bin = await fixtureEnvironment(root);
    for (const name of ["codex", "grok", "agy"]) await writeFile(join(bin, name), fixtureExecutable(), { mode: 0o700 });
    for (const path of ["host-codex/auth.json", "host-grok/auth.json", "host-xdg-data/agy-fixture.json"]) {
      const file = join(root, path);
      await mkdir(dirname(file));
      await writeFile(file, '{"fixture":true}', { mode: 0o600 });
    }
    await app.ready();
    expect((await app.inject({ url: "/api/providers/grok-acp/quota" })).statusCode).toBe(401);
    expect((await request(app, "providers/opencode-acp/quota")).statusCode).toBe(400);
    const read = async (id: string) => {
      const response = await request(app, "providers/" + id + "/quota");
      expect(response.headers["cache-control"]).toBe("no-store");
      return response.json();
    };
    expect((await read("codex-app-server")).windows).toEqual([
      { pool: "codex", minutes: 10080, remainingPercent: 91, resetsAt: new Date(1900000000000).toISOString() },
    ]);
    expect(await read("grok-acp")).toEqual({ status: "ready", account: "f•••@example.test", windows: [
      { pool: "grok", minutes: 10080, remainingPercent: 79, resetsAt: "2030-02-01T12:00:00.000Z" },
    ] });
    expect((await read("antigravity-acp")).windows).toMatchObject([
      { pool: "gemini", minutes: 10080, remainingPercent: 23 },
      { pool: "gemini", minutes: 300, remainingPercent: 76 },
      { pool: "claude_gpt", minutes: 10080, remainingPercent: 100 },
      { pool: "claude_gpt", minutes: 300, remainingPercent: 0 },
    ]);
    await rm(join(root, "host-xdg-data", "agy-fixture.json"));
    expect(await read("antigravity-acp")).toEqual({ status: "failed", windows: [] });
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("recovers a slow Codex after opening the workspace without launching a second probe", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-slow-")));
  const bin = await fixtureEnvironment(root);
  const app = createEntraServer({ ...options, dataDir: join(root, "data") });
  try {
    const home = join(root, "host-codex");
    await mkdir(home);
    await writeFile(join(home, "auth.json"), JSON.stringify({ fixture: true }));
    const slow = fixtureExecutable().replace('case "initialize":', `case "initialize":
        require("node:fs").appendFileSync(join(home, "starts"), "1");
        while (!existsSync(join(home, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);`);
    await writeFile(join(bin, "codex"), slow, { mode: 0o700 });
    await app.ready();
    const profile = async () => (await request(app, "providers")).json().providers
      .find((p: { id: string }) => p.id === "codex-app-server");
    expect(await profile()).toMatchObject({ status: "unavailable", startupPending: true });
    await writeFile(join(home, "release"), "");
    await vi.waitFor(async () => expect(await profile()).toMatchObject({
      status: "ready", diagnostic: null, version: "0.179.0",
    }), { timeout: 3500 });
    expect((await profile()).startupPending).toBeUndefined();
    expect(await readFile(join(home, "starts"), "utf8")).toBe("1");
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("opens the workspace even when Codex never answers initialize", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-stalled-")));
  const bin = await fixtureEnvironment(root);
  const app = createEntraServer({ ...options, dataDir: join(root, "data") });
  try {
    await writeFile(join(bin, "codex"), `#!${process.execPath}\nprocess.stdin.resume();`, { mode: 0o700 });
    await app.ready();
    const response = await request(app, "providers");
    expect(response.json().providers).toContainEqual(expect.objectContaining({
      id: "codex-app-server", status: "unavailable", diagnostic: "startup_timeout",
    }));
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);

it("distinguishes interrupted, stalled and malformed downloads without exposing the URL", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-install-errors-"));
  const release = { id: "antigravity-acp" as const, version: "1.0.0", url: "https://github.com/private-path",
    integrity: "sha256:" + createHash("sha256").update("invalid archive").digest("hex") };
  const install = (request: typeof fetch, signal = new AbortController().signal) =>
    installRunner(root, release, request, signal, () => undefined);
  try {
    const interrupted = async () => { throw new Error(release.url); };
    await expect(install(interrupted)).rejects.toThrow(/^Runner download was interrupted\. Retry from Runtime settings\.$/);
    await expect(install(interrupted, AbortSignal.abort(new DOMException("", "TimeoutError")))).rejects.toThrow("download timed out");
    await expect(install(async () => new Response("invalid archive"))).rejects.toThrow("unpacking failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("passes native permission modes to new and resumed runners, retaining explicit settings on restart", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-permission-")));
  const dataDir = join(root, "data");
  let app = createEntraServer({ ...options, dataDir });
  try {
    const bin = await fixtureEnvironment(root);
    for (const name of Object.values(runnerNames)) await writeFile(join(bin, name), fixtureExecutable(), { mode: 0o700 });
    for (const name of ["host-codex/auth.json", "host-grok/auth.json", "host-xdg-data/agy-fixture.json"]) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), '{"fixture":true}', { mode: 0o600 });
    }
    await app.ready();
    const scenarios = {
      "codex-app-server": { auto: "on-request/danger-full-access", full: "never/danger-full-access",
        "read-only": "never/read-only", workspace: "on-request/workspace-write" },
      "grok-acp": { auto: "true/false", allow: "false/true", ask: "false/false" },
      "antigravity-acp": { auto: "--include-default-customizations=false", allow: "--dangerously-skip-permissions", sandbox: "--sandbox" },
      "opencode-acp": { auto: "native", allow: '{"permission":"allow"}', ask: '{"permission":"ask"}' },
    };
    for (const [providerId, cases] of Object.entries(scenarios)) {
      const path = "providers/" + providerId + "/permissions";
      expect((await app.inject({ url: "/api/" + path })).statusCode).toBe(401);
      expect((await request(app, path)).json().mode).toBe("auto");
      expect((await request(app, path, "PATCH", { mode: providerId === "codex-app-server" ? "sandbox" : "full" })).statusCode).toBe(400);
      const create = await request(app, "agents", "POST", { name: providerId, providerId });
      expect(create.statusCode, create.body).toBe(201);
      const chat = "conversations/" + (await request(app, "conversations", "POST", { agentId: create.json().agent.id, title: providerId })).json().conversation.id;
      if(providerId==="codex-app-server") {
        const sent=await request(app,chat+"/prompt","POST",{content:"Fixture active replies"});
        await vi.waitFor(async()=>{
          const rows=(await request(app,chat+"/messages")).json().messages.filter((m:{runId:string;role:string})=>m.runId===sent.json().runId && m.role==="assistant");
          expect(rows.map((m:{content:string})=>m.content)).toEqual(["progress","result"]);
        },{timeout:4000});
        await vi.waitFor(async()=>expect((await request(app,"conversations")).json().conversations.find((c:{id:string})=>chat.endsWith(c.id)).activeRunId).toBeNull());
      }
      for (const [mode, expected] of [...Object.entries(cases), ["auto", cases.auto]]) {
        const result = await request(app, path, "PATCH", { mode });
        expect(result.json().mode).toBe(mode);
        const sent = await request(app, chat + "/prompt", "POST", { content: "Fixture native policy" });
        expect(sent.statusCode, sent.body).toBe(202);
        await vi.waitFor(async () => expect((await request(app, chat + "/messages")).json().messages.at(-1))
          .toMatchObject({ runId: sent.json().runId, role: "assistant", content: expected }), { timeout: 3500 });
      }
    }
    await request(app, "providers/antigravity-acp/auto-approval", "PATCH", { enabled: true });
    await request(app, "providers/codex-app-server/permissions", "PATCH", { mode: "read-only" });
    await app.close();
    app = createEntraServer({ ...options, dataDir });
    await app.ready();
    expect((await request(app, "providers/antigravity-acp/permissions")).json().mode).toBe("allow");
    expect((await request(app, "providers/codex-app-server/permissions")).json().mode).toBe("read-only");
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("bounds public exchanges and stops without cancelling the next human request",async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"entra-discussion-")));
  const dataDir=join(root,"data");
  const app=createEntraServer({...options,dataDir});
  try {
    const bin=await fixtureEnvironment(root);
    await writeFile(join(bin,runnerNames["codex-app-server"]),fixtureExecutable(),{mode:0o700});
    await mkdir(join(root,"host-codex"),{recursive:true});
    await writeFile(join(root,"host-codex/auth.json"),'{"fixture":true}',{mode:0o600});
    await app.ready();
    const members=[];
    for(const name of ["Dev","QA","PM","Design"]) {
      const reply=await request(app,"agents","POST",{name,providerId:"codex-app-server"});
      members.push(reply.json().agent.id);
    }
    const room="channels/"+(await request(app,"channels","POST",{title:"Discussion",memberIds:members})).json().channel.id;
    const send=async(content:string,targetAgentIds?:string[])=>{
      const result=await request(app,room+"/messages","POST",{content,targetAgentIds});
      expect(result.statusCode,result.body).toBe(202);
      return result.json().message.id;
    };
    const settled=async()=>vi.waitFor(async()=>{
      const snapshot=(await request(app,room)).json();
      expect(snapshot.pending).toBe(0);
      return snapshot;
    },{timeout:9000});
    for (const mode of ["auto", "full", "auto"]) {
      const policy = await request(app, "providers/codex-app-server/permissions", "PATCH", { mode });
      expect(policy.statusCode).toBe(200);
      const sent = await send(mode === "full" ? "Fixture channel confirm item" : "Fixture channel confirm public", [members[0]]);
      expect((await settled()).stats[sent].replies).toBe(1);
    }
    // An unmounted external server cannot borrow the channel's reply exemption.
    const unauthorized = await send("Fixture channel confirm other", [members[0]]);
    const refused = await settled();
    expect(refused.stats[unauthorized].replies).toBe(0);
    expect(refused.approvalRefs.some((a:{prompt:string})=>a.prompt===unauthorized)).toBe(false);
    for (const mode of ["dm", "input", "unknown"]) {
      const sent = await send("Fixture channel confirm " + mode, [members[0]]);
      const pending = await vi.waitFor(async () => {
        const snapshot = (await request(app, room)).json();
        const item = snapshot.approvalRefs.find((a: {prompt:string}) => a.prompt === sent);
        expect(item?.status).toBe("pending");
        expect(item).not.toHaveProperty("commandOrArgs");
        return item;
      }, {timeout:5000});
      expect((await request(app, "approvals/" + pending.id + "/resolve", "POST", {approved:false})).statusCode).toBe(200);
      expect((await settled()).stats[sent].replies).toBe(0);
    }
    await send("Fixture remember", [members[1]]);
    expect((await settled()).messages.at(-1).content).toBe("Remembered");
    await send("Fixture coordinate", [members[0]]);
    const accepted = (await settled()).messages.find((m: { content: string }) => m.content === "Review started");
    expect(accepted).toMatchObject({ authorAgentId: members[1] });
    await vi.waitFor(async () => {
      const snapshot = (await request(app, room)).json();
      const start = snapshot.taskActivities.find((item: { taskTitle: string }) => item.taskTitle === "Review handoff");
      expect(Date.parse(start.createdAt)).toBeGreaterThan(Date.parse(accepted.createdAt));
    });
    await vi.waitFor(async () => {
      const snapshot = (await request(app, room)).json();
      const handoff = snapshot.taskActivities.filter((a: { taskTitle: string }) => a.taskTitle === "Review handoff");
      expect(handoff.filter((a: { workspaceActivity: string }) => a.workspaceActivity === "started")).toHaveLength(1);
      expect(handoff.some((a:{workspaceActivity:string})=>a.workspaceActivity==="progress")).toBe(false);
      expect(JSON.stringify(snapshot)).not.toContain("Private workspace result.");
    }, { timeout: 5000 });
    for (const [content, authorAgentId] of [["Review verified", members[1]], ["Review and update verified", members[0]]]) {
      if (authorAgentId === members[0]) await send("Fixture channel workspace", [authorAgentId]);
      await vi.waitFor(async () => {
        const snapshot = (await request(app, room)).json();
        expect(snapshot.messages.filter((m: { content: string }) => m.content === content))
          .toEqual([expect.objectContaining({ authorAgentId })]);
        expect(snapshot.pending).toBe(0);
        expect(snapshot.taskActivities.some((a:{taskTitle:string;taskStatus:string})=>a.taskTitle===(authorAgentId===members[0]?"整理发布说明":"Review handoff") && a.taskStatus==="COMPLETED")).toBe(true);
      }, { timeout: 5000 });
    }
    const recall = "channels/" + (await request(app, "channels", "POST", { title: "Recall", memberIds: members })).json().channel.id;
    await request(app, recall + "/messages", "POST", { content: "Fixture recall", targetAgentIds: [members[1]] });
    await vi.waitFor(async () => {
      expect((await request(app, recall)).json().messages.at(-1)).toMatchObject({ content: "Recalled Fixture verify North" });
    }, { timeout: 5000 });
    const silent=await send("Silent group");
    expect((await settled()).stats[silent]).toMatchObject({started:4,replies:0});
    await send("Fixture name only", [members[0]]);
    expect((await settled()).messages.at(-1)).toMatchObject({ content: "QA", audience: { kind: "open" } });
    const cycle=await send("Ping cycle",[members[0]]);
    const view=await settled();
    expect(view.stats[cycle]).toMatchObject({started:3,replies:3});
    expect(view.messages.slice(-3).map((m:{authorAgentId:string})=>m.authorAgentId)).toEqual([members[0],members[1],members[0]]);
    const burst=await send("Burst limit");
    const ended=await settled();
    expect(ended.stats[burst].replies).toBe(10);
    for(const id of members) expect(ended.messages.filter((m:{authorAgentId:string;audience:{root:string}})=>m.audience.root===burst&&m.authorAgentId===id).length).toBeLessThanOrEqual(3);
    const stopped=await send("Stop this discussion");
    await vi.waitFor(async()=>expect((await request(app,room)).json().stats[stopped].started).toBe(4),{timeout:5000});
    expect((await request(app,room+"/stop","POST",{})).statusCode).toBe(204);
    const again=await send("Silent group");
    expect((await settled()).stats[again]).toMatchObject({started:4,replies:0});
    expect((await request(app, room, "PATCH", {memberIds:members.filter(id => id !== members[1])})).statusCode).toBe(200);
    await request(app, recall + "/messages", "POST", {content:"Fixture removed", targetAgentIds:[members[1]]});
    await vi.waitFor(async () => {
      expect((await request(app, recall)).json().messages.at(-1).content).toBe("Gone");
    }, {timeout:5000});
  } finally {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
},30000);
