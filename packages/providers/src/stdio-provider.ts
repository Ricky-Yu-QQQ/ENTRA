import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { delimiter, isAbsolute, resolve, sep } from "node:path";
import type { ProviderCapabilities } from "@entra/contracts";
import { DockerSandboxExecutor, dockerIsolatedHome, dockerWorkspace } from "./docker-sandbox.js";
import { buildIsolatedEnv, ensureIsolatedHome, protectConfigPaths } from "./env-isolation.js";
import { ProviderRun, dispatch, type RunEvent, type TerminalEvent } from "./provider-run.js";
import { buildSandboxCommand, type SpawnCommand } from "./sandbox.js";
import { StdioRpc, type RequestId, type RpcRecord } from "./stdio-rpc.js";
import type { AgentInput, AgentProvider, AgentSessionHandle, ApprovalDecision, ProviderEventHandler,
  InitializeResult, NativeForkPoint, SessionConfig, StdioProviderOptions, Unsubscribe } from "./types.js";

export interface LiveSession<Run extends ProviderRun, State> {
  handle: AgentSessionHandle;
  config: SessionConfig;
  rpc: StdioRpc;
  state: State;
  handlers: Set<ProviderEventHandler>;
  run?: Run;
  closing?: boolean;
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

  initialize(): Promise<InitializeResult> {
    return this.initializing ??= this.withClient(async (rpc, capabilities) => ({
      ...capabilities,
      ...await this.probe(rpc),
    })).finally(() => {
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
    // Keep the native session settings, but replace the connection's scoped MCP credentials.
    const mcpServers = config && "mcpServers" in config ? config.mcpServers : savedConfig.mcpServers;
    const reopen = this.openSession({ ...savedConfig, mcpServers }, { externalId, existing })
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

  async resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const run = this.session(sessionId).run;
    if (!run) throw new Error(`No active run for session: ${sessionId}`);
    run.resolveApproval(approvalId, decision);
  }

  abstract prompt(sessionId: string, input: AgentInput): Promise<void>;
  abstract cancel(sessionId: string): Promise<void>;

  protected abstract handshake(rpc: StdioRpc): Promise<ProviderCapabilities>;
  protected abstract openNativeSession(rpc: StdioRpc, config: SessionConfig, cwd: string, externalId?: string, fork?: NativeForkPoint):
    Promise<{ externalId: string; state: State; mcpServerNames?: readonly string[] }>;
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

  protected text(session: LiveSession<Run, State>, run: Run, delta: string, itemId?: string): void {
    if (!delta) return;
    const first = run.markText();
    this.emit(session, run, { type: "message_delta", delta, itemId });
    if (first) this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
  }

  protected requestApproval(session: LiveSession<Run, State>, run: Run,
    event: Omit<Extract<RunEvent, { type: "approval_requested" }>, "type" | "approvalId">,
    respond: (decision: ApprovalDecision | "cancelled") => void, id: string = randomUUID()): string {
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

  protected async withClient<T>(fn: (rpc: StdioRpc, capabilities: ProviderCapabilities, cwd: string) => Promise<T>): Promise<T> {
    const { rpc, capabilities, cwd } = await this.connect();
    try {
      return await fn(rpc, capabilities, cwd);
    } finally {
      await rpc.close();
    }
  }

  private async openSession(config: SessionConfig, { externalId, existing, fork }: {
    externalId?: string; existing?: LiveSession<Run, State>; fork?: NativeForkPoint;
  } = {}): Promise<AgentSessionHandle> {
    if (existing) await existing.rpc.close();
    const { rpc, capabilities, home, cwd } = await this.connect(config.worktreePath ?? config.workspacePath);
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

  protected async connect(workspace?: string) {
    const { target, hostCwd, env, cleanup, cwd, home } = await this.prepareProcess(workspace);
    const rpc = new StdioRpc(target, hostCwd, env, this.provider !== "codex", this.options.requestTimeoutMs ?? 30_000, cleanup);
    try {
      const capabilities = await this.handshake(rpc);
      return { rpc, capabilities, cwd, home };
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  protected async prepareProcess(workspace?: string, buildArgs?: (home: string) => readonly string[]) {
    const home = await ensureIsolatedHome(this.options.isolatedHomeDir);
    await protectConfigPaths(home);
    const hostCwd = workspace === undefined ? home : await realpath(workspace);
    const provider = this.provider === "acp" ? undefined : this.provider;
    const mode = this.options.isolationMode ?? "l2-sandbox";
    const providerHome = mode === "l3-docker" ? dockerIsolatedHome : home;
    const envOptions = { provider, providerEnv: this.options.providerEnv };
    let env = buildIsolatedEnv(home, envOptions);
    let cwd = hostCwd;
    let cleanup: (() => Promise<void>) | undefined;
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
    } else if (mode === "l2-sandbox") {
      target = buildSandboxCommand({ workspacePath: cwd, isolatedHomeDir: home, provider },
        { ...target, command: findExecutable(command, cwd, env.PATH) });
    }
    return { target, hostCwd, env, cleanup, cwd, home };
  }
}

function findExecutable(command: string, cwd: string, path = "/usr/bin:/bin"): string {
  if (isAbsolute(command)) return command;
  if (command.includes(sep)) return resolve(cwd, command);
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(cwd, directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(`Provider executable was not found: ${command}`);
}
