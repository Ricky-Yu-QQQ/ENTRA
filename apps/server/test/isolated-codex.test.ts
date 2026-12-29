import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { EntraDatabase } from "@entra/storage";
import {
  IsolatedCodexError,
  buildSandboxProfile,
  classifyIsolatedProcessClose,
  collectEnvProxyConfig,
  isolatedDiagnosticFromError,
  parseMacOsScutilProxy,
  parseProxyUrl,
  parseStream,
  runIsolatedCodex,
} from "../src/isolated-codex.js";
import { NativeMemory } from "../src/runtime-dream-provider.js";

afterEach(() => {
  vi.useRealTimers();
});

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin = new PassThrough();
  readonly kills: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.kills.push(signal);
    return true;
  }
  emitClose(
    code: number | null | undefined,
    signal: NodeJS.Signals | string | null | undefined,
  ) {
    this.emit("close", code, signal);
  }
}

it("parses proxy URLs, macOS scutil output, env proxies, and Seatbelt network rules safely", () => {
  expect(parseProxyUrl("http://127.0.0.1:7890")).toEqual({
    host: "localhost",
    port: 7890,
  });
  expect(parseProxyUrl("https://[::1]:8443")).toEqual({
    host: "localhost",
    port: 8443,
  });
  expect(parseProxyUrl("socks5h://proxy.example:1080")).toEqual({
    host: "*",
    port: 1080,
  });
  expect(parseProxyUrl("socks5://proxy.example")).toEqual({
    host: "*",
    port: 1080,
  });
  expect(parseProxyUrl("ftp://proxy.example:21")).toBeNull();
  expect(parseProxyUrl("http://proxy.example:99999")).toBeNull();
  expect(parseProxyUrl("http://proxy.example:7890\0bad")).toBeNull();

  const scutil = parseMacOsScutilProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
    3 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:8080/pac
}
`);
  expect(scutil.targets).toEqual([
    { host: "localhost", port: 7890 },
    { host: "localhost", port: 7891 },
    { host: "localhost", port: 8080 },
  ]);
  expect(scutil.env).toEqual({
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "127.0.0.1,localhost,*.local",
  });

  const socksOnly = parseMacOsScutilProxy(`
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : 1086
`);
  expect(socksOnly.env).toEqual({ ALL_PROXY: "socks5h://127.0.0.1:1086" });

  const envCfg = collectEnvProxyConfig({
    HTTPS_PROXY: "http://10.0.0.2:3128",
    OPENAI_API_KEY: "CANARY_ENV_SECRET",
    NO_PROXY: "localhost,127.0.0.1",
    http_proxy: "invalid://bad",
  });
  expect(envCfg.targets).toEqual([{ host: "*", port: 3128 }]);
  expect(envCfg.env).toEqual({
    HTTPS_PROXY: "http://10.0.0.2:3128",
    NO_PROXY: "localhost,127.0.0.1",
  });
  expect(JSON.stringify(envCfg)).not.toContain("CANARY_ENV_SECRET");

  const profile = buildSandboxProfile("/bin/codex", "/tmp/root", undefined, [
    { host: "localhost", port: 7890 },
    { host: "*", port: 443 },
    { host: "*", port: 8443 },
  ]);
  expect(profile).toContain('(remote tcp "localhost:7890")');
  expect(profile).toContain('(remote tcp "*:8443")');
  expect(profile).not.toContain("127.0.0.1");
  expect(profile.match(/remote tcp "\*:443"/gu)).toHaveLength(1);

  const probeProfile = buildSandboxProfile("/bin/codex", "/tmp/root", 51234, [
    { host: "localhost", port: 7890 },
  ]);
  expect(probeProfile).toContain('(remote tcp "localhost:51234")');
  expect(probeProfile).not.toContain("7890");
  expect(probeProfile).not.toContain("*:443");
});

it("classifies close events without coercing missing exit codes to zero or leaking unknown signals", () => {
  expect(
    classifyIsolatedProcessClose({
      code: 0,
      signal: null,
      firstTerminationCause: null,
    }),
  ).toEqual({ ok: true });

  const missingBoth = classifyIsolatedProcessClose({
    code: null,
    signal: null,
    firstTerminationCause: null,
  });
  expect(missingBoth).toEqual({
    ok: false,
    diagnostic: {
      category: "unknown",
      exitCode: null,
      exitCodeMissing: true,
      signal: null,
      signalMissing: true,
      signalUnknown: false,
      firstTerminationCause: null,
    },
  });
  if (!missingBoth.ok) expect(missingBoth.diagnostic.exitCode).not.toBe(0);

  const missingUndef = classifyIsolatedProcessClose({
    code: undefined,
    signal: undefined,
    firstTerminationCause: null,
  });
  expect(missingUndef).toEqual(missingBoth);

  const unknownSig = classifyIsolatedProcessClose({
    code: null,
    signal: "SIGFAKE_CANARY_SIGNAL",
    firstTerminationCause: null,
  });
  expect(unknownSig).toEqual({
    ok: false,
    diagnostic: {
      category: "unknown",
      exitCode: null,
      exitCodeMissing: true,
      signal: null,
      signalMissing: false,
      signalUnknown: true,
      firstTerminationCause: null,
    },
  });
  expect(JSON.stringify(unknownSig)).not.toContain("SIGFAKE_CANARY_SIGNAL");

  expect(
    classifyIsolatedProcessClose({
      code: 7,
      signal: null,
      firstTerminationCause: null,
    }),
  ).toEqual({
    ok: false,
    diagnostic: {
      category: "non_zero_exit",
      exitCode: 7,
      exitCodeMissing: false,
      signal: null,
      signalMissing: true,
      signalUnknown: false,
      firstTerminationCause: null,
    },
  });

  expect(
    classifyIsolatedProcessClose({
      code: null,
      signal: "SIGSEGV",
      firstTerminationCause: null,
    }),
  ).toEqual({
    ok: false,
    diagnostic: {
      category: "signal_terminated",
      exitCode: null,
      exitCodeMissing: true,
      signal: "SIGSEGV",
      signalMissing: false,
      signalUnknown: false,
      firstTerminationCause: null,
    },
  });

  // First termination cause must never be overwritten by cleanup SIGTERM/SIGKILL.
  expect(
    classifyIsolatedProcessClose({
      code: null,
      signal: "SIGKILL",
      firstTerminationCause: "timeout",
    }),
  ).toEqual({
    ok: false,
    diagnostic: {
      category: "timeout",
      exitCode: null,
      exitCodeMissing: true,
      signal: "SIGKILL",
      signalMissing: false,
      signalUnknown: false,
      firstTerminationCause: "timeout",
    },
  });
  expect(
    classifyIsolatedProcessClose({
      code: null,
      signal: "SIGTERM",
      firstTerminationCause: "cancelled",
    }),
  ).toEqual({
    ok: false,
    diagnostic: {
      category: "cancelled",
      exitCode: null,
      exitCodeMissing: true,
      signal: "SIGTERM",
      signalMissing: false,
      signalUnknown: false,
      firstTerminationCause: "cancelled",
    },
  });
  expect(
    classifyIsolatedProcessClose({
      code: null,
      signal: "SIGKILL",
      firstTerminationCause: "output_limit_exceeded",
    }),
  ).toEqual({
    ok: false,
    diagnostic: {
      category: "output_limit_exceeded",
      exitCode: null,
      exitCodeMissing: true,
      signal: "SIGKILL",
      signalMissing: false,
      signalUnknown: false,
      firstTerminationCause: "output_limit_exceeded",
    },
  });
});

it("allows transient reconnect error events before completion while rejecting turn.failed and tools", () => {
  const output = [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "error", message: "Reconnecting... 2/5" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "error", severity: "warning", message: "Fallback" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: '{"proposals":[]}' },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
    }),
  ].join("\n");
  expect(parseStream(output)).toEqual({
    value: { proposals: [] },
    usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
  });
  expect(() =>
    parseStream(
      JSON.stringify({ type: "turn.failed", error: { message: "failed" } }),
    ),
  ).toThrow();
  expect(() =>
    parseStream(
      JSON.stringify({
        type: "item.started",
        item: { type: "command_execution" },
      }),
    ),
  ).toThrow();
});

it.runIf(process.platform === "darwin")(
  "uses fake clocks and simulated close events to preserve first termination cause and avoid leaks",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "isolated-sim-")));
    const command = join(root, "codex");
    writeFileSync(command, "stub", { mode: 0o700 });
    try {
      const runWithFake = (
        opts: {
          signal?: AbortSignal;
          timeoutMs?: number;
          killGraceMs?: number;
          maxOutputBytes?: number;
        } = {},
      ) => {
        const child = new FakeChildProcess();
        const spawnedEnv: Record<string, string | undefined>[] = [];
        let markSpawned!: () => void;
        const spawned = new Promise<void>((resolve) => {
          markSpawned = resolve;
        });
        const promise = runIsolatedCodex({
          command,
          model: "demo",
          auth: Buffer.from("{}"),
          prompt: "synthetic prompt",
          signal: opts.signal ?? new AbortController().signal,
          temporary: root,
          timeoutMs: opts.timeoutMs ?? 60_000,
          killGraceMs: opts.killGraceMs ?? 250,
          maxOutputBytes: opts.maxOutputBytes ?? 1024,
          hostEnv: {},
          systemProxyOutput: "",
          spawnProcess: ((_cmd: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
            spawnedEnv.push(options.env ?? {});
            queueMicrotask(markSpawned);
            return child as unknown as ChildProcessWithoutNullStreams;
          }) as never,
        });
        return { child, promise, spawned, spawnedEnv };
      };

      // 1. Normal exit
      {
        const { child, promise, spawned } = runWithFake();
        await spawned;
        child.stdout.write(
          '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"proposals\\":[]}"}}\n' +
            '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}\n',
        );
        child.emitClose(0, null);
        expect(await promise).toEqual({
          value: { proposals: [] },
          usage: { input_tokens: 5, output_tokens: 1 },
        });
      }

      // 2. Missing code and signal
      {
        const { child, promise, spawned } = runWithFake();
        await spawned;
        child.emitClose(null, null);
        const err = (await promise.catch((e) => e)) as IsolatedCodexError;
        expect(err).toBeInstanceOf(IsolatedCodexError);
        expect(err.diagnostic).toEqual({
          category: "unknown",
          exitCode: null,
          exitCodeMissing: true,
          signal: null,
          signalMissing: true,
          signalUnknown: false,
          firstTerminationCause: null,
        });
      }

      // 3. Unknown signal never leaks
      {
        const { child, promise, spawned } = runWithFake();
        await spawned;
        child.emitClose(null, "SIGCANARY_UNKNOWN_999");
        const err = (await promise.catch((e) => e)) as IsolatedCodexError;
        expect(err.diagnostic).toEqual({
          category: "unknown",
          exitCode: null,
          exitCodeMissing: true,
          signal: null,
          signalMissing: false,
          signalUnknown: true,
          firstTerminationCause: null,
        });
        expect(JSON.stringify(err.diagnostic)).not.toContain("SIGCANARY_UNKNOWN_999");
        expect(err.message).not.toContain("SIGCANARY_UNKNOWN_999");
      }

      // 4. Timeout -> SIGTERM -> grace -> SIGKILL, then late abort does not overwrite timeout
      {
        vi.useFakeTimers();
        const controller = new AbortController();
        const { child, promise, spawned } = runWithFake({
          signal: controller.signal,
          timeoutMs: 1000,
          killGraceMs: 250,
        });
        await spawned;
        await vi.advanceTimersByTimeAsync(1000);
        expect(child.kills).toEqual(["SIGTERM"]);
        controller.abort();
        await vi.advanceTimersByTimeAsync(250);
        expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
        child.emitClose(null, "SIGKILL");
        const err = (await promise.catch((e) => e)) as IsolatedCodexError;
        expect(err.diagnostic).toEqual({
          category: "timeout",
          exitCode: null,
          exitCodeMissing: true,
          signal: "SIGKILL",
          signalMissing: false,
          signalUnknown: false,
          firstTerminationCause: "timeout",
        });
        expect(isolatedDiagnosticFromError(err, true).category).toBe("timeout");
        vi.useRealTimers();
      }

      // 5. Active cancellation -> advance past timeout -> close with SIGTERM stays cancelled
      {
        vi.useFakeTimers();
        const controller = new AbortController();
        const { child, promise, spawned } = runWithFake({
          signal: controller.signal,
          timeoutMs: 500,
          killGraceMs: 100,
        });
        await spawned;
        controller.abort();
        expect(child.kills).toEqual(["SIGTERM"]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
        child.emitClose(null, "SIGTERM");
        const err = (await promise.catch((e) => e)) as IsolatedCodexError;
        expect(err.diagnostic).toEqual({
          category: "cancelled",
          exitCode: null,
          exitCodeMissing: true,
          signal: "SIGTERM",
          signalMissing: false,
          signalUnknown: false,
          firstTerminationCause: "cancelled",
        });
        vi.useRealTimers();
      }

      // 6. Output limit exceeded -> abort & timeout follow -> close with SIGKILL keeps output_limit_exceeded
      {
        vi.useFakeTimers();
        const controller = new AbortController();
        const { child, promise, spawned } = runWithFake({
          signal: controller.signal,
          timeoutMs: 1000,
          killGraceMs: 100,
          maxOutputBytes: 16,
        });
        await spawned;
        child.stdout.write("x".repeat(32));
        expect(child.kills).toEqual(["SIGTERM"]);
        controller.abort();
        await vi.advanceTimersByTimeAsync(1500);
        child.emitClose(null, "SIGKILL");
        const err = (await promise.catch((e) => e)) as IsolatedCodexError;
        expect(err.diagnostic).toEqual({
          category: "output_limit_exceeded",
          exitCode: null,
          exitCodeMissing: true,
          signal: "SIGKILL",
          signalMissing: false,
          signalUnknown: false,
          firstTerminationCause: "output_limit_exceeded",
        });
        vi.useRealTimers();
      }

      // 7. Excluded local proxy port is dropped from env
      {
        const child = new FakeChildProcess();
        let capturedEnv: NodeJS.ProcessEnv = {};
        let markSpawned!: () => void;
        const spawned = new Promise<void>((resolve) => {
          markSpawned = resolve;
        });
        const promise = runIsolatedCodex({
          command,
          model: "demo",
          auth: Buffer.from("{}"),
          prompt: "synthetic",
          signal: new AbortController().signal,
          temporary: root,
          hostEnv: { HTTPS_PROXY: "http://127.0.0.1:43210" },
          systemProxyOutput: "",
          excludedLocalPorts: new Set([43210]),
          spawnProcess: ((_cmd: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
            capturedEnv = options.env ?? {};
            queueMicrotask(markSpawned);
            return child as unknown as ChildProcessWithoutNullStreams;
          }) as never,
        });
        await spawned;
        child.stdout.write(
          '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"proposals\\":[]}"}}\n' +
            '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n',
        );
        child.emitClose(0, null);
        await promise;
        expect(capturedEnv.HTTPS_PROXY).toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("migrates legacy background_usage tables and separates cancelled from failed statistics", async () => {
  const root = mkdtempSync(join(tmpdir(), "bg-usage-migrate-"));
  const command = join(root, "codex");
  writeFileSync(command, "stub", { mode: 0o700 });
  const dbPath = join(root, "entra.sqlite");
  const db = new EntraDatabase(dbPath);
  try {
    db.sqlite.exec(`CREATE TABLE background_usage (
      id TEXT PRIMARY KEY, agent TEXT NOT NULL, conversation TEXT NOT NULL, purpose TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, started INTEGER NOT NULL, status TEXT NOT NULL,
      input INTEGER, cached INTEGER, output INTEGER
    );
    INSERT INTO background_usage VALUES ('legacy-1','a','c','memory_consolidation','codex-app-server','gpt-5.4',1,'running',NULL,NULL,NULL);
    INSERT INTO background_usage VALUES ('legacy-2','a','c','memory_consolidation','codex-app-server','gpt-5.4',2,'completed',10,4,2);`);
    const now = new Date().toISOString();
    const runtime = { providerId: "codex-app-server", modelName: "gpt-5.4" };
    db.upsertProvider({
      id: "codex-app-server",
      name: "Codex",
      kind: "codex-app-server",
      command,
      args: ["app-server"],
      isolatedHomeDir: join(root, "home"),
      isolationMode: "l1-home",
      status: "ready",
      updatedAt: now,
      capabilities: {
        nativeSystemPrompt: true,
        projectInstructions: true,
        supportsResume: true,
        supportsSteer: true,
        supportsMcp: true,
        supportsMediaInput: true,
        reportsCacheMetrics: true,
      },
    });
    db.upsertAgent({
      id: "agent-a",
      name: "A",
      role: "assistant",
      description: "",
      providerId: "codex-app-server",
      memoryRuntime: runtime,
      workspacePath: root,
      memoryScopes: ["agent.private"],
      skillScopes: [],
      toolPermissions: [],
      status: "idle",
      createdAt: now,
      updatedAt: now,
    });
    db.upsertConversation({
      id: "conv-a",
      title: "A",
      agentId: "agent-a",
      workspacePath: root,
      compactionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    });

    const outcomes: (() => Promise<{ value: unknown; usage: { input_tokens: number; output_tokens: number } }>)[] = [
      async () => ({ value: { proposals: [] }, usage: { input_tokens: 12, output_tokens: 3 } }),
      async () => {
        throw new IsolatedCodexError({
          category: "timeout",
          exitCode: null,
          exitCodeMissing: true,
          signal: "SIGKILL",
          signalMissing: false,
          signalUnknown: false,
          firstTerminationCause: "timeout",
        });
      },
      async () => {
        throw new IsolatedCodexError({
          category: "cancelled",
          exitCode: null,
          exitCodeMissing: true,
          signal: "SIGTERM",
          signalMissing: false,
          signalUnknown: false,
          firstTerminationCause: "cancelled",
        });
      },
    ];
    const memory = new NativeMemory(
      { isolatedCodexLogin: () => ({ command, snapshot: () => Buffer.from("{}") }) } as never,
      db,
      new AbortController().signal,
      {
        platform: "darwin",
        probeCodex: async () => true,
        runIsolatedCodex: async () => outcomes.shift()!(),
      },
    );
    const ctx = {
      destination: { scope: "agent.private" as const, ownerId: "agent-a" },
      transcripts: [],
      memories: [],
      asOf: now,
    };
    const abortAfterTimeout = new AbortController();
    // Run 1: completed
    expect(await memory.provider(runtime, new AbortController().signal, "agent-a", "conv-a").proposeChanges(ctx)).toEqual([]);
    // Run 2: timeout even though signal is aborted on catch path -> MUST be failed/timeout, NOT cancelled
    abortAfterTimeout.abort();
    const freshController = new AbortController();
    const timeoutOutcome = outcomes[0];
    outcomes[0] = async () => {
      freshController.abort();
      return timeoutOutcome();
    };
    await expect(
      memory.provider(runtime, freshController.signal, "agent-a", "conv-a").proposeChanges(ctx),
    ).rejects.toMatchObject({ diagnostic: { category: "timeout", firstTerminationCause: "timeout" } });
    // Run 3: cancelled
    await expect(
      memory.provider(runtime, new AbortController().signal, "agent-a", "conv-a").proposeChanges(ctx),
    ).rejects.toMatchObject({ diagnostic: { category: "cancelled", firstTerminationCause: "cancelled" } });

    expect(memory.stats("memory_consolidation")).toEqual({
      total: 5,
      running: 0,
      completed: 2,
      failed: 1,
      cancelled: 1,
      interrupted: 1,
      byCategory: { timeout: 1, cancelled: 1 },
    });
    const rows = db.sqlite
      .prepare(
        "SELECT status, error_category, exit_code, exit_code_missing, signal, signal_missing, signal_unknown, first_termination_cause FROM background_usage WHERE id NOT LIKE 'legacy-%' ORDER BY rowid",
      )
      .all();
    expect(rows).toEqual([
      {
        status: "completed",
        error_category: null,
        exit_code: null,
        exit_code_missing: null,
        signal: null,
        signal_missing: null,
        signal_unknown: null,
        first_termination_cause: null,
      },
      {
        status: "failed",
        error_category: "timeout",
        exit_code: null,
        exit_code_missing: 1,
        signal: "SIGKILL",
        signal_missing: 0,
        signal_unknown: 0,
        first_termination_cause: "timeout",
      },
      {
        status: "cancelled",
        error_category: "cancelled",
        exit_code: null,
        exit_code_missing: 1,
        signal: "SIGTERM",
        signal_missing: 0,
        signal_unknown: 0,
        first_termination_cause: "cancelled",
      },
    ]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")(
  "confines native memory jobs to a disposable home, classifies failures, and allows configured proxies",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-probe-")));
    try {
      const command = join(root, "codex");
      writeFileSync(join(root, "secret"), "must not be read");
      writeFileSync(
        join(root, "probe.c"),
        String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <string.h>
#include <signal.h>
int main(int n,char **argv){
 if(getenv("USER")||getenv("OPENAI_API_KEY")||fopen("${root}/secret","r")||fopen("write","w")||fork()>=0) return 10;
 int checks=0;for(int i=0;i<n;i++) if(!strcmp(argv[i],"--ephemeral")||!strcmp(argv[i],"--ignore-user-config")||!strcmp(argv[i],"--ignore-rules")||!strcmp(argv[i],"read-only"))checks++;
 if(checks!=4)return 11;
 char line[100];if(!fgets(line,sizeof line,stdin))return 12;
 if(strstr(line,"nonzero")){fprintf(stderr,"CANARY_STDERR_SECRET\n");return 7;}
 if(strstr(line,"selfsig")){kill(getpid(),SIGABRT);return 0;}
 if(strstr(line,"overflow")){for(int i=0;i<20000;i++)puts("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");fflush(stdout);return 0;}
 if(strstr(line,"schema")){
   int found=0;for(int i=1;i<n;i++)if(!strcmp(argv[i-1],"--output-schema")&&fopen(argv[i],"r"))found++;
   if(found!=1)return 15;
 }
 if(strstr(line,"sleep"))sleep(30);
 if(strstr(line,"tool")) puts("{\"type\":\"item.started\",\"item\":{\"type\":\"command_execution\"}}");
 if(strstr(line,"fenced")) puts("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"\x60\x60\x60json\\n{\\\"proposals\\\":[]}\\n\x60\x60\x60\"}}");
 else puts("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"proposals\\\":[]}\"}}");
 if(!strstr(line,"partial"))puts("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":20,\"cached_input_tokens\":12,\"output_tokens\":4}}");
}`,
      );
      execFileSync("/usr/bin/cc", [join(root, "probe.c"), "-o", command]);
      const execute = (
        prompt: string,
        signal = new AbortController().signal,
        extra: { timeoutMs?: number; maxOutputBytes?: number } = {},
      ) =>
        runIsolatedCodex({
          command,
          model: "demo",
          auth: Buffer.from("{}"),
          prompt,
          signal,
          temporary: root,
          hostEnv: {},
          systemProxyOutput: "",
          ...extra,
        });
      const before = readdirSync(root);
      expect(await execute("ok")).toMatchObject({
        value: { proposals: [] },
        usage: { input_tokens: 20, cached_input_tokens: 12 },
      });
      for (const mode of ["fenced", "schema"]) {
        expect
          .soft(await execute(mode).catch(() => null))
          .toMatchObject({ value: { proposals: [] } });
      }
      for (const prompt of ["tool", "partial"]) {
        const err = (await execute(prompt).catch((e) => e)) as IsolatedCodexError;
        expect(err.diagnostic.category).toBe("invalid_output");
      }
      const nonZero = (await execute("nonzero").catch((e) => e)) as IsolatedCodexError;
      expect(nonZero.diagnostic).toMatchObject({
        category: "non_zero_exit",
        exitCode: 7,
        exitCodeMissing: false,
      });
      expect(nonZero.message).not.toContain("CANARY_STDERR_SECRET");

      const sigErr = (await execute("selfsig").catch((e) => e)) as IsolatedCodexError;
      expect(sigErr.diagnostic).toMatchObject({
        category: "signal_terminated",
        signal: "SIGABRT",
        signalMissing: false,
        signalUnknown: false,
      });

      const overflowErr = (await execute("overflow", undefined, {
        maxOutputBytes: 4096,
      }).catch((e) => e)) as IsolatedCodexError;
      expect(overflowErr.diagnostic).toMatchObject({
        category: "output_limit_exceeded",
        firstTerminationCause: "output_limit_exceeded",
      });

      const cancelErr = (await execute("sleep", AbortSignal.timeout(100)).catch(
        (e) => e,
      )) as IsolatedCodexError;
      expect(cancelErr.diagnostic).toMatchObject({
        category: "cancelled",
        firstTerminationCause: "cancelled",
      });

      const timeoutErr = (await execute("sleep", new AbortController().signal, {
        timeoutMs: 100,
      }).catch((e) => e)) as IsolatedCodexError;
      expect(timeoutErr.diagnostic).toMatchObject({
        category: "timeout",
        firstTerminationCause: "timeout",
      });

      expect(readdirSync(root)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

const realCodexBinary =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
it.runIf(process.platform === "darwin" && existsSync(realCodexBinary))(
  "routes real sandboxed codex exec through a local HTTP proxy when target port is blocked",
  async () => {
    let targetHits = 0;
    let payloadToReturn = '{"proposals":[]}';
    const target = createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/tok/responses") {
        res.writeHead(404).end();
        return;
      }
      targetHits++;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const parsed = JSON.parse(raw);
      const item = {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text: payloadToReturn }],
        status: "completed",
      };
      const response = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: parsed.model,
        output: [item],
        usage: {
          input_tokens: 20,
          input_tokens_details: { cached_tokens: 12 },
          output_tokens: 4,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 24,
        },
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const evt of [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ]) {
        res.write("event: " + evt.type + "\ndata: " + JSON.stringify(evt) + "\n\n");
      }
      res.end();
    });
    let proxyHits = 0;
    const proxy = createServer(async (req, res) => {
      const url = new URL(req.url!);
      if (req.method !== "POST" || url.pathname !== "/tok/responses") {
        res.writeHead(404).end();
        return;
      }
      proxyHits++;
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const upstream = await fetch(`http://127.0.0.1:${(target.address() as { port: number }).port}${url.pathname}`, {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] ?? "application/json" },
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        });
        res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
        if (upstream.body) {
          for await (const chunk of upstream.body) res.write(chunk);
        }
        res.end();
      } catch {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
    });
    const root = realpathSync(mkdtempSync(join(tmpdir(), "real-codex-proxy-")));
    try {
      await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      const targetPort = (target.address() as { port: number }).port;
      const proxyPort = (proxy.address() as { port: number }).port;
      const run = () =>
        runIsolatedCodex({
          command: realCodexBinary,
          auth: Buffer.from("{}"),
          model: "gpt-5.4",
          prompt: "Return proposals JSON.",
          signal: new AbortController().signal,
          temporary: root,
          hostEnv: {},
          systemProxyOutput: `
  HTTPEnable : 1
  HTTPProxy : 127.0.0.1
  HTTPPort : ${proxyPort}
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.1
  HTTPSPort : ${proxyPort}
`,
          extraArgs: [
            "-c",
            'model_provider="fixture"',
            "-c",
            `model_providers.fixture={name="fixture", base_url="http://fixture.invalid:${targetPort}/tok", wire_api="responses", request_max_retries=0, stream_max_retries=0}`,
          ],
        });

      const empty = await run();
      expect(empty.value).toEqual({ proposals: [] });
      expect(empty.usage).toMatchObject({ input_tokens: 20, cached_input_tokens: 12, output_tokens: 4 });
      expect(proxyHits).toBe(1);
      expect(targetHits).toBe(1);

      const proposalObj = {
        id: "p1",
        action: "create",
        scope: "agent.private",
        ownerId: "agent-1",
        type: "note",
        title: "Use SQLite",
        content: "Use SQLite.",
        evidenceTranscriptId: "t1",
        evidenceMessageId: "m1",
        evidenceQuote: "Use SQLite.",
        sourceMemoryIds: [],
      };
      payloadToReturn = JSON.stringify({ proposals: [proposalObj] });
      const nonEmpty = await run();
      expect(nonEmpty.value).toEqual({ proposals: [proposalObj] });
      expect(proxyHits).toBe(2);
      expect(targetHits).toBe(2);
    } finally {
      proxy.close();
      proxy.closeAllConnections();
      target.close();
      target.closeAllConnections();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each(["darwin","linux"] as const)(
  "shares one sandbox probe across model choices and rechecks changed binaries (%s)",
  async platform => {
    const codex = await import("../src/isolated-codex.js");
    const { NativeMemory } = await import("../src/runtime-dream-provider.js");
    const probe = vi.spyOn(codex, "probeCodex").mockResolvedValue(true);
    const root = mkdtempSync(join(tmpdir(), "probe-cache-"));
    try {
      const command = join(root, "codex");
      writeFileSync(command, "first");
      const memory = new NativeMemory(
        { isolatedCodexLogin: () => ({ command }) } as never,
        { sqlite: { exec: () => {} } } as never,
        new AbortController().signal,
        { platform },
      );
      const check = () => memory.available();
      expect(await Promise.all(["a", "b", "c"].map(check))).toEqual([true, true, true]);
      expect(probe).toHaveBeenCalledTimes(1);
      writeFileSync(command, "updated");
      expect(await check()).toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      probe.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("confines Linux memory jobs to a disposable root and a single TCP destination port", async () => {
  const { linuxMemoryArgs } = await import("../src/isolated-codex.js");
  const args = linuxMemoryArgs("/opt/bin/codex", "/tmp/fixture", 38190);
  expect(args).toContain("--unshare-all");
  expect(args).not.toContain("/home");
  expect(args).not.toContain("/opt/bin");
  expect(args.slice(args.indexOf("--bind"),args.indexOf("--bind")+3)).toEqual(["--bind","/tmp/fixture/home","/tmp/fixture/home"]);
  expect(args.slice(-2)).toEqual(["38190", "/runner"]);
  expect(linuxMemoryArgs("/opt/bin/codex", "/tmp/fixture").slice(-2)).toEqual(["443","/runner"]);
});
