import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  ConnectorAccountSchema, ConnectorGrantSchema, ConnectorKindSchema, ConnectorRuntimeSchema,
  type ConnectorAccount, type ConnectorGrant, type ConnectorKind, type ConnectorLogin, type ConnectorSettings,
} from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { LocalFileStore } from "@entra/storage";
import { z } from "zod";
import { ConnectorOAuth, ConnectorOAuthError, ConnectorTokenSchema, OAuthApplicationSchema,
  type ConnectorToken, type OAuthApplication } from "./connector-auth.js";

const accountSchema = ConnectorAccountSchema.extend({ subject: z.string().min(1), token: ConnectorTokenSchema, oauth: z.boolean().default(false) });
type Account = z.infer<typeof accountSchema>;
const auditSchema = z.object({
  at: z.string(), agentId: z.string(), runId: z.string(), connectionId: z.string(),
  tool: z.string(), status: z.enum(["completed", "failed", "denied"]),
});
const stateSchema = z.object({
  accounts: z.array(accountSchema), grants: z.array(ConnectorGrantSchema), nativeDisabled: z.array(ConnectorRuntimeSchema),
  applications: z.record(ConnectorKindSchema, OAuthApplicationSchema).default({}),
  audit: z.array(auditSchema),
});
type State = z.infer<typeof stateSchema>;
type Pending = { login: ConnectorLogin; controller: AbortController; expiresAt: number };
type LoginOptions = { nickname?: string; target?: string };
class AccountMismatch extends Error {
  constructor(readonly reason: NonNullable<ConnectorLogin["reason"]>) { super(reason); }
}
const accountId = z.union([z.string().min(1).max(320), z.number().int().safe()]).transform(String);
const keyName = "key";
const stateName = "settings.enc";

export const connectorApi = {
  github: "https://api.github.com",
  gmail: "https://gmail.googleapis.com/gmail/v1",
  outlook: "https://graph.microsoft.com/v1.0",
};

export class ConnectorService {
  private state: State;
  private key?: Buffer;
  private readonly logins = new Map<string, Pending>();
  private readonly renewals = new Map<string, Promise<Account>>();

  constructor(private readonly files: LocalFileStore, private readonly oauth: ConnectorOAuth) {
    this.state = this.read();
    oauth.setApplications(this.state.applications);
  }

  settings(): ConnectorSettings {
    const { grants, nativeDisabled } = this.state;
    return {
      accounts: this.state.accounts.map((account) => ConnectorAccountSchema.parse(account)),
      grants, nativeDisabled, signInAvailable: {
        github: this.oauth.available("github"), gmail: this.oauth.available("gmail"), outlook: this.oauth.available("outlook"),
      },
    };
  }

  runtimeDisabled(id: string): boolean {
    const runtime = ConnectorRuntimeSchema.safeParse(id);
    return runtime.success && this.state.nativeDisabled.includes(runtime.data);
  }

  setRuntime(id: z.infer<typeof ConnectorRuntimeSchema>, disabled: boolean): void {
    const nativeDisabled = this.state.nativeDisabled.filter((runtime) => runtime !== id);
    this.save({ ...this.state, nativeDisabled: disabled ? [...nativeDisabled, id] : nativeDisabled });
  }

  setApplication(kind: ConnectorKind, application: OAuthApplication): void {
    if (kind === "gmail" && !application.secret) throw new ServiceError(400, "Gmail requires a desktop OAuth client secret.");
    if ((kind !== "outlook" && application.tenant) || (kind === "outlook" && application.secret)) {
      throw new ServiceError(400, "The OAuth client has fields for a different service.");
    }
    if (JSON.stringify(this.state.applications[kind]) === JSON.stringify(application)) return;
    const applications = { ...this.state.applications, [kind]: application };
    const accounts = this.state.accounts.map((account) => account.kind === kind && account.oauth
      ? { ...account, needsSignIn: true } : account);
    this.save({ ...this.state, applications, accounts });
    this.oauth.setApplications(applications);
    for (const entry of this.logins.values()) {
      if (entry.login.kind === kind && entry.login.status === "pending") this.abortLogin(entry.login.id);
    }
  }

