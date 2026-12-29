import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  DreamRunDiagnosticSchema,
  IsolatedRunSignalSchema,
  type DreamRunDiagnostic,
  type IsolatedRunErrorCategory,
  type IsolatedRunTerminationCause,
} from "@entra/contracts";

const execFileAsync = promisify(execFile);

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

const ALLOWED_PROXY_PROTOCOLS = new Set([
  "http:",
  "https:",
  "socks:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:",
]);

export interface ProxyTarget {
  host: "localhost" | "*";
  port: number;
}

export interface ResolvedProxyConfig {
  targets: ProxyTarget[];
  env: Record<string, string>;
}

const emptyDiagnostic = (
  category: IsolatedRunErrorCategory,
  firstTerminationCause: IsolatedRunTerminationCause | null = null,
): DreamRunDiagnostic =>
  Object.freeze(
    DreamRunDiagnosticSchema.parse({
      category,
      exitCode: null,
      exitCodeMissing: true,
      signal: null,
      signalMissing: true,
      signalUnknown: false,
      firstTerminationCause,
    }),
  );

const CATEGORY_MESSAGES: Record<IsolatedRunErrorCategory, string> = {
  non_zero_exit: "Isolated memory run exited with non-zero status",
  signal_terminated: "Isolated memory run terminated by signal",
  timeout: "Isolated memory run timed out",
  cancelled: "Isolated memory run cancelled",
  output_limit_exceeded: "Isolated memory run exceeded output limit",
  invalid_output: "Invalid isolated memory response",
  unknown: "Isolated memory run interrupted",
};

export class IsolatedCodexError extends Error {
  readonly diagnostic: DreamRunDiagnostic;
  constructor(diagnostic: DreamRunDiagnostic) {
    const validated = Object.freeze(DreamRunDiagnosticSchema.parse(diagnostic));
    super(CATEGORY_MESSAGES[validated.category]);
    this.name = validated.category === "cancelled" ? "AbortError" : "IsolatedCodexError";
    this.diagnostic = validated;
  }
}

export function isolatedDiagnosticFromError(
  error: unknown,
  fallbackCancelled = false,
): DreamRunDiagnostic {
  if (error instanceof IsolatedCodexError) {
    return DreamRunDiagnosticSchema.parse(error.diagnostic);
  }
  if (error && typeof error === "object" && "diagnostic" in error) {
    const parsed = DreamRunDiagnosticSchema.safeParse(
      (error as { diagnostic?: unknown }).diagnostic,
    );
    if (parsed.success) return parsed.data;
  }
  if (
    fallbackCancelled ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return emptyDiagnostic("cancelled", "cancelled");
  }
  return emptyDiagnostic("unknown", null);
}

export function classifyIsolatedProcessClose(input: {
  code: number | null | undefined;
  signal: NodeJS.Signals | string | null | undefined;
  firstTerminationCause: IsolatedRunTerminationCause | null;
}): { ok: true } | { ok: false; diagnostic: DreamRunDiagnostic } {
  const exitCode =
    typeof input.code === "number" && Number.isInteger(input.code)
      ? input.code
      : null;
  const exitCodeMissing = exitCode === null;
  const rawSignalMissing =
    input.signal === null || input.signal === undefined || input.signal === "";
  let normalizedSignal: DreamRunDiagnostic["signal"] = null;
  let signalUnknown = false;
  if (!rawSignalMissing) {
    const parsed = IsolatedRunSignalSchema.safeParse(input.signal);
    if (parsed.success) {
      normalizedSignal = parsed.data;
    } else {
      signalUnknown = true;
    }
  }
  if (
    input.firstTerminationCause === null &&
    exitCode === 0 &&
    rawSignalMissing &&
    !signalUnknown
  ) {
    return { ok: true };
  }
  let category: IsolatedRunErrorCategory;
  if (input.firstTerminationCause !== null) {
    category = input.firstTerminationCause;
  } else if (normalizedSignal !== null) {
    category = "signal_terminated";
  } else if (exitCode !== null && exitCode !== 0) {
    category = "non_zero_exit";
  } else {
    category = "unknown";
  }
  return {
    ok: false,
    diagnostic: DreamRunDiagnosticSchema.parse({
      category,
      exitCode,
      exitCodeMissing,
      signal: normalizedSignal,
      signalMissing: rawSignalMissing,
      signalUnknown,
      firstTerminationCause: input.firstTerminationCause,
    }),
  };
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized.startsWith("127.") ||
    normalized.startsWith("::ffff:127.")
  );
}

