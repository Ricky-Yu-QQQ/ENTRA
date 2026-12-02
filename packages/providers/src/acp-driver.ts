import type { ProviderCapabilities } from "@entra/contracts";
import { A2uiTransport } from "./a2ui-transport.js";
import { ProviderRun, planStatus, tokenCount, toolStatus, type TokenUsage } from "./provider-run.js";
import { StdioProvider, type LiveSession } from "./stdio-provider.js";
import { asArray, asString, errorMessage, record, type RequestId, type RpcRecord, type StdioRpc } from "./stdio-rpc.js";
import type { AcpAuthMethod, AgentInput, ContextUsage, InitializeResult, SessionConfig, StdioProviderOptions,
  ToolStatus } from "./types.js";

class AcpRun extends ProviderRun {
  cancelling = false;
  readonly tools = new Map<string, ToolStatus>();
  readonly a2ui = new A2uiTransport();
}

type AcpSession = LiveSession<AcpRun, { supportsImages: boolean; promptInstructions?: string }>;

interface AcpNegotiation {
  capabilities: RpcRecord;
  authMethods: AcpAuthMethod[];
}

export interface AcpDriverOptions extends StdioProviderOptions {
  command: string;
  name?: string;
  /** Build the complete argv using the provider-visible home. Takes precedence over args. */
  buildArgs?: (isolatedHome: string) => readonly string[];
  authMethodId?: string;
}

export class AcpDriver extends StdioProvider<AcpRun, AcpSession["state"]> {
  readonly name: string;
  private readonly negotiated = new WeakMap<StdioRpc, AcpNegotiation>();
  private authMethodId?: string;

  constructor(options: AcpDriverOptions, private readonly grokCompatibility = false) {
    const { buildArgs, args, authMethodId, ...stdioOptions } = options;
    super({
      ...stdioOptions,
      args: buildArgs ? undefined : args,
      isolationMode: options.isolationMode ?? (grokCompatibility ? "l2-sandbox" : "l1-home"),
    }, grokCompatibility ? "grok" : "acp", buildArgs ?? []);
    this.name = options.name ?? "ACP";
    this.authMethodId = authMethodId;
  }

  private get agentName(): string {
    return this.grokCompatibility ? "Grok" : this.name;
  }

