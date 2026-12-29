import { WakeSettingsSchema, WakeControlSchema } from "@entra/contracts";
import {conversationNotifications,deliveryDecision,deliveryInput} from "./notification-delivery.js";
import { NativeMemory } from "./runtime-dream-provider.js";
import { isolatedDiagnosticFromError } from "./isolated-codex.js";
import { actionSummary, checkExternalAction } from "./external-write.js";
import { IdleJobScheduler } from "./idle-jobs.js";
import { taskLedger } from "@entra/core";
import { privateWork } from "./private-work.js";
import { firstReceipt } from "./first-receipt.js";
import { sendArtifact, sendStoredArtifact } from "./execution-files.js";
import { openMessageFile, readMessageFile, reopenVerifiedFile } from "./message-files.js";
import { MessageFileStreamRegistry } from "./message-file-streams.js";
import { sendFileHandleRange } from "./range-stream.js";
import { createWebReader, WebReaderError } from "./web-reader.js";
import { delimiter } from "node:path";
import { processEvent, processQuery, processView } from "./process-view.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { streamJournal, journalOptions, type JournalQuery } from "./journal-stream.js";
import {
  DreamAgent, MemoryAccessError, MemoryService, MemoryVersionConflictError, OpenAICompatibleDreamProvider, OutcomeManager,
  RoutineScheduler, RuleAssistedDreamProvider, SkillEngine, type AuditedDreamRun, type DreamModelProvider, type DreamRunInput,
  type MemoryLocation,
} from "@entra/cognition";
import { PeerMail } from "./peer-mail.js";
import { mailReader } from "./mail-reader.js";
import { WorkspaceChannels } from "./workspace-channels.js";
import { historyPage, traceVersion } from "./history-page.js";
import { MessageSchema, QuotaProviderSchema, RunnerQuotaSchema, WorkspaceItemIdSchema } from "@entra/contracts";
import { maxChatAttachmentBytes, maxChatAttachmentTotalBytes, maxChatAttachments, maxChatRequestBytes,
  ChannelDiscussionModeSchema, maxChannelDiscussionLimit,
  A2uiActionSchema, AgentAvatarDesignSchema, AgentAvatarSchema, AgentSchema, ConversationApprovalSchema, ConversationRuntimeSchema, DeviceSchema, DreamRunSchema, ManagedRunnerIdSchema, RunnerPermissionModeSchema, type ManagedRunnerId, type RunnerPermissionMode, MemoryItemSchema, MemorySourceSchema, ModelNameSchema, OutcomeSchema, ReasoningEffortSchema, RoutineSchema, SkillSchema,
  TaskSchema, canAccessSkill, isGrayAvatarTint, type Agent, type Skill, type TaskEvent,
} from "@entra/contracts";
import { dispatchGitHubEvent, registerGitHubWebhook } from "./github-events.js";
import { ConnectorRepositorySchema, GitHubRuleSchema, ConnectorGrantSchema, ConnectorKindSchema, ConnectorNicknameSchema, ConnectorRuntimeSchema, parseWorkspaceItemId, workspaceItemId, type ConnectorBotInfo, type ConnectorKind } from "@entra/contracts";
import {
  dotProviderId, type AgentService, type AppendEvent, AssistantMessaging, ChannelService, containsPath, ConversationService, ExecutionCoordinator, InvalidPairingCodeError,
  isPairCode, loadAgentInstructions, localUserId, maxAgentInstructionsBytes, maxPairingTtlSeconds, PairingService,
  RunArtifacts, saveAgentInstructions, ServiceError, TailscaleService, TaskEngine,
} from "@entra/core";
import { DockerSandboxExecutor, grokQuotaFailure } from "@entra/providers";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import serverPackage from "../package.json" with { type: "json" };
import { BackgroundWaits } from "./background-waits.js";
import { A2uiActionJournal } from "./a2ui-actions.js";
import { registerAndroidUpdateRoutes } from "./android-updates.js";
import { ConnectorOAuth, configuredConnectorOAuth, OAuthApplicationSchema, type ConnectorOAuthOptions } from "./connector-auth.js";
import { ConnectorService } from "./connectors.js";
import { EdgeRelayAdapter, EdgeRelayDispatcher, readEdgeRelayTaskMap, type EdgeRelayAdapterOptions, type EdgeRelayTaskMap } from "./edge-relay-adapter.js";
import { createAgentService, readExternalAcpProviders, type ExternalAcpProvider } from "./external-acp-providers.js";
import { formatAuthority, isLocalDebugRequest, loadLocalToken, LocalAuth, type AuthPrincipal } from "./local-auth.js";
import { createLinkPreview } from "./link-preview.js";
import { localCatalogVersion } from "./local-run-tools.js";
import { LocalRunMcp } from "./local-mcp.js";
import { RunnerUpdates } from "./runner-updates.js";
import { WorkspaceDelegations } from "./workspace-delegations.js";
import { WorkspaceHosts } from "./workspace-hosts.js";
import { registerWorkspaceRoutes, runWorkspaceRequest } from "./workspace-routes.js";
import { createWorkspaceTailnet, type WorkspaceTailnet } from "./workspace-tailnet.js";
import { isTailscaleHostname, redeemWorkspacePath, workspacePayloadLimit, workspaceSocketPath } from "./workspace-wire.js";
import { createDotBridge, type DotConfig } from "./dot-mcp/service.js";
import { deployment, deployWorker, linkWorker, loadWorker, saveWorker, type PersonalWorker } from "./dot-mcp/personal-worker.js";
import { deviceLogin, loginRequest } from "./dot-mcp/cloudflare-login.js";
import { shareDot, revision } from "./dot-mcp/workspace.js";
import { DotBridge } from "./dot-mcp/bridge.js";
import { buildLocalDotIdentity, verifyDotCloudIdentity } from "./dot-mcp/identity.js";
import { localRunConnectorCapabilities } from "./connector-tools.js";

export interface EntraServerOptions {
  startupSignal?: AbortSignal;
  dotMcp?: DotConfig;
  /** In-process transport used by integration tests. */
  externalChat?: DotBridge;
  dataDir?: string;
  webDir?: string;
  simulatedProviders?: boolean;
  logger?: boolean | { stream: NodeJS.WritableStream };
  authToken?: string;
  localDebug?: boolean;
  allowedHosts?: readonly string[];
  trustedWorkspaces?: readonly string[];
  worktrees?: boolean;
  port?: number;
  tailscale?: TailscaleService;
  dreamProvider?: DreamModelProvider;
  /** Only adapters independently verified for isolated, tool-free execution may register here. */
  allowIdleCompaction?:()=>boolean;
  memoryAdapters?: ReadonlyMap<string, ((runtime: z.infer<typeof ConversationRuntimeSchema>, signal: AbortSignal) => DreamModelProvider) & {
    // Supplied only by the owning daemon, never by an HTTP or relay caller.
    probeIsolation?: () => Promise<{ disposableHome: boolean; toolsDisabled: boolean; workspaceAccess: boolean }>;
  }>;
  dreamOnRunFinished?: boolean;
  dreamIntervalMs?: number;
  routinePollIntervalMs?: number;
  acpProviders?: readonly ExternalAcpProvider[];
  edgeRelay?: EdgeRelayAdapterOptions;
  edgeRelayTaskMap?: EdgeRelayTaskMap;
  workspaceName?: string;
  workspaceTailnet?: WorkspaceTailnet;
  runnerFetch?: typeof fetch;
  connectors?: ConnectorOAuthOptions;
}

declare module "fastify" {
  interface FastifyInstance {
    readonly authToken: string;
    beginDesktopShutdown(): boolean;
  }
  interface FastifyRequest {
    authPrincipal: AuthPrincipal | null;
  }
}

const createAgentBody = z.object({
  name: z.string().trim().min(1),
  providerId: z.string().min(1),
  modelName: ModelNameSchema.nullish(),
  workspaceRuntime: ConversationRuntimeSchema.nullish(),
  memoryRuntime: ConversationRuntimeSchema.nullish(),
  avatarId: AgentAvatarSchema.nullish(),
  avatarDesign: AgentAvatarDesignSchema.nullish(),
  reasoningEffort: ReasoningEffortSchema.nullish(),
  role: z.string().optional(),
  workspacePath: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).nullish(),
  memoryScopes: AgentSchema.shape.memoryScopes.optional(),
  greetingLanguage: z.enum(["zh-CN", "en"]).optional(),
});
const workspaceAgentCreationBody = createAgentBody.pick({
  memoryRuntime:true, workspaceRuntime: true, providerId: true, avatarId: true, avatarDesign: true, reasoningEffort: true,
}).extend({
  name: createAgentBody.shape.name.max(100),
  requestId: z.string().uuid().transform((id) => id.toLowerCase()),
  modelName: ModelNameSchema, greetingLanguage: z.enum(["zh-CN", "en"]),
}).strict();
const updateAgentProfileBody = createAgentBody.pick({ name: true, avatarId: true, avatarDesign: true })
  .partial().strict()
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), "An agent profile change is required");
const updateAgentInstructionsBody = z.object({
  content: z.string(),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
}).strict();
const createConversationBody = z.object({ ensureMain: z.boolean().optional(), agentId: z.string().min(1), title: z.string() });
const promptContent = z.string().max(1024 * 1024);
const attachmentBody = z.object({
  name: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}/\\]+$/u),
  mimeType: z.string().max(100).regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u),
  bytes: z.string().min(4).max(Math.ceil(maxChatAttachmentBytes / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u)
    .transform((value, ctx) => {
      const content = Buffer.from(value, "base64");
      if (content.length > maxChatAttachmentBytes || content.toString("base64") !== value) {
        ctx.addIssue({ code: "custom", message: "Invalid attachment bytes" });
        return z.NEVER;
      }
      return content;
    }),
}).strict();
const promptBody = z.object({
  content: promptContent,
  replyToMessageId: z.string().min(1).max(128).optional(),
  replyToPartIndex: z.number().int().nonnegative().optional(),
  runId: z.string().uuid().optional(),
  allowFollowUp: z.boolean().optional(),
  followUpMode: z.enum(["steer", "queue"]).optional(),
  attachments: z.array(attachmentBody).max(maxChatAttachments, `A message can have up to ${maxChatAttachments} attachments`).default([]),
}).refine(({ replyToMessageId, replyToPartIndex }) => replyToPartIndex === undefined || replyToMessageId !== undefined,
  "A reply part requires a message ID").refine(({ content, attachments }) => content.trim() || attachments.length, "Content is required")
  .refine(({ attachments }) => attachments.reduce((total, { bytes }) => total + bytes.length, 0) <= maxChatAttachmentTotalBytes,
    `The combined attachments exceed ${maxChatAttachmentTotalBytes / (1024 * 1024)} MiB`);
const reprocessBody = z.object({
  content: promptContent.trim().min(1),
  expectedRunId: z.string().uuid(),
}).strict();
const conversationName = z.string().trim().min(1).max(160);
const channelMemberIds = z.array(z.string().trim().min(1).max(193)).min(1).max(32);
const channelBody = z.object({
  title: conversationName, instructions: z.string().trim().max(4000).default(""),
  filterOpen: z.boolean().optional(), leadAgentId: z.string().trim().min(1).max(128).optional(), memberIds: channelMemberIds,
  discussionMode: ChannelDiscussionModeSchema.optional(),
  discussionLimit: z.number().int().min(1).max(maxChannelDiscussionLimit).optional(),
}).strict();
const channelUpdate = channelBody.extend({ instructions: z.string().trim().max(4000), archived: z.boolean() }).partial().strict();
const channelMessageBody = z.object({
  attachments: z.array(attachmentBody).max(maxChatAttachments).default([]),
  content: z.string().max(16000).trim(), targetAgentIds: channelMemberIds.optional(),
  replyToMessageId: z.string().min(1).max(128).optional(), requestId: z.string().uuid().optional(), broadcast: z.boolean().optional(),
}).strict().refine(({ content, attachments }) => content.length || attachments.length, "Empty channel message")
  .refine(({ attachments }) => attachments.reduce((n, file) => n + file.bytes.length, 0) <= maxChatAttachmentTotalBytes,
    "Combined attachment size exceeded");
const resolveApprovalBody = z.object({
  rememberConnector: z.boolean().optional(),
  approved: z.boolean(),
  parameters: z.record(z.unknown()).optional(),
  note: z.string().optional(),
});
const createPairingBody = z.object({
  tailnetEndpoint: z.string().trim().min(1).max(4096).optional(),
  tailscaleAuthKey: z.string().min(1).max(4096).optional(),
  ttlSeconds: z.number().int().min(1).max(maxPairingTtlSeconds).optional(),
});
const redeemPairingBody = DeviceSchema.pick({ platform: true }).extend({
  pairCode: z.string().refine(isPairCode),
  name: z.string().trim().min(1).max(256),
  tailnetNodeName: z.string().trim().min(1).max(253).nullish(),
  pairingKey: z.string().refine(isPairCode).optional(),
  previousTokenHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
});
const establishSessionBody = z.object({ token: z.string().min(1).max(4096) });
const identityQuery = z.object({ nonce: z.string().min(1).max(256) });
const agentIdField = z.string().min(1).optional();
const memoryLocation = MemoryItemSchema.pick({ scope: true, ownerId: true }).extend({ ownerId: z.string().min(1) });
const memoryFields = MemoryItemSchema.pick({ type: true, title: true, content: true }).extend({
  title: z.string().min(1), content: z.string().min(1),
});
const memoryQuery = memoryLocation.partial().extend({ q: z.string().trim().optional(), agentId: agentIdField });
const humanMemoryEditor = z.literal("user").default("user");
const createMemoryBody = memoryLocation.merge(memoryFields).extend({
  agentId: agentIdField,
  editedBy: humanMemoryEditor,
  confidence: MemoryItemSchema.shape.confidence.optional(),
  sources: MemorySourceSchema.pick({ transcriptId: true, messageId: true, quote: true }).array().optional(),
});
const memoryVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const updateMemoryBody = memoryFields.partial().extend({
  expectedVersion: memoryVersion, agentId: agentIdField, editedBy: humanMemoryEditor,
});
const deleteMemoryQuery = z.object({
  expectedVersion: z.string().regex(/^\d+$/u).refine((value) => memoryVersion.safeParse(Number(value)).success),
  agentId: agentIdField,
});
const triggerDreamBody = z.object({
  trigger: DreamRunSchema.shape.trigger.optional(), conversationId: z.string().min(1).optional(), agentId: agentIdField,
  background: z.boolean().default(false),
});
const agentDreamBody = triggerDreamBody.omit({ agentId: true }).extend({
  scope: MemoryItemSchema.shape.scope.default("agent.private"),
}).strict();
const requiredText = z.string().refine((value) => value.trim().length > 0, "Required");
const idParams = z.object({ id: requiredText }).strict();
const emptyBody = z.object({}).strict().optional();
const runnerExecutableBody = z.union([
  z.object({ command: z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).nullable() }).strict(),
  z.object({ install: z.literal(true) }).strict(),
]);
const taskQuery = z.object({ status:z.union([TaskSchema.shape.status,z.literal("FOR_REVIEW")]).optional() })
  .extend({ agentId: requiredText.optional(), conversationId: requiredText.optional(),
    view: z.enum(["tracked", "executions"]).default("tracked") }).strict();
const createTaskBody = z.object({
  agentId: requiredText,
  title: requiredText,
  description: TaskSchema.shape.description,
  priority: TaskSchema.shape.priority.optional(),
  maxAttempts: TaskSchema.shape.maxAttempts.removeDefault().max(Number.MAX_SAFE_INTEGER).optional(),
  outcomeId: requiredText.nullish(),
  conversationId: requiredText.nullish(),
  autoStart: z.boolean().optional(),
}).strict();
// Older follow-ups carry only free text. Treat them as additions unless a revision is explicit.
function requirementKind(message: string) {
  return /^(?:请|麻烦)?(?:变更|修改|更改|改成|改为|调整|取消|不要|改用|换成|把.+改|(?:change|replace|instead|remove|cancel)\b)|改为|改成|替换为/iu.test(message.trim())
    ? "change" : "supplement";
}

const taskUpdateBody = z.object({
  requestId: z.string().uuid().transform((id) => id.toLowerCase()),
  message: z.string().trim().min(1).max(4000),
}).strict();
const skillQuery = SkillSchema.pick({ scope: true }).partial().extend({ ownerId: requiredText.optional() }).strict();
const createSkillBody = SkillSchema.pick({ slug: true, name: true, description: true, scope: true, markdownContent: true })
  .extend({ slug: requiredText, name: requiredText, ownerId: requiredText, sourceTaskId: requiredText.nullish() }).strict();
const validateSkillBody = z.object({ samplePrompt: z.string().optional(), expectedKeyword: z.string().optional() })
  .strict().optional();
const agentIdObject = z.object({ agentId: requiredText }).strict();
const skillVersionQuery = z.object({ expectedVersion: z.string().regex(/^\d+$/u)
  .refine((v) => Number.isSafeInteger(Number(v))).optional() }).strict();
const usageQuery = z.object({ days: z.enum(["7", "30", "90", "365"]).default("30") }).strict();
const createOutcomeBody = OutcomeSchema.pick({ needs: true, results: true }).partial()
  .extend({ ownerId: requiredText.optional(), agentId: requiredText.nullish(), title: requiredText, aim: requiredText }).strict();
const updateOutcomeBody = OutcomeSchema.pick({ status: true, needs: true, results: true, routineIds: true, taskIds: true })
  .extend({ title: requiredText, aim: requiredText }).partial().strict();
const routineFields = RoutineSchema.pick({ enabled: true, intervalMinutes: true, schedule: true }).extend({
  title: requiredText, prompt: requiredText, intervalMinutes: RoutineSchema.shape.intervalMinutes.max(Number.MAX_SAFE_INTEGER),
});
const createRoutineBody = routineFields.extend({
  agentId: requiredText, outcomeId: requiredText.nullish(), enabled: routineFields.shape.enabled.optional(),
}).strict();
const updateRoutineBody = routineFields.partial().strict();

const reservedPath = /^\/(?:api|health|ws)(?:\/|$)/u;
const authenticatedPath = /^\/(?:api|ws)(?:\/|$)/u;
const redeemPairingPath = "/api/pairing/redeem";
const pairingIdentityPath = "/api/pairing/identity";
const authSessionPath = "/api/auth/session";
const pairingRateWindowMs = 60_000;
const deviceRevokedCloseCode = 4003;
const deviceCloseTimeoutMs = 250;

