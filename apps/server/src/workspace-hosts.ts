import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentSchema, WorkspaceHostIdSchema, WorkspaceHostIdentitySchema, WorkspaceHostSchema, WorkspaceInviteSchema,
  WorkspaceSelectionSchema, type Agent, type WorkspaceHost, type WorkspaceInvite, type WorkspaceJoinAttempt, type WorkspaceSelection,
} from "@entra/contracts";
import { InvalidPairingCodeError, maxPairingTtlSeconds, ServiceError, type PairingService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import type { WebSocket as ServerSocket } from "@fastify/websocket";
import type { Dispatcher } from "undici";
import { z } from "zod";
import { WorkspaceTailnetError, type WorkspaceTailnet } from "./workspace-tailnet.js";
import {
  hostId, identityProof, isTailnetHost, provesIdentity, redeemWorkspacePath, workspaceEndpoint, workspaceFrame, workspacePayloadLimit,
  workspaceSocketPath, WorkspaceWire, type WorkspaceCall, type IdentityProof,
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
type Peer = { socket: ServerSocket; wire: WorkspaceWire };
type Coordinator = { socket: WebSocket; wire?: WorkspaceWire };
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
const challengeFrame = z.object({ type: z.literal("challenge"), nonce: z.string().uuid(), proof: identityProof });
const authenticateFrame = z.object({ type: z.literal("authenticate"), proof: identityProof });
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

export class WorkspaceHosts {
  readonly id: string;
  private readonly self: HostIdentity;
  private readonly peers = new Map<string, Peer>();
  private readonly sockets = new Set<ServerSocket>();
  private membership?: Membership;
  private coordinator?: Coordinator;
  private reconnect?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private knownDirectory?: Directory;
  private readingDirectory?: Promise<Directory>;
  private joining = false;
  private attempt?: JoinAttempt;

  constructor(
    private readonly database: EntraDatabase,
    private readonly pairing: PairingService,
    private readonly options: {
      name?: string;
      tailnet?: WorkspaceTailnet;
      listAgents(): Agent[];
      handle(call: WorkspaceCall, originHostId: string): unknown | Promise<unknown>;
      changed(): void;
    },
  ) {
    this.id = pairing.fingerprint;
    const profile = database.sqlite.prepare("SELECT display_name FROM workspace_host_profile WHERE singleton = 1").get();
    this.self = {
      id: this.id, name: typeof profile?.display_name === "string" ? profile.display_name : (options.name?.trim() || hostname()).slice(0, 128),
      platform: process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "other",
    };
    const saved = database.sqlite.prepare("SELECT endpoint, public_key, name, snapshot, embedded_tailnet FROM workspace_membership WHERE singleton = 1")
      .get() as (Membership & { snapshot: string | null }) | undefined;
    this.membership = saved;
    if (saved?.snapshot) this.knownDirectory = directorySchema.parse(JSON.parse(saved.snapshot));
  }

  get coordinatorId(): string {
    return this.membership ? hostId(this.membership.public_key) : this.id;
  }

  get isMember(): boolean {
    return !!this.membership;
  }

  get shared(): boolean {
    return this.isMember || this.activeHosts().length > 0;
  }

  start(): void {
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.attempt?.abort.abort();
    clearTimeout(this.reconnect);
    this.coordinator?.wire?.close();
    this.coordinator?.socket.close();
    for (const socket of this.sockets) socket.terminate();
    await this.attempt?.completion;
    await this.options.tailnet?.close();
  }

  invite(endpoint: string): WorkspaceInvite {
    if (this.membership || this.joining) throw new ServiceError(409, "Create invitations on the workspace host");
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
    return invite;
  }

  redeem({ pairCode, name, platform, proof }: z.infer<typeof redeemWorkspaceBody>): HostIdentity {
    if (this.membership || this.joining || !provesIdentity(proof, inviteNonce(pairCode))) throw new InvalidPairingCodeError();
    const id = hostId(proof.serverPubKey);
    if (id === this.id) throw new ServiceError(409, "This daemon already hosts the workspace");
    const changed = this.database.transaction(() => {
      const hash = codeHash(pairCode), now = new Date().toISOString();
      const invite = this.database.sqlite.prepare("SELECT expires_at, redeemed_by FROM workspace_invites WHERE code_hash = ?").get(hash);
      if (typeof invite?.expires_at !== "string" || invite.expires_at <= now) throw new InvalidPairingCodeError();
      if (invite.redeemed_by) {
        // The same signed request may be retried after a lost HTTP response.
        if (invite.redeemed_by === id && this.host(id)?.revoked === 0) return false;
        throw new InvalidPairingCodeError();
      }
      this.database.sqlite.prepare(`
        INSERT INTO workspace_hosts (id, public_key, name, platform) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, platform = excluded.platform, revoked = 0
      `).run(id, proof.serverPubKey, name, platform);
      this.database.sqlite.prepare("UPDATE workspace_invites SET redeemed_by = ? WHERE code_hash = ?").run(id, hash);
      return true;
    });
    if (changed) this.changed();
    return this.self;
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
    attempt.completion = this.join(invite, { signal, switchTailnet, publish: (progress) => {
      if (progress.phase === "preparing_tailnet") embedded = true;
      attempt.state = { id, ...progress };
    } }).then(() => {
      attempt.state = { id, phase: "joined" };
    }, (error: unknown) => {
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
    if (this.joining || (this.membership && this.membership.public_key !== invite.serverPubKey)) {
      throw new ServiceError(409, "Leave the current workspace before joining another");
    }
    if (invite.serverPubKey === this.pairing.serverPubKey) throw new ServiceError(409, "Open this invitation on the other host");
    if (Date.parse(invite.expiresAt) <= Date.now()) throw new InvalidPairingCodeError();
    if (this.activeHosts().length) throw new ServiceError(409, "Remove the hosts that joined this workspace before joining another");
    const endpoint = workspaceEndpoint(invite.endpoint);
    this.joining = true;
    try {
      const dispatcher = await this.verifyJoinHost(endpoint, invite.serverPubKey, guided);
      guided?.signal.throwIfAborted();
      if (Date.parse(invite.expiresAt) <= Date.now()) throw new InvalidPairingCodeError();
      guided?.publish({ phase: "redeeming" });
      const redeemed = WorkspaceHostIdentitySchema.safeParse(await this.fetchJson("redeem", endpoint + redeemWorkspacePath, {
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
      this.database.sqlite.prepare(`
        INSERT INTO workspace_membership (singleton, endpoint, public_key, name, embedded_tailnet) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT (singleton) DO UPDATE SET endpoint = excluded.endpoint, name = excluded.name, embedded_tailnet = excluded.embedded_tailnet
      `).run(endpoint, invite.serverPubKey, host.name, embedded);
      this.membership = { endpoint, public_key: invite.serverPubKey, name: host.name, embedded_tailnet: embedded };
      this.changed();
      clearTimeout(this.reconnect);
      const previous = this.coordinator;
      this.coordinator = undefined;
      previous?.socket.close();
      this.connect();
    } finally {
      this.joining = false;
    }
  }

  private async verifyJoinHost(endpoint: string, publicKey: string, guided?: GuidedJoin): Promise<Dispatcher | undefined> {
    const tailnet = isTailnetHost(new URL(endpoint).hostname) ? this.options.tailnet : undefined;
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
      try { return await verify(); }
      catch (error) {
        guided.signal.throwIfAborted();
        if (!tailnet || !(error instanceof WorkspaceJoinError) || !unreachable.has(error.reason)) throw error;
      }
    }
    if (!tailnet) throw new ServiceError(400, "Embedded Tailscale is unavailable for this invitation");
    await tailnet.authorize(guided.signal, guided.publish, guided.switchTailnet);
    guided.publish({ phase: "checking" });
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
    if (!this.membership) throw new ServiceError(409, "This daemon hosts its own workspace");
    // The coordinator records the revocation before this daemon drops its membership.
    await this.call(this.coordinatorId, "leave", null);
    this.clearMembership();
  }

  revoke(id: string): void {
    if (this.membership) throw new ServiceError(403, "Remove hosts from the workspace host");
    if (!this.database.sqlite.prepare("UPDATE workspace_hosts SET revoked = 1, snapshot = NULL WHERE id = ? AND revoked = 0").run(id).changes) {
      throw new ServiceError(404, "Workspace host not found");
    }
    this.peers.get(id)?.socket.close(revokedClose, "Host removed");
    this.changed();
  }

  async rename(id: string, name: string): Promise<void> {
    if (!this.membership) {
      this.renameOnCoordinator(id, name, this.id);
      return;
    }
    if (id !== this.id) throw new ServiceError(403, "Rename other hosts from the workspace host");
    await this.call(this.coordinatorId, "rename_host", { id, name });
    this.saveSelfName(name);
    this.changed();
  }

  private renameOnCoordinator(id: string, name: string, originHostId: string): void {
    if (this.membership || (originHostId !== this.id && originHostId !== id)) {
      throw new ServiceError(403, "Rename other hosts from the workspace host");
    }
    if (id === this.id) this.saveSelfName(name);
    else if (!this.database.sqlite.prepare("UPDATE workspace_hosts SET display_name = ? WHERE id = ? AND revoked = 0").run(name, id).changes) {
      throw new ServiceError(404, "Workspace host not found");
    }
    this.changed();
  }

  private saveSelfName(name: string): void {
    this.database.sqlite.prepare("INSERT OR REPLACE INTO workspace_host_profile (singleton, display_name) VALUES (1, ?)").run(name);
    this.self.name = name;
  }

  async overview() {
    let directory: Directory;
    if (!this.membership) directory = await this.directory();
    else {
      const current = this.coordinator?.wire;
      const hubKey = this.membership.public_key;
      try {
        if (!current) throw new Error("Offline");
        directory = directorySchema.parse(await this.call(this.coordinatorId, "directory", null));
        if (this.membership?.public_key === hubKey) {
          this.knownDirectory = directory;
          const snapshot = JSON.stringify(directory);
          this.database.sqlite.prepare("UPDATE workspace_membership SET snapshot = ? WHERE singleton = 1 AND snapshot IS NOT ?")
            .run(snapshot, snapshot);
        }
      } catch {
        const previous = this.knownDirectory;
        const offline = previous?.hosts ?? [{ id: this.coordinatorId, name: this.membership?.name || "Workspace",
          platform: "other" as const, online: false, agents: [] }];
        const selfName = previous?.hosts.find(({ id }) => id === this.id)?.name ?? this.self.name;
        directory = { selection: previous?.selection ?? null,
          hosts: [...offline.filter(({ id }) => id !== this.id).map((host) => ({ ...host, online: false })),
            { ...this.self, name: selfName, online: true, agents: this.options.listAgents() }] };
      }
    }
    return { ...directory, hostId: this.id, workspaceId: this.coordinatorId };
  }

  async select(selection: WorkspaceSelection): Promise<void> {
    await this.call(this.coordinatorId, "select", selection);
  }

  async call(id: string, action: WorkspaceCall["action"], data: unknown): Promise<unknown> {
    const call: WorkspaceCall = { hostId: id, action, data };
    if (id === this.id) return this.handleLocal(call, this.id);
    if (this.membership) {
      if (!this.coordinator?.wire) throw new ServiceError(503, "The workspace host is offline");
      return this.coordinator.wire.call(call);
    }
    return this.forward(call, this.id);
  }

  accept(socket: ServerSocket): void {
    this.sockets.add(socket);
    const nonce = crypto.randomUUID();
    let identity: string | undefined;
    let wire: WorkspaceWire | undefined;
    let alive = true;
    const shutdown = setTimeout(() => socket.close(1008, "Authentication timed out"), 8_000).unref();
    const heartbeat = setInterval(() => {
      if (!alive || socket.bufferedAmount > workspacePayloadLimit) return socket.terminate();
      alive = false;
      socket.ping();
    }, 15_000).unref();
    socket.on("pong", () => { alive = true; });
    socket.on("error", () => socket.terminate());
    socket.once("close", () => {
      clearTimeout(shutdown);
      clearInterval(heartbeat);
      wire?.close();
      this.sockets.delete(socket);
      if (identity && this.peers.get(identity)?.socket === socket) {
        this.peers.delete(identity);
        this.changed();
      }
    });
    socket.on("message", (data: Buffer | Buffer[] | ArrayBuffer, binary: boolean) => {
      if (binary) return socket.close(1003, "Expected text");
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      const frame = workspaceFrame(bytes.toString("utf8"));
      if (wire) return wire.receive(frame);
      const parsed = authenticateFrame.safeParse(frame);
      if (!parsed.success || this.membership || !provesIdentity(parsed.data.proof, "workspace-node:" + nonce)) {
        return socket.close(1008, "Invalid host proof");
      }
      const id = hostId(parsed.data.proof.serverPubKey);
      const row = this.host(id);
      if (!row || row.revoked || row.public_key !== parsed.data.proof.serverPubKey) return socket.close(revokedClose, "Host removed");
      identity = id;
      const peer = this.peers.get(id);
      peer?.wire.close();
      peer?.socket.close(1012, "Host reconnected");
      clearTimeout(shutdown);
      wire = new WorkspaceWire((text) => {
        if (socket.readyState !== socket.OPEN) throw new ServiceError(503, "The host connection closed");
        socket.send(text);
      }, (call) => {
        if (this.peers.get(id)?.socket !== socket || this.host(id)?.revoked !== 0) throw new ServiceError(403, "Host access was revoked");
        return this.forward(call, id);
      });
      this.peers.set(id, { socket, wire });
      socket.send(JSON.stringify({ type: "ready" }));
      this.changed();
    });
    socket.send(JSON.stringify({ type: "challenge", nonce, proof: this.pairing.signChallenge("workspace-hub:" + nonce) }));
  }

  private connect(): void {
    const membership = this.membership;
    if (!membership || this.stopped || this.coordinator) return;
    const url = new URL(workspaceSocketPath, membership.endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const dispatcher = membership.embedded_tailnet ? this.options.tailnet?.dispatcher : undefined;
    const socket = new WebSocket(url, dispatcher ? { dispatcher } : undefined);
    const connection: Coordinator = { socket };
    this.coordinator = connection;
    let verified = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout(() => socket.close(), 10_000).unref();
    socket.addEventListener("error", () => socket.close());
    socket.addEventListener("close", (event) => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      connection.wire?.close();
      if (this.coordinator !== connection) return;
      this.coordinator = undefined;
      if (verified && event.code === revokedClose) this.clearMembership();
      else if (!this.stopped && this.membership) {
        this.reconnect = setTimeout(() => this.connect(), 2_000).unref();
        this.changed();
      }
    });
    socket.addEventListener("message", (event) => {
      const frame = workspaceFrame(event.data);
      if (connection.wire) return connection.wire.receive(frame);
      if (verified && typeof frame === "object" && frame && "type" in frame && frame.type === "ready") {
        clearTimeout(timeout);
        connection.wire = new WorkspaceWire((text) => {
          if (socket.readyState !== WebSocket.OPEN) throw new ServiceError(503, "The workspace connection closed");
          socket.send(text);
        }, (call) => {
          if (this.coordinator !== connection || call.hostId !== this.id || !call.originHostId) {
            throw new ServiceError(403, "This request is outside the joined workspace");
          }
          return this.handleLocal(call, call.originHostId);
        });
        heartbeat = setInterval(() => {
          void connection.wire?.call({ hostId: hostId(membership.public_key), action: "ping", data: null }).catch(() => socket.close());
        }, 15_000).unref();
        this.changed();
        return;
      }
      const challenge = challengeFrame.safeParse(frame);
      if (verified || !challenge.success || challenge.data.proof.serverPubKey !== membership.public_key ||
          !provesIdentity(challenge.data.proof, "workspace-hub:" + challenge.data.nonce)) return socket.close();
      verified = true;
      socket.send(JSON.stringify({ type: "authenticate", proof: this.pairing.signChallenge("workspace-node:" + challenge.data.nonce) }));
    });
  }

  private clearMembership(): void {
    if (!this.membership) return;
    clearTimeout(this.reconnect);
    this.database.sqlite.prepare("DELETE FROM workspace_membership WHERE singleton = 1").run();
    this.membership = undefined;
    this.knownDirectory = undefined;
    this.coordinator?.socket.close();
    this.changed();
  }

  private async forward(call: WorkspaceCall, originHostId: string): Promise<unknown> {
    if (call.hostId === this.id) return this.handleLocal(call, originHostId);
    if (this.host(call.hostId)?.revoked !== 0) throw new ServiceError(404, "Workspace host not found");
    const peer = this.peers.get(call.hostId);
    if (!peer) throw new ServiceError(503, "The target host is offline");
    return peer.wire.call({ ...call, originHostId });
  }

  private handleLocal(call: WorkspaceCall, originHostId: string): unknown {
    switch (call.action) {
      case "ping": return true;
      case "agents": return this.options.listAgents();
      case "directory":
        if (this.membership) throw new ServiceError(403, "Use the workspace host for the directory");
        return this.directory();
      case "select": {
        if (this.membership) throw new ServiceError(403, "Use the workspace host to store a selection");
        const selection = WorkspaceSelectionSchema.parse(call.data);
        if (selection.hostId !== this.id && this.host(selection.hostId)?.revoked !== 0) {
          throw new ServiceError(404, "Workspace host not found");
        }
        this.database.sqlite.prepare(`
          INSERT OR REPLACE INTO workspace_selection (singleton, host_id, conversation_id) VALUES (1, ?, ?)
        `).run(selection.hostId, selection.conversationId);
        return true;
      }
      case "rename_host": {
        const rename = workspaceHostRename.safeParse(call.data);
        if (!rename.success) throw new ServiceError(400, "Invalid workspace host name");
        this.renameOnCoordinator(rename.data.id, rename.data.name, originHostId);
        return true;
      }
      case "leave":
        if (originHostId === this.id) throw new ServiceError(403, "A joined host must request to leave");
        // Reply on the existing link before closing it.
        setImmediate(() => {
          if (!this.stopped) this.peers.get(originHostId)?.socket.close(revokedClose, "Host left");
        });
        this.database.sqlite.prepare("UPDATE workspace_hosts SET revoked = 1, snapshot = NULL WHERE id = ?").run(originHostId);
        this.changed();
        return true;
      default: return this.options.handle(call, originHostId);
    }
  }

  private directory(): Promise<Directory> {
    return this.readingDirectory ??= this.readDirectory().finally(() => { this.readingDirectory = undefined; });
  }

  private async readDirectory(): Promise<Directory> {
    const remote = await Promise.all(this.activeHosts().map(async (host) => {
      const peer = this.peers.get(host.id);
      if (peer) {
        try {
          const agents = agentDirectory.parse(await peer.wire.call({
            hostId: host.id, originHostId: this.id, action: "agents", data: null,
          }));
          if (this.peers.get(host.id) === peer && this.host(host.id)?.revoked === 0) {
            this.database.sqlite.prepare("UPDATE workspace_hosts SET snapshot = ? WHERE id = ?").run(JSON.stringify(agents), host.id);
            return { id: host.id, name: host.name, platform: host.platform, online: true, agents };
          }
        } catch {
          /* The last published roster is available while this host reconnects. */
        }
      }
      const agents = host.snapshot ? agentDirectory.parse(JSON.parse(host.snapshot)) : [];
      return { id: host.id, name: host.name, platform: host.platform, online: false, agents };
    }));
    const row = this.database.sqlite.prepare("SELECT host_id AS hostId, conversation_id AS conversationId FROM workspace_selection WHERE singleton = 1").get();
    const selection = row ? WorkspaceSelectionSchema.parse(row) : null;
    return { hosts: [{ ...this.self, online: true, agents: this.options.listAgents() },
      ...remote.flatMap((host) => {
        const current = this.host(host.id);
        return current?.revoked === 0 ? [{ ...host, name: current.display_name ?? current.name }] : [];
      })], selection };
  }

  private host(id: string): HostRow | undefined {
    return this.database.sqlite.prepare("SELECT * FROM workspace_hosts WHERE id = ?").get(id) as HostRow | undefined;
  }

  private activeHosts(): HostRow[] {
    return this.database.sqlite.prepare("SELECT * FROM workspace_hosts WHERE revoked = 0 ORDER BY name, id").all() as HostRow[];
  }

  private changed(): void {
    if (!this.stopped) this.options.changed();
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
