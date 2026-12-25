import { createHash } from "node:crypto";
import { ActiveConnectorKindSchema, AgentCloudIdentitySchema, ConnectorAccountSchema, ConnectorGrantSchema, ConnectorKindSchema, GitHubDeliverySchema, GitHubRuleSchema,
  WorkspaceHostIdSchema, WorkspaceItemIdSchema, parseWorkspaceItemId, workspaceItemId, type ConnectorBotInfo } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import { z } from "zod";
import { ConnectorTokenSchema, OAuthApplicationSchema, validateApplication, type OAuthApplications } from "./connector-auth.js";
import type { WorkspaceHosts } from "./workspace-hosts.js";

export const accountSchema = ConnectorAccountSchema.extend({
  githubRelay: z.string().optional(), subject: z.string().min(1), token: ConnectorTokenSchema, oauth: z.boolean().default(false),
});
const uuid = z.string().uuid();
const ruleSchema = GitHubRuleSchema.extend({ id: uuid });
const ticket = GitHubDeliverySchema.extend({ ruleId: uuid });
const stamp = z.string().regex(/^\d{16}-[0-9a-f]{64}$/u);
const connectorBot = z.object({
  id: WorkspaceItemIdSchema,
  name: z.string().max(256),
  providerId: z.string().max(128).optional(),
  cloudIdentity: AgentCloudIdentitySchema.optional(),
  connectorCapabilities: z.array(ConnectorKindSchema).max(10).optional(),
});
const member = z.object({ id: WorkspaceHostIdSchema, accounts: z.array(uuid),
  bots: z.array(connectorBot).max(1000) });
const item = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("account"), account: accountSchema, app: OAuthApplicationSchema.optional(), webhook: z.boolean() }),
  z.object({ kind: z.literal("grant"), grant: ConnectorGrantSchema }),
  z.object({ kind: z.literal("rule"), rule: ruleSchema }),
  z.object({ kind: z.literal("block"), host: WorkspaceHostIdSchema }),
]);
const keySchema = z.string().regex(/^(account|grant:[a-f0-9]{64}~[\w.-]{1,128}|rule:[a-f0-9-]{36}|block:[a-f0-9]{64})$/u);
const version = z.object({ stamp, removed: z.boolean() });
const row = version.extend({ key: keySchema, value: item.optional() });
const appVersions = z.record(ConnectorKindSchema, stamp);
const replica = z.object({
  workspace: WorkspaceHostIdSchema,
  appVersions: appVersions.default({}),
  importedApps: z.array(ConnectorAccountSchema.shape.kind).default([]),
  versions: z.record(uuid, z.record(keySchema, version)),
  imported: z.array(uuid), members: z.array(member), tickets: z.array(ticket), webhooks: z.array(uuid),
});
export const replicaSchema = replica.optional();
type Replica = z.infer<typeof replica>;
type Row = z.infer<typeof row>;
type Item = z.infer<typeof item>;
type State = {
  accounts: z.infer<typeof accountSchema>[]; grants: z.infer<typeof ConnectorGrantSchema>[];
  rules: z.infer<typeof ruleSchema>[]; applications: OAuthApplications; replica?: Replica;
};
const request = z.object({
  workspace: WorkspaceHostIdSchema, wanted: z.record(uuid, z.string().max(64)), knownApps: appVersions.optional(),
}).strict();
const response = z.object({
  // Optional for peers that only exchange app settings when an account joins.
  applications: z.record(ConnectorKindSchema, z.object({ stamp, app: OAuthApplicationSchema.optional() })).optional(),
  workspace: WorkspaceHostIdSchema, accounts: z.array(ConnectorAccountSchema).max(512), member,
  updates: z.array(z.object({ id: uuid, rows: z.array(row).max(10000), tickets: z.array(ticket).max(512) })).max(512),
  removed: z.array(uuid), blocked: z.array(uuid),
});
type Sync = z.infer<typeof response>;
type Peer = ReturnType<WorkspaceHosts["connectorDirectory"]>["peers"][number];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const globalId = (self: string, agent: string) => parseWorkspaceItemId(agent) ? agent : workspaceItemId(self, agent);
function localId(self: string, agent: string) {
  const target = parseWorkspaceItemId(agent);
  if (!target) throw new ServiceError(400, "Invalid connector Bot identity");
  return target.hostId === self ? target.id : agent;
}
function key(entry: Item) {
  switch (entry.kind) {
    case "account": return "account";
    case "grant": return "grant:" + entry.grant.agentId;
    case "rule": return "rule:" + entry.rule.id;
    case "block": return "block:" + entry.host;
  }
}
function empty(workspace: string): Replica {
  return { workspace, appVersions: {}, importedApps: [], imported: [], versions: {}, members: [], tickets: [], webhooks: [] };
}
function forget<T extends State>(state: T, id: string) {
  const account = state.accounts.find(a => a.id === id);
  state.accounts = state.accounts.filter(a => a.id !== id);
  if (account && state.replica?.importedApps.includes(account.kind) && !state.replica.appVersions[account.kind] &&
      !state.accounts.some(a => a.kind === account.kind && a.oauth)) {
    delete state.applications[account.kind];
    state.replica.importedApps = state.replica.importedApps.filter(kind => kind !== account.kind);
  }
  state.grants = state.grants.filter(g => g.connectionId !== id);
  state.rules = state.rules.filter(r => r.connectionId !== id);
  const m = state.replica!;
  m.imported = m.imported.filter(v => v !== id);
  m.webhooks = m.webhooks.filter(v => v !== id);
  m.tickets = m.tickets.filter(v => v.connectionId !== id);
  delete m.versions[id];
}