function requestPath(url: string): string {
  try {
    return decodeURI(url.split(/[?#]/u, 1)[0]);
  } catch {
    throw new ServiceError(400, "Invalid request path");
  }
}

function isWebPath(url: string): boolean {
  return !reservedPath.test(requestPath(url));
}

export function createEntraServer(options: EntraServerOptions = {}): FastifyInstance {
  const app = Fastify({
    // Startup owns the deadline so a timed-out hook cannot outlive its database.
    pluginTimeout: 180_000,
    routerOptions: { maxParamLength: 193 },
    logger: options.logger ? {
      ...(typeof options.logger === "object" ? options.logger : {}),
      serializers: { req: (request) => ({ method: request.method, url: request.url?.split("?", 1)[0] }) },
    } : false,
  });
  const files = new LocalFileStore(resolve(options.dataDir ?? process.env.ENTRA_DATA_DIR ?? ".entra-data"));
  if (existsSync(join(files.dataDir, "execution.sqlite"))) {
    throw Error("Found an isolated execution.sqlite. Preserve this directory and select the original ENTRA data directory before starting.");
  }
  const artifacts = new RunArtifacts(files);
  const messageFileStreams = new MessageFileStreamRegistry();
  let dot = options.externalChat;
  let dotId: string | undefined;
  let worker: PersonalWorker | undefined;
  let link: ReturnType<typeof linkWorker> | undefined;
  let deploying = false;
  let login: ReturnType<typeof deviceLogin> | undefined;
  const wireDotIdentityCallbacks = (bridge: DotBridge) => {
    bridge.onPrincipalChanged = (previousAgentId) => {
      connectors?.revokeAgentGrants(previousAgentId);
      publishResource("workspace_updated", {});
      workspaceHosts?.connectorPeer?.tick();
    };
    bridge.onIdentityChange = () => {
      publishResource("workspace_updated", {});
      workspaceHosts?.connectorPeer?.tick();
    };
  };
  const dotCloudContext = (includeProof: boolean) => {
    const workspaceId = workspaceHosts ? workspaceHosts.connectorDirectory().workspace : undefined;
    return buildLocalDotIdentity({
      hostId: workspaceHosts?.id ?? "",
      agentId: dotId ?? "",
      worker,
      workspaceId,
      bridge: dot,
      includeProof,
    });
  };
  const agentConnectorCapabilities = (agent: Agent): ConnectorKind[] => {
    if (agent.providerId !== dotProviderId) return localRunConnectorCapabilities;
    if (dot && agent.id === dotId) return dot.connectorCapabilities();
    return [];
  };
  const decorateAgent = (agent: Agent, includeProof: boolean): Agent => {
    const connectorCapabilities = agentConnectorCapabilities(agent);
    if (agent.providerId !== dotProviderId) return { ...agent, connectorCapabilities };
    if (dot && agent.id === dotId) {
      return { ...agent, cloudIdentity: dotCloudContext(includeProof).identity, connectorCapabilities };
    }
    return {
      ...agent,
      cloudIdentity: { source: "dot_legacy", status: "unverified", reason: "missing_identity" },
      connectorCapabilities: [],
    };
  };
  const bindPersonalDot = (value: PersonalWorker) => {
    const node = workspaceHosts.id.slice(0, 16);
    const bridge = value.mesh
      ? new DotBridge(value.mesh.authKey, undefined, { issuer: value.issuer, route: node + "." })
      : createDotBridge(files.dataDir, { issuer: value.issuer, port: 3293 });
    wireDotIdentityCallbacks(bridge);
    const previousWorker = worker;
    const previousDot = dot;
    worker = value;
    dot = bridge;
    try {
      dotId = bridge.bind(database!, agents, conversations, journal, channels, assistantMessaging, artifacts, value.mesh?.agentId);
    } catch (error) {
      worker = previousWorker;
      dot = previousDot;
      throw error;
    }
    bridge.tasks=tasks;
    if (value.mesh) {
      bridge.canDeliver = () => link?.online() === true;
      bridge.replicate(workspaceHosts, () => dot === bridge && !!worker?.enabled &&
        worker.mesh?.workspace === workspaceHosts.connectorDirectory().workspace);
    }
    if (value.enabled) link = linkWorker(bridge, value, node);
    else dot.oauth?.disconnect();
  };
  const updateDot = (value?: PersonalWorker) => {
    const replace = !value || value.issuer !== worker?.issuer || value.mesh?.authKey !== worker?.mesh?.authKey;
    const previousDotId = dotId;
    if (value) saveWorker(files.dataDir, value);
    else rmSync(join(files.dataDir, "dot-mcp", "worker.json"), { force: true });
    if (!replace && !value?.enabled) dot?.oauth?.disconnect();
    link?.stop();
    if (replace) dot?.oauth?.disconnect();
    link = undefined;
    if (replace) {
      if (previousDotId) connectors?.revokeAgentGrants(previousDotId);
      void dot?.close();
      dot = undefined;
      dotId = undefined;
      if (value) bindPersonalDot(value);
    } else if (value.enabled && dot) link = linkWorker(dot, value, workspaceHosts.id.slice(0, 16));
    worker = value;
    publishResource("workspace_updated", {});
  };
  const tailscale = options.tailscale ?? new TailscaleService();
  const edgeRelay = new EdgeRelayAdapter(options.edgeRelay);
  const localDebug = options.localDebug === true;
  let localAccessProbe: Promise<boolean> | undefined;
  function canDebugLocally(port: number) {
    // Share in-flight checks across the parallel requests made when a page opens.
    return localAccessProbe ??= tailscale.canBootstrapLocalSession(port).finally(() => { localAccessProbe = undefined; });
  }
  const getPort = () => {
    const address = app.server.address();
    return address && typeof address === "object" ? address.port : options.port || 3192;
  };
  const refreshTailscale = async (probeSignal?:AbortSignal) => {
    const status = await tailscale.getStatus(getPort(),probeSignal);
    probeSignal?.throwIfAborted();
    auth.updateTailnetHosts(status.tailnetIp, status.magicDns);
    return status;
  };
  async function workspaceEndpoint(enable = false): Promise<string | undefined> {
    let status = await refreshTailscale();
    if (enable && status.running && status.serveTcpActive !== true) {
      const serve = await tailscale.enableTcpServe(status.port);
      if (serve.active) status = await refreshTailscale();
    }
    const { magicDns, tailnetIp, port, serveTcpActive } = status;
    const host = magicDns && isTailscaleHostname(magicDns) ? magicDns : tailnetIp;
    if (host && serveTcpActive === true) return "http://" + formatAuthority(host, port);
  }
  const pairingAttempts = createPairingLimiter(30, 300, "Too many pairing attempts");
  const pairingFailures = createPairingLimiter(10, 100, "Too many invalid pairing codes");
  const deviceSockets = new Map<string, Set<websocket.WebSocket>>();
  let database: EntraDatabase | undefined;
  const privacy = privateWork(() => database!);
  let execution: ExecutionCoordinator | undefined;
  let journal: A2uiActionJournal;
  let agents: AgentService;
  let nativeMemory: NativeMemory;
  const nativeEnabled = !options.memoryAdapters && ["darwin", "linux"].includes(process.platform) &&
    !(options.simulatedProviders ?? process.env.ENTRA_SIMULATED_PROVIDERS === "1");
  const memoryProviders = new Set(options.memoryAdapters?.keys() ?? (nativeEnabled ? ["codex-app-server"] : []));
  const summaries = new Map<string,AbortController>();
  async function isolationAvailable(providerId: string) {
    if (nativeEnabled) return providerId === "codex-app-server" && nativeMemory.available();
    const adapter = options.memoryAdapters?.get(providerId);
    if (!adapter) return false;
    if (!adapter.probeIsolation) return providerId !== "antigravity-acp";
    try {
      const capabilities = await adapter.probeIsolation();
      return capabilities.disposableHome === true && capabilities.toolsDisabled === true &&
        capabilities.workspaceAccess === false;
    } catch {
      return false;
    }
  }
  function memoryProvider(runtime:z.infer<typeof ConversationRuntimeSchema>, stop:AbortSignal, agent:string, thread:string) {
    return options.memoryAdapters ? options.memoryAdapters.get(runtime.providerId)?.(runtime,stop)
      : nativeEnabled ? nativeMemory.provider(runtime,stop,agent,thread) : undefined;
  }
  const listBots = (includeProof = false) =>
    agents.listAgents()
      .filter((a) => a.providerId !== dotProviderId || a.id === dotId)
      .map((a) => decorateAgent(a, includeProof));
  let conversations: ConversationService;
  let assistantMessaging: AssistantMessaging;
  let channels: ChannelService;
  let peers: WorkspaceChannels;
  let mail: PeerMail;
  function receiveMail(origin:string,data:unknown){
    if(!data || typeof data!=="object" || !("kind" in data))return mail.receive(origin,data);
    const {kind,payload}=mail.receiveEvent(origin,data);
    return kind==="channel_ack"?mail.acknowledgeRoom(origin,payload):workspaceDelegations.receiveEvent(origin,kind,payload);
  }
  let tasks: TaskEngine;
  let skills: SkillEngine;
  let outcomes: OutcomeManager;
  let waits: BackgroundWaits;
  let routines: RoutineScheduler;
  const publishResource = (type: TaskEvent["type"], payload: TaskEvent["payload"]) => {
    journal.append({ id: randomUUID(), type, payload, createdAt: new Date().toISOString() });
  };
  async function deviceChanged(id: string) {
    const closing = [...(deviceSockets.get(id) ?? [])].map(disconnectRevokedDevice);
    publishResource("device_updated", { deviceId: id });
    await Promise.all(closing);
  }
  let memories: MemoryService;
  let localMcp: LocalRunMcp | undefined;
  let connectors: ConnectorService | undefined;
  let dream: DreamAgent;
  let idleJobs: IdleJobScheduler | undefined;
  const allowCompact=options.allowIdleCompaction ?? (()=>process.env.ENTRA_EXPERIMENTAL_IDLE_COMPACTION==="1");
  const compactRuns=new Map<string,string>();
  const compacting=new Set<Promise<void>>();
  let dreamTimer: NodeJS.Timeout | undefined;
  const dreamJobs = new Map<string, Promise<AuditedDreamRun>>();
  const dreamRequests = new Map<string, { run: AuditedDreamRun; completion: Promise<AuditedDreamRun> }>();
  let pairing: PairingService;
  let auth: LocalAuth;
  let workspaceHosts: WorkspaceHosts;
  let workspaceDelegations: WorkspaceDelegations;
  let runnerUpdates: RunnerUpdates;
  app.decorate("authToken", { getter: () => auth?.token ?? "" });
  app.decorate("beginDesktopShutdown", () => {
    if (dreamJobs.size > 0 || database?.sqlite.prepare(`
      SELECT 1 FROM conversations WHERE active_run_id IS NOT NULL
      UNION ALL
      SELECT 1 FROM tasks WHERE status IN ('RUNNING', 'WAITING_USER', 'WAITING_APPROVAL', 'WAITING_EXTERNAL')
      LIMIT 1
    `).get() || execution?.beginIdleShutdown() === false) return false;
    tasks?.stop();
    clearInterval(dreamTimer);
    return true;
  });
  app.decorateRequest("authPrincipal", null);
  app.setErrorHandler((error, _request, reply) => {
    // Service errors, including CognitionServiceError subclasses, expose an HTTP statusCode.
    if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number"
      && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599) {
      reply.code(error.statusCode);
    }
    return reply.send(error);
  });

  // For each agent, recall after the previous run's changes and audit have committed.
  const queueDream = (input: DreamRunInput) => {
    if (agents.getAgent(input.agentId).providerId === dotProviderId) throw new ServiceError(409, "Dot manages its own memory");
    const key = JSON.stringify([input.userId, input.agentId, agents.getAgent(input.agentId).projectId,
      input.conversationId, input.trigger, input.since, input.scope, input.range?.afterSeq, input.range?.throughSeq]);
    const existing = dreamRequests.get(key);
    if (existing) return existing;
    const run = dream.startRun(input);
    const previous = dreamJobs.get(input.agentId);
    const completion = Promise.resolve(previous).catch(() => undefined).then(() => dream.run(input, run));
    const job = { run, completion };
    dreamRequests.set(key, job);
    dreamJobs.set(input.agentId, completion);
    const remove = () => {
      dreamRequests.delete(key);
      if (dreamJobs.get(input.agentId) === completion) dreamJobs.delete(input.agentId);
    };
    void completion.then(remove, remove);
    return job;
  };
  const logDreamError = (err: unknown, cancelled = false) => {
    const diagnostic = isolatedDiagnosticFromError(err, cancelled);
    if (diagnostic.category === "cancelled") {
      app.log.info({ diagnostic }, "Background memory consolidation cancelled");
      return;
    }
    app.log.warn({ diagnostic }, "Background memory consolidation failed");
  };

  // Admin and paired devices are credentials for the same local workspace user.
  const memoryContexts = (agentId?: string) => agentId === undefined
    ? [{ userId: localUserId }, ...agents.listAgents().filter(a => a.providerId !== dotProviderId).map(({ id }) => ({ userId: localUserId, agentId: id }))]
    : database?.getAgent(agentId)?.providerId === dotProviderId ? [] : [{ userId: localUserId, agentId }];
  const memoryContextFor = ({ scope, ownerId }: MemoryLocation, agentId?: string) =>
    memoryContexts(agentId).find((context) => memories.authorizedOwners(context)
      .some((owner) => owner.scope === scope && owner.ownerId === ownerId));
  const writableMemoryContext = (id: string, agentId?: string) => {
    const memory = database?.getMemory(id);
    const context = memory && memoryContextFor(memory, agentId);
    if (!context) throw new ServiceError(404, `Memory ${id} was not found`);
    return context;
  };

  const startupAt = performance.now();
  const lifecycle = new AbortController();
  const signal = options.startupSignal ? AbortSignal.any([lifecycle.signal, options.startupSignal]) : lifecycle.signal;
  app.addHook("onReady", async () => {
    const start = performance.now();
    const phase = (name: string) => {
      signal.throwIfAborted();
      files.reportStartupPhase(name);
      app.log.info({phase: name, elapsedMs: Math.round(performance.now() - start)}, "Daemon startup");
    };
    let deadline: NodeJS.Timeout | undefined;
    files.acquireDaemonLock();
    try {
      phase("opening");
      const token = localDebug ? undefined : options.authToken ?? process.env.ENTRA_LOCAL_TOKEN ?? loadLocalToken(files.dataDir);
      const allowedHosts = options.allowedHosts ?? (process.env.ENTRA_ALLOWED_HOSTS ?? "")
        .split(",").map((host) => host.trim()).filter(Boolean);
      database = new EntraDatabase(join(files.dataDir, "entra.sqlite"), {files, onPhase: phase});
      phase("services");
      deadline = setTimeout(() => lifecycle.abort(new Error("Daemon service initialization timed out")), 60_000);
      const cancelled = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {once:true});
      });
      void cancelled.catch(() => undefined);
      pairing = new PairingService(database, files.dataDir);
      auth = new LocalAuth(token, allowedHosts, (deviceToken) => {
        const meshId = workspaceHosts?.mobileDeviceId(deviceToken);
        return pairing.verifyDeviceToken(deviceToken, (id) => meshId === id || !workspaceHosts?.controlsDevice(id))?.id ?? meshId;
      });
      database.reconcileInterruptedRuns("Daemon restarted while run was active", undefined, { reconcileTasks: false });
      journal = new A2uiActionJournal(database, files);
      const acpProviders = options.acpProviders ?? readExternalAcpProviders();
      agents = createAgentService(database, files, { ...options, acpProviders });
      nativeMemory = new NativeMemory(agents, database, signal, {
        excludedLocalPorts: () => {
          const address = app.server.address();
          return address && typeof address === "object"
            ? new Set([address.port])
            : new Set();
        },
      });
      runnerUpdates = new RunnerUpdates(files, agents, !(options.simulatedProviders ?? process.env.ENTRA_SIMULATED_PROVIDERS === "1"), options.runnerFetch);
      memories = new MemoryService(database, files);
      const baseURL = process.env.ENTRA_DREAM_MODEL_URL;
      const provider = options.dreamProvider ?? (baseURL ? new OpenAICompatibleDreamProvider({
        baseURL, model: process.env.ENTRA_DREAM_MODEL ?? "gpt-4o-mini", apiKey: process.env.ENTRA_DREAM_API_KEY,
      }) : new RuleAssistedDreamProvider());
      dream = new DreamAgent({ database, files, provider });
      dream.reconcileInterruptedRuns();
      const dreamOnRunFinished = options.dreamOnRunFinished ?? process.env.ENTRA_DREAM_ON_RUN_FINISHED === "1";
      skills = new SkillEngine(database, files, (skill) => publishResource("skill_updated", { skill }));
      const integrations = connectors = new ConnectorService(files, new ConnectorOAuth({
        ...configuredConnectorOAuth(), ...options.connectors,
      }));
      const mcp = localMcp = new LocalRunMcp(database, memories, skills, integrations,
        rows => app.log.info({ tools: rows }, "ENTRA MCP input metrics"), artifacts);
      outcomes = new OutcomeManager(database, (outcome) => publishResource("outcome_updated", { outcome }));
      assistantMessaging = new AssistantMessaging(database, journal, files, (reply) => tasks.respondToAssistantReply(reply));
      workspaceHosts = new WorkspaceHosts(database, pairing, {
        name: options.workspaceName ?? process.env.ENTRA_WORKSPACE_HOST_NAME,
        tailnet: options.workspaceTailnet ?? createWorkspaceTailnet(files),
        port() {
          const address = app.server.address();
          return address && typeof address === "object" ? address.port : undefined;
        },
        endpoint: workspaceEndpoint,
        pingTailnet: (host) => tailscale.ping(host),
        embeddedAddress: (hostname) => auth.updateEmbeddedTailnetHost(hostname),
        listAgents: () => listBots(true),
        dotVerifier: () => dotCloudContext(false).verifier,
        handle: (call, origin) => call.action === "mail" ? receiveMail(origin,call.data) :
          call.action === "channel_sync" ? peers.sync(origin, call.data) :
          call.action === "channel_status" ? peers.accept(origin, call.data,true) : runWorkspaceRequest(call, app, journal, workspaceDelegations, origin, privacy.visible),
        changed: () => publishResource("workspace_updated", {}),
        deviceChanged,
        diagnostic: (entry) => app.log.info(entry, "Workspace connection"),
      });
      channels = new ChannelService(database, journal, () => tasks, artifacts);
      execution = new ExecutionCoordinator(database, agents, journal, {
        worktrees: options.worktrees, memoryService: memories, skills, assistantMessaging, channels,
        permissionMode: id => integrations.permissionMode(id),
        runtimeConnectorsAsk: (providerId) => integrations.runtimeAsks(providerId),
        runtimeConnectorsDisabled: (providerId) => integrations.runtimeDisabled(providerId),
        workspaceInbox: (run, floor) => workspaceDelegations.inbox(run, floor),
        workspaceInteraction: (run) => workspaceDelegations.incomingInteraction(run),
        summarizeThread: async (input,thread) => {
          const conversation = database!.getConversation(thread);
          if (!conversation || privacy.hidden(thread) || conversation.activeRunId) return;
          const agent = database!.getAgent(conversation.agentId);
          if (!agent || agent.providerId === dotProviderId) return;
          const runtime = agent.memoryRuntime;
          if (!runtime) {
            if (database!.sqlite.prepare("SELECT 1 FROM memory_runtime_settings WHERE agent=?").get(agent.id)) return;
            return provider instanceof OpenAICompatibleDreamProvider ? provider.summarizeThread(input) : undefined;
          }
          if (!memoryProviders.has(runtime.providerId) || dreamJobs.has(agent.id)) return;
          const controller = new AbortController();
          summaries.set(thread,controller);
          try {
            const stop = AbortSignal.any([controller.signal,signal]);
            if (!await isolationAvailable(runtime.providerId) || stop.aborted ||
                JSON.stringify(database!.getAgent(agent.id)?.memoryRuntime) !== JSON.stringify(runtime)) return;
            const adapter = memoryProvider(runtime,stop,agent.id,thread);
            const result = await adapter?.summarizeThread?.(input);
            if (!stop.aborted && !privacy.hidden(thread)) return result;
          } finally { summaries.delete(thread); }
        },
        checkNativeAction: run => firstReceipt(database!,run).check(),
        toolCatalogVersion: () => localCatalogVersion,
        mountMcp: (context) => mcp.mount({ ...context,
          planning: routines && database!.getTask(context.run.taskId)?.source === "chat" &&
            database!.hasUserPrompt(context.run) && !context.fromAssistant
            ? { outcomes, tasks, routines, journal, messaging: assistantMessaging } : undefined,
          waits, workspace: workspaceDelegations,
          assistantTools: assistantMessaging.tools(context.run, context.historyAfterSeq, conversations, tasks,
            () => execution!.beforeDispatch(context.run),
            () => execution!.endHandoff(context.run.id),
            id => !privacy.hidden(id) && context.readThreadHistory?.(id) === 0),
          channelTools: channels.tools(context.run),
        }),
        onConversationReleased: (conversationId) => tasks.drainQueued(conversationId),
        isTrackedTask: (task) => tasks.isTrackedTask(task),
        enqueueChatPrompt: (conversation, description, options) => tasks.createTask({
          agentId: conversation.agentId, conversationId: conversation.id, title: conversation.title, description, autoStart: true, source: "chat",
        }, { ...options, deferStart: true }),
      });
      conversations = new ConversationService(database, agents, execution, journal);
      mail = new PeerMail(database,workspaceHosts,artifacts,mailReader(agents));
      peers = new WorkspaceChannels(database,workspaceHosts,channels,conversations,mail,artifacts);
      channels.remote = peers;
      tasks = new TaskEngine(database, journal, conversations, outcomes, assistantMessaging, channels);
      workspaceDelegations = new WorkspaceDelegations(database, journal, conversations, tasks, assistantMessaging, artifacts, workspaceHosts, mail);
      mail.onReady=(route,body,bound,data)=>route.scope.startsWith("room:")
        ? peers.accept(route.peer,{...data,bound,thread:route.scope.slice(5),agentId:route.target,prompt:body.id,content:body.content})
        : workspaceDelegations.acceptMail(route.peer,route.scope.slice(5),route.target,body,bound,data);
      waits = new BackgroundWaits(database, journal, assistantMessaging, tasks, workspaceDelegations, integrations);
      await mcp.listen();
      phase("runners");
      if (options.dotMcp) {
        if (localDebug || dot) throw Error("Dot MCP requires an authenticated daemon and a dedicated listener");
        dot = createDotBridge(files.dataDir, options.dotMcp);
      }
      if (!dot && !localDebug) {
        worker = loadWorker(files.dataDir);
        if (worker?.mesh && worker.mesh.workspace !== workspaceHosts.connectorDirectory().workspace) updateDot();
        workspaceHosts.dotPeer = shareDot(workspaceHosts, () => worker, updateDot, () => dot);
      }
      if (worker) bindPersonalDot(worker);
      else if (dot) {
        wireDotIdentityCallbacks(dot);
        dotId = dot.bind(database, agents, conversations, journal, channels, assistantMessaging, artifacts);
      }
      if(dot) dot.tasks=tasks;
      workspaceDelegations.dot=()=>dot;
      tasks.reconcileStartup(task => task.agentId === dotId && !!task.leaseOwner && !!dot?.canResume(task.leaseOwner, task.id));
      routines = new RoutineScheduler(database, ({ agentId, outcomeId, title, prompt }) =>
        tasks.createTask({ agentId, outcomeId, title, description: prompt, autoStart: true, source: "automation" },
          { deferStart: true, outcomeActor: "scheduler" }), {
        outcomes,
        startTask: (id) => { tasks.startTask(id); },
        onUpdated: (routine) => publishResource("routine_updated", { routine }),
        onDispatchError: (error) => app.log.error({ err: error }, "Could not start a committed routine task"),
      });
      const dockerCommands = new Set(["docker", ...acpProviders.flatMap(({ docker }) =>
        docker?.dockerCommand ? [docker.dockerCommand] : [])]);
      const reconcile = Promise.all([...dockerCommands].map((dockerCommand) =>
        new DockerSandboxExecutor({ dockerCommand }).reconcileContainers(signal).catch((error: unknown) =>
          !signal.aborted && app.log.warn({ err: error, dockerCommand }, "Could not reconcile Docker sandbox containers"))));
      const started = performance.now();
      await Promise.race([cancelled, Promise.all([agents.initialize((profile) => {
        if (signal.aborted) return;
        app.log.info({ runnerId: profile.id, phase: "background", status: profile.status,
          diagnostic: profile.diagnostic, elapsedMs: Math.round(performance.now() - started) }, "Runner startup check completed");
        publishResource("workspace_updated", {});
      }), refreshTailscale(signal), reconcile])]);
      signal.throwIfAborted();
      phase("activation");
      for (const { id, diagnostic } of agents.listProviders()) {
        if (diagnostic === "startup_timeout") app.log.warn({ runnerId: id, phase: "initialize",
          elapsedMs: Math.round(performance.now() - started) }, "Runner startup timed out");
      }
      integrations.setHostContext({
        selfHost: () => workspaceHosts.selfInfo(),
        localBots: (): ConnectorBotInfo[] => {
          const active = listBots(false).map(({ id, name, providerId, cloudIdentity, connectorCapabilities }) => ({
            id,
            name,
            providerId,
            ...(cloudIdentity ? { cloudIdentity } : {}),
            ...(connectorCapabilities ? { connectorCapabilities } : {}),
          }));
          const knownIds = new Set(active.map((bot) => bot.id));
          for (const agentId of integrations.grantedAgentIds()) {
            if (knownIds.has(agentId) || parseWorkspaceItemId(agentId)) continue;
            const orphaned = database!.getAgent(agentId);
            if (!orphaned) continue;
            knownIds.add(agentId);
            active.push(
              orphaned.providerId === dotProviderId
                ? {
                    id: orphaned.id,
                    name: orphaned.name,
                    providerId: orphaned.providerId,
                    cloudIdentity: { source: "dot_legacy", status: "unverified", reason: "missing_identity" },
                    connectorCapabilities: [],
                  }
                : {
                    id: orphaned.id,
                    name: orphaned.name,
                    providerId: orphaned.providerId,
                    connectorCapabilities: localRunConnectorCapabilities,
                  },
            );
          }
          return active;
        },
      });
      if (!localDebug) {
        integrations.attachWorkspace(
          workspaceHosts,
          () => listBots(true).map(({ id, name, providerId, cloudIdentity, connectorCapabilities }) => ({
            id,
            name,
            providerId,
            ...(cloudIdentity ? { cloudIdentity } : {}),
            ...(connectorCapabilities ? { connectorCapabilities } : {}),
          })),
          dispatchGitHubTask,
          () => publishResource("workspace_updated", {}),
          (hostId, bot): ConnectorBotInfo => {
            const providerId = bot.providerId ?? workspaceHosts.cachedAgent(hostId, bot.id)?.providerId;
            if (providerId === dotProviderId) {
              return {
                id: workspaceItemId(hostId, bot.id),
                name: bot.name,
                providerId,
                cloudIdentity: verifyDotCloudIdentity({
                  raw: bot.cloudIdentity,
                  hostId,
                  agentId: bot.id,
                  isLocal: false,
                  verifier: dotCloudContext(false).verifier,
                }),
                connectorCapabilities: bot.connectorCapabilities ?? [],
              };
            }
            return {
              id: workspaceItemId(hostId, bot.id),
              name: bot.name,
              ...(providerId ? { providerId } : {}),
              ...(bot.connectorCapabilities ? { connectorCapabilities: bot.connectorCapabilities } : {}),
            };
          },
        );
        workspaceHosts.start();
        mail.start();
        workspaceDelegations.start();

      }
      if (options.dotMcp && dot) {
        const address = await dot.mcp.listen({ host: "127.0.0.1", port: options.dotMcp.port });
        signal.throwIfAborted();
        app.log.info({ address }, "Dot MCP listening");
      }
      if (!worker?.mesh) dot?.resumeDeliveries();
      channels.recover();
      tasks.drainQueued();
      tasks.startLeaseRecovery();
      waits.start();
      database.sqlite.exec(`CREATE TABLE IF NOT EXISTS memory_runtime_settings(
        agent TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE, revision INTEGER NOT NULL DEFAULT 1)`);
      const dreamIntervalMs = options.dreamIntervalMs ?? Number(process.env.ENTRA_DREAM_INTERVAL_MS);
      const idleMs = Number.isSafeInteger(dreamIntervalMs) && dreamIntervalMs > 0 && dreamIntervalMs <= 2_147_483_647
        ? dreamIntervalMs : dreamOnRunFinished || memoryProviders.size || allowCompact() ? 60_000 : 0;
      if (idleMs && (options.dreamProvider || baseURL || memoryProviders.size || allowCompact())) {
        const db = database;
        const jobs = idleJobs = new IdleJobScheduler(db.sqlite,allowCompact);
        db.sqlite.exec(`CREATE TABLE IF NOT EXISTS native_compactions(
          run TEXT PRIMARY KEY, state TEXT NOT NULL, turn TEXT, started INTEGER NOT NULL);
          UPDATE native_compactions SET state='interrupted' WHERE state='requested'`);
        jobs.establishBaseline();
        const unsubscribe = journal.subscribe(event => {
          if (!event.conversationId || signal.aborted) return;
          if (event.type === "run_started") { jobs.cancel(event.conversationId); compactRuns.delete(event.conversationId); summaries.get(event.conversationId)?.abort(); }
          if (!["run_finished","run_cancelled","run_failed"].includes(event.type)) return;
          const conversation = db.getConversation(event.conversationId);
          if (!conversation || privacy.hidden(conversation.id)) return;
          const agent=db.getAgent(conversation.agentId);
          if (!agent || agent.providerId===dotProviderId) return;
          if (event.type==="run_finished" && event.runId && allowCompact()) {
            const run=db.getTaskRun(event.runId);
            const metrics=run?.traceMetrics;
            if(run?.providerId==="codex-app-server" && run.sessionId && metrics && !metrics.usagePartial &&
                jobs.scheduleCompaction({conversationId:conversation.id,agentId:agent.id,throughSeq:db.latestMessageSeq(conversation.id),
                  used:metrics.contextUsed??0,window:metrics.contextWindow??0,
                  alreadyCompacted:!!run.traceSteps?.some(s=>s.label==="contextCompaction")},Date.now())) {
              compactRuns.set(conversation.id,run.id);
            }
          }
          if (agent.memoryRuntime ? !memoryProviders.has(agent.memoryRuntime.providerId)
            : !(options.dreamProvider || baseURL) || db.sqlite.prepare("SELECT 1 FROM memory_runtime_settings WHERE agent=?").get(agent.id)) return;
          jobs.register({agentId: conversation.agentId, conversationId: conversation.id, purpose: "memory",
            throughSeq: db.latestMessageSeq(conversation.id), dueAt: Date.now()+idleMs});
        });
        signal.addEventListener("abort", unsubscribe, {once:true});
        dreamTimer = setInterval(() => {
          if (signal.aborted) return;
          if(!allowCompact()) {
            for(const id of compactRuns.keys()) jobs.cancel(id,"compact");
            compactRuns.clear();
          }
          const job = jobs.claimDue(Date.now());
          if (!job) return;
          const {agentId,conversationId} = job;
          if(job.purpose==="compact"){
            const run=compactRuns.get(conversationId);
            if(!run || !allowCompact() || privacy.hidden(conversationId) || summaries.has(conversationId) ||
              !db.sqlite.prepare("INSERT OR IGNORE INTO native_compactions VALUES(?,'requested',NULL,?)").run(run,Date.now()).changes){
              compactRuns.delete(conversationId);
              jobs.finish(job);
              return;
            }
            const operation=execution!.compactIdle(run,job.throughSeq,job.signal).then(receipt=>{
              db.sqlite.prepare("UPDATE native_compactions SET state=?,turn=? WHERE run=?")
                .run(receipt?"completed":job.signal.aborted?"interrupted":"skipped",receipt?.turnId??null,run);
            },()=>{
              db.sqlite.prepare("UPDATE native_compactions SET state=? WHERE run=?").run(job.signal.aborted?"interrupted":"unconfirmed",run);
            }).finally(()=>{
              if(compactRuns.get(conversationId)===run)compactRuns.delete(conversationId);
              jobs.finish(job);
              compacting.delete(operation);
            });
            compacting.add(operation);
            return;
          }
          const runtime = db.getAgent(agentId)?.memoryRuntime;
          const adapter = runtime && memoryProviders.has(runtime.providerId);
          const revision = () => db.sqlite.prepare("SELECT revision FROM memory_runtime_settings WHERE agent=?").get(agentId)?.revision;
          const expected = revision();
          if (runtime ? !adapter : expected || !(options.dreamProvider || baseURL)) {
            jobs.cancel(conversationId,"memory");
            return;
          }
          const available = () => !job.signal.aborted && !signal.aborted && revision() === expected &&
            db.getAgent(agentId)?.providerId !== dotProviderId && db.getConversation(conversationId)?.agentId === agentId &&
            !db.getConversation(conversationId)?.activeRunId && !privacy.hidden(conversationId);
          if (!available() || dreamJobs.has(agentId)) {
            jobs.finish(job, Date.now()+idleMs);
            return;
          }
          void Promise.resolve().then(async () => {
            if (job.signal.aborted) return;
            if (!available()) throw new Error("Memory lease superseded");
            if (runtime) {
              await validateRuntimeModel(agents,runtime);
              if (!await isolationAvailable(runtime.providerId)) throw new Error("Memory isolation unavailable");
            }
            if (job.signal.aborted) return;
            if (!available()) throw new Error("Memory lease superseded");
            const backgroundProvider = runtime && adapter ? memoryProvider(runtime,job.signal,agentId,conversationId) : undefined;
            if (runtime && !backgroundProvider) throw new Error("Missing memory runtime");
            return queueDream({agentId, conversationId, userId:localUserId, trigger:"schedule", scope:"agent.private", backgroundProvider, signal: job.signal,
            range:{afterSeq:job.afterSeq,throughSeq:job.throughSeq,commit:()=>available() && jobs.finish(job)}
          }).completion;
          }).catch(error => {
            const diagnostic = isolatedDiagnosticFromError(error, job.signal.aborted);
            if (diagnostic.category !== "cancelled") {
              jobs.fail(job,Date.now(),Math.max(idleMs,60_000));
            }
            logDreamError(error, job.signal.aborted);
          });
        }, Math.min(idleMs, 5000)).unref();
      }
      const routinePollIntervalMs = options.routinePollIntervalMs ?? Number(process.env.ENTRA_ROUTINE_INTERVAL_MS ?? 60_000);
      if (Number.isSafeInteger(routinePollIntervalMs) && routinePollIntervalMs > 0 && routinePollIntervalMs <= 2_147_483_647) {
        routines.start(routinePollIntervalMs);
      }
      integrations.startGitHubStreams((id, body, digest) =>
        dispatchGitHubEvent(integrations, dispatchGitHubTask, body, digest, id));
      if (edgeRelay.getStatus().enabled) {
        edgeRelay.start(new EdgeRelayDispatcher(database, tasks, routines, options.edgeRelayTaskMap ?? readEdgeRelayTaskMap()));
      }
      phase("ready");
    } catch (error) {
      lifecycle.abort(error);
      await closeResources().catch(cause => app.log.error({err: cause}, "Startup cleanup failed"));
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  });
  app.addHook("onListen", async () => {
    if (signal.aborted) return;
    if (!localDebug) workspaceHosts.listening();
    app.log.info({phase:"listening",elapsedMs:Math.round(performance.now()-startupAt)}, "Daemon listening");
  });
  let stopping: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function stopIngress() {
    lifecycle.abort();
    return stopping ??= (async () => {
      const failures: unknown[] = [];
      for (const close of [() => mail?.stop(), () => workspaceHosts?.stop(), () => workspaceDelegations?.stop()]) {
        try { await close(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failures[0];
    })();
  }
  function closeResources() {
    return closing ??= shutdown();
  }
  // onClose observes the same promise and reports the original failure after releasing the lock.
  app.addHook("preClose", async () => stopIngress().catch(() => undefined));
  app.addHook("onClose", async () => closeResources());
  async function shutdown() {
    // Do not leave the lock or database open if one subsystem fails to stop.
    const failures: unknown[] = [];
    const stop = async (operation: () => unknown) => {
      try { await operation(); } catch (error) { failures.push(error); }
    };
    try {
      clearInterval(dreamTimer);
      messageFileStreams.clear();
      idleJobs?.stop();
      await Promise.allSettled(compacting);
      await stop(stopIngress);
      await stop(() => waits?.stop());
      await stop(() => peers?.stop());
      await stop(() => channels?.stop());
      await stop(() => login?.close());
      await stop(() => link?.stop());
      await stop(() => dot?.close());
      await stop(() => agents?.stopStartupChecks());
      await stop(() => connectors?.close());
      await stop(() => edgeRelay.stop());
      await stop(() => runnerUpdates?.close());
      await stop(() => routines?.stop());
      await stop(() => tasks?.stop());
      await Promise.all([
        stop(() => execution?.shutdown()), stop(() => localMcp?.close()),
        stop(() => tailscale.close()), stop(() => agents?.stopRunnerLogins()),
      ]);
      await Promise.allSettled(dreamJobs.values());
      try {
        if (database) skills?.flushMirrors();
      } catch (error) {
        app.log.error({ err: error }, "Could not flush skill mirrors at shutdown");
      }
      if (failures.length) throw failures[0];
    } finally {
      try {
        await stop(() => skills?.stop());
        database?.close();
      } finally {
        files.releaseDaemonLock();
      }
    }
  }

  async function authenticateRequest(request: FastifyRequest, reply: FastifyReply) {
    auth.guard(request, getPort());
    if (localDebug && !isLocalDebugRequest(request, app.server.address()))
      throw new ServiceError(403, "Local debug requires a loopback connection to this port");
    if (!request.url.startsWith("/") && request.url !== "*") throw new ServiceError(400, "Invalid request path");
    const path = requestPath(request.url);
    if (path === "/api/connectors" || path.startsWith("/api/connectors/")) reply.header("Cache-Control", "no-store");
    const route = request.routeOptions.url ?? "";
    if ((route === redeemPairingPath || route === redeemWorkspacePath) && request.method === "POST") {
      reply.header("Cache-Control", "no-store");
      pairingAttempts.check(request.ip, reply);
      pairingAttempts.record(request.ip);
      return;
    }
    if (route === workspaceSocketPath && request.method === "GET") {
      if (localDebug) throw new ServiceError(403, "Workspace connections require authenticated daemon mode");
      return;
    }
    if ((route === authSessionPath && request.method === "POST")
      || (route === pairingIdentityPath && request.method === "GET")) return;
    if (authenticatedPath.test(path) || authenticatedPath.test(route)
      || (path === "/health" && request.method !== "GET")) {
      const token = route === "/ws" ? (request.query as { token?: unknown }).token : undefined;
      let principal = auth.authenticate(request, token);
      if (!principal && localDebug && request.headers.authorization === undefined && token === undefined) {
        // TCP Serve reaches this listener over loopback as well. Check for that forwarding before accepting anonymous requests.
        if (!await canDebugLocally(getPort())) {
          throw new ServiceError(403, "Local debug requires a port without Tailscale Serve forwarding");
        }
        principal = { kind: "admin" };
      }
      if (!principal) throw new ServiceError(401, "Local access or device token required");
      request.authPrincipal = principal;
    }
  }

  app.register(websocket, {
    options: { maxPayload: workspacePayloadLimit },
    preClose(done) {
      const server = this.websocketServer;
      // A suspended client can outlive the desktop's daemon shutdown deadline.
      for (const client of server.clients) client.terminate();
      server.close(done);
    },
  });
  // The WebSocket plugin must mark upgrades before auth can reject them. Its
  // onResponse hook uses that marker to destroy the socket after an HTTP error.
  app.after((error) => {
    if (error) throw error;
    app.addHook("onRequest", authenticateRequest);
  });
  app.register(cors, { origin: true, credentials: true });
  app.register(async (routes) => {
    registerAndroidUpdateRoutes(routes, files.dataDir, requireAdmin, ({ applicationId, versionCode }) =>
      publishResource("android_update_published", { applicationId, versionCode }));
  });
  function dispatchGitHubTask(id: string, agentId: string, title: string, description: string) {
    const agent = database!.getAgent(agentId);
    if (database!.getTask(id) || !agent || agent.status === "paused") return false;
    tasks.createTask({ agentId, title, description, source: "automation", autoStart: true }, { id, outcomeActor: "scheduler" });
    return true;
  }
  app.register(async routes => {
    registerGitHubWebhook(routes, () => connectors!, dispatchGitHubTask);
  });
  const webDir = options.webDir ?? process.env.ENTRA_WEB_DIR;
  if (webDir) {
    const root = resolve(webDir);
    const canServe = (path: string) => {
      try {
        const webRoot = realpathSync.native(root);
        let target = realpathSync.native(join(webRoot, path));
        if (statSync(target).isDirectory()) target = realpathSync.native(join(target, "index.html"));
        return containsPath(webRoot, target) && !containsPath(files.dataDir, target);
      } catch {
        return false;
      }
    };
    app.register(serveStatic, { root, allowedPath: (path, _root, request) => isWebPath(request.url) && canServe(path) });
    app.setNotFoundHandler((request, reply) => {
      const isPage = (request.method === "GET" || request.method === "HEAD")
        && isWebPath(request.url);
      if (isPage && canServe("index.html")) return reply.sendFile("index.html");
      return reply.code(404).send({ message: `Route ${request.method} ${requestPath(request.url)} not found` });
    });
  }

  app.register(async (routes) => {
    routes.addHook("preHandler", async request => {
      if (request.routeOptions.url?.startsWith("/api/approvals/:id/") &&
          privacy.hidden(database!.getApproval((request.params as {id:string}).id)?.runId))
        throw new ServiceError(404,"Approval not found");
      if (/^\/api\/(tasks|conversations|runs|artifacts)\/:id(?:\/|$)/.test(request.routeOptions.url ?? "") &&
          privacy.hidden((request.params as {id?:string}).id)) {
        // The sender can withdraw its own queued local request without reading peer work.
        const id=(request.params as {id:string}).id;
        if(request.routeOptions.url==="/api/tasks/:id/cancel" && database!.sqlite.prepare(
          `SELECT 1 FROM assistant_messages m JOIN manual_messages x ON x.id=m.id
           JOIN tasks t ON t.id=m.task_id WHERE t.status='QUEUED' AND m.task_id=?`).get(id)) return;
        throw new ServiceError(404, "Resource not found");
      }
    });
    const previewLink = createLinkPreview();
    routes.post("/api/link-preview", { bodyLimit: 8192 }, async (request, reply) => {
      requireAdmin(request);
      const { url } = parseBody(z.object({ url: z.string().max(4096).url().regex(/^https?:\/\//i) }).strict(), request.body);
      reply.header("Cache-Control", "no-store");
      return previewLink(url);
    });
    const readWebPage = createWebReader();
    routes.post("/api/web-reader", { bodyLimit: 8192 }, async (request, reply) => {
      const { url } = parseBody(z.object({ url: z.string().trim().min(1).max(4096) }).strict(), request.body);
      reply.header("Cache-Control", "no-store");
      try {
        return await readWebPage(url);
      } catch (error) {
        if (error instanceof WebReaderError) {
          return reply.code(error.statusCode).send({
            code: error.code,
            message: error.message,
            url,
            ...(error.finalUrl ? { finalUrl: error.finalUrl } : {}),
          });
        }
        throw error;
      }
    });
    const personalStatus = () => ({
      mode: worker ? "worker" : dot ? "external" : localDebug ? "debug" : "available",
      shared: !!worker?.mesh, issuer: worker?.issuer ?? options.dotMcp?.issuer, enabled: worker?.enabled,
      online: link?.online() ?? false, connected: dot?.oauth?.connected() ?? false,
      ...(dot?.subscriptions() ?? { subscribed: false }),
    });
    routes.post("/api/dot/cloudflare", (request, reply) => {
      requireAdmin(request);
      if (localDebug || dot || deploying) throw new ServiceError(409, "Dot is unavailable");
      if (login && !login.status().failed) throw new ServiceError(409, "Cloudflare 登录正在进行中");
      login = deviceLogin(workspaceHosts.connectorDirectory().workspace);
      return reply.header("Cache-Control", "no-store").send(login.status());
    });
    routes.get("/api/dot/cloudflare/:id", (request, reply) => {
      requireAdmin(request);
      if (!login || login.id !== parseBody(loginId, request.params).id ||
          login.workspace !== workspaceHosts.connectorDirectory().workspace) throw new ServiceError(404, "Login expired");
      return reply.header("Cache-Control", "no-store").send(login.status());
    });
    routes.delete("/api/dot/cloudflare/:id", async (request, reply) => {
      requireAdmin(request);
      if (login && login.id === parseBody(loginId, request.params).id) {
        const closing = login;
        login = undefined;
        await closing.close();
      }
      return reply.code(204).send();
    });
    routes.get("/api/dot/worker", (request, reply) => {
      requireAdmin(request);
      return reply.header("Cache-Control", "no-store").send(personalStatus());
    });
    routes.post("/api/dot/worker", { bodyLimit: 8192 }, async (request, reply) => {
      requireAdmin(request);
      if (localDebug || dot || deploying) throw new ServiceError(409, "Dot is already configured or unavailable");
      const scope = revision(workspaceHosts);
      const body = parseBody(z.union([deployment, loginRequest]), request.body);
      const input = "login" in body ? login?.consume(body, scope.workspace) : body;
      if (!input) throw new ServiceError(409, "Cloudflare login expired");
      deploying = true;
      try {
        const value = await deployWorker(input).catch(error => {
          if (error instanceof ServiceError) throw error;
          throw new ServiceError(502, "无法确认部署结果，请检查 Cloudflare Workers 控制台");
        });
        if (dot || scope.workspace !== workspaceHosts.connectorDirectory().workspace)
          throw new ServiceError(409, "工作区已变化，请在 Cloudflare 检查新建入口 " + value.issuer);
        updateDot({ ...value, mesh: scope });
        return reply.header("Cache-Control", "no-store").send(personalStatus());
      } finally { deploying = false; }
    });
    routes.patch("/api/dot/worker", (request, reply) => {
      requireAdmin(request);
      if (!worker || !dot) throw new ServiceError(409, "No personal Worker configured");
      const { enabled } = parseBody(z.object({ enabled: z.boolean() }).strict(), request.body);
      if (enabled !== worker.enabled) {
        updateDot({ ...worker, enabled, mesh: worker.mesh && revision(workspaceHosts, worker) });
      }
      return reply.header("Cache-Control", "no-store").send(personalStatus());
    });
    if (!localDebug || options.externalChat) {
      routes.get("/api/dot/activities", (request, reply) => {
        requireAdmin(request);
        if (!dot) throw new ServiceError(404, "Dot MCP is disabled");
        return reply.header("Cache-Control", "no-store").send(dot.activities());
      });
      routes.post("/api/dot/activities/:id/retry", async (request) => {
        requireAdmin(request);
        if (!dot) throw new ServiceError(404, "Dot MCP is disabled");
        const { id } = parseBody(z.object({ id: z.string().uuid() }), request.params);
        await dot.retryDelivery(id);
        return { ok: true };
      });
      routes.post("/api/dot/pairing", (request, reply) => {
        requireAdmin(request);
        if (!dot?.oauth) throw new ServiceError(409, "Dot OAuth is disabled");
        if (worker && !link?.online()) throw new ServiceError(409, "Worker is offline");
        return reply.header("Cache-Control", "no-store").send(dot.oauth.pairing());
      });
      routes.post("/api/dot/disconnect", (request, reply) => {
        requireAdmin(request);
        if (!dot?.oauth) throw new ServiceError(409, "Dot OAuth is disabled");
        dot.oauth.disconnect();
        return reply.code(204).send();
      });
    }
    routes.get("/api/connectors", (request) => {
      requireAdmin(request);
      return connectors!.settings();
    });
    routes.post("/api/connectors/accounts/:id/join", async (request) => {
      requireAdmin(request);
      if (!connectors!.peers) throw new ServiceError(409, "Workspace unavailable");
      await connectors!.peers.join(parseBody(loginId, request.params).id);
      return connectors!.settings();
    });
    routes.post("/api/connectors/accounts/:id/leave", (request) => {
      requireAdmin(request);
      if (!connectors!.peers) throw new ServiceError(409, "Workspace unavailable");
      connectors!.peers.leave(parseBody(loginId, request.params).id);
      return connectors!.settings();
    });
    routes.patch("/api/connectors/accounts/:id/hosts", (request) => {
      requireAdmin(request);
      if (!connectors!.peers) throw new ServiceError(409, "Workspace unavailable");
      const { host, blocked } = parseBody(z.object({ host: z.string().regex(/^[0-9a-f]{64}$/u), blocked: z.boolean() }).strict(), request.body);
      connectors!.peers.setBlocked(parseBody(loginId, request.params).id, host, blocked);
      return connectors!.settings();
    });
    routes.get("/api/connectors/activity", (request) => {
      requireAdmin(request);
      return { entries: connectors!.recentActivity() };
    });
    routes.get("/api/connectors/mobile", () => {
      const settings = connectors!.settings();
      const deliveries = settings.github?.deliveries ?? [];
      const hostBotNames = new Map(
        (settings.connectorHosts ?? []).flatMap((host) => host.bots.map((bot) => [bot.id, bot.name] as const)),
      );
      return {
        accounts: settings.accounts.map(({ id, kind, label, nickname, canWrite, needsSignIn }) => ({
          id, kind, label, ...(nickname ? { nickname } : {}), canWrite, needsSignIn,
        })),
        grants: settings.grants.map((grant) => ({
          connectionId: grant.connectionId,
          agentId: grant.agentId,
          agentName: database!.getAgent(grant.agentId)?.name ?? hostBotNames.get(grant.agentId) ?? grant.agentId,
          access: grant.access,
          ...(grant.autoApproveWrites ? { autoApproveWrites: true } : {}),
          repositories: grant.repositories,
          ...(grant.writeRepositories ? { writeRepositories: grant.writeRepositories } : {}),
          ...(grant.githubMobile ? { githubMobile: grant.githubMobile } : {}),
          ...(grant.githubIdentity ? { githubIdentity: grant.githubIdentity } : {}),
          mobileRevocable: grant.githubMobile === "manage",
        })),
        nativeDisabled: settings.nativeDisabled,
        nativeAsk: settings.nativeAsk ?? [],
        github: {
          deliveries: deliveries.map((d) => ({ ...d, status: database!.getTask(d.taskId)?.status })),
          rulesCount: settings.github?.rules.length ?? 0,
        },
        connectorHosts: (settings.connectorHosts ?? []).map(({ id, name, accounts, blocked }) => ({
          id, name, accounts, blocked,
        })),
      };
    });
    // Paired devices can only inspect and reduce grants explicitly shared by an administrator.
    routes.get("/api/connectors/github/mobile", () => {
      const deliveries = connectors!.settings().github!.deliveries;
      return { grants: connectors!.mobileGrants().map(grant => ({
        ...grant, name: database!.getAgent(grant.agentId)?.name ?? grant.agentId,
        events: deliveries.filter(d => d.agentId === grant.agentId && d.connectionId === grant.connectionId)
          .map(d => ({ ...d, status: database!.getTask(d.taskId)?.status })),
      })) };
    });
    routes.post("/api/connectors/github/mobile/revoke", (request, reply) => {
      const { connectionId, agentId, repository } = parseBody(ConnectorGrantSchema.pick({ connectionId: true, agentId: true })
        .extend({ repository: ConnectorRepositorySchema }).strict(), request.body);
      connectors!.removeMobileRepository(connectionId, agentId, repository);
      return reply.code(204).send();
    });
    routes.get("/api/connectors/github/:id/repositories", (request) => {
      requireAdmin(request);
      const { id } = parseBody(loginId, request.params);
      const { page, q } = parseBody(z.object({ page: z.coerce.number().int().min(1).max(10000).default(1),
        q: ConnectorRepositorySchema.or(z.string().max(100).regex(/^[a-z0-9_.-]+$/iu)).optional() }).strict(), request.query);
      return connectors!.repositories(id, page, AbortSignal.timeout(20_000), q);
    });
    const resolveConnectorBotCapabilities = (connectionId: string, agentId: string): ConnectorKind[] => {
      if (!parseWorkspaceItemId(agentId)) {
        const agent = database!.getAgent(agentId);
        if (!agent) throw new ServiceError(404, "Bot not found on this host.");
        return agent.providerId === dotProviderId && agent.id !== dotId ? [] : agentConnectorCapabilities(agent);
      }
      const remoteBot = connectors!.peers?.findBot(connectionId, agentId);
      if (!remoteBot) throw new ServiceError(404, "Bot not found on this host.");
      return remoteBot.connectorCapabilities ?? (remoteBot.providerId === dotProviderId ? [] : localRunConnectorCapabilities);
    };
    routes.post("/api/connectors/github/rules", (request, reply) => {
      requireAdmin(request);
      const rule = parseBody(GitHubRuleSchema, request.body);
      const capabilities = resolveConnectorBotCapabilities(rule.connectionId, rule.agentId);
      if (!capabilities.includes("github")) throw new ServiceError(400, "This Bot does not have GitHub tool capability.");
      return reply.code(201).send(connectors!.addRule(rule));
    });
    routes.delete("/api/connectors/github/rules/:id", (request, reply) => {
      requireAdmin(request);
      connectors!.removeRule(parseBody(loginId, request.params).id);
      return reply.code(204).send();
    });
    routes.post("/api/connectors/github/token", async (request, reply) => {
      requireAdmin(request);
      const { token, write } = parseBody(z.object({
        token: z.string().trim().max(512).regex(/^github_pat_[a-z\d_]+$/iu), write: z.boolean().default(false),
      }).strict(), request.body);
      return reply.code(201).send(await connectors!.connect("github", { access: token }, write, AbortSignal.timeout(20_000)));
    });
    routes.patch("/api/connectors/oauth/:kind", (request) => {
      requireAdmin(request);
      const { kind } = parseBody(z.object({ kind: ConnectorKindSchema }), request.params);
      connectors!.setApplication(kind, parseBody(OAuthApplicationSchema, request.body));
      return connectors!.settings();
    });
    routes.delete("/api/connectors/oauth/:kind", (request, reply) => {
      requireAdmin(request);
      const { kind } = parseBody(z.object({ kind: ConnectorKindSchema }), request.params);
      connectors!.clearApplication(kind);
      return reply.code(204).send();
    });
    routes.post("/api/connectors/logins", async (request, reply) => {
      requireAdmin(request);
      const { kind, write, nickname, target } = parseBody(z.object({
        kind: ConnectorKindSchema, write: z.boolean().default(false), nickname: ConnectorNicknameSchema.optional(),
        target: z.union([z.literal("new"), z.string().uuid()]).optional(),
      }).strict(), request.body);
      return reply.code(201).send(await connectors!.begin(kind, write, { nickname, target }));
    });
    const loginId = z.object({ id: z.string().uuid() });
    routes.get("/api/connectors/logins/:id", (request) => {
      requireAdmin(request);
      return connectors!.login(parseBody(loginId, request.params).id);
    });
    routes.delete("/api/connectors/logins/:id", (request) => {
      requireAdmin(request);
      return connectors!.abortLogin(parseBody(loginId, request.params).id);
    });
    routes.patch("/api/connectors/accounts/:id", (request) => {
      requireAdmin(request);
      const { nickname } = parseBody(z.object({ nickname: ConnectorNicknameSchema.nullable() }).strict(), request.body);
      connectors!.rename(parseBody(loginId, request.params).id, nickname ?? undefined);
      return connectors!.settings();
    });
    routes.delete("/api/connectors/accounts/:id", async (request, reply) => {
      requireAdmin(request);
      await connectors!.disconnect(parseBody(loginId, request.params).id);
      return reply.code(204).send();
    });
    routes.patch("/api/connectors/grants", (request) => {
      requireAdmin(request);
      const grant = parseBody(ConnectorGrantSchema, request.body);
      const capabilities = resolveConnectorBotCapabilities(grant.connectionId, grant.agentId);
      connectors!.setGrant(grant, capabilities);
      return connectors!.settings();
    });
    routes.post("/api/connectors/grants/revoke", (request) => {
      requireAdmin(request);
      const { connectionId, agentId } = parseBody(ConnectorGrantSchema.pick({ connectionId: true, agentId: true }), request.body);
      connectors!.removeGrant(connectionId, agentId);
      return connectors!.settings();
    });
    routes.delete("/api/connectors/grants/:connectionId/:agentId", (request) => {
      requireAdmin(request);
      const { connectionId, agentId } = parseBody(ConnectorGrantSchema.pick({ connectionId: true, agentId: true }), request.params);
      connectors!.removeGrant(connectionId, agentId);
      return connectors!.settings();
    });
    const modes: Record<ManagedRunnerId, RunnerPermissionMode[]> = {
      "codex-app-server": ["auto", "workspace", "read-only", "full"],
      "grok-acp": ["auto", "ask", "allow"],
      "opencode-acp": ["auto", "ask", "allow"],
      "antigravity-acp": ["auto", "sandbox", "allow"],
    };
    const permissionSettings = (id: ManagedRunnerId) => ({
      mode: connectors!.permissionMode(id), options: modes[id],
    });
    routes.get("/api/providers/:id/permissions", (request, reply) => {
      requireAdmin(request);
      const { id } = parseBody(idParams.extend({ id: ManagedRunnerIdSchema }), request.params);
      reply.header("Cache-Control", "no-store");
      return permissionSettings(id);
    });
    routes.patch("/api/providers/:id/permissions", (request) => {
      requireAdmin(request);
      const { id } = parseBody(idParams.extend({ id: ManagedRunnerIdSchema }), request.params);
      const { mode } = parseBody(z.object({ mode: RunnerPermissionModeSchema }).strict(), request.body);
      if (!modes[id].includes(mode)) throw new ServiceError(400, "Unsupported runtime permission mode");
      if (execution?.hasActiveProviderRuns(id)) throw new ServiceError(409, "Finish active turns before changing runtime permissions.");
      connectors!.setPermissionMode(id, mode);
      return permissionSettings(id);
    });
    const agyApproval = "/api/providers/antigravity-acp/auto-approval";
    routes.get(agyApproval, (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return { enabled: connectors!.antigravityAuto() };
    });
    routes.patch(agyApproval, (request) => {
      requireAdmin(request);
      const { enabled } = parseBody(z.object({ enabled: z.boolean() }).strict(), request.body);
      if (execution?.hasActiveProviderRuns("antigravity-acp")) {
        throw new ServiceError(409, "Finish active Antigravity turns before changing automatic approval.");
      }
      connectors!.setAntigravityAuto(enabled);
      return { enabled };
    });
    routes.patch("/api/connectors/runtimes/:id", (request) => {
      requireAdmin(request);
      const { id } = parseBody(z.object({ id: ConnectorRuntimeSchema }), request.params);
      const { disabled, ask } = parseBody(z.object({ disabled: z.boolean(), ask: z.boolean().optional() }).strict(), request.body);
      if (connectors!.runtimeDisabled(id) !== disabled || (ask !== undefined && connectors!.runtimeAsks(id) !== ask)) {
        if (execution?.hasActiveProviderRuns(id)) throw new ServiceError(409, "Finish this runtime's active turns before changing its connector setting.");
        connectors!.setRuntime(id, disabled, ask);
      }
      return connectors!.settings();
    });
    registerWorkspaceRoutes(routes, {
      hosts: () => workspaceHosts, delegations: () => workspaceDelegations, requireAdmin,
      pairDevice: (endpoint) => pairing.createSession({ tailnetEndpoint: endpoint }).pairing,
      requireAuthenticatedMode() {
        if (localDebug) throw new ServiceError(409, "Restart ENTRA in authenticated mode to pair workspace hosts");
      },
      async endpoint() {
        const endpoint = await workspaceHosts.embeddedPairingEndpoint() ?? await workspaceEndpoint();
        if (!endpoint) throw new ServiceError(409, "Enable Tailscale TCP Serve or enter the host address");
        return endpoint;
      },
    });
    routes.get("/api/runtime/capabilities", () => ({
      schemaVersion: 41, privateSubmission: true, messageUnits: 8000,
      nativeActionGate: "permission-callback", unattendedNativeActions: "not-intercepted",
      unmountedMcp: "no-managed-tools",
    }));
    routes.get("/health", () => ({ ok: true, status: "ok", version: serverPackage.version }));
    routes.post(authSessionPath, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { token } = parseBody(establishSessionBody, request.body);
      return reply.header("Set-Cookie", auth.establishSession(request, token)).code(204).send();
    });
    routes.get(pairingIdentityPath, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { nonce } = parseBody(identityQuery, request.query);
      return pairing.signChallenge(nonce);
    });
    routes.post("/api/pairing/sessions", async (request, reply) => {
      requireAdmin(request);
      const input = parseBody(createPairingBody, request.body === undefined ? {} : request.body);
      let { tailnetEndpoint } = input;
      if (tailnetEndpoint === undefined) {
        tailnetEndpoint = await workspaceHosts.embeddedPairingEndpoint();
        if (!tailnetEndpoint) {
          const { tailnetIp, magicDns, port, serveTcpActive } = await refreshTailscale();
          if (serveTcpActive !== true) {
            throw new ServiceError(409, "Tailscale TCP Serve must be active or a tailnetEndpoint must be provided");
          }
          const host = tailnetIp ?? magicDns;
          if (!host) throw new ServiceError(503, "Tailscale endpoint unavailable. Provide a tailnetEndpoint to pair.");
          tailnetEndpoint = formatAuthority(host, port);
        }
      }
      return reply.header("Cache-Control", "no-store").code(201).send(pairing.createSession({ ...input, tailnetEndpoint }));
    });
    routes.post(redeemPairingPath, { bodyLimit: 4096 }, async (request, reply) => {
      pairingFailures.check(request.ip, reply);
      const parsed = redeemPairingBody.safeParse(request.body);
      if (!parsed.success) {
        if (parsed.error.issues.some(({ path }) => path[0] === "pairCode")) {
          pairingFailures.record(request.ip);
          throw new InvalidPairingCodeError();
        }
        throw invalidBody(parsed.error);
      }
      try {
        const redeemed = pairing.redeemSession(parsed.data);
        await workspaceHosts.shareMobileDevice(database?.getDevice(redeemed.device.id), true);
        await deviceChanged(redeemed.device.id);
        return redeemed;
      } catch (error) {
        if (error instanceof InvalidPairingCodeError) pairingFailures.record(request.ip);
        throw error;
      }
    });
    routes.get("/api/devices", () => ({
      devices: [...pairing.listDevices().filter(({ id }) => !workspaceHosts.controlsDevice(id)), ...workspaceHosts.mobileDevices()],
    }));
    async function revokeDevice(id: string) {
      workspaceHosts.clearDeviceUsageCache(id);
      const meshDevice = await workspaceHosts.revokeMobileDevice(id);
      const device = !meshDevice || database?.getDevice(id) ? pairing.revokeDevice(id) : meshDevice;
      await deviceChanged(id);
      return device;
    }
    routes.delete("/api/devices/current", async (request) => {
      const principal = request.authPrincipal;
      if (principal?.kind !== "device") throw new ServiceError(403, "A paired device token is required");
      return { device: await revokeDevice(principal.deviceId) };
    });
    routes.delete<{ Params: { id: string } }>("/api/devices/:id", async (request) => {
      requireAdmin(request);
      return { device: await revokeDevice(request.params.id) };
    });
    routes.get("/api/network/tailscale", async () => {
      const status = await refreshTailscale();
      const embedded = await workspaceHosts.embeddedPairingEndpoint();
      if (!embedded && workspaceHosts.embeddedWaitingFor) {
        return { ...status, embedded: true, installed: true, running: false, serveTcpActive: false,
          tailnetIp: null, magicDns: null, waitingFor: workspaceHosts.embeddedWaitingFor };
      }
      if (embedded) {
        const host = new URL(embedded).hostname;
        return {
          ...status, installed: true, running: true, serveTcpActive: true, embedded: true,
          tailnetIp: isTailscaleHostname(host) ? null : host, magicDns: isTailscaleHostname(host) ? host : null,
        };
      }
      return { ...status, ...(localDebug ? { localDebug: true } : {}) };
    });
    routes.get("/api/network/edge-relay", () => edgeRelay.getStatus());
    routes.post("/api/network/tailscale/serve", async (request, reply) => {
      requireAdmin(request);
      if (localDebug) throw new ServiceError(409, "Tailscale Serve requires an authenticated workspace");
      const result = await tailscale.enableTcpServe(getPort());
      if (result.active) await refreshTailscale();
      return reply.code(result.active ? 200 : 502).send(result);
    });

    routes.get("/api/providers", () => ({ providers: agents.listProviders() }));
    routes.get("/api/providers/updates", async (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return { updates: await runnerUpdates.snapshot() };
    });
    routes.post("/api/providers/:id/install", (request, reply) => {
      requireAdmin(request);
      const { id } = parseBody(idParams.extend({ id: ManagedRunnerIdSchema }), request.params);
      parseBody(emptyBody, request.body);
      void runnerUpdates.start(id).catch((error: unknown) => app.log.warn({
        runnerId: id, reason: error instanceof ServiceError ? error.message : "Installation failed",
      }, "Runner installation failed"));
      return reply.header("Cache-Control", "no-store").code(202).send({ accepted: true });
    });
    routes.get("/api/providers/:id/quota", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { id } = parseBody(idParams.extend({ id: QuotaProviderSchema }), request.params);
      return RunnerQuotaSchema.parse(await agents.readRunnerQuota(id));
    });
    routes.get("/api/providers/:id/models", async (request, reply) => {
      const { id } = parseBody(idParams, request.params);
      reply.header("Cache-Control", "no-store");
      return { models: await agents.listProviderModels(id) };
    });
    routes.get("/api/providers/local-auth", (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return { providerIds: agents.listRunnerAuthImports() };
    });
    routes.post("/api/providers/:id/import", async (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { provider: await agents.importRunnerAuth(id) };
    });
    routes.post("/api/providers/:id/check", async (request) => {
      requireAdmin(request);
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return { provider: await agents.checkRunner(id) };
    });
    routes.patch("/api/providers/:id/executable", async (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      const { id } = parseBody(idParams, request.params);
      const body = parseBody(runnerExecutableBody, request.body);
      if ("command" in body) return { provider: await agents.configureRunnerExecutable(id, body.command) };
      const managed = ManagedRunnerIdSchema.safeParse(id);
      if (!managed.success) throw new ServiceError(422, "Automatic installation is unavailable for this runner.");
      return { provider: await runnerUpdates.start(managed.data) };
    });
    routes.route({
      method: ["GET", "POST", "DELETE"],
      url: "/api/providers/:id/login",
      handler(request, reply) {
        requireAdmin(request);
        reply.header("Cache-Control", "no-store");
        const { id } = parseBody(idParams, request.params);
        if (request.method === "POST" && request.body && Object.hasOwn(request.body, "attemptId")) {
          const { attemptId, code } = parseBody(z.object({
            attemptId: z.string().uuid(), code: z.string().trim().min(1).max(2048).regex(/^[A-Za-z0-9._~+\/=-]+$/u),
          }).strict(), request.body);
          return agents.submitRunnerLogin(id, attemptId, code);
        }
        parseBody(emptyBody, request.body);
        if (request.method === "POST") return agents.startRunnerLogin(id);
        if (request.method === "DELETE") return agents.cancelRunnerLogin(id);
        return agents.runnerLogin(id);
      },
    });
    routes.get("/api/conversations/:id/notifications", request => {
      const { id } = z.object({id:z.string().min(1)}).parse(request.params);
      if (privacy.hidden(id)) throw new ServiceError(404,"Conversation unavailable");
      const items = database!.sqlite.prepare(`SELECT n.message_id AS messageId,n.intent,n.version,m.seq
        FROM message_notifications n JOIN messages m ON m.id=n.message_id
        WHERE m.conversation_id=? AND n.read_at IS NULL ORDER BY m.seq DESC LIMIT 100`).all(id);
      return {items};
    });
    routes.post("/api/conversations/:id/notifications/delivery", request=>{
      const {id}=parseBody(idParams,request.params);
      if(privacy.hidden(id))throw new ServiceError(404,"Conversation unavailable");
      const actor=request.authPrincipal?.kind==="device"?request.authPrincipal.deviceId:"user";
      return deliveryDecision(database!.sqlite,id,actor,parseBody(deliveryInput,request.body));
    });
    routes.post("/api/conversations/:id/notifications/read", request => {
      const { id } = z.object({id:z.string().min(1)}).parse(request.params);
      const { messageId } = z.object({messageId:z.string().min(1).max(256)}).strict().parse(request.body);
      if (privacy.hidden(id) || database!.getMessage(messageId)?.conversationId !== id)
        throw new ServiceError(404,"Message unavailable");
      return journal.commit(append => {
        const db = database!.sqlite;
        const now = new Date().toISOString();
        const changed = db.prepare(`UPDATE message_notifications SET read_at=?,version=version+1
          WHERE read_at IS NULL AND message_id IN (
            SELECT id FROM messages WHERE conversation_id=? AND seq<=(
              SELECT m.seq FROM messages m JOIN message_notifications n ON n.message_id=m.id
              WHERE m.id=? AND m.conversation_id=?
            )
          )`).run(now,id,messageId,id);
        const item = db.prepare("SELECT version,read_at AS readAt FROM message_notifications WHERE message_id=?").get(messageId);
        if (!item) throw new ServiceError(404,"Notification unavailable");
        if (changed.changes) append({id:randomUUID(),type:"workspace_updated",conversationId:id,
          payload:{ notification:{messageId,...item} },createdAt:now});
        return item;
      });
    });
    routes.get("/api/conversations/:id/usage", (request, reply) => {
      const { id } = parseBody(idParams, request.params);
      if (!database!.getConversation(id)) throw new ServiceError(404, "Conversation unavailable.");
      reply.header("Cache-Control", "no-store");
      return database!.conversationUsage(id);
    });
    routes.post("/api/conversations/usage", (request, reply) => {
      const { ids } = parseBody(z.object({ ids: z.array(WorkspaceItemIdSchema).min(1).max(100) }).strict(), request.body);
      const unique = [...new Set(ids)];
      const allowed: string[] = [];
      const unavailableConversationIds: string[] = [];
      for (const id of unique) {
        if (privacy.hidden(id) || !database!.getConversation(id)) unavailableConversationIds.push(id);
        else allowed.push(id);
      }
      reply.header("Cache-Control", "no-store");
      return { usages: database!.conversationUsages(allowed), unavailableConversationIds };
    });
    routes.get("/api/usage", (request) => {
      const { days } = parseBody(usageQuery, request.query);
      const end = new Date();
      end.setUTCHours(24, 0, 0, 0);
      const start = new Date(end.getTime() - Number(days) * 86400000);
      return { from: start.toISOString().slice(0, 10), until: end.toISOString().slice(0, 10),
        background: nativeMemory.usage(start.getTime(),end.getTime(),id=>privacy.hidden(id)),
        usage: database!.listDailyTokenUsage(start.toISOString(), end.toISOString(), privacy.hiddenMessageSources()) };
    });
    routes.get("/api/agents", () => ({ agents: listBots() }));
    // Older desktop bookmarks contained only a record ID. Resolve the owning agent without returning other records.
    routes.get("/api/agent-links/:section/:id", (request) => {
      const { id, section } = parseBody(idParams.extend({ section: z.enum(["memory", "dream", "skills"]) }), request.params);
      const { agentId } = parseBody(agentIdObject.partial(), request.query);
      let owner: string | undefined;
      if (section === "dream") owner = dream.findRunAgent(localUserId, id);
      else {
        const registered = database!.listAgents();
        const preferred = registered.find((a) => a.id === agentId);
        const candidates = preferred ? [preferred, ...registered.filter((a) => a.id !== preferred.id)] : registered;
        if (section === "memory") {
          const item = database!.getMemory(id);
          if (item) owner = candidates.find((a) => memoryContextFor(item, a.id))?.id;
        } else {
          const item = database!.getSkill(id);
          if (item) owner = candidates.find((a) => canAccessSkill(item, a))?.id;
        }
      }
      if (!owner) throw new ServiceError(404, "Record was not found");
      return { agentId: owner };
    });
    async function validateMemoryRuntime(runtime: z.infer<typeof ConversationRuntimeSchema>) {
      if (!memoryProviders.has(runtime.providerId)) throw new ServiceError(409,"Isolated background execution is unavailable for this runtime");
      await validateRuntimeModel(agents,runtime);
      if (!await isolationAvailable(runtime.providerId)) throw new ServiceError(409,"Isolated background execution is unavailable for this runtime");
    }
    function createAgentWithGreeting({ greetingLanguage, ...input }: z.output<typeof createAgentBody>, append: AppendEvent) {
      if (isGrayAvatarTint(input.avatarDesign?.tint)) throw new ServiceError(400, "Gray is reserved for offline Bots.");
      const agent = agents.createAgent(input);
      if (input.memoryRuntime !== undefined) database!.sqlite.prepare("INSERT INTO memory_runtime_settings(agent) VALUES(?)").run(agent.id);
      if (workspaceHosts.shared) append({ id: randomUUID(), type: "workspace_updated", payload: {}, createdAt: agent.createdAt });
      if (!greetingLanguage) return { agent: decorateAgent(agent, false) };
      const conversation = conversations.createConversation(agent.id, agent.name);
      const message = database!.upsertMessage({
        id: randomUUID(), conversationId: conversation.id, role: "assistant", createdAt: conversation.createdAt,
        content: greetingLanguage === "en" ? "Hi! What can I help you with?" : "你好！有什么我可以帮你的吗？",
      });
      append({ id: randomUUID(), conversationId: conversation.id, type: "message_added", payload: { message },
        createdAt: message.createdAt });
      return { agent: decorateAgent(agent, false), conversation, thread: database!.getThread(conversation.id) };
    }

    routes.post("/api/agents", async (request, reply) => {
      const input = parseBody(createAgentBody, request.body);
      if (input.avatarDesign && !input.modelName) {
        throw new ServiceError(400, "An explicit model is required");
      }
      await validateRuntimeModel(agents, input);
      if (input.workspaceRuntime) await validateRuntimeModel(agents, input.workspaceRuntime);
      if (input.memoryRuntime) await validateMemoryRuntime(input.memoryRuntime);
      return reply.code(201).send(journal.commit((append) => createAgentWithGreeting(input, append)));
    });

    routes.post("/api/agents/workspace-create", async (request, reply) => {
      requireAdmin(request);
      const { requestId, ...input } = parseBody(workspaceAgentCreationBody, request.body);
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      function replay() {
        const receipt = database!.getWorkspaceAgentCreation(requestId);
        if (!receipt) return;
        if (receipt.fingerprint !== fingerprint) throw new ServiceError(409, "This creation request belongs to a different draft");
        const conversation = receipt.conversation_id && database!.getConversation(receipt.conversation_id);
        if (!conversation) throw new ServiceError(410, "The Bot's main chat was removed");
        return { agent: decorateAgent(agents.getAgent(conversation.agentId), false), conversation, thread: database!.getThread(conversation.id) };
      }
      const existing = replay();
      if (existing) return existing;
      await validateRuntimeModel(agents, input);
      if (input.workspaceRuntime) await validateRuntimeModel(agents, input.workspaceRuntime);
      if (input.memoryRuntime) await validateMemoryRuntime(input.memoryRuntime);
      const result = journal.commit((append) => {
        // Another attempt may have committed while the target runtime was listing its models.
        const existing = replay();
        if (existing) return { created: existing, status: 200 };
        const created = createAgentWithGreeting(input, append);
        database!.recordWorkspaceAgentCreation(requestId, fingerprint, created.conversation!.id);
        return { created, status: 201 };
      });
      return reply.code(result.status).send(result.created);
    });

    routes.patch("/api/agents/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      return { agent: decorateAgent(agents.updateAgentProfile(id, parseBody(updateAgentProfileBody, request.body)), false) };
    });

    routes.get("/api/agents/:id/instructions", (request, reply) => {
      requireAdmin(request);
      const { id } = parseBody(idParams, request.params);
      reply.header("Cache-Control", "no-store");
      if (agents.getAgent(id).providerId === dotProviderId) throw new ServiceError(409, "Dot manages its own instructions");
      return loadAgentInstructions(agents.getWorkspacePath(agents.getAgent(id)));
    });

    routes.patch("/api/agents/:id/instructions", { bodyLimit: 6 * maxAgentInstructionsBytes + 1024 }, (request) => {
      requireAdmin(request);
      const { id } = parseBody(idParams, request.params);
      const { content, expectedVersion } = parseBody(updateAgentInstructionsBody, request.body);
      if (agents.getAgent(id).providerId === dotProviderId) throw new ServiceError(409, "Dot manages its own instructions");
      return saveAgentInstructions(agents.getWorkspacePath(agents.getAgent(id)), content, expectedVersion);
    });

    routes.get("/api/memory-runtimes", async (request, reply) => {
      requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      const models = [];
      let readyCount = 0;
      let isolationBlocked = false;
      const unavailable: Record<string,string> = {};
      if (nativeEnabled) unavailable["antigravity-acp"] = "isolation_unavailable";
      for (const providerId of memoryProviders) {
        const status = database!.getProvider(providerId)?.status;
        if (providerId === dotProviderId || status !== "ready") {
          if (nativeEnabled) unavailable[providerId] = status === "auth_required" ? "auth_required" : "runtime_unavailable";
          continue;
        }
        readyCount++;
        if (!await isolationAvailable(providerId)) {
          unavailable[providerId] = "isolation_unavailable";
          isolationBlocked = true;
          continue;
        }
        for (const model of await agents.listProviderModels(providerId).catch(()=>[])) {
          models.push({
            providerId,
            modelName: model.id,
            name: model.name,
            reasoningEfforts: model.reasoningEfforts ?? [],
            ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
            ...(model.free ? { free: true } : {}),
          });
        }
      }
      if (models.length) return Object.keys(unavailable).length ? { models, unavailable } : { models };
      const reason = !memoryProviders.size ? "unsupported_platform"
        : !readyCount ? unavailable["codex-app-server"] ?? "runtime_unavailable"
        : isolationBlocked ? "isolation_unavailable"
        : "no_models";
      return Object.keys(unavailable).length ? { models, reason, unavailable } : { models, reason };
    });
    routes.patch("/api/agents/:id/memory-runtime", async request => {
      requireAdmin(request);
      const { id } = parseBody(idParams,request.params);
      const {runtime} = parseBody(z.object({runtime:ConversationRuntimeSchema.nullable()}).strict(),request.body);
      if (runtime) await validateMemoryRuntime(runtime);
      return journal.commit(append => {
        const agent = agents.setMemoryRuntime(id,runtime);
        database!.sqlite.prepare(`INSERT INTO memory_runtime_settings(agent) VALUES(?)
          ON CONFLICT(agent) DO UPDATE SET revision=revision+1`).run(id);
        idleJobs?.resetMemoryBaseline(id);
        for (const [thread,controller] of summaries) if (database!.getConversation(thread)?.agentId === id) controller.abort();
        append({id:randomUUID(),type:"workspace_updated",payload:{},createdAt:agent.updatedAt});
        return { agent: decorateAgent(agent, false) };
      });
    });

    routes.patch("/api/agents/:id/workspace-runtime", async (request) => {
      const { id } = parseBody(idParams, request.params);
      const runtime = parseBody(ConversationRuntimeSchema, request.body);
      await validateRuntimeModel(agents, runtime);
      return journal.commit((append) => {
        const agent = agents.setWorkspaceRuntime(id, runtime);
        append({ id: randomUUID(), type: "workspace_updated", payload: {}, createdAt: agent.updatedAt });
        return { agent: decorateAgent(agent, false) };
      });
    });

    routes.patch("/api/agents/:id/provider", async (request) => {
      const { id } = parseBody(idParams, request.params);
      const input = parseBody(createAgentBody.pick({ providerId: true, modelName: true, reasoningEffort: true }).strict(), request.body);
      await validateRuntimeModel(agents, input);
      return { agent: decorateAgent(execution!.switchAgentProvider(id, input.providerId,
        input.modelName === undefined ? undefined : input), false) };
    });

    const visibleWakeChain = (chain: string) => !privacy.hidden(chain) && !database!.sqlite
      .prepare("SELECT dispatch_id FROM automatic_dispatches WHERE causal_chain_id=?")
      .all(chain).some(row => privacy.hidden(String(row.dispatch_id)));
    const wakeSummary = (limit?:number) => {
      const result = tasks.automaticWakes(limit);
      const paused=result.paused.filter(row=>visibleWakeChain(String(row.chain))).map(row=>{
        const db=database!.sqlite;
        const summary=db.prepare(`SELECT t.title FROM automatic_dispatches d JOIN tasks t ON d.dispatch_id=t.id
          WHERE d.causal_chain_id=? AND d.cycle=? AND d.claimed=0 AND t.status='QUEUED' ORDER BY d.rowid LIMIT 8`)
          .all(row.chain,row.cycle).map(r=>String(r.title).slice(0,120));
        const history=db.prepare(`SELECT d.cycle,t.title,t.status FROM automatic_dispatches d JOIN tasks t ON d.dispatch_id=t.id
          WHERE d.causal_chain_id=? AND d.claimed=1 ORDER BY d.rowid DESC LIMIT 128`).all(row.chain)
          .map(r=>[r.cycle,String(r.title).slice(0,120),r.status].join(" · "));
        return {...row,summary,history};
      });
      const late=database!.sqlite.prepare(`SELECT d.causal_chain_id,d.cycle,d.dispatch_id,d.parent_event_id
        FROM automatic_dispatches d JOIN wake_cycles c ON c.chain=d.causal_chain_id
        WHERE d.paused=1 AND d.claimed=0 AND d.cycle<c.cycle ORDER BY d.rowid DESC LIMIT 128`).all()
        .filter(r=>visibleWakeChain(String(r.causal_chain_id)) && !privacy.hidden(String(r.parent_event_id)))
        .map(r=>({cycle:r.cycle,event:r.dispatch_id,parent:r.parent_event_id}));
      return {...result,paused,...(late.length ? {late} : {})};
    };
    // The same authenticated owner and paired-device boundary as task actions.
    routes.get("/api/automatic-wakes", () => wakeSummary());
    routes.post("/api/automatic-wakes", request => {
      const {limit} = parseBody(WakeSettingsSchema,request.body);
      return wakeSummary(limit);
    });
    routes.post("/api/automatic-wakes/control", request => {
      const input = parseBody(WakeControlSchema,request.body);
      if (!visibleWakeChain(input.chain)) throw new ServiceError(409,"Stale automatic chain control");
      return tasks.controlWake(input.chain,input.cycle,input.action,input.requestId);
    });

    routes.get("/api/tasks", (request) => {
      const { view, status, ...filter } = parseBody(taskQuery, request.query);
      if (status === "FOR_REVIEW") {
        const pending = view === "tracked" ? tasks.listTasks(filter).filter(task => task.reviewPending) : [];
        return { tasks: privacy.visibleTasks(pending) };
      }
      return { tasks: privacy.visibleTasks(tasks.listTasks({ ...filter, status }, view)) };
    });
    routes.post("/api/tasks/:id/check-action",async request=>{
      const {id}=parseBody(idParams,request.params);
      const {actionId,version}=parseBody(z.object({actionId:z.string().uuid(),version:z.number().int().positive()}).strict(),request.body);
      const action=database!.getExternalAction(actionId);
      if (!action?.taskId || privacy.hidden(action.taskId) || !tasks.taskExecutions(id).some(item=>item.id===action.taskId))
        throw new ServiceError(404,"Action unavailable");
      return checkExternalAction(database!,connectors!,action.id,version);
    });
    routes.get("/api/tasks/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      const task = tasks.taskSummary(id);
      const work = tasks.taskExecutions(id);
      const messages = assistantMessaging.taskMessages(task);
      const externalActions = work.filter(item=>!privacy.hidden(item.id)).flatMap(item=>
        database!.listExternalActions(item.id).filter(row=>row.idempotencyKey.startsWith("connector:")).map(actionSummary));
      return { task, externalActions, peerUsage: workspaceDelegations.usageFor(id, key=>privacy.hidden(key)), usage: taskLedger(database!, id, runId => privacy.hidden(runId)), input: messages.input, dispatch: messages.dispatch, reports: messages.reports,
        sourceTaskId: database!.taskSource(id), dependsOn: database!.taskDependencies(id),
        workspaceTitle: task.conversationId ? database!.getConversation(task.conversationId)?.title : undefined,
        canUpdate: tasks.isTrackedTask(task) && assistantMessaging.canUpdateTask(task),
        waitingForWorkspaceInput: task.status === "WAITING_USER" && tasks.taskActionTarget(id).status !== "WAITING_USER",
        updates: work.slice(1).map(({ id, description, status, createdAt }) => ({
          id, description, status, createdAt, kind: requirementKind(description), ...messages.update(id),
        })),
        progress: work.flatMap(({ id }) => {
          const run = database!.listTaskRuns(id).at(-1);
          if (!run) return [];
          return database!.runSteps(run).filter(step => step.kind === "thinking" && /^plan-\d+$/.test(step.id) &&
            (step.status === "running" || step.status === "completed")).map(step => step.label);
        }),
        results: work.flatMap(({ id, status }) => {
          const result = tasks.taskResult(id, { fullText: true });
          return result ? [{ ...result, status }] : [];
        }) };
    });
    routes.post("/api/tasks", (request, reply) => {
      const outcomeActor = request.authPrincipal?.kind === "device" ? request.authPrincipal.deviceId : "user";
      const task = tasks.createTask(parseBody(createTaskBody, request.body), { outcomeActor });
      return reply.code(201).send({ task });
    });
    routes.post("/api/tasks/:id/updates", (request, reply) => {
      const { id } = parseBody(idParams, request.params);
      const { requestId, message } = parseBody(taskUpdateBody, request.body);
      const task = tasks.taskSummary(id);
      if (!tasks.isTrackedTask(task)) throw new ServiceError(404, "Tracked task not found");
      return reply.code(202).send(assistantMessaging.addTaskUpdate(task, requestId, message, tasks));
    });
    routes.post("/api/tasks/:id/start", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      const task = tasks.startTask(tasks.taskActionTarget(id).id);
      return { task: task.id === id ? task : tasks.taskSummary(id) };
    });
    function continueHandoff(id: string) {
      const pending = database!.sqlite.prepare(`SELECT p.run_id FROM parent_requests p
        JOIN business_tasks b ON b.id=p.task_id AND b.revision=p.revision
        WHERE p.task_id=? AND p.resumed IS NULL AND b.status IN ('WAITING_USER','WAITING_EXTERNAL')`).get(id);
      if (!pending) return;
      // The provider has already ended this run. Resume through the same scoped
      // supplement path as a user update, preserving the original handoff.
      assistantMessaging.addTaskUpdate(tasks.getTask(id), "resume:"+pending.run_id,
        "Resume this assignment. Check whether the blocker is resolved. Ask again if a decision is still needed.", tasks);
      return tasks.taskSummary(id);
    }
    routes.post("/api/tasks/:id/retry", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      const task = continueHandoff(id) ?? tasks.retryTask(tasks.taskActionTarget(id).id);
      return { task: task.id === id ? task : tasks.taskSummary(id) };
    });
    routes.post("/api/tasks/:id/cancel", async (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      const task=await tasks.cancelTrackedTask(id);
      return { task: privacy.hidden(id) ? { id, status:task.status } : task };
    });
    routes.post("/api/tasks/:id/resume", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      const task = continueHandoff(id) ?? tasks.resumeTask(tasks.taskActionTarget(id).id);
      return { task: task.id === id ? task : tasks.taskSummary(id) };
    });
    routes.get("/api/tasks/:id/events", (request) => {
      const { id } = parseBody(idParams, request.params);
      const { runId, compact } = parseBody(z.object({ runId: z.string().optional(), compact: z.literal("1").optional() }), request.query);
      const events = tasks.getTaskEvents(id).filter(privacy.visible);
      const selected = runId ? events.filter(event => event.runId === runId) : events;
      return { events: compact ? selected.map(processEvent) : selected };
    });

    function skillForAgent<T extends Skill>(skill: T, agent?: Agent): T {
      if (!agent) return skill;
      return {
        ...skill,
        installedAgentIds: skill.installedAgentIds.filter((id) => id === agent.id),
        metrics: skill.scope === "agent.private" ? skill.metrics : database!.getAgentSkillMetrics(skill.id, agent.id),
        sourceTaskId: skill.sourceTaskId && database!.getTask(skill.sourceTaskId)?.agentId !== agent.id ? null : skill.sourceTaskId,
      };
    }
    const skillParams = idParams.extend({ agentId: requiredText.optional() });
    const requireVisibleSkill = (id: string, agentId: string) => {
      const agent = agents.getAgent(agentId);
      if (!canAccessSkill(skills.getSkill(id), agent)) throw new ServiceError(404, "Skill was not found");
      return agent;
    };
    const skillContext = (params: unknown) => {
      const { id, agentId } = parseBody(skillParams, params);
      return { id, agent: agentId ? requireVisibleSkill(id, agentId) : undefined };
    };
    routes.get("/api/skills", (request) => ({ skills: skills.listSkills(parseBody(skillQuery, request.query)) }));
    routes.get("/api/agents/:agentId/skills", (request) => {
      const agent = agents.getAgent(parseBody(agentIdObject, request.params).agentId);
      return { skills: skills.listAgentSkills(agent).map((skill) => skillForAgent(skill, agent)) };
    });
    for (const root of ["/api/skills", "/api/agents/:agentId/skills"]) {
      routes.post(root, (request, reply) => {
        const { agentId } = parseBody(agentIdObject.partial(), request.params);
        const agent = agentId ? agents.getAgent(agentId) : undefined;
        const input = parseBody(createSkillBody, request.body);
        if (agent && !canAccessSkill(input, agent)) throw new ServiceError(403, "The skill is outside this agent's scope");
        if (agent && input.sourceTaskId && database!.getTask(input.sourceTaskId)?.agentId !== agent.id) {
          throw new ServiceError(404, "Source task was not found for this agent");
        }
        const { expectedVersion } = parseBody(skillVersionQuery, request.query);
        const skill = skills.createOrUpdateSkill(input, expectedVersion === undefined ? undefined : Number(expectedVersion));
        return reply.code(201).send({ skill: skillForAgent(skill, agent) });
      });
      routes.post(root + "/:id/validate", (request) => {
        const { id, agent } = skillContext(request.params);
        const result = skills.validateSkill(id, parseBody(validateSkillBody, request.body));
        return { ...result, skill: skillForAgent(result.skill, agent),
          details: result.details.join("; ") || (result.passed ? "Validated" : "Validation failed") };
      });
      routes.get(root + "/:id/versions", (request) => {
        const { id } = skillContext(request.params);
        return { versions: skills.listVersions(id) };
      });
    }
    for (const method of ["POST", "DELETE"] as const) {
      routes.route({ method, url: "/api/agents/:agentId/skills/:id/installation", handler(request) {
        const { id, agentId } = parseBody(skillParams.required(), request.params);
        const agent = requireVisibleSkill(id, agentId);
        parseBody(emptyBody, request.body);
        const skill = method === "POST" ? skills.installSkill(id, agent.id) : skills.uninstallSkill(id, agent.id);
        return { skill: skillForAgent(skill, agent) };
      } });
    }
    routes.post("/api/skills/:id/install", (request) => {
      const { id } = parseBody(idParams, request.params);
      const { agentId } = parseBody(agentIdObject, request.body);
      return { skill: skills.installSkill(id, agentId) };
    });
    routes.delete("/api/skills/:id/installations/:agentId", (request) => {
      const { id, agentId } = parseBody(idParams.extend({ agentId: requiredText }), request.params);
      return { skill: skills.uninstallSkill(id, agentId) };
    });

    routes.get("/api/outcomes", (request) => {
      const { agentId } = parseBody(agentIdObject.partial(), request.query);
      return { outcomes: outcomes.listOutcomes(undefined, agentId) };
    });
    routes.post("/api/outcomes", (request, reply) => {
      const outcome = outcomes.createOutcome(parseBody(createOutcomeBody, request.body));
      return reply.code(201).send({ outcome });
    });
    routes.patch("/api/outcomes/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      const input = parseBody(updateOutcomeBody, request.body);
      const actor = request.authPrincipal?.kind === "device" ? request.authPrincipal.deviceId : "user";
      return { outcome: outcomes.updateOutcome(id, { ...input, actor }) };
    });
    routes.get("/api/routines", (request) => {
      const { agentId } = parseBody(agentIdObject.partial(), request.query);
      return { routines: routines.listRoutines(agentId) };
    });
    routes.get("/api/routines/:id/runs", (request) => {
      const { id } = parseBody(idParams, request.params);
      const { limit } = parseBody(z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).strict(), request.query);
      return { runs: routines.listRunTasks(id, limit).map((task) => ({ task, result: tasks.taskResult(task.id) })) };
    });
    routes.post("/api/routines", (request, reply) => {
      const routine = routines.createRoutine(parseBody(createRoutineBody, request.body));
      return reply.code(201).send({ routine });
    });
    routes.patch("/api/routines/:id", (request) => {
      const { id } = parseBody(idParams, request.params);
      return { routine: routines.updateRoutine(id, parseBody(updateRoutineBody, request.body)) };
    });
    routes.post("/api/routines/:id/trigger", (request) => {
      const { id } = parseBody(idParams, request.params);
      parseBody(emptyBody, request.body);
      return routines.triggerRoutine(id);
    });

    routes.get("/api/memories", (request) => {
      const { agentId, q, ...filter } = parseBody(memoryQuery, request.query);
      const matches = memoryContexts(agentId).flatMap((context) => q
        ? memories.searchMemories(context, q, filter)
        : memories.listMemories(context, filter));
      const unique = [...new Map(matches.map((memory) => [memory.id, memory])).values()];
      if (!q) unique.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
      return { memories: unique };
    });
    routes.post("/api/memories", (request, reply) => {
      const { agentId, ...input } = parseBody(createMemoryBody, request.body);
      const context = memoryContextFor(input, agentId);
      if (!context) throw new MemoryAccessError("Memory scope or owner is outside the caller's access");
      for (const { messageId, transcriptId } of input.sources ?? []) {
        const message = messageId == null ? undefined : database!.getMessage(messageId);
        if (messageId != null && !message) {
          throw new ServiceError(400, `Memory source message ${messageId} was not found`);
        }
        if (agentId && (database!.getConversation(transcriptId)?.agentId !== agentId ||
            (message && message.conversationId !== transcriptId))) {
          throw new ServiceError(404, "Source transcript was not found for this agent");
        }
      }
      const memory = mutateMemory(() => memories.createMemory(context, input));
      return reply.code(201).send({ memory });
    });
    routes.patch<{ Params: { id: string } }>("/api/memories/:id", (request) => {
      const { id } = request.params;
      const { expectedVersion, agentId, ...input } = parseBody(updateMemoryBody, request.body);
      const context = writableMemoryContext(id, agentId);
      return { memory: mutateMemory(() => memories.updateMemory(context, id, expectedVersion, input)) };
    });
    routes.delete<{ Params: { id: string } }>("/api/memories/:id", (request) => {
      const { id } = request.params;
      const { expectedVersion, agentId } = parseBody(deleteMemoryQuery, request.query);
      const context = writableMemoryContext(id, agentId);
      mutateMemory(() => memories.deleteMemory(context, id, Number(expectedVersion)));
      return { deleted: true };
    });
    routes.get("/api/dream/runs", () => ({
      runs: agents.listAgents().flatMap(({ id: agentId }) => dream.listRuns({ userId: localUserId, agentId }))
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
    }));
    routes.get("/api/agents/:agentId/dream/runs", (request) => {
      const { agentId } = parseBody(agentIdObject, request.params);
      agents.getAgent(agentId);
      return { runs: dream.listRuns({ userId: localUserId, agentId }) };
    });
    async function triggerDream(request: FastifyRequest, reply: FastifyReply, agentId: string | undefined,
      { conversationId, trigger = "manual", background }: z.output<typeof triggerDreamBody>, scope?: MemoryLocation["scope"]) {
      const conversation = conversationId === undefined ? undefined : database?.getConversation(conversationId);
      if (conversationId !== undefined && !conversation) throw new ServiceError(404, "Conversation was not found");
      const targetAgentId = agentId ?? conversation?.agentId ?? conversations.listConversations()[0]?.agentId
        ?? agents.listAgents()[0]?.id;
      if (!targetAgentId) throw new ServiceError(404, "No agent is registered");
      const agent = agents.getAgent(targetAgentId);
      if (conversation && (conversation.agentId !== agent.id || (conversation.projectId ?? null) !== (agent.projectId ?? null))) {
        throw new ServiceError(403, "The agent does not have access to this conversation");
      }
      if (scope && !memories.authorizedOwners({ userId: localUserId, agentId: agent.id }).some((owner) => owner.scope === scope)) {
        throw new MemoryAccessError("Memory scope is outside this agent's access");
      }
      const { run, completion } = queueDream({ userId: localUserId, agentId: agent.id, conversationId, trigger, scope });
      if (background) {
        void completion.catch(logDreamError);
        return reply.code(202).send({ run });
      }
      try {
        return { run: await completion };
      } catch (error) {
        const diagnostic = isolatedDiagnosticFromError(error);
        request.log.warn({ diagnostic }, "Dream run failed");
        throw new ServiceError(502, "Dream run consolidation failed");
      }
    }
    routes.post("/api/dream/trigger", (request, reply) => {
      const body = parseBody(triggerDreamBody, request.body === undefined ? {} : request.body);
      return triggerDream(request, reply, body.agentId, body);
    });
    routes.post("/api/agents/:agentId/dream/runs", (request, reply) => {
      const { agentId } = parseBody(agentIdObject, request.params);
      const body = parseBody(agentDreamBody, request.body === undefined ? {} : request.body);
      return triggerDream(request, reply, agentId, body, body.scope);
    });

    routes.get("/api/agents/:agentId/artifacts", (request) => {
      const { agentId } = parseBody(agentIdObject, request.params);
      if (!database!.getAgent(agentId)) throw new ServiceError(404, "Agent was not found");
      const artifacts = database!.listAgentArtifacts(agentId).filter(file=>!privacy.hidden(file.id));
      // Keep the original filename for downloads. Number duplicates from oldest to newest.
      const names = new Set(artifacts.map(file => file.name));
      const counts = new Map<string, number>();
      const listed = artifacts.reverse().map(file => {
        if (!file.mimeType.startsWith("image/")) return file;
        const { name } = file;
        let index = counts.get(name) ?? 0;
        if (!index) {
          counts.set(name, 1);
          return file;
        }
        const dot = name.lastIndexOf(".");
        const stem = dot > 0 ? name.slice(0, dot) : name;
        const extension = dot > 0 ? name.slice(dot) : "";
        let displayName: string;
        do { displayName = `${stem} (${++index})${extension}`; } while (names.has(displayName));
        counts.set(name, index);
        names.add(displayName);
        return { ...file, displayName };
      });
      return { artifacts: listed.reverse() };
    });
    routes.get<{ Querystring: { cursor?: string; replies?: string; previews?: string; threads?: string; attachmentLimits?: string } }>(
      "/api/conversations", ({ query }) => {
        if (query.attachmentLimits === "1") return { maxChatAttachments };
        // Keep dedicated routine transcripts accessible through /routines/:id/runs.
        // A mixed historical thread must remain discoverable.
        const internal = new Set(database!.sqlite.prepare(`SELECT conversation_id FROM turns
          GROUP BY conversation_id HAVING min(source='automation')=1 AND NOT EXISTS (
            SELECT 1 FROM approvals a JOIN runs r ON r.id=a.run_id JOIN turns t ON t.id=r.turn_id
            WHERE t.conversation_id=turns.conversation_id)`).all().map(row=>row.conversation_id));
        return {
          conversations: conversations.listConversations().filter(c=>!internal.has(c.id) && !privacy.hidden(c.id)),
          ...(query.threads === "1" ? { threads: database!.listThreads().filter(t=>!internal.has(t.id) && !privacy.hidden(t.id)), waitingConversationIds: tasks.workspacesWaitingForInput().filter(id=>!privacy.hidden(id)) } : {}),
          ...(query.replies === "1" ? {
            notifications: conversationNotifications(database!.sqlite, id => !internal.has(id) && !privacy.hidden(id)),
            replySeqs: Object.fromEntries(Object.entries(database!.latestAssistantReplies(privacy.hiddenMessageSources())).filter(([id])=>!privacy.hidden(id))) } : {}),
          ...(query.previews === "1" ? { previews: Object.fromEntries(Object.entries(database!.latestConversationPreviews(privacy.hiddenMessageSources())).filter(([id])=>!privacy.hidden(id))) } : {}),
          ...(query.cursor === "1" ? journal.snapshot() : {}),
        };
      },
    );
    routes.post("/api/conversations", (request, reply) => {
      const { agentId, title, ensureMain } = parseBody(createConversationBody, request.body);
      // The roster can reach a client before the conversation index.
      const existing = ensureMain ? database!.defaultConversation(agentId) : undefined;
      const conversation = existing ?? conversations.createConversation(agentId, title);
      return reply.code(201).send({ conversation, thread: database!.getThread(conversation.id) });
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/side-threads", async (request, reply) => {
      const { title, branchMessageId, runtime } = parseBody(z.object({
        title: conversationName,
        branchMessageId: requiredText.optional(),
        runtime: ConversationRuntimeSchema.nullable().optional(),
      }).strict(), request.body);
      const { draftId } = parseBody(z.object({ draftId: z.string().uuid().optional() }), request.query);
      // Query parameters let older hosts continue accepting the strict side-thread body.
      const id = draftId && !branchMessageId
        ? "draft-" + createHash("sha256").update(JSON.stringify([request.params.id, draftId])).digest("hex")
        : undefined;
      const replay = () => {
        const existing = id && database!.getConversation(id);
        if (!existing) return;
        const thread = database!.getThread(existing.id);
        if (thread?.parentThreadId !== request.params.id || existing.title !== title.trim() ||
            (runtime !== undefined && !sameConversationRuntime(existing.runtimeOverride, runtime))) {
          throw new ServiceError(409, "This workspace draft was already used");
        }
        return { conversation: existing, thread };
      };
      const existing = replay();
      if (existing) return reply.send(existing);
      if (runtime) await validateRuntimeModel(agents, runtime);
      const replayed = replay();
      if (replayed) return reply.send(replayed);
      return reply.code(201).send(conversations.createSideThread(request.params.id, title, branchMessageId, {
        id, ...(runtime !== undefined ? { runtimeOverride: runtime } : {}),
      }));
    });
    routes.patch("/api/conversations/:id/runtime", async (request) => {
      const { id } = parseBody(idParams, request.params);
      const { runtime } = parseBody(z.object({ runtime: ConversationRuntimeSchema.nullable() }).strict(), request.body);
      if (runtime) await validateRuntimeModel(agents, runtime);
      return { conversation: execution!.switchConversationRuntime(id, runtime) };
    });
    routes.patch<{ Params: { id: string } }>("/api/conversations/:id/archive", (request) => {
      const changes = parseBody(z.object({ archived: z.boolean().optional(), autoArchive: z.boolean().optional() }).strict()
        .refine(({ archived, autoArchive }) => archived !== undefined || autoArchive !== undefined, "An archive change is required"), request.body);
      return { thread: conversations.setThreadArchive(request.params.id, changes) };
    });

    routes.post<{Params:{task:string}}>("/api/workspace/deliveries/:task/verify", request=>{
      requireAdmin(request);
      const {params,body}=request;
      const input=parseBody(z.object({outcome:z.enum(["completed","not_executed"]),evidence:z.string().trim().min(1).max(4000)}).strict(),body);
      return {task:tasks.verifyDelivery(params.task,input.outcome,input.evidence)};
    });
    routes.post<{Params:{key:string}}>("/api/workspace/deliveries/:key/retry",(request,reply)=>{
      requireAdmin(request);
      mail.retry(request.params.key);
      return reply.code(204).send();
    });
    routes.get("/api/workspace/deliveries", request=>{
      requireAdmin(request);
      return {deliveries: mail.status(),notices:mail.notices(),outbox:mail.outbox()};
    });
    routes.get<{ Querystring: { previews?: string } }>("/api/channels", ({ query, headers }) =>
      peers.index(query.previews === "1", headers["x-entra-receipt"] === "1"));
    routes.post("/api/channels/:id/notifications/delivery", request => {
      const { id } = parseBody(idParams, request.params);
      const input = parseBody(deliveryInput, request.body);
      const remote = peers.remote(id, "POST", "/notifications/delivery", input);
      if (remote) return remote;
      if (database!.getChannel(id)?.archivedAt) return { decision: "stale" };
      const actor = request.authPrincipal?.kind === "device" ? request.authPrincipal.deviceId : "user";
      return deliveryDecision(database!.sqlite, id, actor, input, new Date(), "channel");
    });
    routes.post("/api/channels/:id/notifications/read", request => {
      const { id } = parseBody(idParams, request.params);
      const input = parseBody(z.object({ messageId: z.string().min(1).max(200) }).strict(), request.body);
      const remote = peers.remote(id, "POST", "/notifications/read", input);
      if (remote) return remote;
      const message = database!.getChannelMessage(input.messageId);
      if (message?.channelId !== id) throw new ServiceError(404, "Message unavailable");
      return journal.commit(append => {
        const now = new Date().toISOString();
        const updated = database!.sqlite.prepare(`UPDATE channel_notifications SET read_at=?,version=version+1
          WHERE read_at IS NULL AND message_id IN (SELECT id FROM channel_messages WHERE channel_id=? AND seq<=?)`)
          .run(now, id, message.seq);
        if (updated.changes) append({ id: randomUUID(), type: "workspace_updated", createdAt: now, payload: {} });
        return { read: true };
      });
    });
    routes.post("/api/channels", async (request, reply) => {
      const input = parseBody(channelBody,request.body);
      await peers.resolve(input.memberIds);
      return reply.code(201).send({channel:channels.create(input,conversations)});
    });
    routes.get<{ Params: { id: string }; Querystring: { before?: string } }>("/api/channels/:id", ({ params, query }) => {
      const { before } = parseBody(z.object({ before: z.coerce.number().int().positive().optional() }).strict(), query);
      return peers.remote(params.id, "GET", before ? "?before=" + before : "") ?? channels.read(params.id, before);
    });
    routes.patch<{ Params: { id: string } }>("/api/channels/:id", async (request) => {
      const input = parseBody(channelUpdate,request.body);
      const remote = peers.remote(request.params.id, "PATCH", "", input);
      if (remote) return remote;
      const previous = database!.getChannel(request.params.id);
      await peers.resolve(input.memberIds?.filter(id=>!previous?.memberIds.includes(id)));
      return { channel: channels.update(request.params.id,input,conversations) };
    });
    routes.post<{ Params: { id: string } }>("/api/channels/:id/retry",async({params,body},reply)=>{
      const input=parseBody(z.object({agentId:z.string().min(1).max(193),prompt:z.string().uuid()}).strict(),body);
      const remote = peers.remote(params.id, "POST", "/retry", input);
      if (remote) await remote;
      else channels.retryMember(params.id,input.prompt,input.agentId);
      return reply.code(204).send();
    });
    routes.post<{ Params: { id: string } }>("/api/channels/:id/stop",async({params},reply)=>{
      await (peers.remote(params.id, "POST", "/stop") ?? channels.cancel(params.id));
      return reply.code(204).send();
    });
    routes.post<{ Params: { id: string } }>("/api/channels/:id/continue", async ({ params, body }, reply) => {
      const input = parseBody(z.object({ root: z.string().uuid().optional() }).strict().default({}), body ?? {});
      const remote = peers.remote(params.id, "POST", "/continue", input);
      return reply.code(200).send(remote ? await remote : channels.continueDiscussion(params.id, input.root));
    });
    routes.post<{ Params: { id: string } }>("/api/channels/:id/messages", { bodyLimit: maxChatRequestBytes }, async (request, reply) => {
      const input = parseBody(channelMessageBody, request.body);
      const remote = peers.remote(request.params.id, "POST", "/messages", request.body, input);
      return reply.code(202).send(remote ? await remote : channels.send(request.params.id, input));
    });
    // Recover older Grok failures without changing saved conversations or replaying a prompt.
    const previousGrokFailures = new Map<string, boolean>();
    async function promptFailures(id: string, messages: { id: string; runId?: string | null }[]) {
      const failures = database!.promptFailures(id);
      if (!Object.values(failures).includes("internal") || database!.getProvider("grok-acp")?.isolationMode !== "host") return failures;
      for (const message of messages) {
        if (!message.runId || failures[message.id] !== "internal") continue;
        const run = database!.getTaskRun(message.runId);
        if (run?.providerId !== "grok-acp" || !run.sessionId || !run.finishedAt) continue;
        if (!previousGrokFailures.has(run.id)) {
          const session = database!.getAgentSession(run.sessionId);
          if (!session || session.providerId !== run.providerId) continue;
          const quota = await grokQuotaFailure(session.externalSessionId, Date.parse(run.startedAt), Date.parse(run.finishedAt));
          if (previousGrokFailures.size >= 256) previousGrokFailures.delete(previousGrokFailures.keys().next().value!);
          previousGrokFailures.set(run.id, quota);
        }
        if (previousGrokFailures.get(run.id)) failures[message.id] = "grok_quota";
      }
      return failures;
    }
    routes.get<{ Params: { id: string }; Querystring: { compact?: string; replyParts?: string; historyVersion?: string; limit?: string; before?: string } }>(
      "/api/conversations/:id/messages", async ({ params, query }) => {
        const messages = conversations.listMessages(params.id).flatMap(m => {
          const link = m.assistantInteraction;
          if (privacy.hidden(link?.peerConversationId) || privacy.hidden(link?.traceRunId)) return [];
          if (!privacy.hidden(m.runId)) return [m];
          // savePrompt binds the original incoming card to the private execution.
          // Keep its stable message ID, never the execution or its output.
          if (m.role !== "system" || link?.kind !== "received" || link.approvalId) return [];
          return [{ ...m, runId: null, traceSteps: [], traceMetrics: null, a2uiSurfaces: [] }];
        });
        const ids = new Set(messages.flatMap(({ assistantInteraction }) => assistantInteraction?.approvalId ?? []));
        const approvals = Array.from(ids).flatMap((id) => {
          const approval = database!.getApproval(id);
          if (!approval || privacy.hidden(approval.runId)) return [];
          return [ConversationApprovalSchema.parse(approval.status === "pending" ? approval : {
            ...approval, commandOrArgs: "", interaction: undefined,
          })];
        });
        const visibleIds = new Set(messages.map(m => m.id));
        const visibleEntries = <T>(items: Record<string, T>) =>
          Object.fromEntries(Object.entries(items).filter(([id]) => visibleIds.has(id)));
        const parts = query.replyParts === "1" ? visibleEntries(database!.listReplyParts(params.id)) : {};
        const positions = query.replyParts === "1" ? visibleEntries(database!.listReplyPositions(params.id)) : {};
        const page = query.limit === undefined ? undefined : parseBody(z.object({
          limit: z.coerce.number().int().min(1).max(30), before: z.string().uuid().optional(),
        }), query);
        const history = historyPage(messages, parts, positions, query.replyParts === "1" ? query.historyVersion : undefined, page, query.compact === "1");
        const { replyParts, replyPositions, ...result } = history;
        // Capture the journal cursor before awaiting local diagnostics so no concurrent message is skipped.
        const response = {
          ...result, ...(approvals.length && { approvals }),
          editableMessageId: conversations.latestEditableMessageId(params.id),
          ...journal.snapshot(),
        };
        if (query.replyParts !== "1") return response;
        return {
          ...response, replyParts, replyPositions,
          canReplyToParts: true, queuedPrompts: conversations.queuedChatPrompts(params.id, visibleIds),
          promptFailures: await promptFailures(params.id, messages),
        };
      },
    );
    routes.get("/api/conversations/:id/messages/:messageId/trace", (request) => {
      const { id, messageId } = parseBody(z.object({ id: requiredText, messageId: requiredText }), request.params);
      const { version } = parseBody(z.object({ version: z.string().regex(/^[a-f0-9]{64}$/u) }), request.query);
      const row = database!.getMessage(messageId);
      if (!row || row.conversationId !== id || database!.isHiddenBackgroundWaitPrompt(row.id)) throw new ServiceError(404, "Message not found");
      const { traceSteps } = MessageSchema.parse(row);
      if (traceVersion(traceSteps) !== version) throw new ServiceError(409, "Message trace changed");
      return processView(traceSteps, parseBody(processQuery, request.query));
    });
    routes.post("/api/conversations/:id/replies/:requestId/retry", (request) => {
      const { id, requestId } = parseBody(z.object({ id: requiredText, requestId: z.string().uuid() }), request.params);
      return workspaceDelegations.retryReply(id, requestId);
    });
    routes.get("/api/conversations/:id/messages/:messageId/assistant-chat", (request) => {
      const { id, messageId } = parseBody(z.object({ id: requiredText, messageId: requiredText }), request.params);
      if (database!.getMessage(messageId)?.assistantInteraction?.workspaceDelegationId) {
        return workspaceDelegations.readChat(id, messageId);
      }
      return assistantMessaging.readChat(id, messageId);
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/prompt", { bodyLimit: maxChatRequestBytes }, async (request, reply) => {
      const { content, replyToMessageId, replyToPartIndex, runId, attachments, allowFollowUp, followUpMode } = parseBody(promptBody, request.body);
      const options = { runId, followUpMode, trackWorkspaceUpdate: true, attachments: attachments.map(({ name, mimeType, bytes }) => ({ name, mimeType, content: bytes })) };
      const { id } = request.params;
      if (dot && dotId && database!.getConversation(id)?.agentId === dotId) {
        const { replyTo } = conversations.promptContext(id, replyToMessageId, replyToPartIndex);
        if (replyTo && !["user", "assistant"].includes(replyTo.message.role))
          throw new ServiceError(400, "Only direct messages can be quoted");
        const requestId = runId ?? randomUUID();
        await dot.send(id, content, requestId, options.attachments, replyTo);
        return reply.code(202).send({ requestId, message: database!.getMessage(requestId) });
      }
      const result = allowFollowUp
        ? await conversations.submitChatPrompt(id, content, replyToMessageId, replyToPartIndex, options)
        : conversations.startPromptRun(id, content, replyToMessageId, replyToPartIndex, options);
      if (request.headers["x-entra-receipt"] === "1" && runId && allowFollowUp && "runId" in result) {
        const message = database!.promptReceipt(id, result.runId, "requestId" in result ? result.requestId : undefined);
        if (message) return reply.code(202).send({ ...result, message });
      }
      return reply.code(202).send(result);
    });
    routes.post<{ Params: { id: string; messageId: string } }>(
      "/api/conversations/:id/messages/:messageId/reprocess", async (request, reply) => {
        const { content, expectedRunId } = parseBody(reprocessBody, request.body);
        const { id, messageId } = request.params;
        return reply.code(202).send(await conversations.reprocessMessage(id, messageId, expectedRunId, content));
      });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/a2ui-action", (request, reply) => {
      const action = parseBody(A2uiActionSchema, request.body);
      const conversationId = request.params.id;
      const result = journal.submit(conversationId, action, (content, sourceRunId) => {
        if (database!.getThread(conversationId)?.kind === "channel") {
          return channels.submitInterfaceAction(conversationId, sourceRunId, content);
        }
        return conversations.dispatchA2uiAction(conversationId, content, (conversation) => tasks.createTask({
          agentId: conversation.agentId, conversationId, title: conversation.title, description: content, autoStart: true, source: "chat",
        }, { deferStart: !!conversation.activeRunId }));
      });
      return reply.code(202).send({ accepted: true, ...(result.runId
        ? { runId: result.runId } : { taskId: result.taskId, queued: result.queued }) });
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/resolve-steer", async ({ params, body }) => {
      const { requestId, received } = parseBody(z.object({ requestId:z.string().uuid(), received:z.boolean() }).strict(), body);
      return execution!.resolveSteer(params.id, requestId, received);
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/withdraw-queued", async ({ params, body }) => {
      const { requestId } = parseBody(z.object({ requestId: z.string().uuid() }).strict(), body);
      return execution!.withdrawQueuedPrompt(params.id, requestId);
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/steer-queued", async ({ params, body }) => {
      const { requestId, runId } = parseBody(z.object({ requestId: z.string().uuid(), runId: z.string().uuid() }).strict(), body);
      return execution!.steerQueuedPrompt(params.id, requestId, runId);
    });
    routes.post<{ Params: { id: string } }>("/api/conversations/:id/cancel", async ({ params, body }) => {
      const { runId } = parseBody(z.object({ runId: z.string().uuid().optional() }).strict(), body ?? {});
      return { cancelled: await conversations.cancelRun(params.id, runId) };
    });
    routes.get<{ Params: { id: string }; Querystring: { summary?: string } }>("/api/runs/:id/trace", ({ params, query }) => {
      const view = parseBody(processQuery, query);
      if (view.step !== undefined || view.page !== undefined) return processView(conversations.getRunTrace(params.id).traceSteps, view);
      if (query.summary !== "1") return conversations.getRunTrace(params.id);
      const run = database!.getTaskRun(params.id);
      if (!run) throw new ServiceError(404, "Run not found");
      return { run: { id: run.id, taskId: run.taskId } };
    });
    const resolveMessageFileAccess = async (
      request: FastifyRequest,
      messageId: string,
      inline: boolean,
      openQuery?: string,
    ) => {
      requireAdmin(request);
      const message = database!.getMessage(messageId);
      const channel = database!.getChannelMessage(messageId);
      const runId = message?.runId ?? channel?.runId;
      const run = runId && database!.getTaskRun(runId);
      if (privacy.hidden(runId) || privacy.hidden(message?.conversationId)) throw new ServiceError(404, "File not found");
      if (!run || (message ? message.role !== "assistant" || message.conversationId !== run.conversationId
          : !channel?.authorAgentId || channel.authorAgentId !== run.agentId))
        throw new ServiceError(403, "Unverified file source");
      const roots = (process.env.ENTRA_MESSAGE_FILE_ROOTS ?? "").split(delimiter);
      if (!request.headers["x-entra-receipt"]) {
        const conversation = database!.getConversation(run.conversationId);
        const workspace = run.worktreePath || conversation?.workspacePath;
        if (workspace) roots.push(workspace);
        // A local, explicit preview can also reference the source repository.
        // Never infer a root from a link, a runner-writable .git file or a relay.
        if (run.worktreePath && !inline && conversation?.agentId === run.agentId) {
          const agent = database!.getAgent(run.agentId);
          if (agent && agent.workspacePath === conversation.workspacePath) {
            try {
              const source = agents.validateWorkspace(agent.workspacePath);
              if (source === agent.workspacePath) roots.push(source);
            } catch (error) {
              if (!(error instanceof ServiceError)) throw error;
            }
          }
        }
      }
      const localOpen = !inline && openQuery === "local" && !request.headers["x-entra-receipt"]
        && isLocalDebugRequest(request, app.server.address()) && (localDebug || await canDebugLocally(getPort()));
      return {
        content: message?.content ?? channel!.content,
        roots,
        localOpen,
        runId: run.id,
        conversationId: message?.conversationId,
      };
    };
    routes.post<{ Querystring: { open?: string } }>("/api/message-files", async (request,reply) => {
      const {messageId,url,inline} = parseBody(z.object({
        messageId:z.string().uuid(), url:z.string().max(4096), inline:z.boolean(),
      }).strict(),request.body);
      const access = await resolveMessageFileAccess(request, messageId, inline, request.query.open);
      const file = await readMessageFile(access.content,url,access.roots,inline,access.localOpen);
      reply.header("Cache-Control","no-store");
      if (inline) return {src:"data:"+file.mime+";base64,"+file.buffer.toString("base64")};
      // A local selection is private to this response, never a shareable artifact.
      if (file.privatePreview) return {name:file.name,mimeType:file.mime,content:file.buffer.toString("base64")};
      return artifacts.importArtifact(file.name,"file",file.buffer,file.mime,maxChatAttachmentBytes);
    });
    routes.post<{ Querystring: { open?: string } }>("/api/message-files/streams", async (request, reply) => {
      const { messageId, url } = parseBody(z.object({
        messageId: z.string().uuid(),
        url: z.string().max(4096),
      }).strict(), request.body);
      const access = await resolveMessageFileAccess(request, messageId, false, request.query.open);
      const opened = await openMessageFile(access.content, url, access.roots, false, access.localOpen);
      await opened.handle.close().catch(() => undefined);
      reply.header("Cache-Control", "no-store");
      return messageFileStreams.register({
        path: opened.path,
        dev: opened.dev,
        ino: opened.ino,
        name: opened.name,
        mimeType: opened.mime,
        sizeBytes: opened.size,
        privatePreview: opened.privatePreview,
        runId: access.runId,
        conversationId: access.conversationId,
      });
    });
    const serveMessageFileStream = async (
      request: FastifyRequest<{ Params: { id: string } }>,
      reply: FastifyReply,
    ) => {
      requireAdmin(request);
      const entry = messageFileStreams.get(request.params.id);
      if (!entry) throw new ServiceError(404, "File not found");
      if (privacy.hidden(entry.runId) || privacy.hidden(entry.conversationId)) {
        throw new ServiceError(404, "File not found");
      }
      if (entry.privatePreview) {
        const localAllowed = !request.headers["x-entra-receipt"]
          && isLocalDebugRequest(request, app.server.address())
          && (localDebug || await canDebugLocally(getPort()));
        if (!localAllowed) throw new ServiceError(403, "File access denied");
      }
      const reopened = await reopenVerifiedFile(entry);
      return sendFileHandleRange(request, reply, {
        handle: reopened.handle,
        size: reopened.size,
        mimeType: entry.mimeType,
      });
    };
    routes.get<{ Params: { id: string } }>("/api/message-files/streams/:id", { exposeHeadRoute: false }, serveMessageFileStream);
    routes.head<{ Params: { id: string } }>("/api/message-files/streams/:id", serveMessageFileStream);
    routes.delete<{ Params: { id: string } }>("/api/message-files/streams/:id", (request, reply) => {
      requireAdmin(request);
      messageFileStreams.delete(request.params.id);
      return reply.code(204).send();
    });
    const serveArtifact = (
      request: FastifyRequest<{ Params: { id: string }; Querystring: { encoding?: string } }>,
      reply: FastifyReply,
    ) => sendStoredArtifact(request, reply, files, request.params.id, request.query.encoding);
    routes.get<{ Params: { id: string }; Querystring: { encoding?: string } }>("/api/artifacts/:id", { exposeHeadRoute: false }, serveArtifact);
    routes.head<{ Params: { id: string }; Querystring: { encoding?: string } }>("/api/artifacts/:id", serveArtifact);
    routes.get<{ Params: { id: string } }>("/api/approvals/:id/memory", ({ params }, reply) => {
      reply.header("Cache-Control", "no-store");
      return conversations.getMemoryApprovalPreview(params.id);
    });
    routes.post<{ Params: { id: string } }>("/api/approvals/:id/resolve", async (request) => {
      const decision = parseBody(resolveApprovalBody, request.body);
      if (decision.rememberConnector) requireAdmin(request);
      return { approval: await conversations.resolveApproval(request.params.id, decision) };
    });

    routes.get<{ Querystring: JournalQuery }>("/ws", journalOptions, (socket, request) => {
      const principal = request.authPrincipal;
      let sockets: Set<websocket.WebSocket> | undefined;
      if (principal?.kind === "device") {
        // Revocation or token rotation can run between authentication and the handshake.
        const current = auth.authenticate(request, request.query.token);
        if (current?.kind !== "device" || current.deviceId !== principal.deviceId) return disconnectRevokedDevice(socket);
        sockets = deviceSockets.get(principal.deviceId) ?? new Set();
        sockets.add(socket);
        deviceSockets.set(principal.deviceId, sockets);
      }
      streamJournal(socket, request, journal, () => {
        if (principal?.kind === "device" && sockets) {
          sockets.delete(socket);
          if (sockets.size === 0) deviceSockets.delete(principal.deviceId);
        }
      }, undefined, privacy.visible);
    });
  });

  return app;
}

