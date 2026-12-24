import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentSchema, groupBotIdentities, workspaceItemId, WorkspaceHostIdSchema, WorkspaceHostIdentitySchema, WorkspaceHostSchema, WorkspaceInviteSchema,
  WorkspaceSelectionSchema, type Agent, type Device, type WorkspaceHost, type WorkspaceInvite,
  type WorkspaceJoinAttempt, type WorkspaceSelection,
  type WorkspaceTailnetLink,
} from "@entra/contracts";
import { verifyDotCloudIdentity, type DotCloudVerifier } from "./dot-mcp/identity.js";
import { InvalidPairingCodeError, maxPairingTtlSeconds, ServiceError, type PairingService } from "@entra/core";
import { cachedTrace, rememberPeerRead } from "./peer-history.js";
import { PeerUsageRelay } from "./peer-usage.js";
import { PeerChatCache, type DeviceRecord, type EntraDatabase } from "@entra/storage";
import type { WebSocket as ServerSocket } from "@fastify/websocket";
import type { Dispatcher } from "undici";
import { z } from "zod";
import { WorkspaceTailnetError, type WorkspaceTailnet } from "./workspace-tailnet.js";
import { connectorReply, connectorRequest } from "./connector-channel.js";
import { WorkspaceReplica, workspaceReplicaState, type MeshValue } from "./workspace-replica.js";
import {
  hostId, identityProof, isTailnetHost, provesIdentity, redeemWorkspacePath, workspaceEndpoint, workspaceFrame, workspacePayloadLimit,
  workspaceSocketPath, WorkspaceWire, readAcrossReconnect, replayable, type RpcDiagnostic, type WorkspaceCall, type IdentityProof,
} from "./workspace-wire.js";

const agentDirectory = z.array(AgentSchema).max(1000);
const directorySchema = z.object({
  hosts: z.array(WorkspaceHostSchema.extend({ agents: agentDirectory })),
  selection: WorkspaceSelectionSchema.nullable(),
});
type Directory = z.infer<typeof directorySchema>;
type HostIdentity = z.infer<typeof WorkspaceHostIdentitySchema>;
type Membership = { endpoint: string; public_key: string; name: string; embedded_tailnet: 0 | 1 };
type HostRow = {
  id: string; public_key: string; name: string; platform: WorkspaceHost["platform"];
  revoked: number; snapshot: string | null; display_name: string | null;
};
type Socket = ServerSocket | WebSocket;
type Link = { id: string; socket: Socket; wire?: WorkspaceWire; dispose?: () => void; mesh: boolean };
type ReadyLink = Link & { wire: WorkspaceWire };
function connectionTag(nonce: string) {
  return createHash("sha256").update(nonce).digest("hex").slice(0, 12);
}

type ConnectionDiagnostic = {
  connection?: string;
  stage: "rpc" | "join" | "tailnet" | "socket" | "handshake" | "directory" | "roster";
  outcome: string;
  durationMs: number;
  direction?: "inbound" | "outbound";
  closeCode?: number;
};
type GuidedJoin = { signal: AbortSignal; switchTailnet: boolean; publish(progress: Omit<WorkspaceJoinAttempt, "id">): void };
type JoinAttempt = { state: WorkspaceJoinAttempt; abort: AbortController; completion: Promise<void> };

