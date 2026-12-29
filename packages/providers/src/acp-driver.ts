import { SteerUnavailableError } from "./types.js";
import { RuntimeModelSchema, type ApprovalInteraction, type ProviderCapabilities, type RuntimeModel } from "@entra/contracts";
import { grokQuotaFailure, grokSpendingLimit } from "./grok-failure.js";
import { A2uiTransport } from "./a2ui-transport.js";
import { elicitationInteraction } from "./interaction.js";
import { ProviderRun, planStatus, tokenCount, toolStatus, type TokenUsage } from "./provider-run.js";
import { StdioProvider, TemporaryCatalogError, type SessionLaunch, type LiveSession } from "./stdio-provider.js";
import { asArray, asString, errorMessage, record, RpcError, type RequestId, type RpcRecord, type StdioRpc } from "./stdio-rpc.js";
import type { AcpAuthMethod, AgentInput, ContextUsage, InitializeResult, NativeForkPoint, NativeTurnPosition,
  SessionConfig, StdioProviderOptions, ToolStatus } from "./types.js";

class AcpRun extends ProviderRun {
  cancelling = false;
  pendingPrompts = 0;
  handoff?: { resolve(): void; reject(error: unknown): void };
  readonly tools = new Map<string, ToolStatus>();
  readonly a2ui = new A2uiTransport();
}

type AcpSession = LiveSession<AcpRun, { supportsImages: boolean; promptInstructions?: string }>;

interface AcpNegotiation {
  capabilities: RpcRecord;
  authMethods: AcpAuthMethod[];
  version?: string;
}

export interface AcpDriverOptions extends StdioProviderOptions {
  command: string;
  name?: string;
  /** Build the complete argv using the provider-visible home. Takes precedence over args. */
  buildArgs?: (isolatedHome: string) => readonly string[];
  authMethodId?: string;
  offersUnauthenticatedModels?: boolean;
}

export class AcpDriver extends StdioProvider<AcpRun, AcpSession["state"]> {
  readonly name: string;
  private readonly negotiated = new WeakMap<StdioRpc, AcpNegotiation>();
  private readonly offersUnauthenticatedModels: boolean;
  private authMethodId?: string;

  constructor(options: AcpDriverOptions, private readonly grokCompatibility = false) {
    const { buildArgs, args, authMethodId, offersUnauthenticatedModels = false, ...stdioOptions } = options;
    super({
      ...stdioOptions,
      args: buildArgs ? undefined : args,
    }, grokCompatibility ? "grok" : "acp", buildArgs ?? []);
    this.name = options.name ?? "ACP";
    this.authMethodId = authMethodId;
    this.offersUnauthenticatedModels = offersUnauthenticatedModels;
  }

