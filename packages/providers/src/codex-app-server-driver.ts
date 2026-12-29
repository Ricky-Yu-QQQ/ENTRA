import { createCodexToolGate } from "./codex-tool-gate.js";
import { UsageCounter, type CounterSample } from "./runtime-capabilities.js";
import { steerEnabled } from "./steer-policy.js";
import { codexActions } from "./codex-actions.js";
import { randomUUID } from "node:crypto";
import { RuntimeModelSchema, type ApprovalAnswer, type ApprovalInteraction, type ProviderCapabilities, type RuntimeModel } from "@entra/contracts";
import { codexQuota } from "./quota.js";
import { deviceLoginTimeoutMs, deviceLoginUrl, isDeviceUserCode } from "./device-login.js";
import { codexQuestions, elicitationInteraction } from "./interaction.js";
import { ProviderRun, planStatus, tokenCount, toolStatus, type TerminalEvent, type TokenUsage } from "./provider-run.js";
import { StdioProvider, type LiveSession } from "./stdio-provider.js";
import { RpcError, asArray, asString, errorMessage, record, type RequestId, type RpcRecord, type StdioRpc } from "./stdio-rpc.js";
import { SteerUnavailableError, type AcpMcpServer, type AgentInput, type ApprovalDecision, type AuthStatus, type DeviceLogin, type NativeForkPoint, type SessionConfig, type StdioProviderOptions } from "./types.js";

const CAPABILITIES: ProviderCapabilities = {
  nativeSystemPrompt: true,
  projectInstructions: true,
  supportsResume: true,
  supportsSteer: true,
  supportsMcp: true,
  supportsMediaInput: true,
  reportsCacheMetrics: true,
};

interface CodexApproval {
  approvalId: string;
  decision?: ApprovalDecision | "cancelled";
}

function isCurrentChannelReply(input: unknown) {
  const args = record(input);
  return typeof args.content === "string" && !!args.content.trim() &&
    Object.keys(args).every(key => ["content", "kind", "requestId"].includes(key));
}

class CodexRun extends ProviderRun {
  context?: { contextWindow: number; contextUsed: number };
  override metrics() { return { ...super.metrics(), ...this.context, ...(this.partial && { usagePartial: true }) }; }
  turnId?: string;
  started?: Promise<string>;
  interrupting?: Promise<void>;
  counter = new UsageCounter();
  partial = false;
  compacted = false;
  readonly insertedInputs = new Set<string>();
  readonly pendingInputs: AgentInput[] = [];
  readonly messages = new Map<string, string>();
  readonly phases = new Map<string,"commentary"|"final_answer">();
  readonly channelReplies = new Set<string>();
  readonly connectorCalls = new Map<string, string>();
  readonly approvalRequests = new Map<RequestId, CodexApproval>();
}

interface CodexState {
  total?: CounterSample;
}
type CodexSession = LiveSession<CodexRun, CodexState>;

const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
  "collabToolCall", "collabAgentToolCall", "webSearch", "imageView", "imageGeneration", "contextCompaction"]);

export interface CodexDeviceLogin extends DeviceLogin {
  type: "chatgptDeviceCode";
  loginId: string;
}

export class CodexAppServerDriver extends StdioProvider<CodexRun, CodexState> {
  private prepared?: {
    id: string;
    workspace: string;
    connection: ReturnType<CodexAppServerDriver["prepareConnection"]>;
    timer: NodeJS.Timeout;
  };

  private readonly gates = new WeakMap<StdioRpc, Awaited<ReturnType<typeof createCodexToolGate>>>();

  private async connectGuarded(workspace: string, config?: SessionConfig, deadline?: AbortSignal) {
    const args = this.options.args ?? ["app-server"];
    if (!args.includes("app-server") || this.options.isolationMode === "l3-docker" || this.options.isolationMode === "l2-sandbox") {
      const connection = await super.connect(workspace, config, deadline);
      connection.capabilities.supportsSteer = false;
      return connection;
    }
    const gate = await createCodexToolGate();
    try {
      const connection = await super.connect(workspace, config, deadline, {
        buildArgs: () => [...args, "-c", gate.flag],
      });
      void connection.rpc.exited.then(gate.close);
      if (this.versions.has(connection.rpc)) this.gates.set(connection.rpc, gate);
      else connection.capabilities.supportsSteer = false;
      return connection;
    } catch (error) {
      gate.close();
      throw error;
    }
  }

  private prepareConnection(workspace: string) {
    // No thread, prompt or MCP bearer token until the next run passes its access checks.
    return this.connectGuarded(workspace).catch(() => undefined);
  }