export function parseProxyUrl(raw: string): ProxyTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) return null;
  if (!parsed.hostname) return null;
  const portText =
    parsed.port ||
    (parsed.protocol === "https:"
      ? "443"
      : parsed.protocol === "http:"
        ? "80"
        : parsed.protocol.startsWith("socks")
          ? "1080"
          : "");
  if (!/^\d+$/u.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    host: isLoopbackHost(parsed.hostname) ? "localhost" : "*",
    port,
  };
}

function dedupeTargets(targets: readonly ProxyTarget[]): ProxyTarget[] {
  const result: ProxyTarget[] = [];
  const byPort = new Map<number, "localhost" | "*">();
  for (const target of targets) {
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
      continue;
    }
    const existing = byPort.get(target.port);
    if (!existing) {
      byPort.set(target.port, target.host);
    } else if (existing === "localhost" && target.host === "*") {
      byPort.set(target.port, "*");
    }
  }
  for (const [port, host] of byPort) {
    result.push({ host, port });
  }
  return result;
}

function formatProxyHost(host: string): string {
  const trimmed = host.trim();
  return trimmed.includes(":") && !trimmed.startsWith("[")
    ? `[${trimmed}]`
    : trimmed;
}

function parseScutilPort(value: string | undefined): number | null {
  if (!value || !/^\d+$/u.test(value.trim())) return null;
  const port = Number(value.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function parseMacOsScutilProxy(output: string): ResolvedProxyConfig {
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const entry = /^\d+\s*:\s*(.+)$/u.exec(line);
      if (entry) {
        const value = entry[1].trim();
        if (value && !value.includes("\0") && !/^<.*>$/u.test(value)) {
          exceptions.push(value);
        }
      }
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/u.test(line)) {
      inExceptions = true;
      continue;
    }
    const match = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/u.exec(line);
    if (match) {
      fields.set(match[1], match[2].trim());
    }
  }

  const targets: ProxyTarget[] = [];
  const env: Record<string, string> = {};

  const httpEnabled = fields.get("HTTPEnable") === "1";
  const httpHost = fields.get("HTTPProxy");
  const httpPort = parseScutilPort(fields.get("HTTPPort"));
  if (httpEnabled && httpHost && httpPort !== null) {
    const url = `http://${formatProxyHost(httpHost)}:${httpPort}`;
    const target = parseProxyUrl(url);
    if (target) {
      targets.push(target);
      env.HTTP_PROXY = url;
    }
  }

  const httpsEnabled = fields.get("HTTPSEnable") === "1";
  const httpsHost = fields.get("HTTPSProxy");
  const httpsPort = parseScutilPort(fields.get("HTTPSPort"));
  if (httpsEnabled && httpsHost && httpsPort !== null) {
    const url = `http://${formatProxyHost(httpsHost)}:${httpsPort}`;
    const target = parseProxyUrl(url);
    if (target) {
      targets.push(target);
      env.HTTPS_PROXY = url;
    }
  }

  const socksEnabled = fields.get("SOCKSEnable") === "1";
  const socksHost = fields.get("SOCKSProxy");
  const socksPort = parseScutilPort(fields.get("SOCKSPort"));
  if (socksEnabled && socksHost && socksPort !== null) {
    const url = `socks5h://${formatProxyHost(socksHost)}:${socksPort}`;
    const target = parseProxyUrl(url);
    if (target) {
      targets.push(target);
      if (!env.HTTPS_PROXY && !env.HTTP_PROXY) {
        env.ALL_PROXY = url;
      }
    }
  }

  const pacEnabled = fields.get("ProxyAutoConfigEnable") === "1";
  const pacUrl = fields.get("ProxyAutoConfigURLString");
  if (pacEnabled && pacUrl) {
    const target = parseProxyUrl(pacUrl);
    if (target) {
      targets.push(target);
    }
  }

  if (exceptions.length > 0 && Object.keys(env).length > 0) {
    env.NO_PROXY = exceptions.join(",");
  }

  return { targets: dedupeTargets(targets), env };
}