// Version credentials, individual Bot grants and rules independently. Values
// live in the existing encrypted connector file, never the shared SQLite mesh.
export class ConnectorReplica<T extends State> {
  private readonly catalogs = new Map<string, Sync["accounts"]>();
  private readonly busy = new Set<string>();
  private readonly appPeers = new Set<string>();
  private clock = 0;
  private generation = 0;
  private self: string;
  constructor(private readonly hosts: WorkspaceHosts, private readonly read: () => T,
    private readonly write: (state: T) => void,
    private readonly bots: () => z.infer<typeof member>["bots"],
    private readonly application: (kind: T["accounts"][number]["kind"]) => z.infer<typeof OAuthApplicationSchema> | undefined,
    private readonly webhook: () => boolean, private readonly drain: () => void,
    private readonly changed: () => void,
    private readonly verifyBot?: (hostId: string, bot: z.infer<typeof connectorBot>) => ConnectorBotInfo) {
    this.self = hosts.id;
    for (const value of Object.values(read().replica?.appVersions ?? {})) {
      this.clock = Math.max(this.clock, Number(value.slice(0, 16)));
    }
    for (const stamps of Object.values(read().replica?.versions ?? {})) {
      for (const v of Object.values(stamps)) this.clock = Math.max(this.clock, Number(v.stamp.slice(0, 16)));
    }
  }

  private next(removed = false) {
    this.clock = Math.max(Date.now(), this.clock + 1);
    return { stamp: String(this.clock).padStart(16, "0") + "-" + this.self, removed };
  }

  private values(state: T, id: string) {
    const result = new Map<string, Item>();
    const account = state.accounts.find(a => a.id === id);
    if (!account || account.kind === "outlook") return result;
    const app = account.oauth ? state.applications[account.kind] ?? this.application(account.kind) : undefined;
    result.set("account", { kind: "account", account, app,
      webhook: account.kind === "github" && (this.webhook() || !!state.replica?.webhooks.includes(id)) });
    for (const grant of state.grants) if (grant.connectionId === id) {
      const value = { ...grant, agentId: globalId(this.self, grant.agentId) };
      result.set("grant:" + value.agentId, { kind: "grant", grant: value });
    }
    for (const rule of state.rules) if (rule.connectionId === id) {
      result.set("rule:" + rule.id, { kind: "rule", rule: { ...rule, agentId: globalId(this.self, rule.agentId) } });
    }
    return result;
  }