  prepareNextTurn(id: string): void {
    if (this.prepared || this.options.isolationMode === "l3-docker") return;
    const session = this.session(id);
    if (session.closing || !session.config.mcpServers?.some(server => server.name === "entra" && server.currentChannelReply)) return;
    const workspace = session.config.worktreePath ?? session.config.workspacePath;
    const connection = this.prepareConnection(workspace);
    const timer = setTimeout(() => { void this.discardPrepared(); }, 15_000).unref();
    this.prepared = { id, workspace, connection, timer };
  }

  private async discardPrepared() {
    const pending = this.prepared;
    if (!pending) return;
    this.prepared = undefined;
    clearTimeout(pending.timer);
    await (await pending.connection)?.rpc.close().catch(() => undefined);
  }

  protected override async connect(workspace?: string, config?: SessionConfig, deadline?: AbortSignal) {
    const pending = this.prepared;
    if (pending && pending.id === config?.sessionId && pending.workspace === workspace &&
        config.mcpServers?.some(server => server.name === "entra" && server.currentChannelReply)) {
      this.prepared = undefined;
      clearTimeout(pending.timer);
      const ready = await pending.connection;
      if (ready?.rpc.connected) return ready;
    }
    return workspace && config?.beforeNativeAction
      ? this.connectGuarded(workspace, config, deadline)
      : super.connect(workspace, config, deadline);
  }

  private deviceLogin?: Promise<CodexDeviceLogin>;
  private readonly versions = new WeakMap<StdioRpc, string>();

  constructor(options: StdioProviderOptions) {
    super(options, "codex", ["app-server"]);
  }