  protected override async handshake(rpc: StdioRpc): Promise<ProviderCapabilities> {
    const response = record(await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "entra", title: "ENTRA", version: "1.0.0" },
    }));
    if (response.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${response.protocolVersion}`);
    const agent = record(response.agentCapabilities);
    const authMethods = asArray(response.authMethods).map(record).filter(
      (method): method is RpcRecord & AcpAuthMethod => typeof method.id === "string" && method.id.length > 0,
    );
    this.negotiated.set(rpc, { capabilities: agent, authMethods });
    const supportsInstructions = this.grokCompatibility || !!record(agent.sessionCapabilities).systemPrompt;
    return {
      nativeSystemPrompt: supportsInstructions,
      projectInstructions: supportsInstructions,
      supportsResume: agent.loadSession === true,
      supportsSteer: false,
      supportsMcp: true,
      supportsMediaInput: record(agent.promptCapabilities).image === true,
      reportsCacheMetrics: true,
    };
  }

  protected override async probe(rpc: StdioRpc): Promise<Pick<InitializeResult, "authStatus" | "authMethods">> {
    const authMethods = this.negotiated.get(rpc)?.authMethods ?? [];
    const noAuthentication = authMethods.length === 0 && (!this.authMethodId || this.grokCompatibility);
    const ready = noAuthentication || await this.authenticateConnection(rpc, this.authMethodId);
    return { authStatus: ready ? "ready" : "auth_required", authMethods };
  }

  async authenticate(methodId: string): Promise<void> {
    await this.withClient(async (rpc) => {
      if (!await this.authenticateConnection(rpc, methodId)) {
        throw new Error(`${this.agentName} did not advertise an ACP authentication method with ID: ${methodId}`);
      }
    });
    this.authMethodId = methodId;
  }

  private async authenticateConnection(rpc: StdioRpc, methodId?: string): Promise<boolean> {
    const method = this.negotiated.get(rpc)?.authMethods.find((method) => method.id === methodId);
    if (!method || (method.type !== undefined && method.type !== "agent")) return false;
    await rpc.request("authenticate", { methodId });
    return true;
  }

  protected override async openNativeSession(rpc: StdioRpc, config: SessionConfig, cwd: string, externalId?: string) {
    const caps = this.negotiated.get(rpc)?.capabilities ?? {};
    if (this.authMethodId && !await this.authenticateConnection(rpc, this.authMethodId) && !this.grokCompatibility) {
      throw new Error(`${this.agentName} did not advertise an ACP authentication method with ID: ${this.authMethodId}`);
    }
    const instructions = [config.systemPrompt, config.projectInstructions].filter(Boolean).join("\n\n");
    const mcpServers = config.mcpServers ?? [];
    for (const server of mcpServers) {
      if ("type" in server && record(caps.mcpCapabilities)[server.type] !== true) {
        throw new Error(`${this.agentName} does not support ${server.type} MCP servers`);
      }
    }
    const params: RpcRecord = { cwd, mcpServers };
    const systemPrompt = record(caps.sessionCapabilities).systemPrompt;
    if (this.grokCompatibility) {
      // Grok keeps its native rules with the session. Reopen it without injecting a second copy.
      if (externalId === undefined) {
        params._meta = {
          ...(instructions ? { rules: instructions } : {}),
          agentProfile: { name: "entra", description: "ENTRA workspace assistant", discoverSkills: false },
        };
      }
    } else if (instructions && systemPrompt) {
      params.systemPrompt = { mode: "append", content: [{ type: "text", text: instructions }] };
    }
    const response = record(await (externalId === undefined
      ? rpc.request("session/new", params)
      : rpc.request("session/load", { ...params, sessionId: externalId })));
    const id = asString(response.sessionId) ?? externalId;
    if (!id) throw new Error(`${this.agentName} did not return a session ID`);
    if (config.modelName) await this.setModel(rpc, id, response, config.modelName);
    return { externalId: id, state: {
      supportsImages: record(caps.promptCapabilities).image === true,
      promptInstructions: instructions && !this.grokCompatibility && !systemPrompt ? instructions : undefined,
    } };
  }

  private async setModel(rpc: StdioRpc, sessionId: string, response: RpcRecord, model: string): Promise<void> {
    const modelOption = asArray(response.configOptions).map(record).find((option) => option.category === "model");
    if (modelOption && typeof modelOption.id === "string") {
      if (modelOption.currentValue !== model) {
        await rpc.request("session/set_config_option", { sessionId, configId: modelOption.id, value: model });
      }
      return;
    }
    if (response.models) {
      if (record(response.models).currentModelId !== model) {
        await rpc.request("session/set_model", { sessionId, modelId: model });
      }
      return;
    }
    throw new Error(`${this.agentName} did not advertise a selectable model`);
  }

  async prompt(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    const prompt = acpInput(input, session.state.supportsImages, this.agentName);
    if (session.state.promptInstructions) prompt.unshift({ type: "text", text: session.state.promptInstructions });
    const run = new AcpRun(input.runId);
    this.begin(session, run);
    void session.rpc.request("session/prompt", { sessionId: session.handle.externalSessionId, prompt }, 0)
      .then((response) => {
        const result = record(response);
        const usage = getUsage(result);
        if (usage) run.updateUsage(usage);
        const stopReason = asString(result.stopReason);
        if (stopReason === "cancelled") {
          this.finish(session, run, { type: "run_cancelled" });
        } else if (stopReason && ["end_turn", "max_tokens", "max_turn_requests", "refusal"].includes(stopReason)) {
          this.finish(session, run, { type: "run_finished", artifacts: run.artifacts, stopReason });
        } else {
          this.finish(session, run, { type: "run_failed",
            error: stopReason ? `${this.agentName} returned an unknown stop reason: ${stopReason}` : `${this.agentName} returned no stop reason` });
        }
      })
      .catch((error: unknown) => {
        this.finish(session, run, run.cancelling
          ? { type: "run_cancelled" }
          : { type: "run_failed", error: errorMessage(error) });
      });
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
        if (content.type === "text" && typeof content.text === "string") this.text(session, run, content.text);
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
    const usage = getUsage(update) ?? getUsage(params);
    const contextUsage = update.sessionUpdate === "usage_update" ? getContextUsage(update) : undefined;
    if (usage || contextUsage) {
      if (usage) run.updateUsage(usage);
      this.emit(session, run, { type: "trace_metrics", metrics: run.metrics(), ...(contextUsage && { contextUsage }) });
    }
  }

  protected override onRequest(session: AcpSession, id: RequestId, method: string, params: RpcRecord): void {
    if (method !== "session/request_permission") {
      session.rpc.reject(id, -32601, `Unsupported ACP request: ${method}`);
      return;
    }
    const run = session.run;
    const cancel = () => session.rpc.reply(id, { outcome: { outcome: "cancelled" } });
    if (!run || run.cancelling || params.sessionId !== session.handle.externalSessionId) {
      cancel();
      return;
    }
    const approvalId = `acp:${run.id}:${JSON.stringify(id)}`;
    if (run.approvals.has(approvalId)) return;
    const tool = record(params.toolCall);
    const options = asArray(params.options).map(record);
    const option = (kind: string) => asString(options.find((entry) => entry.kind === kind)?.optionId);
    const toolName = asString(tool.title) ?? asString(tool.kind) ?? `${this.agentName} tool`;
    this.requestApproval(session, run, {
      toolName, toolCallId: asString(tool.toolCallId), summary: `Approve ${toolName}?`,
      commandOrArgs: typeof tool.rawInput === "string" ? tool.rawInput : JSON.stringify(tool.rawInput ?? tool.locations ?? {}),
      riskLevel: tool.kind === "execute" || tool.kind === "delete" ? "high" : "medium",
    }, (decision) => {
      const optionId = decision === "approved" ? option("allow_once")
        : decision === "rejected" ? option("reject_once") : undefined;
      if (optionId) session.rpc.reply(id, { outcome: { outcome: "selected", optionId } });
      else if (decision === "approved") throw new Error(`${this.agentName} did not offer a one-time approval option`);
      else cancel();
    }, approvalId);
  }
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

function getUsage(value: RpcRecord): Partial<TokenUsage> | undefined {
  const usage = { ...record(record(value._meta).usage), ...record(value.usage),
    ...(value.sessionUpdate === "usage_update" ? value : {}) };
  const input = usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokens;
  const cached = usage.cachedInputTokens ?? usage.cached_input_tokens ?? usage.cached_tokens ??
    record(usage.prompt_tokens_details).cached_tokens ?? record(usage.input_tokens_details).cached_tokens;
  const output = usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? usage.completionTokens;
  const result: Partial<TokenUsage> = {};
  if (typeof input === "number" && Number.isFinite(input)) result.inputTokens = tokenCount(input);
  if (typeof cached === "number" && Number.isFinite(cached)) result.cachedInputTokens = tokenCount(cached);
  if (typeof output === "number" && Number.isFinite(output)) result.outputTokens = tokenCount(output);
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