  track(before: T, after: T) {
    if (!after.replica) return;
    const m = after.replica = structuredClone(after.replica);
    for (const kind of ActiveConnectorKindSchema.options) {
      if (before.applications[kind] !== after.applications[kind]) {
        m.importedApps = m.importedApps.filter(k => k !== kind);
        m.appVersions[kind] = this.next().stamp;
      }
    }
    for (const id of new Set([...before.accounts, ...after.accounts].map(a => a.id))) {
      const old = this.values(before, id), current = this.values(after, id);
      if (!current.size && !old.size) continue;
      if (!current.size && old.size) {
        m.tickets = m.tickets.filter(t => t.connectionId !== id);
        m.imported = m.imported.filter(v => v !== id);
        m.webhooks = m.webhooks.filter(v => v !== id);
      }
      const versions = m.versions[id] ??= {};
      for (const name of new Set([...old.keys(), ...current.keys()])) {
        if (!versions[name] || JSON.stringify(old.get(name)) !== JSON.stringify(current.get(name))) {
          versions[name] = this.next(!current.has(name));
        }
      }
    }
  }

  settings() {
    const state = this.read();
    const { peers } = this.hosts.connectorDirectory();
    const available = new Map<string, Sync["accounts"][number]>();
    for (const p of peers) if (p.online) for (const a of this.catalogs.get(p.id) ?? []) {
      if (!state.replica?.versions[a.id]?.account?.removed && !state.accounts.some(local => local.id === a.id)) available.set(a.id, a);
    }
    return {
      availableAccounts: [...available.values()],
      connectorHosts: peers.flatMap(p => {
        const saved = state.replica?.members.find(v => v.id === p.id);
        if (!saved) return [];
        return [{ ...saved, name: p.name, blocked: state.accounts.filter(a => this.blocked(a.id, p.id)).map(a => a.id), accounts: saved.accounts.filter(id => !this.blocked(id, p.id)),
          bots: saved.bots.map(b => this.verifyBot ? this.verifyBot(p.id, b) : { ...b, id: workspaceItemId(p.id, b.id) }) }];
      }),
    };
  }

  findBot(id: string, agentId: string): ConnectorBotInfo | undefined {
    for (const host of this.settings().connectorHosts) {
      if (!host.accounts.includes(id)) continue;
      const bot = host.bots.find(b => b.id === agentId);
      if (bot) return bot;
    }
    return undefined;
  }

  hasBot(id: string, agentId: string) {
    return !!this.findBot(id, agentId);
  }

  hasOtherCopy(id: string) {
    return this.hosts.connectorDirectory().peers.some(p => p.online && !this.blocked(id, p.id) &&
      this.catalogs.get(p.id)?.some(a => a.id === id));
  }

  // GitHub rotates single-use refresh tokens. A late failure must not
  // invalidate the successful renewal already held by another peer.
  async reconcile(id: string) {
    await Promise.all(this.hosts.connectorDirectory().peers.filter(p => p.online && !this.blocked(id, p.id) &&
      this.catalogs.get(p.id)?.some(a => a.id === id)).map(p => this.pull(p).catch(() => undefined)));
  }

  private blocked(id: string, peer: string) {
    return this.read().replica?.versions[id]?.["block:" + peer]?.removed === false;
  }