  setGrant(grant: ConnectorGrant): void {
    const account = this.account(grant.connectionId);
    if (grant.access === "write" && !account.canWrite) throw new ServiceError(409, "This account was connected with read-only access.");
    if (account.kind === "github" && !grant.repositories.length) throw new ServiceError(400, "Add at least one GitHub repository.");
    if (account.kind !== "github" && (grant.repositories.length || grant.writeRepositories !== undefined)) {
      throw new ServiceError(400, "Only GitHub uses repository restrictions.");
    }
    const repositories = [...new Set(grant.repositories)];
    const writeRepositories = account.kind === "github" && grant.access === "write"
      ? [...new Set(grant.writeRepositories ?? repositories)] : undefined;
    if (writeRepositories && (!writeRepositories.length || writeRepositories.some((repository) => !repositories.includes(repository)))) {
      throw new ServiceError(400, "Writable GitHub repositories must be selected from the readable repositories.");
    }
    const grants = this.withoutGrant(grant.connectionId, grant.agentId);
    this.save({ ...this.state, grants: [...grants, { ...grant, repositories, writeRepositories }] });
  }

  removeGrant(connectionId: string, agentId: string): void {
    this.save({ ...this.state, grants: this.withoutGrant(connectionId, agentId) });
  }

  private withoutGrant(connectionId: string, agentId: string) {
    return this.state.grants.filter((entry) => entry.connectionId !== connectionId || entry.agentId !== agentId);
  }