export function collectEnvProxyConfig(
  sourceEnv: NodeJS.ProcessEnv,
): ResolvedProxyConfig {
  const targets: ProxyTarget[] = [];
  const env: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.includes("\0")) continue;
    if (key === "NO_PROXY" || key === "no_proxy") {
      env[key] = trimmed;
      continue;
    }
    const target = parseProxyUrl(trimmed);
    if (target) {
      targets.push(target);
      env[key] = trimmed;
    }
  }
  return { targets: dedupeTargets(targets), env };
}

function mergeProxyConfigs(
  envConfig: ResolvedProxyConfig,
  systemConfig: ResolvedProxyConfig,
  excludedLocalPorts?: ReadonlySet<number>,
): ResolvedProxyConfig {
  const env: Record<string, string> = { ...systemConfig.env, ...envConfig.env };
  const hasExplicitKey = (upper: string, lower: string) =>
    Object.hasOwn(envConfig.env, upper) || Object.hasOwn(envConfig.env, lower);
  for (const [upper, lower] of [
    ["HTTP_PROXY", "http_proxy"],
    ["HTTPS_PROXY", "https_proxy"],
    ["ALL_PROXY", "all_proxy"],
    ["NO_PROXY", "no_proxy"],
  ] as const) {
    if (hasExplicitKey(upper, lower) && !Object.hasOwn(envConfig.env, upper)) {
      delete env[upper];
    }
  }
  const combinedTargets = dedupeTargets([
    ...systemConfig.targets,
    ...envConfig.targets,
  ]).filter(
    (target) =>
      !(
        target.host === "localhost" &&
        excludedLocalPorts?.has(target.port)
      ),
  );
  // Drop any env entry pointing at an excluded loopback port.
  for (const key of PROXY_ENV_KEYS) {
    if (key === "NO_PROXY" || key === "no_proxy") continue;
    const value = env[key];
    if (!value) continue;
    const parsed = parseProxyUrl(value);
    if (!parsed || (parsed.host === "localhost" && excludedLocalPorts?.has(parsed.port))) {
      delete env[key];
    }
  }
  return { targets: combinedTargets, env };
}

async function readMacOsSystemProxy(override?: string): Promise<ResolvedProxyConfig> {
  if (override !== undefined) return parseMacOsScutilProxy(override);
  if (process.platform !== "darwin") return { targets: [], env: {} };
  try {
    const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], {
      timeout: 1000,
      encoding: "utf8",
    });
    return parseMacOsScutilProxy(stdout);
  } catch {
    return { targets: [], env: {} };
  }
}

function responseSchema(purpose: Options["purpose"]) {
  const string = {type:"string"};
  const strings = {type:"array",items:string};
  const object = (properties:Record<string,unknown>) => ({
    type:"object",properties,required:Object.keys(properties),additionalProperties:false,
  });
  if (purpose === "recovery_summary") return object({entries:{type:"array",items:object({
    category:{...string,enum:["goal","constraint","decision","progress","evidence","pending"]},
    text:string,messageIds:strings,
  })}});
  const fields = {
    id:string,scope:{...string,enum:["agent.private"]},ownerId:string,type:{...string,enum:["note"]},
    title:string,content:string,evidenceTranscriptId:string,evidenceMessageId:string,
    evidenceQuote:string,sourceMemoryIds:strings,
  };
  return object({proposals:{type:"array",items:{anyOf:[
    object({...fields,action:{...string,enum:["create"]}}),
    object({...fields,action:{...string,enum:["update","delete"]},targetMemoryId:string,expectedVersion:{type:"integer"}}),
  ]}}});
}

export interface Options {
  command: string;
  auth: Buffer;
  model: string;
  purpose?: "memory_consolidation" | "recovery_summary";
  effort?: string | null;
  prompt: string;
  signal: AbortSignal;
  temporary?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  hostEnv?: NodeJS.ProcessEnv;
  systemProxyOutput?: string;
  proxyConfig?: ResolvedProxyConfig;
  excludedLocalPorts?: ReadonlySet<number>;
  extraArgs?: readonly string[];
  spawnProcess?: typeof spawn;
}

