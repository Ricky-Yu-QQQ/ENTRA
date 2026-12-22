import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ApprovalAnswer, ProviderCapabilities, RunnerExecutableSource } from "@entra/contracts";
import { DockerSandboxExecutor, dockerIsolatedHome, dockerWorkspace } from "./docker-sandbox.js";
import {
  buildHostRunnerEnv, buildIsolatedEnv, ensureIsolatedHome, ensureRunnerStateDirectory, protectConfigPaths,
} from "./env-isolation.js";
import { ProviderRun, dispatch, type ApprovalResponder, type RunEvent, type TerminalEvent } from "./provider-run.js";
import { resolveRunnerExecutable } from "./runner-executable.js";
import { RunnerStartupError } from "./runner-startup.js";
import { buildSandboxCommand, type SpawnCommand } from "./sandbox.js";
import { StdioRpc, type RequestId, type RpcRecord } from "./stdio-rpc.js";
import type { AgentInput, AgentProvider, AgentSessionHandle, ApprovalDecision, ProviderEventHandler,
  InitializeResult, NativeForkPoint, SessionConfig, StdioProviderOptions, Unsubscribe } from "./types.js";

// Only raised while opening a native session, before any prompt can be submitted.
export class TemporaryCatalogError extends Error {}

interface SessionOpenOptions<Run extends ProviderRun, State> {
  externalId?: string;
  existing?: LiveSession<Run, State>;
  fork?: NativeForkPoint;
}

export interface LiveSession<Run extends ProviderRun, State> {
  handle: AgentSessionHandle;
  config: SessionConfig;
  rpc: StdioRpc;
  state: State;
  handlers: Set<ProviderEventHandler>;
  run?: Run;
  closing?: boolean;
}

export interface SessionLaunch {
    providerEnv?: StdioProviderOptions["providerEnv"];
    buildArgs?: (home: string) => readonly string[];
}

export abstract class StdioProvider<Run extends ProviderRun, State> implements AgentProvider {
  readonly id: string;
  private readonly sessions = new Map<string, LiveSession<Run, State>>();
  private readonly opening = new Set<Promise<AgentSessionHandle>>();
  private readonly resuming = new Map<string, Promise<AgentSessionHandle>>();
  private initializing?: Promise<InitializeResult>;

  protected constructor(protected readonly options: StdioProviderOptions, private readonly provider: "codex" | "grok" | "acp",
    private readonly defaultArgs: readonly string[] | ((home: string) => readonly string[])) {
    const defaults = { codex: "codex-app-server", grok: "grok-acp", acp: "acp-generic" };
    this.id = options.id ?? defaults[provider];
  }

  initialize(deadline?: AbortSignal): Promise<InitializeResult> {
    return this.initializing ??= this.withClient(async (rpc, capabilities, _cwd, executableSource) => ({
      ...capabilities,
      ...await this.probe(rpc),
      executableSource,
    }), deadline).finally(() => {
      this.initializing = undefined;
    });
  }

  createSession(config: SessionConfig): Promise<AgentSessionHandle> {
    return this.trackOpening(this.openSession({ ...config }));
  }

  protected openForkedSession(point: NativeForkPoint, config: SessionConfig): Promise<AgentSessionHandle> {
    return this.trackOpening(this.openSession({ ...config }, { fork: point }));
  }

  private trackOpening(opening: Promise<AgentSessionHandle>): Promise<AgentSessionHandle> {
    this.opening.add(opening);
    return opening.finally(() => this.opening.delete(opening));
  }