export const redeemWorkspaceBody = z.object({
  pairCode: WorkspaceInviteSchema.shape.pairCode,
  name: WorkspaceHostIdentitySchema.shape.name,
  platform: WorkspaceHostIdentitySchema.shape.platform,
  proof: identityProof,
}).strict();
const workspaceHostRename = z.object({
  id: WorkspaceHostIdSchema,
  name: WorkspaceHostIdentitySchema.shape.name.regex(/^[^\p{Cc}]+$/u),
}).strict();
export const renameWorkspaceHostBody = workspaceHostRename.pick({ name: true });
const challengeFrame = z.object({
  type: z.literal("challenge"), nonce: z.string().uuid(), proof: identityProof,
  mesh: z.literal(1).optional(), workspaceId: WorkspaceHostIdSchema.optional(), workspaceProof: identityProof.optional(),
});
const authenticateFrame = z.object({
  type: z.literal("authenticate"), chunks: z.literal(1).optional(), proof: identityProof, mesh: z.literal(1).optional(),
});
const readyFrame = z.object({ type: z.literal("ready"), chunks: z.literal(1).optional(), mesh: z.literal(1).optional() });
const removedFrame = z.object({ type: z.literal("removed"), workspaceId: WorkspaceHostIdSchema, proof: identityProof });
const peerNonce = (nonce: string, workspaceId: string) => "workspace-peer:" + nonce + ":" + workspaceId;
const nodeNonce = (nonce: string, workspaceId?: string) => "workspace-node:" + nonce + (workspaceId ? ":" + workspaceId : "");
const redeemedHost = WorkspaceHostIdentitySchema.extend({ workspaceId: WorkspaceHostIdSchema.optional() });
type JoinStep = "identity" | "redeem";
type JoinFailure = "timeout" | "connection" | "refused" | "no_response" | "invalid_response" | "declined" | "invalid_code" | "identity_mismatch";
const joinTimeoutCodes = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const unreachable = new Set<JoinFailure>(["connection", "refused", "timeout", "no_response"]);
// Native error messages and causes can contain request details. Keep only known transport codes for logging.
const joinTransportCodes = new Set([
  ...joinTimeoutCodes, "UND_ERR_SOCKET", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);
export class WorkspaceJoinError extends ServiceError {
  readonly code: string;

  constructor(readonly stage: JoinStep, readonly reason: JoinFailure, status: number, message: string, readonly transportCode?: string) {
    super(status, `${stage === "identity" ? "Host identity check" : "Invitation redemption"} failed. ${message}`);
    this.code = `WORKSPACE_JOIN_${stage.toUpperCase()}_${reason.toUpperCase()}`;
  }
}
const inviteNonce = (code: string) => "workspace-invite:" + codeHash(code);
const codeHash = (code: string) => createHash("sha256").update(code).digest("hex");
const revokedClose = 4003;
const reconnectWindowMs = 22_000;

export class WorkspaceHosts {
  readonly id: string;
  private readonly self: HostIdentity;
  private readonly chatCache: PeerChatCache;
  private readonly peerUsage: PeerUsageRelay;
  private readonly chatReads = new Map<string, Promise<unknown>>();
  private readonly replica: WorkspaceReplica;
  private readonly inbound = new Map<string, Link>();
  private readonly outbound = new Map<string, Link>();
  private readonly sockets = new Set<ServerSocket>();
  private membership?: Membership;
  private maintenance?: ReturnType<typeof setInterval>;
  private endpointCheck?: Promise<void>;
  private readonly tailnetPings = new Map<string, Promise<WorkspaceTailnetLink | null>>();
  private nextEndpointCheck = 0;
  private syncing = new Map<Link, Promise<void>>();
  private stopped = false;
  private knownDirectory?: Directory;
  private legacyDirectoryLink?: ReadyLink;
  private refreshingOverview?: Promise<Directory>;
  private readingDirectory?: Promise<Directory>;
  private checkingTailnet?: Promise<void>;
  private tailnetWaiting?: string;
  private embeddedEndpoint?: string;
  private readonly reconnectUntil = new Map<string, number>();
  private joining = false;
  private attempt?: JoinAttempt;

  constructor(
    private readonly database: EntraDatabase,
    private readonly pairing: PairingService,
    private readonly options: {
      name?: string;
      tailnet?: WorkspaceTailnet;
      port(): number | undefined;
      endpoint(enable?: boolean): Promise<string | undefined>;
      pingTailnet(host: string): Promise<WorkspaceTailnetLink | null>;
      embeddedAddress(hostname: string | null): void;
      listAgents(): Agent[];
      dotVerifier?(): DotCloudVerifier | undefined;
      handle(call: WorkspaceCall, originHostId: string): unknown | Promise<unknown>;
      changed(): void;
      deviceChanged(id: string): Promise<void>;
      diagnostic?(entry: ConnectionDiagnostic): void;
    },
  ) {
    this.chatCache = new PeerChatCache(database.sqlite);
    this.peerUsage = new PeerUsageRelay(this.chatCache);
    this.id = pairing.fingerprint;
    const profile = database.sqlite.prepare("SELECT display_name FROM workspace_host_profile WHERE singleton = 1").get();
    this.self = {
      id: this.id, name: typeof profile?.display_name === "string" ? profile.display_name : (options.name?.trim() || hostname()).slice(0, 128),
      platform: process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "other",
    };
    const saved = database.sqlite.prepare("SELECT endpoint, public_key, name, snapshot, embedded_tailnet FROM workspace_membership WHERE singleton = 1")
      .get() as (Membership & { snapshot: string | null }) | undefined;
    this.membership = saved;
    this.replica = new WorkspaceReplica(database, this.id, saved ? hostId(saved.public_key) : this.id);
    for (const row of database.sqlite.prepare("SELECT * FROM workspace_hosts").all() as unknown as HostRow[]) {
      if (!this.replica.get("host", row.id)) this.replica.put({ kind: "host", id: row.id, publicKey: row.public_key, name: row.name,
        platform: row.platform, revoked: row.revoked !== 0 }, row.revoked === 0);
      if (row.display_name) this.replica.put({ kind: "name", id: row.id, name: row.display_name }, true);
    }
    if (saved) {
      const id = hostId(saved.public_key);
      this.replica.put({ kind: "host", id, publicKey: saved.public_key, name: saved.name, platform: "other", revoked: false }, true);
      this.replica.put({ kind: "endpoint", id, endpoint: saved.endpoint }, true);
      if (saved.snapshot) this.knownDirectory = directorySchema.parse(JSON.parse(saved.snapshot));
    }
    const selection = database.sqlite.prepare("SELECT host_id AS hostId, conversation_id AS conversationId FROM workspace_selection WHERE singleton = 1").get();
    if (selection) this.replica.put({ kind: "selection", selection: WorkspaceSelectionSchema.parse(selection) }, true);
    this.replica.put({ kind: "host", ...this.self, publicKey: pairing.serverPubKey, revoked: false }, true);
  }

  // Connector traffic stays on authenticated, direct peer links. Never send
  // credentials in the general directory, invitations or forwarded API calls.
  dotPeer?: { exchange(peer: string, data: unknown): unknown; tick(): void };
  connectorPeer?: {
    exchange(peer: string, request: unknown): unknown;
    tick(): void;
  };

  revokedConnectorHosts() {
    return new Set(this.replica.list("host").filter(v => v.revoked && v.id !== this.id).map(v => v.id));
  }

  connectorDirectory() {
    return { workspace: this.replica.id, self: this.id,
      peers: this.activeHosts().map(({ id, name }) => ({
        id, name: this.replica.get("name", id)?.name ?? name, online: !!this.link(id)?.mesh,
      })) };
  }

  async connectorCall(id: string, data: unknown) {
    const link = this.link(id);
    const workspace = this.replica.id;
    if (!link?.mesh || this.replica.get("host", id)?.revoked !== false || this.stopped) {
      throw new ServiceError(503, "Workspace peer offline");
    }
    const request = connectorRequest(this.pairing, id, data);
    const result = await link.wire.call({ hostId: id, action: "connector_sync", data: request.message });
    if (this.stopped || this.link(id) !== link || workspace !== this.replica.id ||
      this.replica.get("host", id)?.revoked !== false) throw new ServiceError(403, "Peer changed");
    return request.open(result);
  }

  get shared(): boolean {
    return this.activeHosts().length > 0;
  }

  start(): void {
    if (this.maintenance) return;
    this.maintain();
    this.maintenance = setInterval(() => this.maintain(), 2_000).unref();
  }

  listening(): void {
    if (this.shared) void this.publishEndpoint().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.attempt?.abort.abort();
    clearInterval(this.maintenance);
    this.closeLinks();
    for (const socket of this.sockets) socket.terminate();
    await this.attempt?.completion;
    await this.options.tailnet?.close();
  }

  invite(endpoint: string): WorkspaceInvite {
    if (this.joining) throw new ServiceError(409, "A workspace join is already in progress");
    const pairCode = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + maxPairingTtlSeconds * 1000).toISOString();
    const invite = WorkspaceInviteSchema.parse({
      kind: "entra-workspace", version: 1, endpoint: workspaceEndpoint(endpoint), name: this.self.name,
      expiresAt, pairCode, serverPubKey: this.pairing.serverPubKey,
    });
    this.database.transaction(() => {
      this.database.sqlite.prepare("DELETE FROM workspace_invites WHERE expires_at <= ?").run(new Date().toISOString());
      this.database.sqlite.prepare("INSERT INTO workspace_invites (code_hash, expires_at) VALUES (?, ?)")
        .run(codeHash(pairCode), expiresAt);
    });
    if (this.replica.put({ kind: "endpoint", id: this.id, endpoint: invite.endpoint })) this.changedAndSync();
    return invite;
  }

  redeem({ pairCode, name, platform, proof }: z.infer<typeof redeemWorkspaceBody>) {
    if (this.joining || !provesIdentity(proof, inviteNonce(pairCode))) throw new InvalidPairingCodeError();
    const id = hostId(proof.serverPubKey);
    if (id === this.id) throw new ServiceError(409, "This daemon already hosts the workspace");
    const changed = this.database.transaction(() => {
      const hash = codeHash(pairCode), now = new Date().toISOString();
      const invite = this.database.sqlite.prepare("SELECT expires_at, redeemed_by FROM workspace_invites WHERE code_hash = ?").get(hash);
      if (typeof invite?.expires_at !== "string" || invite.expires_at <= now) throw new InvalidPairingCodeError();
      if (invite.redeemed_by) {
        // The same signed request may be retried after a lost HTTP response.
        if (invite.redeemed_by === id && this.replica.get("host", id)?.revoked === false) return false;
        throw new InvalidPairingCodeError();
      }
      this.database.sqlite.prepare(`
        INSERT INTO workspace_hosts (id, public_key, name, platform) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, platform = excluded.platform, revoked = 0
      `).run(id, proof.serverPubKey, name, platform);
      this.replica.put({ kind: "host", id, publicKey: proof.serverPubKey, name, platform, revoked: false });
      this.database.sqlite.prepare("UPDATE workspace_invites SET redeemed_by = ? WHERE code_hash = ?").run(id, hash);
      return true;
    });
    if (changed) this.changedAndSync();
    return { ...this.self, workspaceId: this.replica.id };
  }

  beginJoin(invite: WorkspaceInvite, switchTailnet: boolean, logFailure: (error: WorkspaceJoinError) => void): WorkspaceJoinAttempt {
    if (this.stopped) throw new ServiceError(503, "The workspace daemon is shutting down");
    if (this.joining) throw new ServiceError(409, "A workspace join is already in progress");
    const abort = new AbortController();
    const remaining = Math.max(0, Math.min(maxPairingTtlSeconds * 1000, Date.parse(invite.expiresAt) - Date.now()));
    const expiry = AbortSignal.timeout(remaining);
    const signal = AbortSignal.any([abort.signal, expiry]);
    const id = crypto.randomUUID();
    const attempt: JoinAttempt = { state: { id, phase: "checking" }, abort, completion: Promise.resolve() };
    this.attempt = attempt;
    let embedded = false;
    let stage: string | undefined;
    let started = performance.now();
    const transition = (next: string) => {
      if (stage === next) return;
      if (stage) this.diagnostic("join", stage + "_end", started);
      stage = next;
      started = performance.now();
      this.diagnostic("join", stage, started);
    };
    attempt.completion = this.join(invite, { signal, switchTailnet, publish: (progress) => {
      if (progress.phase === "preparing_tailnet") embedded = true;
      transition(progress.step ?? progress.phase);
      attempt.state = { id, ...progress };
    } }).then(() => {
      transition("joined");
      attempt.state = { id, phase: "joined" };
    }, (error: unknown) => {
      transition(abort.signal.aborted ? "cancelled" : "failed");
      if (abort.signal.aborted) { attempt.state = { id, phase: "cancelled" }; return; }
      if (error instanceof WorkspaceJoinError) logFailure(error);
      const expired = expiry.aborted || error instanceof InvalidPairingCodeError;
      const failure = expired
        ? { status: 400, code: "WORKSPACE_JOIN_EXPIRED", message: "The invitation is invalid or expired. Generate a new invitation." }
        : error instanceof ServiceError
          ? { status: error.statusCode, message: error.message,
            code: error instanceof WorkspaceJoinError || error instanceof WorkspaceTailnetError ? error.code : undefined }
          : { status: 502, message: "ENTRA could not finish the workspace join. Retry from Join workspace." };
      attempt.state = { id, phase: "failed", failure,
        canSwitchTailnet: embedded && error instanceof WorkspaceJoinError && error.stage === "identity" && unreachable.has(error.reason) };
    });
    return attempt.state;
  }

  joinProgress(id: string): WorkspaceJoinAttempt {
    if (this.attempt?.state.id !== id) throw new ServiceError(404, "Workspace join attempt not found");
    return this.attempt.state;
  }

  async cancelJoin(id: string): Promise<void> {
    const state = this.joinProgress(id);
    if (state.phase === "redeeming") throw new ServiceError(409, "Invitation redemption is already in progress");
    const attempt = this.attempt!;
    attempt.abort.abort();
    await attempt.completion;
  }

  async join(invite: WorkspaceInvite, guided?: GuidedJoin): Promise<void> {
    if (this.stopped) throw new ServiceError(503, "The workspace daemon is shutting down");
    if (this.joining || this.shared) {
      throw new ServiceError(409, "Leave the current workspace before joining another");
    }
    if (invite.serverPubKey === this.pairing.serverPubKey) throw new ServiceError(409, "Open this invitation on the other host");
    if (Date.parse(invite.expiresAt) <= Date.now()) throw new InvalidPairingCodeError();
    const endpoint = workspaceEndpoint(invite.endpoint);
    this.joining = true;
    try {
      const dispatcher = await this.verifyJoinHost(endpoint, invite.serverPubKey, guided);
      const port = this.options.port();
      if (dispatcher && port) guided?.publish({ phase: "checking", step: "listening" });
      const announced = dispatcher && port ? await this.options.tailnet?.expose?.(port) : undefined;
      guided?.signal.throwIfAborted();
      if (Date.parse(invite.expiresAt) <= Date.now()) throw new InvalidPairingCodeError();
      guided?.publish({ phase: "redeeming" });
      const redeemed = redeemedHost.safeParse(await this.fetchJson("redeem", endpoint + redeemWorkspacePath, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairCode: invite.pairCode, name: this.self.name, platform: this.self.platform,
          proof: this.pairing.signChallenge(inviteNonce(invite.pairCode)),
        }),
      }, dispatcher));
      if (!redeemed.success) {
        throw new WorkspaceJoinError("redeem", "invalid_response", 502, "The workspace host returned an invalid response.");
      }
      const host = redeemed.data;
      if (host.id !== hostId(invite.serverPubKey)) {
        throw new WorkspaceJoinError("redeem", "identity_mismatch", 403, "The host identity changed during pairing.");
      }
      const embedded = dispatcher ? 1 : 0;
      this.database.transaction(() => {
        this.database.sqlite.prepare(`
          INSERT OR REPLACE INTO workspace_membership (singleton, endpoint, public_key, name, embedded_tailnet) VALUES (1, ?, ?, ?, ?)
        `).run(endpoint, invite.serverPubKey, host.name, embedded);
        this.database.sqlite.prepare("DELETE FROM workspace_invites").run();
        this.chatCache.clear();
        this.replica.reset(host.workspaceId ?? host.id);
      });
      this.peerUsage.clearAll();
      this.membership = { endpoint, public_key: invite.serverPubKey, name: host.name, embedded_tailnet: embedded };
      this.replica.put({ kind: "host", ...this.self, publicKey: this.pairing.serverPubKey, revoked: false }, true);
      this.replica.put({ kind: "host", id: host.id, name: host.name, platform: host.platform,
        publicKey: invite.serverPubKey, revoked: false }, true);
      this.replica.put({ kind: "endpoint", id: host.id, endpoint }, true);
      if (announced) {
        this.options.embeddedAddress(new URL(announced).hostname);
        this.localEndpoint(announced, this.replica.id);
      }
      this.knownDirectory = undefined;
      this.maintain();
      this.changed();
    } finally {
      this.joining = false;
    }
  }

  private async verifyJoinHost(endpoint: string, publicKey: string, guided?: GuidedJoin): Promise<Dispatcher | undefined> {
    const onTailnet = isTailnetHost(new URL(endpoint).hostname);
    const tailnet = onTailnet ? this.options.tailnet : undefined;
    const verify = async (dispatcher?: Dispatcher) => {
      const nonce = "workspace-verify:" + crypto.randomUUID();
      const identity = await this.fetchJson("identity", `${endpoint}/api/pairing/identity?nonce=${encodeURIComponent(nonce)}`,
        undefined, dispatcher, guided?.signal);
      const proof = identityProof.safeParse(identity);
      if (!proof.success || proof.data.serverPubKey !== publicKey || !provesIdentity(proof.data, nonce)) {
        throw new WorkspaceJoinError("identity", "identity_mismatch", 403, "The host identity does not match the invitation.");
      }
      return dispatcher;
    };
    const embedded = this.membership?.embedded_tailnet === 1;
    if (!guided) return verify(embedded ? tailnet?.dispatcher : undefined);
    if (!guided.switchTailnet && !embedded) {
      guided.publish({ phase: "checking", step: "direct" });
      let direct = false;
      try {
        await verify();
        direct = true;
      } catch (error) {
        guided.signal.throwIfAborted();
        if (!tailnet || !(error instanceof WorkspaceJoinError) || !unreachable.has(error.reason)) throw error;
      }
      if (direct) {
        if (!onTailnet || await this.options.endpoint(true)) return undefined;
        if (!tailnet) throw new ServiceError(409, "Enable Tailscale TCP Serve on this host so workspace peers can connect to it");
      }
    }
    if (!tailnet) throw new ServiceError(400, "Embedded Tailscale is unavailable for this invitation");
    await tailnet.authorize(guided.signal, guided.publish, guided.switchTailnet);
    guided.publish({ phase: "checking", step: "identity" });
    // Tailnet routing can take a moment to catch up after login. Retry the identity check while the invite is valid.
    const retryUntil = Date.now() + 16_000;
    for (;;) {
      try { return await verify(tailnet.dispatcher); }
      catch (error) {
        guided.signal.throwIfAborted();
        if (Date.now() >= retryUntil || !(error instanceof WorkspaceJoinError) || !unreachable.has(error.reason)) throw error;
        await delay(800, undefined, { signal: guided.signal });
      }
    }
  }

  async leave(): Promise<void> {
    if (!this.shared) throw new ServiceError(409, "This host has no workspace peers");
    const live = this.activeHosts().flatMap(({ id }) => {
      const link = this.link(id);
      return link?.mesh ? [link] : [];
    });
    if (!live.length) {
      const legacy = this.legacyPrimary();
      if (!legacy) throw new ServiceError(503, "Connect to a workspace peer before leaving");
      await legacy.wire.call({ hostId: this.bootstrapId!, action: "leave", data: null });
    } else {
      this.revokeHost(this.id);
      await Promise.allSettled(live.map((link) => this.sendState(link, this.replica.snapshot())));
    }
    this.clearMembership();
  }

  revoke(id: string): void {
    if (id === this.id || this.replica.get("host", id)?.revoked !== false) {
      throw new ServiceError(404, "Workspace host not found");
    }
    const link = this.link(id);
    this.revokeHost(id);
    // Give the removed host its tombstone over the authenticated connection before closing it.
    const notified = link?.mesh ? this.sendState(link, this.replica.snapshot()) : Promise.resolve();
    void notified.catch(() => undefined).finally(() => this.disconnect(id));
    this.changedAndSync();
  }

  async rename(id: string, name: string): Promise<void> {
    if (this.replica.get("host", id)?.revoked !== false) throw new ServiceError(404, "Workspace host not found");
    const legacy = this.legacyPrimary();
    if (legacy) {
      await legacy.wire.call({ hostId: this.bootstrapId!, action: "rename_host", data: { id, name } });
    }
    this.replica.put({ kind: "name", id, name });
    if (id === this.id) this.saveSelfName(name);
    this.changed();
    await this.flushState();
  }

  selfInfo(): { id: string; name: string } {
    return { id: this.id, name: this.self.name };
  }

  cachedAgent(hostId: string, agentId: string): Agent | undefined {
    return this.cachedDirectory().hosts.find((host) => host.id === hostId)?.agents.find((agent) => agent.id === agentId);
  }

  private visibleDirectory(directory: Directory) {
    const verifier = this.options.dotVerifier?.();
    const verifiedAgents = directory.hosts.map((host) => ({
      host,
      agents: host.agents.map((agent) =>
        agent.providerId === "external-dot-mcp"
          ? {
              ...agent,
              cloudIdentity: verifyDotCloudIdentity({
                raw: agent.cloudIdentity,
                hostId: host.id,
                agentId: agent.id,
                isLocal: host.id === this.id,
                verifier,
              }),
            }
          : agent,
      ),
    }));
    const flattened = verifiedAgents.flatMap(({ host, agents }) =>
      agents.map((agent) => ({
        host,
        agent,
        id: agent.id,
        name: agent.name,
        providerId: agent.providerId,
        hostId: host.id,
        hostName: host.name,
        cloudIdentity: agent.cloudIdentity,
      })),
    );
    const hidden = new Set<string>();
    const primaryHosts = new Map<string, NonNullable<Agent["cloudIdentity"]>["hosts"]>();
    for (const group of groupBotIdentities(flattened)) {
      if (group.identity.kind !== "cloud_verified") continue;
      const primary = group.items.find((item) => item.host.id === this.id) ?? group.items.find((item) => item.host.online) ?? group.items[0]!;
      primaryHosts.set(
        `${primary.host.id}:${primary.agent.id}`,
        group.items.map((item) => ({
          hostId: item.host.id,
          hostName: item.host.name,
          agentId: item.host.id === this.id ? item.agent.id : workspaceItemId(item.host.id, item.agent.id),
          online: item.host.online,
        })),
      );
      for (const item of group.items) {
        if (item !== primary) hidden.add(`${item.host.id}:${item.agent.id}`);
      }
    }
    return {
      ...directory,
      hosts: verifiedAgents.map(({ host, agents }) => ({
        ...host,
        agents: agents.flatMap((agent) => {
          const key = `${host.id}:${agent.id}`;
          if (hidden.has(key)) return [];
          const hosts = primaryHosts.get(key);
          return [hosts && agent.cloudIdentity ? { ...agent, cloudIdentity: { ...agent.cloudIdentity, hosts } } : agent];
        }),
      })),
    };
  }

  async overview(cached = false) {
    if (cached) {
      const snapshot = this.cachedDirectory();
      void this.refreshOverview().catch(() => undefined);
      return { ...this.visibleDirectory(snapshot), hostId: this.id, workspaceId: this.replica.id, mesh: true as const, shared: this.shared };
    }
    const directory = await this.refreshOverview();
    return { ...this.visibleDirectory(directory), hostId: this.id, workspaceId: this.replica.id, mesh: true as const, shared: this.shared };
  }

  private refreshOverview(): Promise<Directory> {
    return this.refreshingOverview ??= this.readOverview().finally(() => { this.refreshingOverview = undefined; });
  }

  private async readOverview(): Promise<Directory> {
    const legacy = this.legacyPrimary();
    if (legacy) {
      const started = performance.now();
      const workspaceId = this.replica.id;
      try {
        const directory = directorySchema.parse(await legacy.wire.call({ hostId: legacy.id, action: "directory", data: null }));
        const snapshot = JSON.stringify(directory);
        if (this.replica.id === workspaceId && !this.stopped && this.legacyPrimary() === legacy) {
          const changed = this.legacyDirectoryLink !== legacy || snapshot !== JSON.stringify(this.knownDirectory);
          this.knownDirectory = directory;
          this.legacyDirectoryLink = legacy;
          if (changed) {
            this.database.sqlite.prepare("UPDATE workspace_membership SET snapshot = ? WHERE singleton = 1").run(snapshot);
            this.changed();
          }
          if (performance.now() - started >= 1_000) this.diagnostic("directory", "legacy_ready", started);
          return directory;
        }
      } catch (error) {
        this.diagnostic("directory", this.rpcOutcome(error), started);
      }
      const snapshot = this.cachedDirectory();
      void this.directory().catch(() => undefined);
      return snapshot;
    }
    return this.directory();
  }

  async select(selection: WorkspaceSelection): Promise<void> {
    if (this.replica.get("host", selection.hostId)?.revoked !== false) throw new ServiceError(404, "Workspace host not found");
    const legacy = this.legacyPrimary();
    if (legacy) {
      await legacy.wire.call({ hostId: this.bootstrapId!, action: "select", data: selection });
      return;
    }
    if (this.replica.put({ kind: "selection", selection })) await this.flushState();
  }

  cachedChat(id: string, conversation?: string) {
    if (this.replica.get("host", id)?.revoked !== false || this.replica.get("host", this.id)?.revoked) return null;
    return this.chatCache.read(this.replica.id, id, conversation ? "history" : "index", conversation ?? "") ?? null;
  }

  private isDeviceActive(deviceId: string): boolean {
    const replicated = this.replica.get("device", deviceId)?.device;
    if (replicated && replicated.revoked) return false;
    const local = this.database.getDevice(deviceId);
    if (local && local.revoked) return false;
    return !!(replicated || local);
  }

  clearDeviceUsageCache(deviceId: string): void {
    this.peerUsage.clearScope(`device:${deviceId}`);
  }

  async relay(id: string, input: { method: string; resource: string; body?: unknown; admin: boolean; accessScope?: string }) {
    const { accessScope = input.admin ? "admin" : "device", ...wireInput } = input;
    const { resource } = wireInput;
    if (this.peerUsage.matchResource(wireInput.method, resource) && id !== this.id && this.replica.get("host", id)?.revoked === false) {
      const workspace = this.replica.id;
      if (this.replica.get("host", this.id)?.revoked) throw new ServiceError(403, "Host access was revoked");
      const deviceId = accessScope.startsWith("device:") ? accessScope.slice(7) : undefined;
      return this.peerUsage.handle({
        workspace,
        hostId: id,
        accessScope,
        admin: wireInput.admin,
        isAuthorized: () => !this.stopped && this.replica.id === workspace &&
          this.replica.get("host", id)?.revoked === false && !this.replica.get("host", this.id)?.revoked &&
          (!deviceId || this.isDeviceActive(deviceId)),
        isOnline: () => !!this.link(id) || !!this.legacyPrimary(),
        callWire: (req) => this.call(id, "api", req),
      }, wireInput);
    }
    if (wireInput.method !== "GET" || !/^conversations(?:\?|\/[\w.-]+\/messages(?:\?|\/[\w.-]+\/trace\?))/u.test(resource)
      || this.replica.get("host", id)?.revoked !== false) return this.call(id, "api", wireInput);
    const workspace = this.replica.id;
    if (this.replica.get("host", this.id)?.revoked) throw new ServiceError(403, "Host access was revoked");
    const saved = resource.includes("&before=") ? this.chatCache.read(workspace, id, "history", resource)
      : cachedTrace(this.chatCache, workspace, id, resource);
    if (saved) return saved;
    const key = JSON.stringify([workspace, id, wireInput.admin, resource]);
    const pending = this.chatReads.get(key);
    if (pending) return pending;
    const read = this.call(id, "api", wireInput).then(result => {
      if (workspace === this.replica.id && this.replica.get("host", id)?.revoked === false) {
        try { rememberPeerRead(this.chatCache, workspace, id, resource, result); }
        catch { /* A failed cache write must not hide a successful remote read. */ }
      }
      return result;
    }).finally(() => this.chatReads.delete(key));
    this.chatReads.set(key, read);
    return read;
  }

  async call(id: string, action: WorkspaceCall["action"], data: unknown): Promise<unknown> {
    return this.routeCall({ hostId: id, action, data }, this.id);
  }

  private async routeCall(call: WorkspaceCall, origin: string): Promise<unknown> {
    const { hostId: target } = call;
    if (target === this.id) return this.handleLocal(call, origin);
    const host = this.replica.get("host", target);
    if (host?.revoked) throw new ServiceError(404, "Workspace host not found");
    const link = this.link(target);
    if (host && origin === this.id && replayable(call) && (link || (!this.legacyPrimary() && this.reconnecting(target)))) {
      const workspace = this.replica.id;
      const authorized = () => !this.stopped && this.replica.id === workspace &&
        this.replica.get("host", target)?.revoked === false && this.replica.get("host", this.id)?.revoked !== true;
      return readAcrossReconnect({ ...call, originHostId: origin },
        () => authorized() ? this.link(target)?.wire : undefined, () => authorized() && this.reconnecting(target));
    }
    if (host && link) return link.wire.call({ ...call, originHostId: origin });
    const legacy = this.legacyPrimary();
    if (legacy && origin === this.id) return legacy.wire.call(call);
    if (!host) throw new ServiceError(404, "Workspace host not found");
    throw new ServiceError(503, "The target host is offline");
  }

  get embeddedWaitingFor() {
    return this.membership?.embedded_tailnet ? this.options.tailnet?.waitingFor : undefined;
  }

  async embeddedPairingEndpoint(): Promise<string | undefined> {
    if (!this.membership?.embedded_tailnet) return;
    await this.publishEndpoint();
    // The replicated address can outlive its listener across an offline restart.
    return this.embeddedEndpoint;
  }

  async measureTailnetConnections(): Promise<Record<string, WorkspaceTailnetLink | null>> {
    const workspace = this.replica.id;
    const embedded = this.membership?.embedded_tailnet === 1;
    const hosts = this.activeHosts().flatMap(({ id }) => {
      const endpoint = this.replica.get("endpoint", id)?.endpoint;
      if (!endpoint || !this.link(id)) return [];
      const host = new URL(endpoint).hostname.replace(/^\[|\]$/gu, "");
      return isTailnetHost(host) ? [{ id, host, endpoint }] : [];
    });
    const concurrency = 4;
    const samples = new Map<string, WorkspaceTailnetLink | null>();
    const isCurrent = ({ id, endpoint }: { id: string; endpoint: string }) =>
      !!this.link(id) && this.replica.get("host", id)?.revoked === false &&
      this.replica.get("endpoint", id)?.endpoint === endpoint;
    for (let i = 0; i < hosts.length && !this.stopped && this.replica.id === workspace; i += concurrency) {
      await Promise.all(hosts.slice(i, i + concurrency).filter(isCurrent).map(async ({ id, host }) => {
        samples.set(id, await this.pingTailnet(host, embedded));
      }));
    }
    if (this.stopped || this.replica.id !== workspace) return {};
    return Object.fromEntries(hosts.filter((host) => isCurrent(host) && samples.has(host.id))
      .map(({ id }) => [id, samples.get(id) ?? null]));
  }

  private pingTailnet(host: string, embedded: boolean): Promise<WorkspaceTailnetLink | null> {
    const key = `${embedded}/${host}`;
    const existing = this.tailnetPings.get(key);
    if (existing) return existing;
    const ping = embedded ? this.options.tailnet?.ping?.(host) : this.options.pingTailnet(host);
    if (!ping) return Promise.resolve(null);
    const pending = ping.finally(() => this.tailnetPings.delete(key));
    this.tailnetPings.set(key, pending);
    return pending;
  }

  async mobileDirectory(deviceId: string) {
    await this.shareMobileDevice(this.database.getDevice(deviceId));
    const device = this.replica.get("device", deviceId)?.device;
    if (!device || device.revoked) throw new ServiceError(403, "Android device pairing is required");
    return {
      hostId: this.id, workspaceId: this.replica.id,
      hosts: this.replica.list("host").filter(({ revoked }) => !revoked).map(({ id, publicKey, name }) => ({
        id, publicKey, name: this.replica.get("name", id)?.name ?? name,
        endpoint: this.replica.get("endpoint", id)?.endpoint,
        online: id === this.id || !!this.link(id),
      })),
    };
  }

  async shareMobileDevice(record?: DeviceRecord, rotated = false): Promise<void> {
    if (record?.platform !== "android" || !record.tokenHash) return;
    const { pairingKeyHash: _key, ...device } = record;
    const previous = this.replica.get("device", device.id)?.device;
    // Imported revocation or rotation wins over a stale installation on the original host.
    if (previous && (!rotated || previous.tokenHash === device.tokenHash)) return;
    if (this.replica.put({ kind: "device", device: { ...device, platform: "android", tokenHash: record.tokenHash } })) {
      await this.flushState();
    }
  }

  mobileDeviceId(token: string): string | undefined {
    const hash = createHash("sha256").update(token).digest("hex");
    return this.replica.list("device").find(({ device }) => !device.revoked && device.tokenHash === hash)?.device.id;
  }

  controlsDevice(id: string): boolean {
    return this.replica.get("device", id) !== undefined;
  }

  mobileDevices(): Device[] {
    return this.replica.list("device").map(({ device: { tokenHash, ...device } }) => {
      const local = this.database.getDevice(device.id);
      return local?.tokenHash === tokenHash ? { ...device, lastSeenAt: local.lastSeenAt } : device;
    });
  }

  async revokeMobileDevice(id: string): Promise<Device | undefined> {
    const current = this.replica.get("device", id)?.device;
    if (!current) return;
    if (!current.revoked) {
      this.replica.put({ kind: "device", device: { ...current, revoked: true } });
      await this.flushState();
    }
    this.peerUsage.clearScope(`device:${id}`);
    const { tokenHash: _hash, ...device } = current;
    return { ...device, revoked: true };
  }

  accept(socket: ServerSocket): void {
    this.sockets.add(socket);
    const started = performance.now();
    this.diagnostic("socket", "open", started, { direction: "inbound" });
    const nonce = crypto.randomUUID();
    const connection = connectionTag(nonce);
    const workspaceId = this.replica.id;
    let id: string | undefined;
    let link: Link | undefined;
    let alive = true;
    const timeout = setTimeout(() => socket.close(1008, "Authentication timed out"), 8_000).unref();
    const heartbeat = setInterval(() => {
      if (!alive || socket.bufferedAmount > workspacePayloadLimit) {
        this.diagnostic("socket", alive ? "buffer_limit" : "heartbeat_failed", started, { direction: "inbound", connection });
        return socket.terminate();
      }
      alive = false;
      socket.ping();
    }, 15_000).unref();
    socket.on("pong", () => { alive = true; });
    socket.on("error", () => socket.terminate());
    socket.once("close", (code: number) => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      link?.wire?.close();
      this.diagnostic("socket", code === 1008 ? "authentication_closed" : "closed", started,
        { direction: "inbound", closeCode: code, connection });
      this.sockets.delete(socket);
      if (id && this.inbound.get(id) === link) {
        this.inbound.delete(id);
        this.disconnected(id, code);
        this.changed();
      }
    });
    socket.on("message", (data: Buffer | Buffer[] | ArrayBuffer, binary: boolean) => {
      if (binary) return socket.close(1003, "Expected text");
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      const frame = workspaceFrame(bytes.toString("utf8"));
      if (link?.wire) return link.wire.receive(frame);
      const parsed = authenticateFrame.safeParse(frame);
      if (!parsed.success || this.replica.id !== workspaceId ||
          !provesIdentity(parsed.data.proof, nodeNonce(nonce, parsed.data.mesh ? workspaceId : undefined))) {
        return socket.close(1008, "Invalid host proof");
      }
      const peerId = hostId(parsed.data.proof.serverPubKey);
      const host = this.replica.get("host", peerId);
      if (!host || peerId === this.id || host.publicKey !== parsed.data.proof.serverPubKey) {
        return socket.close(1008, "Unknown host");
      }
      if (host.revoked) {
        const proof = this.pairing.signChallenge("workspace-removed:" + nonce + ":" + peerId + ":" + workspaceId);
        socket.send(JSON.stringify({ type: "removed", workspaceId, proof }));
        return socket.close(revokedClose, "Host removed");
      }
      id = peerId;
      const previous = this.inbound.get(id);
      clearTimeout(timeout);
      link = { id, socket, mesh: parsed.data.mesh === 1, dispose: () => clearInterval(heartbeat) };
      this.inbound.set(id, link);
      this.openLink(id, link, parsed.data.chunks === 1, connection);
      this.reconnectUntil.delete(id);
      this.diagnostic("handshake", link.mesh ? "mesh_ready" : "legacy_ready", started, { direction: "inbound", connection });
      socket.send(JSON.stringify({ type: "ready", chunks: parsed.data.chunks, mesh: link.mesh ? 1 : undefined }));
      if (previous) {
        // The peer must receive ready before any replayed request. Never carry
        // a read across an authorization or protocol change.
        this.diagnostic("socket", "replaced", started, { direction: "inbound", connection });
        previous.wire?.close(previous.mesh === link.mesh ? link.wire : undefined);
        previous.socket.close(1012, "Host reconnected");
      }
      this.changedAndSync();
    });
    socket.send(JSON.stringify({
      type: "challenge", mesh: 1, nonce, workspaceId,
      proof: this.pairing.signChallenge("workspace-hub:" + nonce),
      workspaceProof: this.pairing.signChallenge(peerNonce(nonce, workspaceId)),
    }));
  }

  private get bootstrapId(): string | undefined {
    return this.membership && hostId(this.membership.public_key);
  }

  private legacyPrimary(): ReadyLink | undefined {
    const id = this.bootstrapId;
    const link = id && this.outbound.get(id);
    return link && link.socket.readyState === 1 && link.wire && !link.mesh ? link as ReadyLink : undefined;
  }

  private connect(id: string, publicKey: string, endpoint: string): void {
    if (this.outbound.has(id) || this.inbound.has(id)) return;
    this.expectConnection(id);
    const started = performance.now();
    const url = new URL(workspaceSocketPath, endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const dispatcher = this.membership?.embedded_tailnet && isTailnetHost(url.hostname) ? this.options.tailnet?.dispatcher : undefined;
    const socket = new WebSocket(url, dispatcher ? { dispatcher } : undefined);
    const link: Link = { id, socket, mesh: false };
    this.outbound.set(id, link);
    let challengeNonce: string | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closeOutcome = "closed";
    const close = (outcome: string) => {
      if (closeOutcome === "closed") closeOutcome = outcome;
      socket.close();
    };
    const timeout = setTimeout(() => close("handshake_timeout"), 10_000).unref();
    socket.addEventListener("open", () => this.diagnostic("socket", "open", started, { direction: "outbound" }));
    socket.addEventListener("error", () => close("transport_error"));
    link.dispose = () => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
    };
    socket.addEventListener("close", (event) => {
      link.dispose?.();
      link.wire?.close();
      this.diagnostic("socket", closeOutcome, started, { direction: "outbound", closeCode: event.code, connection: challengeNonce && connectionTag(challengeNonce) });
      if (this.outbound.get(id) !== link) return;
      this.outbound.delete(id);
      if (link.wire) this.disconnected(id, event.code);
      if (challengeNonce && !link.mesh && id === this.bootstrapId && event.code === revokedClose) this.clearMembership();
      this.changed();
    });
    socket.addEventListener("message", (event) => {
      if (this.outbound.get(id) !== link || socket.readyState !== 1) return;
      const frame = workspaceFrame(event.data);
      if (link.wire) return link.wire.receive(frame);
      if (!challengeNonce) {
        const challenge = challengeFrame.safeParse(frame);
        if (!challenge.success || challenge.data.proof.serverPubKey !== publicKey ||
          !provesIdentity(challenge.data.proof, "workspace-hub:" + challenge.data.nonce)) return close("invalid_host_proof");
        challengeNonce = challenge.data.nonce;
        link.mesh = challenge.data.mesh === 1;
        const proof = challenge.data.workspaceProof;
        if (link.mesh && (challenge.data.workspaceId !== this.replica.id ||
          proof?.serverPubKey !== publicKey || !provesIdentity(proof, peerNonce(challengeNonce, this.replica.id)))) return close("invalid_workspace_proof");
        socket.send(JSON.stringify({
          type: "authenticate", chunks: 1, mesh: link.mesh ? 1 : undefined,
          proof: this.pairing.signChallenge(nodeNonce(challengeNonce, link.mesh ? this.replica.id : undefined)),
        }));
        return;
      }
      const removed = removedFrame.safeParse(frame);
      if (removed.success && removed.data.workspaceId === this.replica.id && removed.data.proof.serverPubKey === publicKey &&
          provesIdentity(removed.data.proof, "workspace-removed:" + challengeNonce + ":" + this.id + ":" + this.replica.id)) {
        this.clearMembership();
        return;
      }
      const ready = readyFrame.safeParse(frame);
      if (!ready.success || (ready.data.mesh === 1) !== link.mesh) return close("invalid_ready");
      clearTimeout(timeout);
      const connection = connectionTag(challengeNonce);
      this.openLink(id, link, ready.data.chunks === 1, connection);
      this.reconnectUntil.delete(id);
      this.diagnostic("handshake", link.mesh ? "mesh_ready" : "legacy_ready", started, { direction: "outbound", connection });
      heartbeat = setInterval(() => {
        void link.wire?.call({ hostId: id, action: "ping", data: null }).catch(() => {
          if (this.outbound.get(id) !== link) return;
          close("heartbeat_failed");
          this.connectPeers();
        });
      }, 15_000).unref();
      this.changedAndSync();
    });
  }

  private openLink(id: string, link: Link, chunks: boolean, connection: string): void {
    link.wire = new WorkspaceWire((text) => {
      if (link.socket.readyState !== 1) throw new ServiceError(503, "The host connection closed");
      link.socket.send(text);
    }, (call) => {
      const outbound = this.outbound.get(id) === link;
      const inbound = this.inbound.get(id) === link;
      if ((!inbound && !outbound) || this.replica.get("host", id)?.revoked !== false) {
        throw new ServiceError(403, "Host access was revoked");
      }
      if (!link.mesh && inbound && call.hostId !== this.id) return this.routeCall(call, id);
      if (call.hostId !== this.id) throw new ServiceError(403, "This request is outside the peer connection");
      if (link.mesh && call.action === "connector_sync" && this.connectorPeer && !call.originHostId &&
          this.replica.get("host", this.id)?.revoked === false && !this.stopped) {
        return connectorReply(this.pairing, id, call.data, data =>
          this.dotPeer && typeof data === "object" && data && "kind" in data && (data.kind === "dot-config" || data.kind === "dot-next" || data.kind === "dot-pull")
            ? this.dotPeer.exchange(id, data) : this.connectorPeer!.exchange(id, data));
      }
      if (link.mesh && call.action === "mesh_sync") {
        this.applyState(call.data);
        return this.replica.snapshot();
      }
      // Keep the original bootstrap host's forwarding usable during a rolling upgrade.
      const origin = call.originHostId;
      if (origin && origin !== id && (id !== this.bootstrapId || this.replica.get("host", origin)?.revoked !== false))
        throw new ServiceError(403, "Forwarded host access was revoked");
      const forwarded = origin && id === this.bootstrapId;
      return this.handleLocal(call, forwarded ? origin : id);
    }, chunks, (event: RpcDiagnostic) => this.options.diagnostic?.({ stage: "rpc", connection, direction: this.outbound.get(id) === link ? "outbound" : "inbound", ...event }));
  }

  private link(id: string): ReadyLink | undefined {
    const outgoing = this.outbound.get(id);
    if (outgoing?.wire && outgoing.socket.readyState === 1) return outgoing as ReadyLink;
    const incoming = this.inbound.get(id);
    return incoming?.wire && incoming.socket.readyState === 1 ? incoming as ReadyLink : undefined;
  }

  private disconnect(id: string, code = revokedClose): void {
    this.reconnectUntil.delete(id);
    for (const links of [this.inbound, this.outbound]) {
      const link = links.get(id);
      links.delete(id);
      link?.dispose?.();
      link?.wire?.close();
      link?.socket.close(code, code === revokedClose ? "Host removed" : "Workspace stopped");
    }
  }

  private closeLinks(): void {
    for (const id of new Set([...this.inbound.keys(), ...this.outbound.keys()])) this.disconnect(id, 1000);
  }

  private clearMembership(): void {
    this.closeLinks();
    const formerDevices = this.replica.list("device").map(({ device }) => device.id);
    const endpoint = this.replica.get("endpoint", this.id)?.endpoint;
    this.database.transaction(() => {
      this.database.sqlite.prepare("DELETE FROM workspace_membership WHERE singleton = 1").run();
      this.database.sqlite.prepare("DELETE FROM workspace_hosts").run();
      this.database.sqlite.prepare("DELETE FROM workspace_selection WHERE singleton = 1").run();
      this.database.sqlite.prepare("DELETE FROM workspace_invites").run();
      for (const id of formerDevices) this.database.revokeDevice(id);
      this.chatCache.clear();
      this.replica.reset(randomBytes(32).toString("hex"));
    });
    this.peerUsage.clearAll();
    this.replica.put({ kind: "host", ...this.self, publicKey: this.pairing.serverPubKey, revoked: false }, true);
    if (endpoint) this.replica.put({ kind: "endpoint", id: this.id, endpoint }, true);
    this.membership = undefined;
    this.knownDirectory = undefined;
    this.legacyDirectoryLink = undefined;
    this.reconnectUntil.clear();
    for (const id of formerDevices) void this.options.deviceChanged(id).catch(() => undefined);
    this.changed();
  }

  private revokeHost(id: string): void {
    this.chatCache.clear(id);
    this.peerUsage.clearHost(id);
    const host = this.replica.get("host", id);
    if (host) this.replica.put({ ...host, revoked: true });
    this.database.sqlite.prepare("UPDATE workspace_hosts SET revoked = 1, snapshot = NULL WHERE id = ?").run(id);
  }

  private saveSelfName(name: string): void {
    this.database.sqlite.prepare("INSERT OR REPLACE INTO workspace_host_profile (singleton, display_name) VALUES (1, ?)").run(name);
    this.self.name = name;
  }

  private applyState(raw: unknown): void {
    const state = workspaceReplicaState.safeParse(raw);
    if (!state.success || state.data.workspaceId !== this.replica.id) throw new ServiceError(403, "Workspace identity mismatch");
    const previousDevices = new Map(this.replica.list("device").map(({ device }) => [device.id, device.tokenHash]));
    const changes = this.replica.merge(state.data.records);
    if (!changes.length) return;
    if (this.replica.get("host", this.id)?.revoked) {
      const id = this.replica.id;
      setImmediate(() => { if (this.replica.id === id && !this.stopped) this.clearMembership(); });
      return;
    }
    for (const change of changes) {
      if (change.kind === "host" && change.revoked) {
        this.chatCache.clear(change.id);
        this.peerUsage.clearHost(change.id);
        const workspaceId = this.replica.id;
        setImmediate(() => {
          if (this.replica.id === workspaceId && this.replica.get("host", change.id)?.revoked) this.disconnect(change.id);
        });
      }
      if (change.kind === "name" && change.id === this.id) this.saveSelfName(change.name);
      if (change.kind === "device") {
        const { id, revoked, tokenHash } = change.device;
        const local = this.database.getDevice(id);
        if (local && (revoked || tokenHash !== local.tokenHash)) this.database.revokeDevice(id);
        if (revoked || previousDevices.get(id) !== tokenHash || (local && tokenHash !== local.tokenHash)) {
          this.peerUsage.clearScope(`device:${id}`);
        }
        void this.options.deviceChanged(id).catch(() => undefined);
      }
    }
    this.changed();
    this.connectPeers();
  }

  private sendState(link: ReadyLink, state: ReturnType<WorkspaceReplica["snapshot"]>): Promise<unknown> {
    return link.wire.call({ hostId: link.id, action: "mesh_sync", data: state });
  }

  private syncPeers(): Promise<void> {
    const snapshot = this.replica.snapshot();
    const syncing = this.activeHosts().flatMap(({ id }) => {
      const link = this.link(id);
      if (!link?.mesh) return [];
      const existing = this.syncing.get(link);
      if (existing) return [existing];
      const pending = this.sendState(link, snapshot).then((state) => {
        if (this.replica.id === snapshot.workspaceId && !this.stopped && this.link(id) === link) this.applyState(state);
      }).catch(() => undefined).finally(() => { this.syncing.delete(link); });
      this.syncing.set(link, pending);
      return [pending];
    });
    return Promise.all(syncing).then(() => undefined);
  }

  private async flushState(): Promise<void> {
    await Promise.all(this.syncing.values());
    await this.syncPeers();
  }

  private connectPeers(embeddedReady = false): void {
    if (this.stopped) return;
    const tailnet = this.membership?.embedded_tailnet ? this.options.tailnet : undefined;
    let needsTailnet = false;
    for (const { id, publicKey } of this.activeHosts()) {
      for (const links of [this.outbound, this.inbound]) {
        const stale = links.get(id);
        if (!stale || stale.socket.readyState < 2) continue;
        links.delete(id);
        stale.dispose?.();
        stale.wire?.close();
        if (stale.wire) {
          this.disconnected(id, 1006);
          this.changed();
        }
      }
      if (this.outbound.has(id) || this.inbound.has(id)) continue;
      const endpoint = this.replica.get("endpoint", id)?.endpoint;
      if (!endpoint) continue;
      if (!embeddedReady && tailnet?.ready && isTailnetHost(new URL(endpoint).hostname)) {
        this.expectConnection(id);
        needsTailnet = true;
      } else this.connect(id, publicKey, endpoint);
    }
    if (!needsTailnet || !tailnet?.ready || this.checkingTailnet) return;
    const started = performance.now();
    const workspace = this.replica.id;
    this.checkingTailnet = tailnet.ready().then((ready) => {
      if (this.stopped || this.replica.id !== workspace) return;
      const waiting = ready ? undefined : tailnet.waitingFor ?? "startup";
      if (ready || this.tailnetWaiting !== waiting) this.diagnostic("tailnet", ready ? "ready" : "waiting_" + waiting, started);
      this.tailnetWaiting = waiting;
      if (ready) this.connectPeers(true);
    }, () => {
      if (!this.stopped) this.diagnostic("tailnet", "readiness_failed", started);
    }).finally(() => { this.checkingTailnet = undefined; });
  }

  private expectConnection(id: string): void {
    if (!this.reconnectUntil.has(id)) this.reconnectUntil.set(id, Date.now() + reconnectWindowMs);
  }

  private disconnected(id: string, code: number): void {
    if (!this.link(id) && this.replica.get("host", id)?.revoked === false) {
      this.reconnectUntil.set(id, code === 1000 || code === revokedClose ? 0 : Date.now() + reconnectWindowMs);
    }
  }

  private maintain(): void {
    this.connectorPeer?.tick();
    this.dotPeer?.tick();
    this.connectPeers();
    void this.syncPeers();
    const now = Date.now();
    let expired = false;
    for (const [id, until] of this.reconnectUntil) if (until && now >= until) {
      this.reconnectUntil.set(id, 0);
      expired = true;
    }
    if (expired) this.changed();
    if (this.shared && now >= this.nextEndpointCheck) {
      this.nextEndpointCheck = now + 15_000;
      void this.publishEndpoint().catch(() => undefined);
    }
  }

  private publishEndpoint(): Promise<void> {
    return this.endpointCheck ??= this.findEndpoint().finally(() => { this.endpointCheck = undefined; });
  }

  private async findEndpoint(): Promise<void> {
    const workspace = this.replica.id;
    const port = this.options.port();
    if (!port || this.stopped) return;
    let endpoint: string | undefined;
    if (this.membership?.embedded_tailnet) {
      endpoint = await this.options.tailnet?.expose?.(port);
      if (workspace !== this.replica.id || this.stopped) return;
      this.embeddedEndpoint = endpoint;
      if (endpoint) this.options.embeddedAddress(new URL(endpoint).hostname);
      else this.nextEndpointCheck = Math.min(this.nextEndpointCheck, Date.now() + 2_000);
    } else {
      endpoint = await this.options.endpoint(!!this.membership && isTailnetHost(new URL(this.membership.endpoint).hostname));
    }
    this.localEndpoint(endpoint, workspace);
  }

  private localEndpoint(endpoint: string | undefined, workspace: string): void {
    if (workspace !== this.replica.id || this.stopped) return;
    const port = this.options.port();
    if (!endpoint && this.membership && port && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.membership.endpoint).hostname)) {
      endpoint = "http://127.0.0.1:" + port;
    }
    if (endpoint && this.replica.put({ kind: "endpoint", id: this.id, endpoint: workspaceEndpoint(endpoint) })) this.changedAndSync();
  }

  private handleLocal(call: WorkspaceCall, originHostId: string): unknown {
    switch (call.action) {
      case "ping": return true;
      case "agents": return this.options.listAgents();
      case "directory": return this.directory();
      case "select": return this.select(WorkspaceSelectionSchema.parse(call.data));
      case "rename_host": {
        const rename = workspaceHostRename.safeParse(call.data);
        if (!rename.success || originHostId !== this.id && originHostId !== rename.data.id) {
          throw new ServiceError(403, "Invalid workspace host rename");
        }
        return this.rename(rename.data.id, rename.data.name);
      }
      case "leave":
        if (originHostId === this.id) throw new ServiceError(403, "Only peers can leave a workspace");
        this.revokeHost(originHostId);
        setImmediate(() => this.disconnect(originHostId));
        this.changedAndSync();
        return true;
      case "connector_sync":
      case "mesh_sync": throw new ServiceError(403, "Peer connection required");
      default: return this.options.handle(call, originHostId);
    }
  }

  private directory(): Promise<Directory> {
    return this.readingDirectory ??= this.readDirectory().finally(() => { this.readingDirectory = undefined; });
  }

  private reconnecting(id: string) {
    return !this.link(id) && (Date.now() < (this.reconnectUntil.get(id) ?? 0) ||
      !!this.outbound.get(id)?.wire || !!this.inbound.get(id)?.wire);
  }

  cachedChannelMembers(ids: string[]) {
    return this.cachedDirectory().hosts.filter(h => h.id !== this.id).flatMap(h =>
      h.agents.map(a => ({ id: workspaceItemId(h.id, a.id), name: a.name })).filter(a => ids.includes(a.id)));
  }

  private cachedDirectory(): Directory {
    const bootstrap = this.bootstrapId;
    const legacy = this.legacyPrimary();
    const remembered = bootstrap && !this.link(bootstrap)?.mesh ? this.knownDirectory : undefined;
    const hosts = new Map(remembered?.hosts.filter(({ id }) =>
      id !== this.id && !this.replica.get("host", id)?.revoked).map((host) => [host.id, {
      ...host, online: !!legacy && legacy === this.legacyDirectoryLink && host.online,
    }]));
    for (const { id, name, platform } of this.activeHosts()) {
      const previous = this.database.sqlite.prepare("SELECT snapshot FROM workspace_hosts WHERE id = ?").get(id);
      const online = !!this.link(id);
      hosts.set(id, {
        id, name: this.replica.get("name", id)?.name ?? name, platform, online,
        reconnecting: this.reconnecting(id),
        agents: typeof previous?.snapshot === "string" ? agentDirectory.parse(JSON.parse(previous.snapshot)) : hosts.get(id)?.agents ?? [],
      });
    }
    return {
      hosts: [{ ...this.self, online: true, agents: this.options.listAgents() }, ...hosts.values()],
      selection: remembered?.selection ?? this.replica.get("selection")?.selection ?? null,
    };
  }

  private async readDirectory(): Promise<Directory> {
    const started = performance.now();
    let changed = false;
    const remote = await Promise.all(this.activeHosts().map(async ({ id, name, platform, publicKey }) => {
      const link = this.link(id);
      const previous = this.database.sqlite.prepare("SELECT snapshot FROM workspace_hosts WHERE id = ?").get(id);
      if (link) {
        const rosterStarted = performance.now();
        try {
          const agents = agentDirectory.parse(await link.wire.call({ hostId: id, originHostId: this.id, action: "agents", data: null }));
          if (this.link(id) === link && this.replica.get("host", id)?.revoked === false) {
            const snapshot = JSON.stringify(agents);
            if (snapshot !== previous?.snapshot) {
              this.database.sqlite.prepare(`
                INSERT INTO workspace_hosts (id, public_key, name, platform, snapshot) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot
              `).run(id, publicKey, name, platform, snapshot);
              changed = true;
            }
            return { id, name, platform, online: true, agents };
          }
        } catch (error) { this.diagnostic("roster", this.rpcOutcome(error), rosterStarted); }
      }
      const cached = this.knownDirectory?.hosts.find((host) => host.id === id);
      const agents = typeof previous?.snapshot === "string" ? agentDirectory.parse(JSON.parse(previous.snapshot)) : cached?.agents ?? [];
      return { id, name, platform, online: false, reconnecting: this.reconnecting(id), agents };
    }));
    const hosts = remote.flatMap((host) => this.replica.get("host", host.id)?.revoked === false
      ? [{ ...host, name: this.replica.get("name", host.id)?.name ?? host.name }] : []);
    const selection = this.replica.get("selection")?.selection;
    if (changed) this.changed();
    if (performance.now() - started >= 1_000) this.diagnostic("directory", "refreshed", started);
    return { hosts: [{ ...this.self, online: true, agents: this.options.listAgents() }, ...hosts], selection: selection ?? null };
  }

  private activeHosts() {
    return this.replica.list("host").filter(({ id, revoked }) => id !== this.id && !revoked)
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }

  private changedAndSync(): void {
    this.changed();
    this.connectPeers();
    void this.syncPeers();
  }

  private changed(): void {
    if (!this.stopped) this.dotPeer?.tick();
    if (!this.stopped) queueMicrotask(() => { if (!this.stopped) this.connectorPeer?.tick(); });
    if (!this.stopped) this.options.changed();
  }

  private diagnostic(stage: ConnectionDiagnostic["stage"], outcome: string, started: number,
    detail?: Pick<ConnectionDiagnostic, "direction" | "closeCode" | "connection">): void {
    this.options.diagnostic?.({ stage, outcome, durationMs: Math.round(performance.now() - started), ...detail });
  }

  private rpcOutcome(error: unknown): string {
    if (error instanceof ServiceError && error.message === "The host did not respond") return "rpc_timeout";
    if (error instanceof ServiceError && error.message === "The host connection closed") return "connection_closed";
    return "refresh_failed";
  }

  private async fetchJson(step: JoinStep, url: string, init?: RequestInit, dispatcher?: Dispatcher, abort?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(8_000);
    const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;
    let response: Response | undefined;
    try {
      response = await fetch(url, { ...init, signal, redirect: "error", dispatcher });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (step === "redeem" && response.status === 400) {
          throw new WorkspaceJoinError(step, "invalid_code", 400, "The invitation code is invalid, expired, or already used.");
        }
        throw new WorkspaceJoinError(step, "declined", response.status, `The workspace host returned HTTP ${response.status}.`);
      }
      const invalidResponse = () => new WorkspaceJoinError(step, "invalid_response", 502, "The workspace host returned an invalid response.");
      const reader = response.body?.getReader();
      if (!reader) throw invalidResponse();
      const data: Buffer[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) {
          await reader.cancel().catch(() => undefined);
          throw invalidResponse();
        }
        data.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(data).toString("utf8")) as unknown;
    } catch (error) {
      abort?.throwIfAborted();
      if (error instanceof WorkspaceJoinError) throw error;
      if (error instanceof SyntaxError) {
        throw new WorkspaceJoinError(step, "invalid_response", 502, "The workspace host returned an invalid response.");
      }
      const cause = (error as Error | undefined)?.cause as NodeJS.ErrnoException | undefined;
      const code = cause?.code ?? (error as NodeJS.ErrnoException | undefined)?.code;
      const transportCode = typeof code === "string" && joinTransportCodes.has(code) ? code : undefined;
      const guidance = "Check that the invitation address is reachable from the computer running the joining ENTRA daemon.";
      if (timeout.aborted || (error as Error | undefined)?.name === "TimeoutError" || transportCode && joinTimeoutCodes.has(transportCode)) {
        throw new WorkspaceJoinError(step, "timeout", 504, `The request timed out. ${guidance}`, transportCode ?? "TimeoutError");
      }
      if (transportCode === "ECONNREFUSED") {
        throw new WorkspaceJoinError(step, "refused", 503, `The address refused the connection. ${guidance}`, transportCode);
      }
      if (!response && (transportCode === "UND_ERR_SOCKET" || transportCode === "ECONNRESET")) {
        throw new WorkspaceJoinError(step, "no_response", 503, `The connection closed before an HTTP response arrived. ${guidance}`, transportCode);
      }
      throw new WorkspaceJoinError(step, "connection", 503, `A network error interrupted the request. ${guidance}`, transportCode);
    }
  }
}