  protected override sessionLaunch(config: SessionConfig): SessionLaunch {
    const permission = config.permissionMode;
    if (this.id !== "opencode-acp" || (permission !== "allow" && permission !== "ask")) return {};
    return { providerEnv: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission }) } };
  }

  private get agentName(): string {
    return this.grokCompatibility ? "Grok" : this.name;
  }

  protected systemPromptParams(caps: RpcRecord, instructions: string): RpcRecord | undefined {
    if (record(caps.sessionCapabilities).systemPrompt) {
      return { systemPrompt: { mode: "append", content: [{ type: "text", text: instructions }] } };
    }
  }

  protected steerEnabled(_capability: "active", _version?: string): boolean {
    return false;
  }

  protected override async handshake(rpc: StdioRpc): Promise<ProviderCapabilities> {
    const response = record(await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {}, url: {} } },
      clientInfo: { name: "entra", title: "ENTRA", version: "1.0.0" },
    }));
    if (response.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${response.protocolVersion}`);
    const agent = record(response.agentCapabilities);
    const authMethods = asArray(response.authMethods).map(record).filter(
      (method): method is RpcRecord & AcpAuthMethod => typeof method.id === "string" && method.id.length > 0,
    );
    this.negotiated.set(rpc, { capabilities: agent, authMethods, version: asString(record(response.agentInfo).version) });
    const supportsInstructions = this.grokCompatibility || !!this.systemPromptParams(agent, "");
    return {
      nativeSystemPrompt: supportsInstructions,
      projectInstructions: supportsInstructions,
      supportsResume: agent.loadSession === true,
      supportsSteer: this.steerEnabled("active", this.negotiated.get(rpc)?.version),
      supportsMcp: true,
      supportsMediaInput: record(agent.promptCapabilities).image === true,
      reportsCacheMetrics: record(agent.sessionCapabilities).reportsCacheMetrics === true,
    };
  }

  protected override async probe(rpc: StdioRpc): Promise<Pick<InitializeResult, "authStatus" | "authMethods" | "version">> {
    const negotiated = this.negotiated.get(rpc);
    const authMethods = negotiated?.authMethods ?? [];
    const noAuthentication = this.offersUnauthenticatedModels || (authMethods.length === 0 && (!this.authMethodId || this.grokCompatibility));
    const method = this.connectionAuthMethod(rpc);
    let ready = noAuthentication;
    if (!ready && method) {
      try {
        ready = await this.authenticateConnection(rpc, method);
      } catch (error) {
        if (!(this.grokCompatibility && method === "cached_token" && error instanceof RpcError && error.code === -32000)) throw error;
      }
    }
    return { authStatus: ready ? "ready" : "auth_required", authMethods, version: negotiated?.version };
  }

  async authenticate(methodId: string): Promise<void> {
    await this.withClient(async (rpc) => {
      if (!await this.authenticateConnection(rpc, methodId)) {
        throw new Error(`${this.agentName} did not advertise an ACP authentication method with ID: ${methodId}`);
      }
    });
    this.authMethodId = methodId;
  }

  private connectionAuthMethod(rpc: StdioRpc): string | undefined {
    return this.authMethodId ?? (this.grokCompatibility
      ? this.negotiated.get(rpc)?.authMethods.find((method) => method.id === "cached_token")?.id
      : undefined);
  }

  private async authenticateConnection(rpc: StdioRpc, methodId?: string): Promise<boolean> {
    const method = this.negotiated.get(rpc)?.authMethods.find((method) => method.id === methodId);
    if (!method || (method.type !== undefined && method.type !== "agent")) return false;
    await rpc.request("authenticate", { methodId });
    return true;
  }

  listModels(): Promise<RuntimeModel[]> {
    // ACP advertises the catalog during session setup. This connection sends no prompt.
    return this.withClient(async (rpc, _capabilities, cwd) =>
      (await this.openNativeSession(rpc, { workspacePath: cwd }, cwd)).models);
  }

  protected override async openNativeSession(rpc: StdioRpc, config: SessionConfig, cwd: string, externalId?: string, fork?: NativeForkPoint) {
    const caps = this.negotiated.get(rpc)?.capabilities ?? {};
    const method = this.connectionAuthMethod(rpc);
    if (method && !await this.authenticateConnection(rpc, method) && !this.grokCompatibility) {
      throw new Error(`${this.agentName} did not advertise an ACP authentication method with ID: ${method}`);
    }
    const instructions = [config.systemPrompt, config.projectInstructions].filter(Boolean).join("\n\n");
    const mcpServers = [];
    for (const { optional, approvalHandledTools: _approvalHandledTools, ...server } of config.mcpServers ?? []) {
      if ("type" in server && record(caps.mcpCapabilities)[server.type] !== true) {
        // ACP always supports stdio. Keep the run credential out of argv and use
        // the same revocable loopback endpoint and approval gates as HTTP clients.
        if ((this.grokCompatibility || this.id === "antigravity-acp") && server.name === "entra" && server.type === "http" &&
            /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(server.url)) {
          mcpServers.push({ name: server.name, command: process.execPath, args: ["-e", localMcpRelay],
            env: [{ name: "ENTRA_RUN_MCP", value: JSON.stringify({ url: server.url, headers: server.headers }) }] });
          continue;
        }
        if (optional) continue;
        throw new Error(`${this.agentName} does not support ${server.type} MCP servers`);
      }
      mcpServers.push(server);
    }
    const params: RpcRecord = { cwd, mcpServers };
    const systemPrompt = this.systemPromptParams(caps, instructions);
    const starting = externalId === undefined && !fork;
    if (this.grokCompatibility) {
      const permission = { autoMode: (config.permissionMode ?? "auto") === "auto", yoloMode: config.permissionMode === "allow" };
      params._meta = permission;
      // Grok keeps its native rules with the session. Reopen it without injecting a second copy.
      if (starting) {
        params._meta = {
          ...permission,
          ...(instructions ? { rules: instructions } : {}),
          agentProfile: { name: "entra", description: "ENTRA workspace assistant", agentsMd: false, discoverSkills: false },
        };
      }
    } else if (instructions && systemPrompt) {
      Object.assign(params, systemPrompt);
    }
    const response = record(await (fork ? this.loadGrokFork(rpc, cwd, params, fork)
      : externalId === undefined
      ? rpc.request("session/new", params)
      : rpc.request("session/load", { ...params, sessionId: externalId })).catch((error: unknown) => {
        if (this.id === "antigravity-acp" && error instanceof RpcError && error.code === -32603 &&
            /(?:loadCodeAssist|failed to get model config).*\bEOF\b/iu.test(error.message)) {
          throw new TemporaryCatalogError("Antigravity model configuration unavailable: configuration EOF");
        }
        throw error;
      }));
    const id = asString(response.sessionId) ?? externalId;
    if (!id) throw new Error(`${this.agentName} did not return a session ID`);
    if (this.id === "antigravity-acp" && externalId !== undefined && id !== externalId) {
      throw new Error("Provider returned a different session ID");
    }
    const models = acpModels(response);
    if (this.id === "antigravity-acp" && config.modelName) {
      if (!models.length) {
        if (!Array.isArray(record(response.models).availableModels) && !Array.isArray(response.configOptions)) {
          throw new Error("Antigravity model configuration unavailable: missing model metadata");
        }
        const rows = asArray(record(response.models).availableModels);
        if (rows.length || optionRows(configOption(response, "model")).length) {
          throw new Error("Antigravity model configuration unavailable: invalid model list");
        }
        throw new TemporaryCatalogError("Antigravity model configuration unavailable: empty model list");
      }
      if (!models.some(model => model.id === config.modelName)) {
        throw new Error("Antigravity model not listed: " + config.modelName);
      }
    }
    const updated = config.modelName && (starting || configOption(response, "model") || response.models)
      ? await this.setModel(rpc, id, response, config.modelName) : response;
    if (config.reasoningEffort) {
      const effort = reasoningOption(updated) ?? reasoningOption(response);
      const configId = asString(effort?.id ?? effort?.configId);
      if (configId && effort?.currentValue !== config.reasoningEffort) {
        await rpc.request("session/set_config_option", { sessionId: id, configId, value: config.reasoningEffort });
      } else if (!configId && starting) {
        throw new Error(`${this.agentName} did not advertise a reasoning setting for the model`);
      }
    }
    return { externalId: id, models,
      mcpServerNames: mcpServers.map(({ name }) => name), state: {
      supportsImages: record(caps.promptCapabilities).image === true,
      promptInstructions: instructions && !this.grokCompatibility && !systemPrompt ? instructions : undefined,
    } };
  }

  private async loadGrokFork(rpc: StdioRpc, cwd: string, params: RpcRecord, point: NativeForkPoint): Promise<RpcRecord> {
    if (!this.grokCompatibility || promptIndex(point.promptIndex) === undefined) {
      throw new Error("Grok has no exact prompt index for this turn");
    }
    const fork = record(await rpc.request("_x.ai/session/fork", {
      sourceSessionId: point.externalSessionId, sourceCwd: point.cwd, newCwd: cwd, targetPromptIndex: point.promptIndex,
    }));
    const id = asString(fork.newSessionId);
    if (!id || id === point.externalSessionId) throw new Error("Grok did not return a new session ID");
    let index: number | undefined;
    let turnId: string | undefined;
    const previous = rpc.onNotification;
    rpc.onNotification = (method, updateParams) => {
      if (method !== "session/update" || updateParams.sessionId !== id) return;
      const update = record(updateParams.update);
      if (update.sessionUpdate === "user_message_chunk") {
        index = promptIndex(record(update._meta).promptIndex ?? record(updateParams._meta).promptIndex);
        turnId = undefined;
      } else if (update.sessionUpdate === "agent_message_chunk") {
        turnId = asString(record(updateParams._meta).promptId ?? record(update._meta).promptId) ?? turnId;
      }
    };
    try {
      const loaded = record(await rpc.request("session/load", { ...params, sessionId: id }));
      if ((loaded.sessionId && loaded.sessionId !== id) || index !== point.promptIndex || turnId !== point.turnId) {
        throw new Error("Grok did not replay the requested fork boundary");
      }
      return { ...loaded, sessionId: id };
    } finally {
      rpc.onNotification = previous;
    }
  }

  private async setModel(rpc: StdioRpc, sessionId: string, response: RpcRecord, model: string): Promise<RpcRecord> {
    const modelOption = configOption(response, "model");
    const configId = asString(modelOption?.id ?? modelOption?.configId);
    if (modelOption && configId) {
      if (modelOption.currentValue !== model) {
        return record(await rpc.request("session/set_config_option", { sessionId, configId, value: model }));
      }
      return response;
    }
    if (response.models) {
      if (record(response.models).currentModelId !== model) {
        return record(await rpc.request("session/set_model", { sessionId, modelId: model }));
      }
      return response;
    }
    throw new Error(`${this.agentName} did not advertise a selectable model`);
  }

  async prompt(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    const prompt = acpInput(input, session.state.supportsImages, this.agentName);
    if (session.state.promptInstructions) prompt.unshift({ type: "text", text: session.state.promptInstructions });
    const run = new AcpRun(input.runId);
    this.begin(session, run);
    this.sendPrompt(session, run, prompt);
  }

  protected async appendPrompt(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    const run = session.run;
    if (!session.handle.supportsSteer || !run || run.cancelling || run.id !== input.runId ||
        run.handoff || run.pendingPrompts !== 1) {
      throw new SteerUnavailableError("No available Antigravity turn");
    }
    const prompt = acpInput(input, session.state.supportsImages, this.agentName);
    await new Promise<void>((resolve, reject) => {
      // A lost handoff is ambiguous. Keep tracking both requests without resending.
      const timer = setTimeout(() => reject(new Error("Antigravity prompt handoff unconfirmed")), 10000);
      run.handoff = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      this.sendPrompt(session, run, prompt, true);
    });
    input.onInputConsumed?.();
  }

  private sendPrompt(session: AcpSession, run: AcpRun, prompt: RpcRecord[], followUp = false): void {
    run.pendingPrompts++;
    const started = Date.now();
    void session.rpc.request("session/prompt", { sessionId: session.handle.externalSessionId, prompt }, 0)
      .then(async (response) => {
        run.pendingPrompts--;
        const result = record(response);
        const usage = getUsage(result, this.id);
        if (usage) run.updateUsage(usage);
        const stopReason = asString(result.stopReason);
        // agy completes the previous RPC on handoff, even mid-token or mid-tool.
        // Only the last outstanding prompt owns the terminal event.
        if (run.handoff) {
          if (stopReason === "end_turn" && !run.cancelling) run.handoff.resolve();
          else run.handoff.reject(new Error("Antigravity handoff interrupted"));
          run.handoff = undefined;
        }
        if (run.pendingPrompts && stopReason === "end_turn") return;
        if (stopReason === "cancelled" || run.cancelling) {
          this.finish(session, run, { type: "run_cancelled" });
        } else if (stopReason && ["end_turn", "max_tokens", "max_turn_requests", "refusal"].includes(stopReason)) {
          const nativeTurn = this.grokCompatibility && stopReason === "end_turn"
            ? await this.grokTurnPosition(session, result) : undefined;
          this.finish(session, run, { type: "run_finished", artifacts: run.artifacts, stopReason, ...(nativeTurn && { nativeTurn }) });
        } else {
          this.finish(session, run, { type: "run_failed",
            error: stopReason ? `${this.agentName} returned an unknown stop reason: ${stopReason}` : `${this.agentName} returned no stop reason` });
        }
      })
      .catch(async (error: unknown) => {
        run.pendingPrompts--;
        const refused = followUp && error instanceof RpcError && [-32601, -32602].includes(error.code);
        run.handoff?.reject(refused ? new SteerUnavailableError(error.message) : error);
        run.handoff = undefined;
        if (followUp && run.pendingPrompts && !run.cancelling) return;
        let message = errorMessage(error);
        if (!run.cancelling && this.grokCompatibility && error instanceof RpcError) {
          const detail = [message, JSON.stringify(error.data)].join(" ");
          const home = this.options.isolationMode === "host" ? this.options.legacyHostAuth?.directory : session.handle.isolatedHomeDir;
          if (/spending-limit|402 Payment Required/iu.test(detail) ||
              (message === "Internal error" && await grokQuotaFailure(session.handle.externalSessionId, started, Date.now(), home))) {
            message = grokSpendingLimit;
          }
        }
        this.finish(session, run, run.cancelling ? { type: "run_cancelled" } : { type: "run_failed", error: message });
      });
  }

  private async grokTurnPosition(session: AcpSession, result: RpcRecord): Promise<NativeTurnPosition | undefined> {
    const meta = record(result._meta);
    const turnId = asString(meta.promptId);
    if (!turnId) return;
    let index = promptIndex(meta.promptIndex);
    if (index === undefined) {
      // Current Grok versions return a prompt ID on completion and expose indices through rewind points.
      const reply = await session.rpc.request("_x.ai/rewind/points", { sessionId: session.handle.externalSessionId }, 2000)
        .catch(() => undefined);
      index = promptIndex(record(asArray(record(reply).rewind_points).at(-1)).prompt_index);
    }
    return index === undefined ? undefined : { turnId, promptIndex: index };
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.session(sessionId);
    const run = session.run;
    if (!run || run.cancelling) return;
    session.rpc.notify("session/cancel", { sessionId: session.handle.externalSessionId });
    run.cancelling = true;
    run.clearApprovals(true);
    for (const [toolCallId, status] of run.tools) {
      if (status === "pending" || status === "running") {
        run.tools.set(toolCallId, "cancelled");
        this.emit(session, run, { type: "tool_update", toolCallId, status: "cancelled" });
      }
    }
  }

  protected override onNotification(session: AcpSession, method: string, params: RpcRecord): void {
    const run = session.run;
    if (!run || method !== "session/update" || params.sessionId !== session.handle.externalSessionId) return;
    const update = record(params.update);
    run.a2ui.receive(update, (event) => this.emit(session, run, event));
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = record(update.content);
        if (content.type === "text" && typeof content.text === "string") {
          this.text(session, run, content.text, asString(update.messageId));
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const toolCallId = asString(update.toolCallId);
        if (!toolCallId) break;
        const status = toolStatus(update.status);
        if (update.sessionUpdate === "tool_call") {
          run.tools.set(toolCallId, status ?? "pending");
          this.emit(session, run, { type: "tool_call", toolCallId, toolName: asString(update.title) ?? asString(update.kind) ?? `${this.agentName} tool`,
            status: status ?? "pending", args: update.rawInput });
        } else {
          if (status) run.tools.set(toolCallId, status);
          this.emit(session, run, { type: "tool_update", toolCallId, status, output: update.rawOutput ?? update.content });
        }
        break;
      }
      case "plan":
        this.emit(session, run, { type: "plan_updated", plan: asArray(update.entries).flatMap((value) => {
          const entry = record(value);
          return typeof entry.content === "string"
            ? [{ content: entry.content, status: planStatus(entry.status), priority: asString(entry.priority) }]
            : [];
        }) });
        break;
      case "current_mode_update": {
        const mode = asString(update.currentModeId);
        if (mode) this.emit(session, run, { type: "mode_changed", mode });
        break;
      }
    }
    const usage = getUsage(update, this.id) ?? getUsage(params, this.id);
    const contextUsage = update.sessionUpdate === "usage_update" ? getContextUsage(update) : undefined;
    if (usage || contextUsage) {
      if (usage) run.updateUsage(usage);
      this.emit(session, run, { type: "trace_metrics", metrics: run.metrics(), ...(contextUsage && { contextUsage }) });
    }
  }

  protected override onRequest(session: AcpSession, id: RequestId, method: string, params: RpcRecord): void {
    const permission = method === "session/request_permission";
    const elicitation = method === "elicitation/create";
    if (!permission && !elicitation) {
      session.rpc.reject(id, -32601, `Unsupported ACP request: ${method}`);
      return;
    }
    const run = session.run;
    const cancelled = permission ? { outcome: { outcome: "cancelled" } } : { action: "cancel" };
    if (!run || run.cancelling || params.sessionId !== session.handle.externalSessionId) {
      session.rpc.reply(id, cancelled);
      return;
    }
    const approvalId = `acp:${run.id}:${JSON.stringify(id)}`;
    if (run.approvals.has(approvalId)) return;
    if (elicitation) {
      const interaction = elicitationInteraction(params);
      this.requestApproval(session, run, {
        toolName: this.agentName, toolCallId: asString(params.toolCallId), summary: asString(params.message) ?? "Input requested",
        commandOrArgs: "", riskLevel: "medium", interaction,
      }, (decision, answers) => session.rpc.replyDelivered(id, {
        action: decision === "approved" ? "accept" : decision === "rejected" ? "decline" : "cancel",
        ...(decision === "approved" && interaction.type === "form" && { content: answers ?? {} }),
      }), approvalId);
      return;
    }
    const tool = record(params.toolCall);
    const options = asArray(params.options).map(record);
    const option = (kind: string) => asString(options.find((entry) => entry.kind === kind)?.optionId);
    const allow = option("allow_once");
    // Grok wraps MCP calls in a UseTool permission request. Only the mounted
    // ENTRA server can delegate approval to its own per-call permission checks.
    const input = record(tool.rawInput);
    const name = asString(input.tool_name);
    const managed = input.variant === "UseTool" && name?.startsWith("entra__") &&
      tool.title === name && session.handle.mcpServerNames?.includes("entra");
    const guarded = !managed && !["read", "search", "think"].includes(String(tool.kind));
    if (guarded &&
        session.config.beforeNativeAction?.() === false) {
      session.rpc.reply(id, cancelled);
      return;
    }
    // Ordinary MCP server names cannot contain a colon. Do not infer managed
    // status from a user-configured server called github or gmail.
    if (this.grokCompatibility && input.variant === "UseTool" && name?.startsWith("managed_gateway:") && tool.title === name) {
      if (session.config.disableRuntimeConnectors) {
        session.rpc.reply(id, cancelled);
        return;
      }
      if (allow && !session.config.askRuntimeConnectors) {
        session.rpc.reply(id, { outcome: { outcome: "selected", optionId: allow } });
        return;
      }
    }
    if (allow && managed && name && (name==="entra__send_to_user" ||
        (this.grokCompatibility && session.config.mcpServers?.some(server => server.name === "entra" &&
          server.approvalHandledTools?.includes(name.slice("entra__".length)))))) {
      session.rpc.reply(id, { outcome: { outcome: "selected", optionId: allow } });
      return;
    }
    const interaction: ApprovalInteraction | undefined = allow ? undefined : {
      type: "blocked", reason: "The runner did not offer a one-time approval option.",
    };
    const toolName = asString(tool.title) ?? asString(tool.kind) ?? `${this.agentName} tool`;
    this.requestApproval(session, run, {
      toolName, toolCallId: asString(tool.toolCallId), summary: `Approve ${toolName}?`,
      commandOrArgs: typeof tool.rawInput === "string" ? tool.rawInput : JSON.stringify(tool.rawInput ?? tool.locations ?? {}),
      riskLevel: tool.kind === "execute" || tool.kind === "delete" ? "high" : "medium", interaction,
    }, (decision) => {
      if (decision === "approved" && guarded && session.config.beforeNativeAction?.() === false)
        throw new Error("This native action is no longer authorized");
      const optionId = decision === "approved" ? allow
        : decision === "rejected" ? option("reject_once") : undefined;
      if (optionId) return session.rpc.replyDelivered(id, { outcome: { outcome: "selected", optionId } });
      if (decision === "approved") throw new Error(`${this.agentName} did not offer a one-time approval option`);
      return session.rpc.replyDelivered(id, cancelled);
    }, approvalId);
  }
}

function configOption(response: RpcRecord, ...keys: string[]): RpcRecord | undefined {
  return asArray(response.configOptions).map(record).find((option) =>
    (option.type === undefined || option.type === "select") &&
    (keys.some((key) => option.category === key || option.id === key || option.configId === key)));
}

function reasoningOption(response: RpcRecord): RpcRecord | undefined {
  return configOption(response, "thought_level", "reasoning_effort", "reasoning-effort", "reasoningEffort", "variant");
}

function optionRows(option?: RpcRecord): RpcRecord[] {
  return asArray(option?.options).map(record).flatMap((entry) =>
    Array.isArray(entry.options) ? entry.options.map(record) : [entry]);
}

function acpModels(response: RpcRecord): RuntimeModel[] {
  const models = new Map<string, RuntimeModel>();
  const options = optionRows(configOption(response, "model"));
  const effort = reasoningOption(response);
  const legacy = asArray(record(response.models).availableModels).map(record);
  for (const option of options.length ? options : legacy) {
    const id = asString(option.value) ?? asString(option.modelId);
    const legacyModel = legacy.find((model) => model.modelId === id);
    const metadata = { ...record(legacyModel?._meta), ...record(option._meta) };
    const advertised = asArray(option.supportedReasoningEfforts ?? metadata.supportedReasoningEfforts ?? metadata.reasoningEfforts);
    const levels = metadata.supportsReasoningEffort === false ? []
      : advertised.length ? advertised.map((level) => asString(record(level).reasoningEffort) ?? asString(record(level).value) ?? asString(level))
        : optionRows(effort).map((entry) => asString(entry.value));
    const reasoningEfforts = [...new Set(levels.filter((level): level is string => Boolean(level)))];
    const preferred = asString(option.defaultReasoningEffort ?? metadata.defaultReasoningEffort ?? metadata.reasoningEffort ?? effort?.currentValue);
    const defaultReasoningEffort = preferred && reasoningEfforts.includes(preferred) ? preferred : undefined;
    const parsed = RuntimeModelSchema.safeParse({
      id, name: asString(legacyModel?.name) || asString(option.name) || id,
      ...(reasoningEfforts.length ? { reasoningEfforts, defaultReasoningEffort } : {}),
      ...(id && /^opencode\/(?:big-pickle|[^/]+-free)$/u.test(id) ? { free: true } : {}),
    });
    if (parsed.success) models.set(parsed.data.id, parsed.data);
  }
  return [...models.values()];
}

function acpInput({ text, attachments }: AgentInput, supportsImages: boolean, agentName: string): RpcRecord[] {
  const result: RpcRecord[] = text ? [{ type: "text", text }] : [];
  for (const image of attachments ?? []) {
    if (!supportsImages) throw new Error(`${agentName} did not advertise image input support`);
    if ("data" in image) {
      result.push({ type: "image", data: image.data, mimeType: image.mimeType });
    } else {
      const match = "url" in image ? /^data:(image\/[^;,]+);base64,(.+)$/u.exec(image.url) : null;
      if (!match) throw new Error(`${agentName} image input requires base64 data and a MIME type`);
      result.push({ type: "image", data: match[2], mimeType: match[1] });
    }
  }
  if (result.length === 0) throw new Error("A prompt requires text or an image");
  return result;
}

function promptIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function getUsage(value: RpcRecord, provider: string): Partial<TokenUsage> | undefined {
  const usage = { ...record(record(value._meta).usage), ...record(value.usage),
    ...(value.sessionUpdate === "usage_update" ? value : {}) };
  const input = usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokens;
  const cached = usage.cachedInputTokens ?? usage.cachedReadTokens ?? usage.cached_input_tokens ?? usage.cached_tokens ??
    record(usage.prompt_tokens_details).cached_tokens ?? record(usage.input_tokens_details).cached_tokens;
  const output = usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? usage.completionTokens;
  const result: Partial<TokenUsage> = {};
  if (typeof input === "number" && Number.isFinite(input)) result.inputTokens = tokenCount(input);
  if (typeof cached === "number" && Number.isFinite(cached)) result.cachedInputTokens = tokenCount(cached);
  if (typeof output === "number" && Number.isFinite(output)) result.outputTokens = tokenCount(output);
  // agy reports uncached input. Normalize each individual snapshot, never a merged run total.
  if (provider === "antigravity-acp" && result.inputTokens !== undefined && result.cachedInputTokens !== undefined) {
    result.inputTokens += result.cachedInputTokens;
  }
  return Object.keys(result).length ? result : undefined;
}

function getContextUsage({ used, size, cost }: RpcRecord): ContextUsage | undefined {
  if (typeof used !== "number" || !Number.isFinite(used) ||
    typeof size !== "number" || !Number.isFinite(size)) return;
  const { amount, currency } = record(cost);
  return {
    used: tokenCount(used), size: tokenCount(size),
    ...(typeof amount === "number" && Number.isFinite(amount) && typeof currency === "string"
      ? { cost: { amount, currency } } : {}),
  };
}

// The daemon serves stateless JSON responses, one per JSON-RPC request.
const localMcpRelay = String.raw`
const { url, headers } = JSON.parse(process.env.ENTRA_RUN_MCP);
delete process.env.ENTRA_RUN_MCP;
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  let id;
  try {
    ({ id } = JSON.parse(line));
    const response = await fetch(url, {
      method: "POST", redirect: "error", body: line,
      headers: { ...Object.fromEntries(headers.map(h => [h.name, h.value])),
        "content-type": "application/json", accept: "application/json, text/event-stream" },
    });
    if (!response.ok) throw new Error();
    if (id !== undefined) send(await response.json());
  } catch {
    if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "ENTRA request unavailable or denied" } });
  }
});
`;