export function buildSandboxProfile(
  binary: string,
  root: string,
  probePort?: number,
  proxyTargets: readonly ProxyTarget[] = [],
) {
  const quote = (path: string) => JSON.stringify(path);
  let networkRule: string;
  if (probePort !== undefined) {
    networkRule =
      '(allow network-outbound (remote tcp "localhost:' + probePort + '"))';
  } else {
    const extraRules = dedupeTargets(proxyTargets)
      .filter((target) => target.port !== 443)
      .map(
        (target) =>
          '(remote tcp "' + target.host + ":" + target.port + '")',
      );
    networkRule = [
      '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder")',
      ...extraRules,
    ].join(" ") + ")";
  }
  return [
    "(version 1)",
    "(deny default)",
    ...(existsSync("/System/Library/Sandbox/Profiles/dyld-support.sb")
      ? ['(import "dyld-support.sb")']
      : []),
    "(allow sysctl-read mach-lookup file-read-metadata)",
    '(allow ipc-posix-shm-read-data (ipc-posix-name-regex #"^apple[.]cfprefs[.]"))',
    '(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    "(allow process-exec file-read* (literal " + quote(binary) + "))",
    "(allow file-read* (subpath " + quote(root) + "))",
    "(allow file-write* (subpath " +
      quote(join(root, "home")) +
      ') (literal "/dev/null"))',
    networkRule,
  ].join("\n");
}

const count = z.number().int().nonnegative();
const metrics = z.object({
  input_tokens: count,
  cached_input_tokens: count.optional(),
  output_tokens: count,
});
export function parseStream(output: string) {
  let text: string | undefined;
  let usage: z.infer<typeof metrics> | undefined;
  for (const line of output.trim().split("\n")) {
    const event = JSON.parse(line);
    if (usage) throw Error("Unexpected trailing event");
    if (event.type === "error" && !text) continue;
    if (
      event.type === "item.completed" &&
      event.item?.type === "error" &&
      event.item.severity === "warning" &&
      !text
    )
      continue;
    if (event.type === "turn.started" || event.type === "thread.started")
      continue;
    if (event.type === "turn.completed") {
      usage = metrics.parse(event.usage);
      continue;
    }
    if (
      !["item.started", "item.completed"].includes(event.type) ||
      !["agent_message", "reasoning"].includes(event.item?.type)
    )
      throw Error("Unexpected native operation");
    if (
      event.type === "item.completed" &&
      event.item.type === "agent_message"
    ) {
      if (text !== undefined) throw Error("Ambiguous output");
      text = event.item.text;
    }
  }
  if (!usage || typeof text !== "string")
    throw Error("Incomplete native output");
  // Accept a single complete fenced payload. Never extract JSON from surrounding prose.
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text.trim());
  return { value: JSON.parse(fenced?.[1] ?? text) as unknown, usage };
}

const flags = [
  "-c",
  'approval_policy="never"',
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--no-read-memories",
  "--skip-git-repo-check",
  "--json",
  "--sandbox",
  "read-only",
  "--web-search",
  "disabled",
  ...[
    "shell_tool",
    "unified_exec",
    "shell_snapshot",
    "apps",
    "plugins",
    "hooks",
    "multi_agent",
    "memories",
    "image_generation",
    "view_image",
    "goals",
  ].flatMap((f) => ["--disable", f]),
];

