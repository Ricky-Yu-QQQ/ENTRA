import { constants } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const desktop = resolve(import.meta.dirname, "..");
const repository = resolve(desktop, "../..");
const manifest = join(desktop, "src-tauri/Cargo.toml");
const buildConfig = await readFile(new URL("tauri-test-config.json", import.meta.url), "utf8");
const legacyRevision = "e4ad8711b89715a0196b4c0b5955332068d9958d"; // ENTRA v1.1.0
const { version } = JSON.parse(await readFile(join(desktop, "src-tauri/tauri.conf.json"), "utf8"));
const artifactDirectory = join(desktop, "build/ui-review/native-regression");

export async function waitFor(label, check, { timeout = 15_000 } = {}) {
  const end = Date.now() + timeout;
  let detail;
  do {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      detail = error;
    }
    await delay(75);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`, { cause: detail });
}

export async function privatePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function run(command, args, options = {}) {
  execFileSync(command, args, { cwd: repository, stdio: "inherit", ...options });
}

async function stageDaemon(checkout, target) {
  await mkdir(target);
  run(process.execPath, [join(checkout, "apps/desktop/bundle-daemon.mjs")], {
    env: { ...process.env, ENTRA_DESKTOP_DAEMON_STAGE: target },
  });
}

export function candidateAssets(html) {
  const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[\w-]+\.(?:js|css))"/g)].map(m => m[1]);
  assert.ok(assets.some(name => name.startsWith("assets/index-") && name.endsWith(".js")), "Missing candidate entry");
  return assets;
}

export function verifyAssets(expected, loaded) {
  assert.deepEqual([...loaded].sort(), [...expected].sort(), "Candidate asset mismatch");
}

export function verifyNativeState(actual, port) {
  assert.deepEqual(actual, { native: true, visible: true, focused: true, port });
}

export async function verifyCandidateWindow(win, host) {
  if (process.env.ENTRA_NATIVE_EXECUTION_TESTS !== "1") return;
  assert.equal((await host.api("health")).execution, 2);
  const expected = candidateAssets(await readFile(join(desktop, "dist/index.html"), "utf8"));
  const actual = await waitFor("candidate entry loaded", () => win.evaluate(() => {
    const paths = [...document.querySelectorAll('script[src],link[rel="stylesheet"]')]
      .map(el => new URL(el.src || el.href).pathname.slice(1))
      .filter(path => path.startsWith("assets/"));
    return document.readyState === "complete" && paths.length ? paths : null;
  }));
  verifyAssets(expected, actual);
  if (win.nativeState) {
    const state = await waitFor("focused native bridge", () => win.nativeState());
    verifyNativeState(state, host.port);
    console.log("Verified native candidate", expected, state.visible, state.focused);
  }
}

export async function prepare(root) {
  assert.equal(process.platform, "darwin", "The suite requires a macOS WindowServer session");
  assert.match(process.version, /^v24\./, "The bundled daemon requires Node 24");
  await mkdir(artifactDirectory, { recursive: true });
  const binary = process.env.ENTRA_DESKTOP_NATIVE_BINARY ? resolve(process.env.ENTRA_DESKTOP_NATIVE_BINARY) :
    join(process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(desktop, "src-tauri/target"), "debug/entra-desktop");
  if (!process.env.ENTRA_DESKTOP_NATIVE_BINARY) {
    run("npm", ["run", "build:web"]);
    run(process.env.CARGO || join(homedir(), ".cargo/bin/cargo"), ["build", "--locked", "--manifest-path", manifest,
      "--features", "tauri/custom-protocol,native-ui-tests"], { env: { ...process.env, TAURI_CONFIG: buildConfig } });
  }
  const executable = await readFile(binary);
  if (process.env.ENTRA_NATIVE_EXECUTION_TESTS === "1") {
    const expected = candidateAssets(await readFile(join(desktop, "dist/index.html"), "utf8"));
    if (executable.includes("assets/index-")) verifyAssets(expected, expected.filter(asset => executable.includes(asset)));
  }
  assert.ok(executable.includes("ENTRA_NATIVE_UI "),
    "The executable must contain the opt-in native test driver");

  if (process.env.ENTRA_NATIVE_CURRENT_ONLY === "1") {
    assert.equal(process.env.ENTRA_NATIVE_EXECUTION_TESTS, "1");
    const bundled = join(root, "bundled");
    await stageDaemon(repository, bundled);
    return {binary, bundled, version};
  }
  const legacyCheckout = join(root, "v1.1.0-source");
  await mkdir(legacyCheckout);
  const archive = execFileSync("git", ["archive", legacyRevision, "package.json", "package-lock.json", "tsconfig.base.json", "apps/desktop", "apps/server", "packages"], {
    cwd: repository, maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync("/usr/bin/tar", ["-xf", "-", "-C", legacyCheckout], { input: archive });
  run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: legacyCheckout });
  // Only the old daemon runs from this stage. It serves the current web build if requested.
  await cp(join(desktop, "dist"), join(legacyCheckout, "apps/desktop/dist"), { recursive: true });

  const bundled = join(root, "bundled");
  const legacy = join(root, "legacy");
  await stageDaemon(repository, bundled);
  await stageDaemon(legacyCheckout, legacy);
  return { binary, bundled, legacy, version };
}

export async function scratch() {
  return realpath(await mkdtemp(join(tmpdir(), "entra-native-ui-")));
}

async function bundleFor(fixture, parent) {
  const contents = join(parent, "ENTRA Native Tests.app/Contents");
  const resources = join(contents, "Resources");
  const executable = join(contents, "MacOS/entra-desktop");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await mkdir(resources);
  await cp(fixture.bundled, join(resources, "daemon"), { recursive: true, mode: constants.COPYFILE_FICLONE });
  await copyFile(fixture.binary, executable, constants.COPYFILE_FICLONE);
  await writeFile(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.entra.desktop.native-tests</string>
  <key>CFBundleName</key><string>ENTRA Native Tests</string>
  <key>CFBundleExecutable</key><string>entra-desktop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${fixture.version}</string>
  <key>CFBundleVersion</key><string>${fixture.version}</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);
  run("/usr/bin/codesign", ["--force", "--sign", "-", resolve(contents, "..")]);
  return executable;
}

export async function workspace(fixture, directory, name, { codex = false, execution = false } = {}) {
  await mkdir(directory);
  const data = join(directory, "workspace");
  await mkdir(data);
  if (execution) {
    run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { candidate } from "./packages/core/test/turn-runtime-fixture.ts";
      const db = candidate(process.argv[1]);
      db.exec("DELETE FROM conversations WHERE id!='main'");
      db.close();
    `, join(data, "execution.sqlite")]);
  }
  const bin = join(directory, "bin");
  await mkdir(bin);
  const codexHome = join(directory, "codex");
  if (codex) {
    const runner = await readFile(join(repository, "apps/server/test/fixtures/runner-device-login.cjs"), "utf8");
    await mkdir(codexHome);
    const identity = execution ? "const fixtureExecutionRoot = " + JSON.stringify(await realpath(data)) + ";\n" : "";
    await writeFile(join(bin, "codex"), `#!${process.execPath}\n${identity}${runner}`, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), '{"fixture":true}', { mode: 0o600 });
  }
  const port = await privatePort();
  const url = `http://127.0.0.1:${port}`;
  const env = {
    HOME: directory, PATH: bin, TMPDIR: directory, XDG_CONFIG_HOME: join(directory, "xdg-config"), XDG_DATA_HOME: join(directory, "xdg-data"),
    CODEX_HOME: codexHome, GROK_HOME: join(directory, "grok"), ENTRA_DATA_DIR: data,
    ...(execution ? { ENTRA_EXECUTION_SANDBOX: "1" } : {}),
    ...(execution && codex ? { ENTRA_EXECUTION_CODEX: join(bin, "codex") } : {}),
    ENTRA_SIMULATED_PROVIDERS: codex ? "0" : "1", ENTRA_WORKSPACE_HOST_NAME: name, ENTRA_ROUTINE_INTERVAL_MS: "0",
    ENTRA_DESKTOP_PORT: String(port), ENTRA_NATIVE_UI_TESTS: "1", HOST: "127.0.0.1", PORT: String(port),
    ...(process.env.LLVM_PROFILE_FILE ? { LLVM_PROFILE_FILE: resolve(process.env.LLVM_PROFILE_FILE) } : {}),
  };
  const cache = join(directory, "app-data/daemon-runtime");
  const processes = [];
  let executable;

  function child(command, args, stdio) {
    const process = spawn(command, args, { cwd: data, env, stdio });
    processes.push(process);
    return process;
  }

  async function api(path, { body, method = body === undefined ? "GET" : "POST", token } = {}) {
    const headers = new Headers();
    if (path !== "health") {
      const credential = token === null ? null : token ?? (await readFile(join(data, "local-token"), "utf8")).trim();
      if (credential) headers.set("authorization", `Bearer ${credential}`);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${url}/${path === "health" ? path : `api/${path}`}`, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.ok, `${method} ${path} returned HTTP ${response.status}`);
    if (response.status === 204) return;
    const result = await response.json();
    if (execution && codex && method === "POST" && (path === "agents" || path.endsWith("/side-threads"))) {
      const { agentId, id } = result.conversation;
      for (const key of [agentId, id]) assert.match(key, /^[0-9a-f-]{36}$/);
      const isolated = join(data, "bots", agentId, id, "home");
      await mkdir(isolated, { recursive: true, mode: 0o700 });
      await writeFile(join(isolated, "auth.json"), '{"fixture":true}', { mode: 0o600, flag: "wx" });
    }
    return result;
  }

  async function marker() {
    const names = await readdir(join(data, ".daemon.lock"));
    assert.equal(names.length, 1, "The daemon lock has one process owner");
    return Number(names[0].split("-")[0]);
  }

  async function startDaemon(stage, installAsLegacy) {
    const id = (await readFile(join(stage, "build-id"), "utf8")).trim();
    const runtime = installAsLegacy ? join(cache, id) : stage;
    let lease;
    if (installAsLegacy) {
      await mkdir(cache, { recursive: true });
      await cp(stage, runtime, { recursive: true });
      lease = await open(join(runtime, ".in-use"), "wx+");
    }
    const log = await open(join(directory, "fixture-daemon.log"), "a", 0o600);
    let daemon;
    try {
      daemon = child(join(runtime, "node"), ["--no-global-search-paths", join(runtime, "server.mjs")],
        [lease?.fd ?? "ignore", log.fd, log.fd]);
    } finally {
      await Promise.all([log.close(), lease?.close()]);
    }
    await waitFor(`${name} daemon listener`, () => api("health"));
    assert.equal(await marker(), daemon.pid);
    return { daemon, runtime };
  }

  return {
    api, cache, data, marker, port, url,
    startLegacy: () => startDaemon(fixture.legacy, true),
    startPeer: () => startDaemon(fixture.bundled, false),
    async open() {
      executable ??= await bundleFor(fixture, directory);
      return child(executable, [], ["pipe", "pipe", "pipe"]);
    },
    async stopped() {
      await waitFor(`${name} daemon lock to be released`, async () => {
        try { await marker(); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; }
      });
      await assert.rejects(fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) }));
    },
    async dispose() {
      for (const child of processes.reverse()) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        child.kill("SIGTERM");
        await Promise.race([once(child, "exit"), delay(2500)]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await once(child, "exit");
        }
      }
      // If a failed assertion stopped the desktop first, its child may still hold the lock.
      const pid = await marker().catch(() => undefined);
      if (pid > 1) {
        try {
          const command = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
          if (command.startsWith(`${cache}/`)) process.kill(pid, "SIGTERM");
          await waitFor(`${name} daemon cleanup`, async () => !(await marker().catch(() => undefined)), { timeout: 2500 });
        } catch {
          // Only tracked children or children with this test's exact cache prefix can be stopped.
        }
      }
    },
  };
}

export async function saveArtifact(name, bytes) {
  await writeFile(join(artifactDirectory, name), bytes);
}

export async function removeScratch(root) {
  await rm(root, { recursive: true, force: true });
}