  async begin(kind: ConnectorKind, write: boolean, options: LoginOptions = {}): Promise<ConnectorLogin> {
    this.pruneLogins();
    if (options.target && options.target !== "new" && this.account(options.target).kind !== kind) {
      throw new ServiceError(400, "The selected account belongs to another connector.");
    }
    if ([...this.logins.values()].some(({ login }) => login.kind === kind && login.status === "pending")) {
      throw new ServiceError(409, "Finish or cancel the current sign-in for this service first.");
    }
    const id = randomUUID();
    const controller = new AbortController();
    const entry: Pending = {
      login: { id, kind, url: "", status: "pending" }, controller, expiresAt: Date.now() + 60_000,
    };
    this.logins.set(id, entry);
    try {
      const flow = await this.oauth.start(kind, write, controller.signal);
      Object.assign(entry.login, { url: flow.url, userCode: flow.userCode });
      entry.expiresAt = flow.expiresAt;
      void flow.completion.then(async ({ token, scope }) => {
        const canWrite = this.oauth.canWrite(kind, write, scope);
        const account = await this.connect(kind, token, canWrite, controller.signal, options);
        if (!controller.signal.aborted) Object.assign(entry.login, { status: "connected", account });
      }).catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof AccountMismatch) entry.login.reason = error.reason;
        Object.assign(entry.login, { status: "failed", error: "The provider could not complete sign-in. Check the account and retry." });
      });
      return entry.login;
    } catch (error) {
      this.logins.delete(id);
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(502, "The provider could not start sign-in.");
    }
  }

  login(id: string): ConnectorLogin {
    this.pruneLogins();
    const entry = this.logins.get(id);
    if (!entry) throw new ServiceError(404, "Connector sign-in not found.");
    return entry.login;
  }

  abortLogin(id: string): ConnectorLogin {
    const login = this.login(id);
    if (login.status === "pending") {
      login.status = "cancelled";
      this.logins.get(id)?.controller.abort();
    }
    return login;
  }

  close(): void {
    for (const entry of this.logins.values()) entry.controller.abort();
    this.logins.clear();
  }

  private pruneLogins(): void {
    const now = Date.now();
    for (const [id, entry] of this.logins) {
      if (entry.expiresAt < now && entry.login.status === "pending") {
        entry.controller.abort();
        Object.assign(entry.login, { status: "failed", error: "Sign-in expired. Start again." });
      }
      if (entry.expiresAt + 10 * 60_000 < now) this.logins.delete(id);
    }
  }

  async connect(kind: ConnectorKind, token: ConnectorToken, canWrite: boolean, signal: AbortSignal,
    login?: LoginOptions): Promise<ConnectorAccount> {
    const account = await this.identity(kind, token.access, signal);
    signal.throwIfAborted();
    const existing = this.state.accounts.find(({ kind: provider, subject }) => provider === kind && subject === account.subject);
    // A second sign-in must not replace the first account's token or downgrade its Bot grants.
    if (login?.target === "new" && existing) throw new AccountMismatch("already_connected");
    if (login?.target && login.target !== "new" && existing?.id !== login.target) throw new AccountMismatch("account_mismatch");
    const saved: Account = { ...account, kind, id: existing?.id ?? randomUUID(), nickname: login?.nickname ?? existing?.nickname,
      token, canWrite, needsSignIn: false, oauth: !!login };
    const accounts = [...this.state.accounts.filter(({ id }) => id !== saved.id), saved];
    const grants = canWrite ? this.state.grants : this.state.grants.map((grant) => grant.connectionId === saved.id
      ? { ...grant, access: "read" as const, writeRepositories: undefined } : grant);
    this.save({ ...this.state, accounts, grants });
    return ConnectorAccountSchema.parse(saved);
  }

  rename(id: string, nickname?: string): void {
    this.replaceAccount({ ...this.account(id), nickname });
  }

  async disconnect(id: string): Promise<void> {
    const account = this.account(id);
    this.save({ ...this.state, accounts: this.state.accounts.filter((entry) => entry.id !== id),
      grants: this.state.grants.filter((grant) => grant.connectionId !== id) });
    await this.oauth.revoke(account.kind, account.token).catch(() => {});
  }

  forBot(agentId: string) {
    return this.state.grants.flatMap((grant) => {
      if (grant.agentId !== agentId) return [];
      const account = this.state.accounts.find(({ id }) => id === grant.connectionId);
      return account?.needsSignIn === false ? [{ account: ConnectorAccountSchema.parse(account), grant }] : [];
    });
  }

  authorize(agentId: string, id: string, kind: ConnectorKind, write: boolean, repository?: string): void {
    const account = this.state.accounts.find((entry) => entry.id === id && entry.kind === kind);
    const grant = this.state.grants.find((entry) => entry.agentId === agentId && entry.connectionId === id);
    const available = write ? grant?.writeRepositories ?? grant?.repositories : grant?.repositories;
    if (!account || !grant || (write && (!account.canWrite || grant.access !== "write")) ||
        (kind === "github" && (!repository || !available?.includes(repository)))) {
      throw new ServiceError(403, "This Bot has no connector permission for the requested operation.");
    }
    if (account.needsSignIn) throw new ServiceError(409, "This account needs to sign in again.");
  }

  async request<T>(agentId: string, id: string, kind: ConnectorKind, write: boolean, repository: string | undefined,
    path: string, body: unknown, signal: AbortSignal, canDispatch: () => boolean,
    method = body === undefined ? "GET" : "POST"): Promise<T> {
    this.authorize(agentId, id, kind, write, repository);
    const account = await this.validAccount(id);
    signal.throwIfAborted();
    if (!canDispatch()) throw new ServiceError(409, "This run no longer has connector tool access.");
    this.authorize(agentId, id, kind, write, repository);
    if (this.account(id) !== account) throw new ServiceError(409, "Connector authorization changed. Try again.");
    return this.api<T>(kind, path, account.token.access, signal, method, body);
  }

  record(entry: Omit<z.infer<typeof auditSchema>, "at">): void {
    const audit = [...this.state.audit.slice(-199), { ...entry, at: new Date().toISOString() }];
    this.save({ ...this.state, audit });
  }

  recentActivity() { return [...this.state.audit].reverse(); }

  private account(id: string) {
    const account = this.state.accounts.find((entry) => entry.id === id);
    if (!account) throw new ServiceError(404, "Connector account not found.");
    return account;
  }

  private async validAccount(id: string): Promise<Account> {
    const account = this.account(id);
    if (!account.token.expiresAt || account.token.expiresAt > Date.now() + 30_000) return account;
    const pending = this.renewals.get(id);
    if (pending) return pending;
    const renewal = this.renew(account).finally(() => this.renewals.delete(id));
    this.renewals.set(id, renewal);
    return renewal;
  }

  private async renew(account: Account): Promise<Account> {
    try {
      const { token, scope } = await this.oauth.refresh(account.kind, account.token, AbortSignal.timeout(15_000));
      if (this.account(account.id) !== account) throw new ServiceError(409, "Connector authorization changed.");
      const canWrite = scope === undefined ? account.canWrite : this.oauth.canWrite(account.kind, account.canWrite, scope);
      const saved = { ...account, token, canWrite };
      this.replaceAccount(saved);
      return saved;
    } catch (error) {
      if (error instanceof ConnectorOAuthError && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(error.code)) {
        if (this.state.accounts.includes(account)) this.replaceAccount({ ...account, needsSignIn: true });
        throw new ServiceError(409, "This account needs to sign in again.");
      }
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(502, "The provider could not refresh this connector's authorization.");
    }
  }

  private replaceAccount(saved: Account): void {
    this.save({ ...this.state, accounts: this.state.accounts.map((account) => account.id === saved.id ? saved : account) });
  }

  private async identity(kind: ConnectorKind, token: string, signal: AbortSignal) {
    if (kind === "github") {
      const value = await this.api(kind, "/user", token, signal);
      const user = z.object({ id: accountId, login: ConnectorAccountSchema.shape.label }).parse(value);
      return { subject: user.id, label: user.login };
    }
    if (kind === "gmail") {
      const value = await this.api(kind, "/users/me/profile", token, signal);
      const { emailAddress } = z.object({ emailAddress: z.string().email().max(320) }).parse(value);
      return { subject: emailAddress.toLowerCase(), label: emailAddress };
    }
    const value = await this.api(kind, "/me?$select=id,mail,userPrincipalName", token, signal);
    const { id, mail, userPrincipalName } = z.object({ id: accountId, mail: z.string().max(320).nullish(),
      userPrincipalName: ConnectorAccountSchema.shape.label }).parse(value);
    return { subject: id, label: mail || userPrincipalName };
  }

  private async api<T>(kind: ConnectorKind, path: string, access: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
    try {
      const response = await this.oauth.fetch(connectorApi[kind] + path, {
        method, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: "Bearer " + access, "Content-Type": "application/json",
          ...(kind === "github" ? { Accept: "application/vnd.github+json", "User-Agent": "ENTRA" }
            : kind === "outlook" ? { Prefer: 'outlook.body-content-type="text"' } : {}) },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ServiceError(502, "The provider rejected the connector request (HTTP " + response.status + ").");
      }
      if (response.status === 202 || response.status === 204) return {} as T;
      if (!response.body) throw new Error("Missing response body");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 2 * 1024 * 1024) throw new Error("Response exceeds connector limit");
          chunks.push(part.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(502, "The provider did not return a usable connector response.");
    }
  }

  private read(): State {
    let data: Buffer;
    try {
      data = this.files.read("connectors", stateName);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { accounts: [], grants: [], nativeDisabled: [], applications: {}, audit: [] };
      }
      throw error;
    }
    this.key = this.files.read("connectors", keyName);
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return stateSchema.parse(JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")));
  }

  private save(state: State): void {
    if (!this.key) {
      const key = randomBytes(32);
      this.files.write("connectors", keyName, key);
      this.key = key;
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
    this.files.write("connectors", stateName, Buffer.concat([iv, cipher.getAuthTag(), data]));
    this.state = state;
  }
}