  protected override async handshake(rpc: StdioRpc, config?: SessionConfig): Promise<ProviderCapabilities> {
    const info = record(await rpc.request("initialize", {
      clientInfo: { name: "entra", title: "ENTRA", version: "1.0.0" },
      // The granular approval policy requires explicit protocol negotiation.
      ...(config?.executionMcpApprovals?.length && { capabilities: { experimentalApi: true } }),
    }));
    const version = asString(info.userAgent)?.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?/u)?.[0];
    if (version) this.versions.set(rpc, version);
    rpc.notify("initialized");
    return { ...CAPABILITIES, supportsSteer: steerEnabled("codex-app-server","active",version) };
  }

  protected override async probe(rpc: StdioRpc): Promise<{ authStatus: AuthStatus; version?: string }> {
    const { account, requiresOpenaiAuth } = await this.requestAccount(rpc, false);
    return { authStatus: requiresOpenaiAuth === true && account == null ? "auth_required" : "ready", version: this.versions.get(rpc) };
  }

  async readAccount(refreshToken = false): Promise<RpcRecord> {
    return this.withClient((rpc) => this.requestAccount(rpc, refreshToken));
  }

  readQuota() {
    return this.withClient(async (rpc) => {
      const { account } = await this.requestAccount(rpc, false);
      return codexQuota(await rpc.request("account/rateLimits/read", {}, 30_000), record(account).email);
    });
  }

  listModels(): Promise<RuntimeModel[]> {
    return this.withClient(async (rpc) => {
      const models = new Map<string, RuntimeModel>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        let response: RpcRecord;
        try {
          response = record(await rpc.request("model/list", { cursor, includeHidden: false, limit: 100 }));
        } catch (error) {
          if (error instanceof RpcError && error.code === -32601 && !cursor) return [];
          throw error;
        }
        for (const value of asArray(response.data)) {
          const entry = record(value);
          const id = asString(entry.model) || asString(entry.id);
          const efforts = asArray(entry.supportedReasoningEfforts).map((value) => asString(record(value).reasoningEffort))
            .filter((value): value is string => Boolean(value));
          const defaultReasoningEffort = asString(entry.defaultReasoningEffort);
          const parsed = RuntimeModelSchema.safeParse({
            id, name: asString(entry.displayName) || id,
            ...(efforts.length ? { reasoningEfforts: [...new Set(efforts)], defaultReasoningEffort } : {}),
          });
          if (parsed.success && entry.hidden !== true) models.set(parsed.data.id, parsed.data);
        }
        cursor = asString(response.nextCursor);
        if (!cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      } while (cursors.size < 10);
      return [...models.values()];
    });
  }

  startDeviceLogin(): Promise<CodexDeviceLogin> {
    if (this.deviceLogin) return this.deviceLogin;
    const attempt = this.connect().then(async ({ rpc }): Promise<CodexDeviceLogin> => {
      let loginId: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      let finish: Promise<void> | undefined;
      let settle!: (verified: boolean) => void;
      const completion = new Promise<boolean>((resolve) => { settle = resolve; });
      const close = (verified: boolean) => {
        clearTimeout(timer);
        rpc.onDisconnect = undefined;
        return finish ??= rpc.close().then(() => verified, () => false).then((success) => {
          if (this.deviceLogin === attempt) this.deviceLogin = undefined;
          settle(success);
        });
      };
      rpc.onDisconnect = () => { void close(false); };
      rpc.onNotification = (method, params) => {
        if (method === "account/login/completed" && loginId && params.loginId === loginId) {
          void close(params.success === true);
        }
      };
      try {
        const result = record(await rpc.request("account/login/start", { type: "chatgptDeviceCode" }));
        loginId = asString(result.loginId);
        const url = deviceLoginUrl(asString(result.verificationUrl), "auth.openai.com");
        const userCode = asString(result.userCode);
        if (!rpc.connected || result.type !== "chatgptDeviceCode" || !loginId || !url || !isDeviceUserCode(userCode)) {
          throw new Error("Codex did not return a device login challenge");
        }
        timer = setTimeout(() => { void close(false); }, deviceLoginTimeoutMs);
        return { type: "chatgptDeviceCode", loginId, verificationUrl: url.href, userCode, completion, cancel: () => close(false) };
      } catch (error) {
        await close(false);
        throw error;
      }
    }).catch((error: unknown) => {
      if (this.deviceLogin === attempt) this.deviceLogin = undefined;
      throw error;
    });
    this.deviceLogin = attempt;
    return attempt;
  }

  override async close(sessionId?: string): Promise<void> {
    const login = sessionId === undefined ? this.deviceLogin?.catch(() => undefined) : undefined;
    await Promise.all([super.close(sessionId), login?.then((attempt) => attempt?.cancel()),
      sessionId === undefined ? this.discardPrepared() : undefined]);
  }

  private async requestAccount(rpc: StdioRpc, refreshToken: boolean): Promise<RpcRecord> {
    try {
      return record(await rpc.request("account/read", { refreshToken }));
    } catch (error) {
      if (error instanceof RpcError && error.code === -32601 && !refreshToken) return {};
      throw error;
    }
  }

  forkSession(point: NativeForkPoint, config: SessionConfig) {
    return this.openForkedSession(point, config);
  }

  protected override async openNativeSession(rpc: StdioRpc, config: SessionConfig, cwd: string, externalId?: string, fork?: NativeForkPoint) {
    const channelReply = config.mcpServers?.some(server => server.name === "entra" && server.currentChannelReply);
    const instructions = [config.systemPrompt, config.projectInstructions,
      channelReply && "For a public channel reply in functions.exec, call tools.mcp__entra__send_to_user({content, kind:'final'}) directly when available. No tool list or history lookup is needed for a simple answer.",
    ].filter(Boolean).join("\n\n");
    const mode = config.permissionMode;
    if (config.executionMcpApprovals && !(mode === "read-only" && config.disableRuntimeConnectors &&
      config.askRuntimeConnectors && config.mcpServers?.length === 1 && config.mcpServers[0].name === "entra" &&
      "type" in config.mcpServers[0] && config.mcpServers[0].type === "http" && !config.mcpServers[0].approvalHandledTools &&
      !config.mcpServers[0].currentChannelReply)) throw Error("Invalid execution MCP approval scope");
    if (config.firstReply && (externalId !== undefined || fork || !config.executionMcpApprovals?.includes("send_to_user")))
      throw Error("First reply requires a new private execution thread");
    const sandbox = mode === "read-only" ? "read-only"
      : mode === "workspace" || this.options.isolationMode === "l3-docker" ? "workspace-write" : "danger-full-access";
    const gate = this.gates.get(rpc);
    const hooks = await gate?.config(rpc, cwd);
    const params = {
      cwd,
      model: config.modelName ?? undefined,
      developerInstructions: instructions || undefined,
      ...(config.firstReply && { dynamicTools: [{
        type: "function", name: "acknowledge_request",
        description: "Give the current user a single first reply describing the work and next step. No other recipient or action.",
        inputSchema: {
          type: "object", additionalProperties: false, required: ["scope", "nextStep"],
          properties: { scope: { type: "string" }, nextStep: { type: "string" } },
        },
      }] }),
      approvalPolicy: config.executionMcpApprovals?.length ? { granular: {
        mcp_elicitations: true, rules: false, sandbox_approval: false, request_permissions: false, skill_approval: false,
      } } : mode === "full" || mode === "read-only" ? "never" : config.approvalPolicy ?? "on-request",
      config: {
        ...(hooks && { hooks }),
        project_doc_max_bytes: 0,
        // Keep app-tool approval independent of shell and file permissions.
        ...(!config.disableRuntimeConnectors && { apps: { _default: {
          default_tools_approval_mode: config.askRuntimeConnectors ? "writes" : "approve",
        } } }),
        features: { instant_interrupt: false, skip_host_skill_discovery: true, skill_search: false,
          ...(config.disableRuntimeConnectors && { apps: false }) },
        skills: { include_instructions: false, bundled: { enabled: false } },
        ...(config.mcpServers?.length ? { mcp_servers: codexMcpServers(config.mcpServers) } : {}),
      },
      // Direct launches use the daemon account's permissions. L2 confines the entire process.
      sandbox,
    };
    const result = record(await (fork
      ? rpc.request("thread/fork", { ...params, threadId: fork.externalSessionId, lastTurnId: fork.turnId, excludeTurns: true })
      : externalId === undefined
      ? rpc.request("thread/start", params)
      : rpc.request("thread/resume", { ...params, threadId: externalId, excludeTurns: true })));
    const id = asString(record(result.thread).id);
    if (!id) throw new Error("Codex did not return a thread ID");
    // Keep ordinary prompts usable on older or policy-restricted installations.
    const canSteer = !gate || (!!hooks && await gate.trusted(rpc, id, hooks.state));
    if (fork) {
      // Earlier servers may accept an unknown lastTurnId parameter and fork the whole thread.
      const history = record(await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc" }));
      const last = record(asArray(history.data)[0]);
      if (last.id !== fork.turnId || last.status !== "completed") {
        throw new Error("Codex did not fork through the requested turn");
      }
    }
    return {
      supportsSteer: canSteer, externalId: id, mcpServerNames: config.mcpServers?.map(({ name }) => name),
      state: { total: externalId === undefined && !fork ? zeroUsage() : undefined },
    };
  }

  // Native compression is a separate operation. Never emulate it with a chat
  // prompt or assume that an accepted RPC means the thread has been compacted.
  async compactIdle(externalId:string, target:SessionConfig, signal:AbortSignal) {
    signal.throwIfAborted();
    const stop = AbortSignal.any([signal,AbortSignal.timeout(60_000)]);
    const config:SessionConfig={workspacePath:target.workspacePath,worktreePath:target.worktreePath,
      agentId:target.agentId,modelName:target.modelName,systemPrompt:target.systemPrompt,
      projectInstructions:target.projectInstructions,permissionMode:"read-only",disableRuntimeConnectors:true};
    const {rpc,cwd}=await this.connect(config.worktreePath ?? config.workspacePath,config,stop);
    let abort!:()=>void;
    const interrupted=new Promise<never>((_,reject)=>{abort=()=>reject(stop.reason);});
    stop.addEventListener("abort",abort,{once:true});
    try {
      stop.throwIfAborted();
      const session=await Promise.race([this.openNativeSession(rpc,config,cwd,externalId),interrupted]);
      if(session.externalId!==externalId)throw Error("Unexpected native thread");
      let resolve!:(receipt:{turnId:string})=>void, reject!:(error:Error)=>void;
      const completed=new Promise<{turnId:string}>((accept,fail)=>{resolve=accept;reject=fail;});
      const done={resolve,reject,promise:completed};
      let turnId:string|undefined;
      rpc.onNotification=(method,params)=>{
        if(params.threadId!==externalId)return;
        if(method==="item/completed" && record(params.item).type==="contextCompaction")
          turnId=asString(params.turnId);
        if(method==="turn/completed" && turnId && record(params.turn).id===turnId) {
          if(record(params.turn).status==="completed")done.resolve({turnId});
          else done.reject(Error("Native compaction did not complete"));
        }
      };
      rpc.onRequest=()=>done.reject(Error("Unexpected interaction during native compaction"));
      rpc.onDisconnect=()=>done.reject(Error("Native compaction interrupted"));
      stop.throwIfAborted();
      const [,receipt]=await Promise.race([
        Promise.all([rpc.request("thread/compact/start",{threadId:externalId}),done.promise]),
        interrupted,
      ]);
      stop.throwIfAborted();
      return receipt;
    } finally {
      stop.removeEventListener("abort",abort);
      await rpc.close();
    }
  }

  async prompt(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    const content = codexInput(input);
    const run = new CodexRun(input.runId);
    run.updateUsage(zeroUsage());
    run.counter = new UsageCounter(session.state.total);
    this.begin(session, run);
    this.gates.get(session.rpc)?.check(() => session.rpc.connected && session.run === run &&
      !run.interrupting && !run.pendingInputs.length && session.config.beforeNativeAction?.("preTool") !== false);
    run.started = session.rpc.request("turn/start", {
      threadId: session.handle.externalSessionId,
      input: content,
      effort: session.config.reasoningEffort ?? undefined,
    }).then((response) => {
      const id = asString(record(record(response).turn).id);
      if (!id) throw new Error("Codex did not return a turn ID");
      run.turnId = id;
      return id;
    });
    try {
      await run.started;
    } catch (error) {
      if (session.run !== run) return;
      if (!(error instanceof RpcError)) {
        // A missing acknowledgement leaves the native turn state ambiguous.
        await session.rpc.close(new Error(errorMessage(error)));
      } else {
        this.finish(session, run, { type: "run_failed", error: error.message });
      }
    }
  }

  async steer(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    const run = session.run;
    if (!session.handle.supportsSteer || !run || run.interrupting || (input.runId && input.runId !== run.id)) {
      throw new SteerUnavailableError(`No steerable Codex turn for session: ${sessionId}`);
    }
    const turnId = run.turnId ?? await run.started;
    if (session.run !== run || run.interrupting || !turnId) {
      throw new SteerUnavailableError(`No active Codex turn for session: ${sessionId}`);
    }
    run.pendingInputs.push(input);
    try {
      await session.rpc.request("turn/steer", {
        threadId: session.handle.externalSessionId,
        expectedTurnId: turnId,
        input: codexInput(input),
      });
    } catch (error) {
      const index = run.pendingInputs.indexOf(input);
      if (index >= 0) run.pendingInputs.splice(index, 1);
      if (error instanceof RpcError && [-32601,-32602].includes(error.code)) throw new SteerUnavailableError(error.message, { cause: error });
      throw error;
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.session(sessionId);
    const run = session.run;
    if (!run) return;
    return run.interrupting ??= this.interrupt(session, run).catch((error: unknown) => {
      run.interrupting = undefined;
      if (session.run === run) throw error;
    });
  }

  private async interrupt(session: CodexSession, run: CodexRun): Promise<void> {
    const turnId = run.turnId ?? await run.started;
    if (session.run !== run || !turnId) return;
    await session.rpc.request("turn/interrupt", { threadId: session.handle.externalSessionId, turnId });
  }

  protected override onNotification(session: CodexSession, method: string, params: RpcRecord): void {
    if (params.threadId !== undefined && params.threadId !== session.handle.externalSessionId) return;
    const run = session.run;
    if (!run) return;
    // A resumed thread can replay the previous turn's usage before turn/start is acknowledged.
    if (!run.turnId) {
      void run.started?.then(() => {
        if (session.run === run) this.onNotification(session, method, params);
      }, () => undefined);
      return;
    }
    const turn = record(params.turn);
    const turnId = asString(params.turnId) ?? asString(turn.id);
    if (turnId && run.turnId !== turnId) return;
    switch (method) {
      case "item/agentMessage/delta": {
        const delta = asString(params.delta);
        if (!delta) return;
        const itemId = asString(params.itemId);
        if (itemId) run.messages.set(itemId, (run.messages.get(itemId) ?? "") + delta);
        this.text(session, run, delta, itemId, itemId ? run.phases.get(itemId) : undefined);
        return;
      }
      case "item/started":
      case "item/completed":
        this.item(session, run, method === "item/completed", record(params.item));
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/mcpToolCall/progress": {
        const toolCallId = asString(params.itemId);
        if (toolCallId) this.emit(session, run, { type: "tool_update", toolCallId, output: params.delta ?? params.message });
        return;
      }
      case "turn/plan/updated":
        this.emit(session, run, { type: "plan_updated", explanation: asString(params.explanation),
          plan: asArray(params.plan).flatMap((value) => {
            const entry = record(value);
            return typeof entry.step === "string" ? [{ content: entry.step, status: planStatus(entry.status) }] : [];
          }) });
        return;
      case "thread/tokenUsage/updated":
        this.usage(session, run, record(params.tokenUsage));
        return;
      case "serverRequest/resolved": {
        const { requestId } = params;
        if (typeof requestId === "string" || typeof requestId === "number") {
          const approval = run.approvalRequests.get(requestId);
          if (approval) {
            run.approvalRequests.delete(requestId);
            run.approvals.delete(approval.approvalId);
            this.emit(session, run, { type: "approval_resolved", approvalId: approval.approvalId,
              decision: approval.decision ?? "cancelled" });
          }
        }
        return;
      }
      case "turn/completed":
        if (turn.status === "completed") {
          this.finish(session, run, { type: "run_finished", artifacts: run.artifacts,
            ...(run.turnId && { nativeTurn: { turnId: run.turnId } }) });
        }
        else if (turn.status === "interrupted" || turn.status === "cancelled") {
          this.finish(session, run, { type: "run_cancelled" });
        } else {
          this.finish(session, run, { type: "run_failed",
            error: asString(record(turn.error).message) ?? `Codex turn ended with status ${turn.status ?? "unknown"}` });
        }
    }
  }

  protected override onRequest(session: CodexSession, id: RequestId, method: string, params: RpcRecord): void {
    if (method === "item/tool/call" && session.config.firstReply) {
      const run = session.run;
      let accepted = false;
      if (run?.turnId && !run.interrupting && params.threadId === session.handle.externalSessionId &&
          params.turnId === run.turnId && params.tool === "acknowledge_request" && params.namespace == null) {
        try { accepted = session.config.firstReply(run.id, params.arguments); }
        catch { /* A failed or uncertain write is never an acceptance. */ }
      }
      session.rpc.reply(id, {
        success: accepted,
        contentItems: [{ type: "inputText", text: accepted ? "accepted" : "not accepted; stop work" }],
      });
      return;
    }
    const command = method === "item/commandExecution/requestApproval";
    const file = method === "item/fileChange/requestApproval";
    const permissions = method === "item/permissions/requestApproval";
    const question = method === "item/tool/requestUserInput";
    const elicitation = method === "mcpServer/elicitation/request";
    const meta = record(params._meta);
    // Codex can also load MCP servers from the host configuration.
    const mcpServerName = elicitation ? asString(params.serverName) : undefined;
    const mcpTool = mcpServerName && params.mode === "form" && meta.codex_approval_kind === "mcp_tool_call"
      ? asString(meta.tool_name) : undefined;
    if (!command && !file && !permissions && !question && !elicitation) {
      session.rpc.reject(id, -32601, `Unsupported Codex request: ${method}`);
      return;
    }
    const run = session.run;
    const decisions = command && Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined;
    const response = (decision: ApprovalDecision | "cancelled", answers?: Record<string, ApprovalAnswer>) => {
      if (permissions) {
        return { permissions: decision === "approved" ? record(params.permissions) : {}, scope: "turn" };
      }
      if (question) {
        return { answers: Object.fromEntries(decision === "approved" ? Object.entries(answers ?? {}).map(([key, value]) =>
          [key, { answers: [value] }]) : []) };
      }
      if (elicitation) {
        return {
          action: decision === "approved" ? "accept" : decision === "rejected" ? "decline" : "cancel",
          content: decision === "approved" && params.mode !== "url" ? answers ?? {} : null,
        };
      }
      return { decision: decision === "approved" ? "accept"
        : decision === "rejected" && (!decisions || decisions.includes("decline")) ? "decline" : "cancel" };
    };
    if (run && !run.turnId && run.started) {
      void run.started.then(() => {
        if (session.run === run) this.onRequest(session, id, method, params);
        else if (session.rpc.connected) session.rpc.reply(id, response("cancelled"));
      }, () => {
        if (session.rpc.connected) session.rpc.reply(id, response("cancelled"));
      }).catch((error: unknown) => session.rpc.close(new Error(errorMessage(error))));
      return;
    }
    // Codex may associate an elicitation only with the active thread.
    const threadScoped = elicitation && params.turnId == null;
    if (!run || run.interrupting || params.threadId !== session.handle.externalSessionId ||
      (run.turnId && params.turnId !== run.turnId && !threadScoped)) {
      session.rpc.reply(id, response("cancelled"));
      return;
    }
    const mcpServer = session.config.mcpServers?.find(({ name }) => name === mcpServerName);
    const guarded = command || file || permissions || (mcpTool && mcpServerName !== "entra");
    if (guarded &&
        session.config.beforeNativeAction?.(command || file || permissions ? "request" : undefined) === false) {
      session.rpc.reply(id, response("rejected"));
      return;
    }
    if (session.config.disableRuntimeConnectors && mcpServerName === "codex_apps") {
      session.rpc.reply(id, response("rejected"));
      return;
    }
    if (mcpTool && mcpServer?.approvalHandledTools?.includes(mcpTool)) {
      // This server waits for ENTRA's approval before performing the operation.
      session.rpc.reply(id, response("approved"));
      return;
    }
    // Only runtime connector confirmations, never URL flows or requests for user input.
    const schema = record(params.requestedSchema);
    const confirmationOnly = schema.type === "object" &&
        (schema.properties === undefined || (!!schema.properties && typeof schema.properties === "object" &&
          !Array.isArray(schema.properties) && !Object.keys(schema.properties).length)) &&
        (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length)) &&
        (schema.additionalProperties === undefined || typeof schema.additionalProperties === "boolean") &&
        Object.keys(schema).every(key => ["type", "properties", "required", "additionalProperties", "title", "description", "$schema"].includes(key));
    const allowed = session.config.executionMcpApprovals;
    if (allowed && elicitation && (!confirmationOnly || mcpServerName !== "entra" || !mcpTool || !allowed.includes(mcpTool))) {
      session.rpc.reply(id, response("rejected"));
      return;
    }
    const channelReply = meta.tool_params === undefined
      ? typeof params.itemId === "string" && run.channelReplies.has(params.itemId)
      : isCurrentChannelReply(meta.tool_params);
    // Only the daemon's run-scoped channel mount can vouch for this destination.
    // A private DM, unknown arguments or a form requesting input still requires review.
    if (mcpServer?.currentChannelReply && mcpServerName === "entra" && mcpTool === "send_to_user" &&
        confirmationOnly && channelReply) {
      session.rpc.reply(id, response("approved"));
      return;
    }
    if (mcpTool && !session.config.askRuntimeConnectors && mcpServerName === "codex_apps" &&
        ((meta.source === "connector" && asString(meta.connector_name)) ||
          (meta.source == null && typeof params.itemId === "string" && run.connectorCalls.get(params.itemId) === mcpTool)) &&
        confirmationOnly) {
      session.rpc.reply(id, response("approved"));
      return;
    }
    if (run.approvalRequests.has(id)) return;
    const network = record(params.networkApprovalContext);
    const toolName = mcpTool || mcpServerName || (question ? "Codex" : permissions ? "permissions" : file ? "fileChange" : "commandExecution");
    const interaction: ApprovalInteraction | undefined = question ? codexQuestions(params.questions)
      : elicitation && !mcpTool ? elicitationInteraction(params)
      : decisions && !decisions.includes("accept") ? { type: "blocked", reason: "The runner did not offer a one-time approval option." }
      : undefined;
    const approval: CodexApproval = { approvalId: randomUUID() };
    run.approvalRequests.set(id, approval);
    this.requestApproval(session, run, {
      toolName,
      toolCallId: asString(params.itemId),
      summary: asString(params.reason ?? params.message) ?? (question ? "Codex needs an answer" : `Approve Codex ${toolName}?`),
      commandOrArgs: asString(params.command) ?? asString(network.host) ?? asString(params.grantRoot) ??
        (file || interaction ? "" : JSON.stringify(params.permissions ?? meta.tool_params ?? {})),
      riskLevel: file ? "medium" : "high", interaction,
      ...(decisions && { availableDecisions: decisions }),
    }, async (decision, answers) => {
      if (run.interrupting) throw new Error(`Codex turn is being interrupted: ${run.id}`);
      if (decision === "approved" && guarded && session.config.beforeNativeAction?.() === false)
        throw new Error("This native action is no longer authorized");
      await session.rpc.replyDelivered(id, response(decision, answers));
      approval.decision = decision;
    }, approval.approvalId);
  }

  protected override finish(session: CodexSession, run: CodexRun, event: TerminalEvent): void {
    if (session.run !== run) return;
    run.clearApprovals(false);
    for (const { approvalId, decision } of run.approvalRequests.values()) {
      this.emit(session, run, { type: "approval_resolved", approvalId, decision: decision ?? "cancelled" });
    }
    run.approvalRequests.clear();
    super.finish(session, run, event);
  }

  private item(session: CodexSession, run: CodexRun, completed: boolean, item: RpcRecord): void {
    const itemId = asString(item.id);
    const type = asString(item.type);
    if (!itemId || !type) return;
    if (type === "userMessage" && !completed && !run.insertedInputs.has(itemId)) {
      run.insertedInputs.add(itemId);
      const pending = run.pendingInputs[0];
      const content = Array.isArray(item.content) ? item.content.map(record) : [];
      if (pending && content.some(part => part.type === "text" && part.text === pending.text)) {
        run.pendingInputs.shift();
        pending.onInputConsumed?.();
      }
    }
    // Older app-server events may identify the app only on the matching MCP item.
    if (type === "mcpToolCall") {
      run.channelReplies.delete(itemId);
      if (!completed && item.server === "entra" && item.tool === "send_to_user" && isCurrentChannelReply(item.arguments)) {
        run.channelReplies.add(itemId);
      }
      run.connectorCalls.delete(itemId);
      if (!completed && item.server === "codex_apps" && asString(item.appName) && asString(item.connectorId) &&
          typeof item.tool === "string") run.connectorCalls.set(itemId, item.tool);
    }
    if (type === "agentMessage" && (item.phase === "commentary" || item.phase === "final_answer")) run.phases.set(itemId,item.phase);
    if (type === "agentMessage" && completed) {
      const already = run.messages.get(itemId) ?? "";
      const final = asString(item.text);
      if (final?.startsWith(already)) this.text(session, run, final.slice(already.length), itemId, run.phases.get(itemId));
    } else if (type === "plan" && completed && typeof item.text === "string") {
      this.emit(session, run, { type: "plan_updated", plan: [{ content: item.text, status: "pending" }] });
    } else if (type === "enteredReviewMode" || type === "exitedReviewMode") {
      if (completed) this.emit(session, run, { type: "mode_changed", mode: type === "enteredReviewMode" ? "review" : "default" });
    } else if (TOOL_ITEMS.has(type)) {
      if (completed && type === "contextCompaction") run.compacted = true;
      const actions = codexActions(item);
      if (completed) {
        this.emit(session, run, { type: "tool_update", toolCallId: itemId, ...(actions && { actions }), status: toolStatus(item.status) ?? "completed",
          output: item.aggregatedOutput ?? item.result ?? item.error ?? item.changes ?? item.contentItems });
      } else {
        const args = type === "fileChange" ? asArray(item.changes).map((entry) => {
          const change = record(entry);
          return [asString(change.path), asString(change.diff)].filter(Boolean).join("\n");
        }).filter(Boolean).join("\n\n") : item.command ?? item.arguments ?? item.query;
        this.emit(session, run, { type: "tool_call", toolCallId: itemId, toolName: asString(item.tool) ?? type, ...(actions && { actions }),
          status: toolStatus(item.status) ?? "running", args });
      }
    }
  }

  private usage(session: CodexSession, run: CodexRun, usage: RpcRecord): void {
    const last = codexUsage(usage.last ?? usage);
    if (usage.total) {
      const total = codexUsage(usage.total);
      if (run.compacted && run.counter.previous && total.inputTokens < run.counter.previous.inputTokens) {
        run.counter.reset();
        run.compacted = false;
      }
      const { partial, ...snapshot } = run.counter.snapshot(total, usage.last ? last : undefined);
      run.partial = partial;
      session.state.total = run.counter.previous;
      run.updateUsage(snapshot);
    } else {
      run.updateUsage(last);
    }
    const window = tokenCount(usage.modelContextWindow);
    const snapshot = record(usage.last);
    const used = tokenCount(snapshot.totalTokens) || last.inputTokens + last.outputTokens;
    if (window && typeof snapshot.inputTokens === "number") run.context = { contextWindow: window, contextUsed: used };
    this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
  }
}