  private digest(m: Replica, id: string) {
    return hash([Object.entries(m.versions[id] ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      m.tickets.filter(t => t.connectionId === id).map(t => t.taskId).sort()]);
  }

  exchange(peer: string, raw: unknown): Sync {
    const { workspace, wanted, knownApps } = request.parse(raw);
    const state = this.read(), m = state.replica;
    if (!m || workspace !== m.workspace || workspace !== this.hosts.connectorDirectory().workspace) {
      throw new ServiceError(403, "Connector workspace changed");
    }
    const accounts = state.accounts.filter(a => a.kind !== "outlook" && !this.blocked(a.id, peer)).map(a => ConnectorAccountSchema.parse(a));
    const result: Sync = { workspace, accounts, member: { id: this.self, accounts: accounts.map(a => a.id), bots: this.bots() },
      updates: [], removed: [], blocked: [] };
    // Only saved workspace settings go in the encrypted reply. Environment
    // defaults and account tokens are never published in the app directory.
    result.applications = {};
    if (knownApps) for (const kind of ActiveConnectorKindSchema.options) {
      const stamp = m.appVersions[kind];
      if (stamp && stamp > (knownApps[kind] ?? "")) result.applications[kind] = { stamp, app: state.applications[kind] };
    }
    for (const [id, known] of Object.entries(wanted)) {
      if (m.versions[id]?.account?.removed) { result.removed.push(id); continue; }
      if (this.blocked(id, peer)) { result.blocked.push(id); continue; }
      if (!accounts.some(a => a.id === id) || this.digest(m, id) === known) continue;
      const items = this.values(state, id);
      const rows = Object.entries(m.versions[id] ?? {}).map(([key, v]): Row => ({
        ...v, key, value: v.removed ? undefined : key.startsWith("block:")
          ? { kind: "block", host: key.slice(6) } : items.get(key),
      }));
      result.updates.push({ id, rows, tickets: m.tickets.filter(t => t.connectionId === id) });
    }
    return result;
  }

  tick() {
    const { workspace, peers } = this.hosts.connectorDirectory();
    const state = this.read();
    if (state.replica?.workspace !== workspace) {
      this.catalogs.clear();
      this.appPeers.clear();
      this.generation++;
      const next = structuredClone(state);
      for (const id of state.replica?.imported ?? []) forget(next, id);
      next.grants = next.grants.filter(g => !parseWorkspaceItemId(g.agentId));
      next.rules = next.rules.filter(r => !parseWorkspaceItemId(r.agentId));
      for (const kind of state.replica?.importedApps ?? []) {
        delete next.applications[kind];
        next.accounts = next.accounts.map(a => a.kind === kind && a.oauth ? { ...a, needsSignIn: true } : a);
      }
      next.replica = empty(workspace);
      this.track({ ...state, applications: next.applications }, next);
      this.write(next);
    }
    // Seed pre-upgrade settings once, below any explicit change or deletion.
    const saved = this.read();
    const missing = ActiveConnectorKindSchema.options.filter(kind => saved.applications[kind] &&
      !saved.replica!.appVersions[kind] && !saved.replica!.importedApps.includes(kind));
    if (missing.length) {
      const replica = structuredClone(saved.replica!);
      for (const kind of missing) replica.appVersions[kind] = "0000000000000000-" + this.self;
      this.write({ ...saved, replica });
    }
    const revoked = this.hosts.revokedConnectorHosts();
    const local = this.read();
    if (revoked.size && local.replica?.members.some(v => revoked.has(v.id))) {
      const keep = (value: { agentId: string }) => !revoked.has(parseWorkspaceItemId(value.agentId)?.hostId ?? "");
      const next = { ...local, grants: local.grants.filter(keep), rules: local.rules.filter(keep),
        replica: { ...local.replica, members: local.replica.members.filter(v => !revoked.has(v.id)) } };
      this.track(local, next);
      for (const id of revoked) this.catalogs.delete(id);
      this.write(next);
    }
    for (const peer of peers) if (peer.online && !this.busy.has(peer.id)) {
      this.busy.add(peer.id);
      void this.pull(peer).catch(() => undefined).finally(() => this.busy.delete(peer.id));
    }
    this.drain();
  }

  setBlocked(id: string, host: string, blocked: boolean) {
    const state = this.read();
    if (state.accounts.some(a => a.id === id && a.kind === "outlook")) throw new ServiceError(410, "Outlook is retired.");
    if (!state.replica?.versions[id] || !this.hosts.connectorDirectory().peers.some(p => p.id === host)) {
      throw new ServiceError(404, "Unknown connector or host");
    }
    const next = { ...state, replica: structuredClone(state.replica) };
    if (blocked) {
      next.grants = state.grants.filter(g => g.connectionId !== id || parseWorkspaceItemId(g.agentId)?.hostId !== host);
      next.rules = state.rules.filter(r => r.connectionId !== id || parseWorkspaceItemId(r.agentId)?.hostId !== host);
      this.track(state, next);
    }
    next.replica.versions[id]!["block:" + host] = this.next(!blocked);
    this.write(next);
  }

  leave(id: string) {
    if (!this.read().accounts.some(a => a.id === id)) throw new ServiceError(404, "Unknown connector");
    const next = structuredClone(this.read());
    forget(next, id);
    this.generation++;
    this.write(next);
  }

  enqueue(item: z.infer<typeof ticket>) {
    const state = this.read();
    const m = state.replica;
    if (!m || m.tickets.some(t => t.taskId === item.taskId)) return;
    this.write({ ...state, replica: { ...m, tickets: recent([item, ...m.tickets]) } });
  }

  async join(id: string) {
    const local = this.read().accounts.find(a => a.id === id);
    if (local?.kind === "outlook") throw new ServiceError(410, "Outlook is retired.");
    if (local) return;
    const { peers } = this.hosts.connectorDirectory();
    for (const peer of peers) if (peer.online && this.catalogs.get(peer.id)?.some(a => a.id === id)) {
      try { await this.pull(peer, id); } catch (error) {
        if (error instanceof ServiceError && error.statusCode === 409) throw error;
      }
      if (this.read().accounts.some(a => a.id === id)) return;
    }
    throw new ServiceError(503, "No joined connector peer is available");
  }

  private async pull(peer: Peer, join?: string) {
    const generation = this.generation;
    const state = this.read(), m = state.replica!;
    const wanted = Object.fromEntries(state.accounts.filter(a => a.kind !== "outlook" && !this.blocked(a.id, peer.id)).map(a => [a.id, this.digest(m, a.id)]));
    if (join) wanted[join] = "";
    // Older peers strictly validate requests. Discover support with the old
    // request shape before asking for changed app versions on this link.
    const sync = async (withApps: boolean) => {
      const data = { workspace: m.workspace, wanted, ...(withApps && { knownApps: m.appVersions }) };
      const reply = response.parse(await this.hosts.connectorCall(peer.id, data));
      if (this.generation !== generation || reply.workspace !== m.workspace || reply.member.id !== peer.id) {
        throw new ServiceError(409, "Connector workspace changed");
      }
      return reply;
    };
    let reply: Sync;
    try {
      const supported = this.appPeers.has(peer.id);
      reply = await sync(supported);
      if (!supported && reply.applications) {
        this.appPeers.add(peer.id);
        reply = await sync(true);
      }
    } catch (error) {
      this.appPeers.delete(peer.id);
      throw error;
    }
    const retired = new Set(reply.accounts.filter(a => a.kind === "outlook").map(a => a.id));
    reply.accounts = reply.accounts.filter(a => !retired.has(a.id));
    reply.member.accounts = reply.member.accounts.filter(id => !retired.has(id));
    const catalogChanged = JSON.stringify(this.catalogs.get(peer.id) ?? []) !== JSON.stringify(reply.accounts);
    this.catalogs.set(peer.id, reply.accounts);
    const current = this.read();
    const previous = current.replica!.members.find(v => v.id === peer.id);
    let changed = JSON.stringify(previous) !== JSON.stringify(reply.member);
    const newer = ActiveConnectorKindSchema.options.filter(kind =>
      (reply.applications?.[kind]?.stamp ?? "") > (current.replica!.appVersions[kind] ?? ""));
    if (!changed && !newer.length && !reply.removed.length && !reply.blocked.length && !reply.updates.length) {
      if (catalogChanged) this.changed();
      return;
    }
    const next = { ...current, accounts: [...current.accounts], grants: [...current.grants], rules: [...current.rules],
      applications: { ...current.applications }, replica: structuredClone(current.replica!) };
    const replica = next.replica;
    if (changed) replica.members = [...replica.members.filter(v => v.id !== peer.id), reply.member];
    for (const kind of newer) {
      const { stamp, app } = reply.applications![kind]!;
      if (app) validateApplication(kind, app);
      this.clock = Math.max(this.clock, Number(stamp.slice(0, 16)));
      replica.appVersions[kind] = stamp;
      if (JSON.stringify(next.applications[kind]) !== JSON.stringify(app)) {
        next.accounts = next.accounts.map(a => a.kind === kind && a.oauth ? { ...a, needsSignIn: true } : a);
        replica.importedApps = replica.importedApps.filter(k => k !== kind);
        if (app) {
          next.applications[kind] = app;
          replica.importedApps.push(kind);
        } else delete next.applications[kind];
      }
      changed = true;
    }
    for (const id of [...reply.removed, ...reply.blocked]) {
      if (!wanted[id] || !next.accounts.some(a => a.id === id) || this.blocked(id, peer.id)) continue;
      forget(next, id);
      if (reply.removed.includes(id)) replica.versions[id] = { account: this.next(true) };
      changed = true;
    }
    for (const update of reply.updates) {
      const { id } = update;
      if (!(id in wanted) || this.blocked(id, peer.id) || replica.versions[id]?.account?.removed) continue;
      const exists = next.accounts.some(a => a.id === id);
      if (!exists && id !== join) continue;
      const versions = replica.versions[id] ??= {};
      for (const r of update.rows) {
        if (versions[r.key] && versions[r.key]!.stamp >= r.stamp) continue;
        if (r.removed !== !r.value || (r.value && r.key !== key(r.value))) throw new Error("Invalid connector record");
        this.clock = Math.max(this.clock, Number(r.stamp.slice(0, 16)));
        if (r.key === "account") {
          if (r.value?.kind !== "account" || r.value.account.id !== id) throw new Error("Invalid shared account");
          const { account, app, webhook } = r.value;
          if (account.kind === "outlook") throw new Error("Outlook is retired");
          if (app) validateApplication(account.kind, app);
          const local = next.accounts.find(a => a.id === id);
          if (local && (local.kind !== account.kind || local.subject !== account.subject)) throw new Error("Account changed");
          if (next.accounts.some(a => a.id !== id && a.kind === account.kind && a.subject === account.subject)) {
            throw new ServiceError(409, "This account is already connected locally.");
          }
          if (account.oauth && replica.appVersions[account.kind]) {
            // A stale account snapshot must never restore an old relay or
            // send its refresh token to an application chosen after login.
            const effective = next.applications[account.kind];
            if (JSON.stringify(effective) !== JSON.stringify(app)) account.needsSignIn = true;
          } else if (app) {
            const existing = next.applications[account.kind];
            if (existing && hash(existing) !== hash(app) && next.accounts.some(a => a.kind === account.kind && a.oauth && a.id !== id)) {
              throw new ServiceError(409, "Another account uses a different OAuth application.");
            }
            if (!existing && !replica.importedApps.includes(account.kind)) replica.importedApps.push(account.kind);
            next.applications[account.kind] = app;
          }
          next.accounts = [...next.accounts.filter(a => a.id !== id), account];
          if (!exists) replica.imported.push(id);
          replica.webhooks = replica.webhooks.filter(v => v !== id);
          if (webhook) replica.webhooks.push(id);
        } else if (r.key.startsWith("grant:")) {
          const agentId = localId(this.self, r.key.slice(6));
          next.grants = next.grants.filter(g => g.connectionId !== id || g.agentId !== agentId);
          if (r.value?.kind === "grant") {
            if (r.value.grant.connectionId !== id) throw new Error("Wrong grant");
            next.grants.push({ ...r.value.grant, agentId });
          }
        } else if (r.key.startsWith("rule:")) {
          next.rules = next.rules.filter(rule => rule.connectionId !== id || rule.id !== r.key.slice(5));
          if (r.value?.kind === "rule") {
            if (r.value.rule.connectionId !== id) throw new Error("Wrong rule");
            next.rules.push({ ...r.value.rule, agentId: localId(this.self, r.value.rule.agentId) });
          }
        }
        versions[r.key] = { stamp: r.stamp, removed: r.removed };
        changed = true;
      }
      if (!next.accounts.some(a => a.id === id)) throw new Error("Missing account");
      if (versions["block:" + this.self]?.removed === false) {
        forget(next, id);
        continue;
      }
      for (const t of update.tickets) if (t.connectionId === id && !replica.tickets.some(v => v.taskId === t.taskId)) {
        replica.tickets.push(t);
        changed = true;
      }
    }
    if (changed) {
      replica.tickets = recent(replica.tickets);
      this.write(next);
      this.drain();
    }
    if (changed || catalogChanged) this.changed();
  }
}
function recent(tickets: Replica["tickets"]) {
  return tickets.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.taskId.localeCompare(b.taskId)).slice(0, 512);
}