  resume(sessionId: string, config?: SessionConfig): Promise<AgentSessionHandle> {
    const existing = this.sessions.get(sessionId);
    if (existing?.closing) return Promise.reject(new Error(`Session is closing: ${sessionId}`));
    if (existing?.run) return Promise.reject(new Error(`Session has an active run: ${sessionId}`));
    if (existing && !existing.handle.supportsResume) return Promise.reject(new Error("Native session resume is unavailable"));
    const pending = this.resuming.get(sessionId);
    if (pending) return pending;
    const savedConfig = existing?.config ?? config;
    if (!savedConfig) return Promise.reject(new Error(`No saved configuration for session: ${sessionId}`));
    const externalId = existing?.handle.externalSessionId ?? sessionId;
    // Keep the native session settings and apply the current connector policy and MCP credentials.
    const mcpServers = config && "mcpServers" in config ? config.mcpServers : savedConfig.mcpServers;
    const disableRuntimeConnectors = config?.disableRuntimeConnectors ?? savedConfig.disableRuntimeConnectors;
    const askRuntimeConnectors = config?.askRuntimeConnectors ?? savedConfig.askRuntimeConnectors;
    const permissionMode = config?.permissionMode ?? savedConfig.permissionMode;
    const reopen = this.openSession({ ...savedConfig, beforeNativeAction: config?.beforeNativeAction, deferSteer: config?.deferSteer, mcpServers, disableRuntimeConnectors, askRuntimeConnectors, permissionMode }, { externalId, existing })
      .finally(() => this.resuming.delete(sessionId));
    this.resuming.set(sessionId, reopen);
    return reopen;
  }

  async subscribe(sessionId: string, handler: ProviderEventHandler): Promise<Unsubscribe> {
    const { handlers } = this.session(sessionId);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }

  async close(sessionId?: string): Promise<void> {
    if (sessionId === undefined) {
      await Promise.allSettled(this.opening);
      await Promise.all([...new Set([...this.sessions.keys(), ...this.resuming.keys()])].map((id) => this.close(id)));
      return;
    }
    await this.resuming.get(sessionId)?.catch(() => undefined);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closing = true;
    try {
      const run = session.run;
      if (run) this.finish(session, run, { type: "run_cancelled" });
      session.handlers.clear();
      await session.rpc.close();
    } finally {
      session.closing = false;
    }
  }