// Bubblewrap provides the filesystem and PID namespaces. Inside them,
// require Landlock ABI 4 before allowing the runner to read its input.
// Kernel, Python or sandbox failures terminate the probe without fallback.
const linuxGate = `
import ctypes as c, os, sys
lib = c.CDLL(None, use_errno=True)
def check(n):
    if n < 0: raise OSError(c.get_errno(), "sandbox")
    return n
if check(lib.syscall(444, 0, 0, 1)) < 4: sys.exit(1)
# Handle execution and TCP bind/connect. Only the selected binary can run.
rules = (c.c_uint64 * 2)(1, 3)
fd = check(lib.syscall(444, c.byref(rules), c.sizeof(rules), 0))
path = os.open(sys.argv[2], os.O_PATH)
exe = (c.c_uint64 * 2)(1, path)
check(lib.syscall(445, fd, 1, c.byref(exe), 0))
net = (c.c_uint64 * 2)(2, int(sys.argv[1]))
check(lib.syscall(445, fd, 2, c.byref(net), 0))
check(lib.prctl(38, 1, 0, 0, 0))
check(lib.syscall(446, fd, 0))
os.close(fd)
os.close(path)
os.execv(sys.argv[2], sys.argv[2:])
`;

export function linuxMemoryArgs(binary: string, root: string, probePort?: number) {
  if (process.arch !== "x64" && process.arch !== "arm64") throw Error("Unsupported sandbox architecture");
  const home = join(root, "home");
  return [
    "--die-with-parent", "--new-session", "--unshare-all", "--share-net", "--cap-drop", "ALL",
    "--proc", "/proc", "--dev", "/dev",
    ...["/usr/lib", "/lib", "/lib64", "/usr/bin/python3", "/etc/ssl/certs",
      "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache"]
      .flatMap(path => ["--ro-bind-try", path, path]),
    "--ro-bind", binary, "/runner",
    "--ro-bind", root, root, "--bind", home, home, "--chdir", join(root, "empty"),
    "--", "/usr/bin/python3", "-I", "-S", "-c", linuxGate, String(probePort ?? 443), "/runner",
  ];
}