function parseBody<Output, Input>(schema: z.ZodType<Output, z.ZodTypeDef, Input>, body: unknown): Output {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidBody(parsed.error);
  return parsed.data;
}

function invalidBody(error: z.ZodError): ServiceError {
  const message = error.issues.map((issue) => [...issue.path, issue.message].join(" ")).join(", ");
  return new ServiceError(400, message);
}

function mutateMemory<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof z.ZodError) throw invalidBody(error);
    if (error instanceof MemoryVersionConflictError && error.actualVersion === undefined) {
      throw new ServiceError(404, `Memory ${error.memoryId} was not found`);
    }
    throw error;
  }
}

function requireAdmin(request: FastifyRequest): void {
  if (request.authPrincipal?.kind !== "admin") throw new ServiceError(403, "Admin credentials required");
}

function createPairingLimiter(perIp: number, global: number, message: string) {
  const counts = new Map<string, number>();
  let ends = 0;
  let total = 0;
  return {
    check(ip: string, reply: FastifyReply) {
      const now = Date.now();
      if (now >= ends) {
        counts.clear();
        total = 0;
        ends = now + pairingRateWindowMs;
      }
      if ((counts.get(ip) ?? 0) >= perIp || total >= global) {
        reply.header("Retry-After", Math.ceil((ends - now) / 1000));
        throw new ServiceError(429, message);
      }
    },
    record(ip: string) {
      counts.set(ip, (counts.get(ip) ?? 0) + 1);
      total++;
    },
  };
}

function disconnectRevokedDevice(socket: websocket.WebSocket): Promise<void> {
  if (socket.readyState === socket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      socket.terminate();
      resolve();
    }, deviceCloseTimeoutMs);
    socket.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.close(deviceRevokedCloseCode, "Device revoked");
  });
}

function sameConversationRuntime(
  left: z.infer<typeof ConversationRuntimeSchema> | null | undefined,
  right: z.infer<typeof ConversationRuntimeSchema> | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return left.providerId === right.providerId &&
    left.modelName === right.modelName &&
    (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null);
}

async function validateRuntimeModel(
  agents: AgentService,
  input: { providerId: string; modelName?: string | null; reasoningEffort?: string | null },
): Promise<void> {
  if (!input.modelName) {
    if (input.reasoningEffort) throw new ServiceError(400, "Select a model before setting reasoning effort");
    return;
  }
  const model = (await agents.listProviderModels(input.providerId)).find(({ id }) => id === input.modelName);
  if (!model) throw new ServiceError(400, "The selected model is unavailable in this runtime");
  if (input.reasoningEffort && !model.reasoningEfforts?.includes(input.reasoningEffort)) {
    throw new ServiceError(400, "The selected model does not support this reasoning effort");
  }
}
