import type { A2uiSurface, ApprovalAnswer, ApprovalInteraction, ArtifactRef, IsolationMode, ProviderCapabilities, RunnerExecutableSource, RunnerQuota, RuntimeModel, TraceAction, TraceMetrics } from "@entra/contracts";
import type { DockerRunOptions, DockerSandboxOptions } from "./docker-sandbox.js";

export interface SessionConfig {
  workspacePath: string;
  worktreePath?: string | null;
  sessionId?: string;
  agentId?: string;
  modelName?: string | null;
  reasoningEffort?: string | null;
  systemPrompt?: string;
  projectInstructions?: string;
  compactionEpoch?: number;
  /** Explicit manual approvals for the private execution endpoint only. */
  executionMcpApprovals?: readonly string[];
  /** Structured first reply to the originating private request only. */
  firstReply?: (runId: string, input: unknown) => boolean;
  /** The request phase may display a manual decision. Only a fresh execution check may grant it. */
  beforeNativeAction?: (phase?: "request" | "preTool") => boolean;
  mcpServers?: readonly AcpMcpServer[];
  permissionMode?: import("@entra/contracts").RunnerPermissionMode;
  askRuntimeConnectors?: boolean;
  disableRuntimeConnectors?: boolean;
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
}

export type AcpMcpServer = { optional?: boolean; currentChannelReply?: boolean; approvalHandledTools?: readonly string[] } & (
  | { name: string; command: string; args: readonly string[]; env: readonly { name: string; value: string }[] }
  | { name: string; type: "http" | "sse"; url: string; headers: readonly { name: string; value: string }[] }
);

export type AgentImage =
  | { type: "image"; data: string; mimeType: string }
  | { type: "image"; url: string }
  | { type: "image"; path: string };

export interface AgentInput {
  /** Native input insertion, distinct from the transport receipt. */
  onInputConsumed?: () => void;
  text: string;
  runId?: string;
  attachments?: readonly AgentImage[];
}

export interface AgentSessionHandle {
  startupRecovery?: { attempts: number; failures: string[] };
  id: string;
  externalSessionId: string;
  providerId: string;
  workspacePath: string;
  /** The exact working directory passed to the native process. */
  nativeCwd?: string;
  worktreePath?: string | null;
  isolatedHomeDir: string;
  supportsResume: boolean;
  supportsMediaInput?: boolean;
  supportsSteer?: boolean;
  /** MCP servers included in the native session's accepted configuration. */
  mcpServerNames?: readonly string[];
  agentId?: string;
  compactionEpoch: number;
}

export interface NativeTurnPosition {
  turnId: string;
  /** Grok addresses completed prompts by both their ID and their zero-based index. */
  promptIndex?: number;
}

export interface NativeForkPoint extends NativeTurnPosition {
  externalSessionId: string;
  cwd: string;
}

export type ToolStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type ApprovalDecision = "approved" | "rejected";
export type AuthStatus = "ready" | "auth_required";

export interface DeviceLogin {
  verificationUrl: string;
  userCode: string;
  completion: Promise<boolean>;
  cancel(): Promise<void>;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
  type?: string;
}

export interface InitializeResult extends ProviderCapabilities {
  version?: string;
  authStatus?: AuthStatus;
  authMethods?: readonly AcpAuthMethod[];
  executableSource?: RunnerExecutableSource;
}

export type ProviderTraceMetrics = Omit<TraceMetrics, "cachedInputTokens" | "cacheHitRate"> &
  Partial<Pick<TraceMetrics, "cachedInputTokens" | "cacheHitRate">>;

export interface ContextUsage {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
}