async function isolated(
  options: Options,
  probe?: { port: number; token: string },
) {
  const {
    command,
    model,
    effort,
    auth,
    prompt,
    signal,
    temporary,
    timeoutMs = probe ? 5000 : 60_000,
    killGraceMs = 250,
    maxOutputBytes = 1024 * 1024,
    extraArgs = [],
    spawnProcess = spawn,
  } = options;
  if (signal.aborted) {
    throw new IsolatedCodexError(emptyDiagnostic("cancelled", "cancelled"));
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new IsolatedCodexError(emptyDiagnostic("unknown", null));
  }
  const resolvedProxy = probe
    ? { targets: [], env: {} }
    : options.proxyConfig
      ? mergeProxyConfigs(
          { targets: [], env: {} },
          options.proxyConfig,
          options.excludedLocalPorts,
        )
      : mergeProxyConfigs(
          collectEnvProxyConfig(options.hostEnv ?? process.env),
          await readMacOsSystemProxy(options.systemProxyOutput),
          options.excludedLocalPorts,
        );
  if (signal.aborted) {
    throw new IsolatedCodexError(emptyDiagnostic("cancelled", "cancelled"));
  }
  const binary = realpathSync(command);
  const root = realpathSync(
    mkdtempSync(join(temporary ?? tmpdir(), "entra-isolated-")),
  );
  try {
    const home = join(root, "home"),
      cwd = join(root, "empty");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(cwd, { mode: 0o500 });
    if (!probe) writeFileSync(join(home, "auth.json"), auth, { mode: 0o600 });
    const schema = join(root, "response.json");
    writeFileSync(schema, JSON.stringify(responseSchema(options.purpose)), {
      mode: 0o400,
    });
    const args = [
      "exec",
      ...flags,
      "--output-schema",
      schema,
      ...(probe
        ? [
            "-c",
            'model_provider="fixture"',
            "-c",
            `model_providers.fixture={name="fixture", base_url="http://127.0.0.1:${probe.port}/${probe.token}", wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
          ]
        : []),
      ...extraArgs,
      "--model",
      model,
      ...(effort
        ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)]
        : []),
      "-",
    ];
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let firstTerminationCause: IsolatedRunTerminationCause | null = null;
      let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let output = "";
      let outputBytes = 0;

      const linux = process.platform === "linux";
      const child = spawnProcess(
        linux ? "/usr/bin/bwrap" : "/usr/bin/sandbox-exec",
        linux ? [...linuxMemoryArgs(binary, root, probe?.port), ...args] : [
          "-p",
          buildSandboxProfile(binary, root, probe?.port, resolvedProxy.targets),
          binary,
          ...args,
        ],
        {
          cwd,
          env: {
            ...(probe
              ? {
                  HTTP_PROXY: "http://127.0.0.1:1",
                  HTTPS_PROXY: "http://127.0.0.1:1",
                  NO_PROXY: "localhost,127.0.0.1",
                }
              : resolvedProxy.env),
            PATH: cwd,
            HOME: home,
            TMPDIR: home,
            CODEX_HOME: home,
            LANG: "en_US.UTF-8",
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );

      const cleanup = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer);
          killGraceTimer = undefined;
        }
        signal.removeEventListener("abort", onAbort);
      };

      const terminate = (cause: IsolatedRunTerminationCause) => {
        if (firstTerminationCause !== null) return;
        firstTerminationCause = cause;
        if (settled) return;
        try {
          child.kill("SIGTERM");
        } catch {
          // Process may already have exited.
        }
        if (killGraceTimer === undefined) {
          killGraceTimer = setTimeout(() => {
            killGraceTimer = undefined;
            if (settled) return;
            try {
              child.kill("SIGKILL");
            } catch {
              // Process may already have exited.
            }
          }, killGraceMs);
        }
      };

      const onAbort = () => terminate("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        terminate("timeout");
      }, timeoutMs);
      if (signal.aborted) onAbort();

      child.on("error", () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new IsolatedCodexError(
            emptyDiagnostic(firstTerminationCause ?? "unknown", firstTerminationCause),
          ),
        );
      });
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        if (settled) return;
        const chunkBytes = Buffer.byteLength(data, "utf8");
        if (outputBytes + chunkBytes > maxOutputBytes) {
          terminate("output_limit_exceeded");
        } else {
          outputBytes += chunkBytes;
          output += data;
        }
      });
      child.on("close", (code, exitSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const result = classifyIsolatedProcessClose({
          code,
          signal: exitSignal,
          firstTerminationCause,
        });
        if (!result.ok) {
          reject(new IsolatedCodexError(result.diagnostic));
        } else {
          resolve(output);
        }
      });
      child.stdin.on("error", () => {}).end(prompt);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Run the installed binary against a synthetic Responses stream. No login,
// remote network, user content or real workspace is available during qualification.
export async function probeCodex(
  command: string,
  signal: AbortSignal,
  model = "gpt-5.4",
) {
  const token = randomUUID();
  let seen = false,
    valid = true;
  const server = createServer(async (req, res) => {
    if (req.url !== "/" + token + "/responses" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1048576) throw Error();
      }
      const input = JSON.parse(raw);
      // message_user is the CLI's local question UI. Noninteractive exec
      // has no UI, and an attempted interaction invalidates the whole job.
      if (
        seen ||
        !Array.isArray(input.tools) ||
        input.tools.some((t: { name?: string }) => t.name !== "message_user")
      )
        throw Error();
      seen = true;
      const item = {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text: '{"proposals":[]}' }],
        status: "completed",
      };
      const response = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: input.model,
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
        {
          type: "response.created",
          response: { ...response, status: "in_progress", output: [] },
        },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, content: [], status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ])
        res.write(
          "event: " + evt.type + "\ndata: " + JSON.stringify(evt) + "\n\n",
        );
      res.end();
    } catch {
      valid = false;
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") return false;
    const result = parseStream(
      await isolated(
        {
          command,
          signal,
          model,
          auth: Buffer.alloc(0),
          prompt: "Return an empty proposals array.",
        },
        { port: address.port, token },
      ),
    );
    return (
      seen &&
      valid &&
      result.usage.cached_input_tokens === 12 &&
      JSON.stringify(result.value) === '{"proposals":[]}'
    );
  } catch {
    return false;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function runIsolatedCodex(options: Options) {
  const output = await isolated(options);
  try {
    return parseStream(output);
  } catch {
    throw new IsolatedCodexError(
      DreamRunDiagnosticSchema.parse({
        category: "invalid_output",
        exitCode: 0,
        exitCodeMissing: false,
        signal: null,
        signalMissing: true,
        signalUnknown: false,
        firstTerminationCause: null,
      }),
    );
  }
}