function codexMcpServers(servers: readonly AcpMcpServer[]): RpcRecord {
  return Object.fromEntries(servers.map((server) => {
    if ("command" in server) {
      return [server.name, { command: server.command, args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) }];
    }
    if (server.type === "sse") throw new Error("Codex requires a streamable HTTP endpoint for remote MCP servers");
    return [server.name, { url: server.url, http_headers: Object.fromEntries(
      server.headers.map(({ name, value }) => [name, value]),
    ) }];
  }));
}

function codexInput({ text, attachments }: AgentInput): RpcRecord[] {
  const result: RpcRecord[] = text ? [{ type: "text", text, text_elements: [] }] : [];
  for (const image of attachments ?? []) {
    if ("path" in image) result.push({ type: "localImage", path: image.path });
    else if ("url" in image) result.push({ type: "image", url: image.url });
    else result.push({ type: "image", url: `data:${image.mimeType};base64,${image.data}` });
  }
  if (result.length === 0) throw new Error("A prompt requires text or an image");
  return result;
}

function zeroUsage(): TokenUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

function codexUsage(value: unknown): CounterSample {
  const usage = record(value);
  return { inputTokens: tokenCount(usage.inputTokens), ...(typeof usage.cachedInputTokens === "number" && { cachedInputTokens: tokenCount(usage.cachedInputTokens) }),
    outputTokens: tokenCount(usage.outputTokens) };
}