export type ProviderEvent = { sessionId: string; runId: string } & (
  | { type: "message_delta"; phase?: "commentary" | "final_answer"; delta: string; itemId?: string }
  | { type: "tool_call"; actions?: TraceAction[]; toolCallId: string; toolName: string; status: ToolStatus; args?: unknown }
  | { type: "tool_update"; actions?: TraceAction[]; toolCallId: string; status?: ToolStatus; output?: unknown }
  | { type: "plan_updated"; plan: PlanEntry[]; explanation?: string }
  | { type: "mode_changed"; mode: string }
  | { type: "trace_metrics"; metrics: ProviderTraceMetrics; contextUsage?: ContextUsage }
  | { type: "approval_requested"; approvalId: string; toolName: string; summary: string; commandOrArgs: string;
      riskLevel: "low" | "medium" | "high"; toolCallId?: string; interaction?: ApprovalInteraction; availableDecisions?: readonly unknown[] }
  | { type: "approval_resolved"; approvalId: string; decision: ApprovalDecision | "cancelled" }
  | { type: "run_finished"; artifacts: ArtifactRef[]; stopReason?: string; nativeTurn?: NativeTurnPosition }
  | { type: "run_failed"; error: string }
  | { type: "run_cancelled" }
  | { type: "a2ui_surface"; surface: A2uiSurface }
  | { type: "a2ui_surface_deleted"; surfaceId: string }
);

export type ProviderEventHandler = (event: ProviderEvent) => void;
export type Unsubscribe = () => void;

/** The runner confirmed this input did not enter the active turn. */
export class SteerUnavailableError extends Error {}

export interface AgentProvider {
  readonly id: string;
  initialize(deadline?: AbortSignal): Promise<InitializeResult>;
  readQuota?(): Promise<RunnerQuota>;
  listModels?(): Promise<RuntimeModel[]>;
  createSession(config: SessionConfig): Promise<AgentSessionHandle>;
  /** Open a separate native session and verify that its history ends at this point. */
  forkSession?(point: NativeForkPoint, config: SessionConfig): Promise<AgentSessionHandle>;
  /** Submit a prompt. The subscription receives its terminal outcome. */
  prompt(sessionId: string, input: AgentInput): Promise<void>;
  steer?(sessionId: string, input: AgentInput): Promise<void>;
  subscribe(sessionId: string, handler: ProviderEventHandler): Promise<Unsubscribe>;
  resolveApproval?(sessionId: string, approvalId: string, decision: ApprovalDecision, answers?: Record<string, ApprovalAnswer>): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  /** Supply the saved configuration when restoring a native session in a new driver instance. */
  resume(sessionId: string, config?: SessionConfig): Promise<AgentSessionHandle>;
  /** Prepare only the transport for a queued turn, without mounting run tools. */
  prepareNextTurn?(sessionId: string): void;
  compactIdle?(externalId:string,config:SessionConfig,signal:AbortSignal):Promise<{turnId:string}>;
  close(sessionId?: string): Promise<void>;
}

export interface StdioProviderOptions {
  id?: string;
  command?: string;
  /** Complete command arguments. Omit to use the provider's default subcommand. */
  args?: readonly string[];
  isolatedHomeDir: string;
  isolationMode?: IsolationMode;
  legacyHostAuth?: { variable: "CODEX_HOME" | "GROK_HOME" | "XDG_DATA_HOME"; directory: string };
  providerEnv?: Readonly<Record<string, string | undefined>>;
  requestTimeoutMs?: number;
  docker?: DockerSandboxOptions & Pick<DockerRunOptions, "image" | "allowNetwork" | "network" | "pidsLimit" | "memoryMb" | "cpus">;
}

export class ProviderRegistry {
  private readonly providers = new Map<string, AgentProvider>();

  constructor(providers: Iterable<AgentProvider> = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: AgentProvider): void {
    if (this.providers.has(provider.id)) throw new Error(`Provider already registered: ${provider.id}`);
    this.providers.set(provider.id, provider);
  }

  get(id: string): AgentProvider | undefined {
    return this.providers.get(id);
  }

  list(): AgentProvider[] {
    return [...this.providers.values()];
  }

  unregister(id: string): boolean {
    return this.providers.delete(id);
  }
}