  async resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision, answers?: Record<string, ApprovalAnswer>): Promise<void> {
    const run = this.session(sessionId).run;
    if (!run) throw new Error(`No active run for session: ${sessionId}`);
    await run.resolveApproval(approvalId, decision, answers);
  }

  abstract prompt(sessionId: string, input: AgentInput): Promise<void>;
  abstract cancel(sessionId: string): Promise<void>;

  protected abstract handshake(rpc: StdioRpc, config?: SessionConfig): Promise<ProviderCapabilities>;
  protected abstract openNativeSession(rpc: StdioRpc, config: SessionConfig, cwd: string, externalId?: string, fork?: NativeForkPoint):
    Promise<{ externalId: string; state: State; supportsDeferredSteer?: boolean; mcpServerNames?: readonly string[] }>;
  protected abstract onNotification(session: LiveSession<Run, State>, method: string, params: RpcRecord): void;
  protected abstract onRequest(session: LiveSession<Run, State>, id: RequestId, method: string, params: RpcRecord): void;

  protected abstract probe(rpc: StdioRpc): Promise<Pick<InitializeResult, "authStatus" | "authMethods" | "version">>;

  protected session(id: string): LiveSession<Run, State> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session: ${id}`);
    return session;
  }

  protected begin(session: LiveSession<Run, State>, run: Run): void {
    if (session.closing || !session.rpc.connected || this.resuming.has(session.handle.id)) {
      throw new Error("Resume the provider session first");
    }
    if (session.run) throw new Error(`Session has an active run: ${session.handle.id}`);
    session.run = run;
  }

  protected emit(session: LiveSession<Run, State>, run: Run, event: RunEvent): void {
    dispatch(session.handlers, session.handle.id, run, event);
  }

  protected text(session: LiveSession<Run, State>, run: Run, delta: string, itemId?: string, phase?: "commentary"|"final_answer"): void {
    if (!delta) return;
    const first = run.markText();
    this.emit(session, run, { type: "message_delta", delta, itemId, ...(phase && {phase}) });
    if (first) this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
  }

  protected requestApproval(session: LiveSession<Run, State>, run: Run,
    event: Omit<Extract<RunEvent, { type: "approval_requested" }>, "type" | "approvalId">,
    respond: ApprovalResponder, id: string = randomUUID()): string {
    run.approvals.set(id, respond);
    this.emit(session, run, { ...event, type: "approval_requested", approvalId: id });
    return id;
  }

  protected finish(session: LiveSession<Run, State>, run: Run, event: TerminalEvent): void {
    if (session.run !== run) return;
    run.clearApprovals(false);
    this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
    session.run = undefined;
    this.emit(session, run, event);
  }

  protected async withClient<T>(fn: (rpc: StdioRpc, capabilities: ProviderCapabilities, cwd: string,
    executableSource?: RunnerExecutableSource) => Promise<T>, deadline?: AbortSignal): Promise<T> {
    const { rpc, capabilities, cwd, executableSource } = await this.connect(undefined, undefined, deadline);
    try {
      return await fn(rpc, capabilities, cwd, executableSource);
    } finally {
      await rpc.close();
    }
  }

  private async openSession(config: SessionConfig, options: SessionOpenOptions<Run, State> = {}): Promise<AgentSessionHandle> {
    if (options.existing) await options.existing.rpc.close();
    const failures: string[] = [];
    for (;;) {
      try {
        const handle = await this.openOnce(config, options);
        if (failures.length) handle.startupRecovery = { attempts: failures.length + 1, failures };
        return handle;
      } catch (error) {
        if (!(error instanceof TemporaryCatalogError)) throw error;
        failures.push(error.message);
        if (failures.length === 3) throw new Error([...new Set(failures)].join("; ") + " (3 attempts before prompt)");
        // A degraded agy child may keep the empty catalog. openOnce closes it before backoff.
        await delay(failures.length * 250);
      }
    }
  }

  private async openOnce(config: SessionConfig, { externalId, existing, fork }: SessionOpenOptions<Run, State> = {}): Promise<AgentSessionHandle> {
    const { rpc, capabilities, home, cwd } = await this.connect(config.worktreePath ?? config.workspacePath, config);
    try {
      if (externalId !== undefined && !capabilities.supportsResume) throw new Error("Native session resume is unavailable");
      const native = await this.openNativeSession(rpc, config, cwd, externalId, fork);
      if (!rpc.connected) throw new Error("Provider disconnected while opening the session");
      if (externalId !== undefined && native.externalId !== externalId) throw new Error("Provider returned a different session ID");
      if (fork && native.externalId === fork.externalSessionId) throw new Error("Provider returned the source session for a fork");
      const id = existing?.handle.id ?? config.sessionId ?? native.externalId;
      if (!existing && this.sessions.has(id)) throw new Error(`Session already exists: ${id}`);
      const handle: AgentSessionHandle = {
        id,
        externalSessionId: native.externalId,
        providerId: this.id,
        workspacePath: config.workspacePath,
        nativeCwd: cwd,
        worktreePath: config.worktreePath,
        isolatedHomeDir: home,
        supportsResume: capabilities.supportsResume,
        supportsMediaInput: capabilities.supportsMediaInput,
        supportsSteer: capabilities.supportsSteer,
        supportsDeferredSteer: native.supportsDeferredSteer,
        ...(native.mcpServerNames?.length ? { mcpServerNames: native.mcpServerNames } : {}),
        agentId: config.agentId,
        compactionEpoch: config.compactionEpoch ?? 0,
      };
      const session: LiveSession<Run, State> = { handle, config, rpc, state: native.state, handlers: existing?.handlers ?? new Set() };
      this.sessions.set(id, session);
      rpc.onNotification = (method, params) => this.onNotification(session, method, params);
      rpc.onRequest = (id, method, params) => this.onRequest(session, id, method, params);
      rpc.onDisconnect = (error) => {
        if (session.run) this.finish(session, session.run, { type: "run_failed", error: error.message });
      };
      return { ...handle };
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  protected sessionLaunch(_config: SessionConfig): SessionLaunch { return {}; }

  protected async connect(workspace?: string, config?: SessionConfig, deadline?: AbortSignal) {
    const launch = config && this.sessionLaunch(config);
    const { target, hostCwd, env, cleanup, cwd, home, sandboxed, executableSource } =
      await this.prepareProcess(workspace, launch?.buildArgs, launch?.providerEnv);
    const rpc = new StdioRpc(target, hostCwd, env, this.provider !== "codex", this.options.requestTimeoutMs ?? 30_000,
      sandboxed, cleanup);
    if (deadline) {
      const expire = () => void rpc.close(new RunnerStartupError("startup_timeout", "Runner startup timed out")).catch(() => undefined);
      if (deadline.aborted) expire();
      else deadline.addEventListener("abort", expire, { once: true });
    }
    try {
      const capabilities = await this.handshake(rpc, config);
      return { rpc, capabilities, cwd, home, executableSource };
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  protected async prepareProcess(workspace?: string, buildArgs?: (home: string) => readonly string[],
    providerEnv?: StdioProviderOptions["providerEnv"]) {
    const mode = this.options.isolationMode ?? "l1-home";
    const hostMode = mode === "host";
    const home = hostMode ? await ensureRunnerStateDirectory(this.options.isolatedHomeDir)
      : await ensureIsolatedHome(this.options.isolatedHomeDir);
    if (!hostMode) await protectConfigPaths(home);
    const hostCwd = workspace === undefined ? home : await realpath(workspace);
    const provider = this.provider === "acp" ? undefined : this.provider;
    const providerHome = mode === "l3-docker" ? dockerIsolatedHome : home;
    const envOptions = { provider, providerEnv: { ...this.options.providerEnv, ...providerEnv } };
    let env = hostMode ? buildHostRunnerEnv(envOptions) : buildIsolatedEnv(home, envOptions);
    if (hostMode && this.options.legacyHostAuth) {
      env[this.options.legacyHostAuth.variable] = this.options.legacyHostAuth.directory;
    }
    let cwd = hostCwd;
    let cleanup: (() => Promise<void>) | undefined;
    let executableSource: RunnerExecutableSource | undefined;
    const command = this.options.command ?? this.provider;
    const args = buildArgs ? buildArgs(providerHome)
      : this.options.args ?? (typeof this.defaultArgs === "function" ? this.defaultArgs(providerHome) : this.defaultArgs);
    let target: SpawnCommand = { command, args };
    if (mode === "l3-docker") {
      const docker = this.options.docker;
      if (!docker) throw new Error("Docker isolation requires a provider image");
      const containerEnv = buildIsolatedEnv(providerHome, { ...envOptions, hostEnv: {} });
      const attached = new DockerSandboxExecutor(docker).prepareStdio({
        ...docker, command, args, workspacePath: hostCwd, env: { ...containerEnv, TMPDIR: "/tmp" },
      }, home);
      target = attached;
      env = attached.env;
      cleanup = attached.cleanup;
      cwd = dockerWorkspace;
    } else {
      const executable = resolveRunnerExecutable(command, cwd, env.PATH ?? env.Path, this.provider, mode === "l2-sandbox");
      executableSource = executable.source;
      target = { command: executable.command, args };
      if (mode === "l2-sandbox") {
        try {
          target = buildSandboxCommand({ workspacePath: cwd, isolatedHomeDir: home, provider }, target,
            process.platform, executable.packageFiles);
        } catch {
          throw new RunnerStartupError("sandbox_setup_failed");
        }
      }
    }
    return { target, hostCwd, env, cleanup, cwd, home, executableSource, sandboxed: mode === "l2-sandbox" };
  }
}
