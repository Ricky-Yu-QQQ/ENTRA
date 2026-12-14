import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { ConnectorKind } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import { z } from "zod";

export interface ConnectorOAuthOptions {
  githubRelayUrl?: string;
  githubAppId?: string;
  githubPrivateKeyPath?: string;
  githubAppSlug?: string;
  githubWebhookSecret?: string;
  githubClientId?: string;
  githubClientSecret?: string;
  gmailClientId?: string;
  gmailClientSecret?: string;
  outlookClientId?: string;
  outlookTenant?: string;
  fetch?: typeof fetch;
}

const tenantName = z.string().trim().max(253).regex(/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/iu);
export const OAuthApplicationSchema = z.object({
  clientId: z.string().trim().min(1).max(256),
  secret: z.string().trim().min(1).max(1024).optional(),
  tenant: tenantName.optional(),
  githubSlug: z.string().trim().toLowerCase().max(100).regex(/^[a-z0-9-]+$/u).optional(),
  githubRelayUrl: z.string().trim().toLowerCase().max(253)
    .regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.workers\.dev\/?$/u)
    .transform(value => value.replace(/\/$/u, "")).optional(),
}).strict();
export type OAuthApplication = z.infer<typeof OAuthApplicationSchema>;
export type OAuthApplications = Partial<Record<ConnectorKind, OAuthApplication>>;

export const ConnectorTokenSchema = z.object({
  access: z.string().min(1).max(16_384),
  refresh: z.string().min(1).max(16_384).optional(),
  expiresAt: z.number().positive().optional(),
});
export type ConnectorToken = z.infer<typeof ConnectorTokenSchema>;
type TokenResponse = { token: ConnectorToken; scope?: string };
type OAuthFlow = {
  url: string;
  userCode?: string;
  expiresAt: number;
  completion: Promise<TokenResponse>;
};

const githubToken = "https://github.com/login/oauth/access_token";
const googleToken = "https://oauth2.googleapis.com/token";
const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const gmailSend = "https://www.googleapis.com/auth/gmail.send";
const tokenResponse = z.object({
  access_token: z.string().min(1).max(16_384), refresh_token: z.string().min(1).max(16_384).optional(),
  expires_in: z.coerce.number().positive().optional(), scope: z.string().max(4000).optional(),
});
const deviceResponse = z.object({
  device_code: z.string().min(1).max(16_384), user_code: z.string().regex(/^[A-Z0-9-]{4,32}$/iu),
  verification_uri: z.string().url(), expires_in: z.number().int().positive().max(3600),
  interval: z.number().int().positive().max(60).optional(),
});

export function configuredConnectorOAuth(): ConnectorOAuthOptions {
  return {
    githubRelayUrl: process.env.ENTRA_GITHUB_RELAY_URL,
    githubAppId: process.env.ENTRA_GITHUB_APP_ID, githubPrivateKeyPath: process.env.ENTRA_GITHUB_APP_PRIVATE_KEY_FILE,
    githubAppSlug: process.env.ENTRA_GITHUB_APP_SLUG, githubWebhookSecret: process.env.ENTRA_GITHUB_WEBHOOK_SECRET,
    githubClientId: process.env.ENTRA_GITHUB_CLIENT_ID, githubClientSecret: process.env.ENTRA_GITHUB_CLIENT_SECRET,
    gmailClientId: process.env.ENTRA_GMAIL_CLIENT_ID, gmailClientSecret: process.env.ENTRA_GMAIL_CLIENT_SECRET,
    outlookClientId: process.env.ENTRA_OUTLOOK_CLIENT_ID, outlookTenant: process.env.ENTRA_OUTLOOK_TENANT,
  };
}

export function validateApplication(kind: ConnectorKind, application: OAuthApplication) {
  if (kind === "gmail" && !application.secret) throw new ServiceError(400, "Gmail requires a desktop OAuth client secret.");
  if ((kind !== "outlook" && application.tenant) || (kind === "outlook" && application.secret)) {
    throw new ServiceError(400, "The OAuth client has fields for a different service.");
  }
  if (kind !== "github" && (application.githubSlug || application.githubRelayUrl)) {
    throw new ServiceError(400, "Only GitHub supports a relay.");
  }
  if (application.githubRelayUrl && (!application.githubSlug || application.secret)) {
    throw new ServiceError(400, "A GitHub relay requires the App slug. Keep the client secret on the Worker.");
  }
}

export class ConnectorOAuthError extends Error {
  constructor(readonly code: string) { super("Connector authorization failed (" + code + ")."); }
}

export class ConnectorOAuth {
  private applications: OAuthApplications = {};
  readonly fetch: typeof fetch;

  constructor(private readonly options: ConnectorOAuthOptions) {
    if (options.outlookTenant) tenantName.parse(options.outlookTenant);
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  setApplications(applications: OAuthApplications): void { this.applications = applications; }

  private app(kind: ConnectorKind) {
    return this.applications[kind] ?? (kind === "github"
      ? { clientId: this.options.githubClientId, secret: this.options.githubClientSecret }
      : kind === "gmail" ? { clientId: this.options.gmailClientId, secret: this.options.gmailClientSecret }
      : { clientId: this.options.outlookClientId, tenant: this.options.outlookTenant });
  }

  sharedApplication(kind: ConnectorKind) {
    const options = this.app(kind);
    const parsed = OAuthApplicationSchema.safeParse(kind === "github"
      ? { ...options, githubSlug: this.github.slug, githubRelayUrl: this.github.relay } : options);
    return parsed.success ? parsed.data : undefined;
  }

  get github() {
    const saved = this.applications.github;
    const client = saved?.clientId ?? this.options.githubClientId;
    // Select a complete configuration. Never mix a saved client ID with an unrelated host relay.
    const origin = saved ? saved.githubRelayUrl : this.options.githubRelayUrl;
    const slug = saved ? saved.githubSlug : this.options.githubAppSlug;
    const relay = client && slug && origin && /^https:\/\/[a-z0-9.-]+$/iu.test(origin) ? origin : undefined;
    const local = !saved && !relay;
    const id = local ? this.options.githubAppId : undefined;
    const keyPath = local ? this.options.githubPrivateKeyPath : undefined;
    const secret = local ? this.options.githubWebhookSecret : undefined;
    return { id, keyPath, slug, secret, relay, client, bot: !!relay || !!(id && /^\d+$/u.test(id) && keyPath),
      installUrl: slug && /^[a-z\d-]+$/iu.test(slug) ? "https://github.com/apps/" + slug + "/installations/new" : undefined };
  }

  private get outlook(): string {
    return "https://login.microsoftonline.com/" + (this.app("outlook").tenant || "common") + "/oauth2/v2.0";
  }

  available(kind: ConnectorKind): boolean {
    const { clientId, secret } = this.app(kind);
    return Boolean(clientId && (kind !== "gmail" || secret));
  }

  start(kind: ConnectorKind, write: boolean, signal: AbortSignal): Promise<OAuthFlow> {
    if (!this.available(kind)) throw new ServiceError(409, "Configure this connector's OAuth client on the ENTRA host.");
    return kind === "gmail" ? this.startGoogle(write, signal) : this.startDevice(kind, write, signal);
  }

  canWrite(kind: ConnectorKind, requested: boolean, scope?: string): boolean {
    if (!requested) return false;
    if (kind === "github") return true;
    const send = kind === "gmail" ? gmailSend : "mail.send";
    return scope?.toLowerCase().split(/\s+/u).includes(send) === true;
  }

  async refresh(kind: ConnectorKind, token: ConnectorToken, signal: AbortSignal): Promise<TokenResponse> {
    if (!token.refresh || !this.available(kind)) throw new ConnectorOAuthError("invalid_grant");
    const endpoints = { github: githubToken, gmail: googleToken, outlook: this.outlook + "/token" };
    const { clientId, secret } = this.app(kind);
    if (kind === "github" && this.github.relay) endpoints.github = this.github.relay + "/github/refresh";
    else if (kind === "github" && !secret) throw new ConnectorOAuthError("invalid_client");
    const renewed = await this.exchange(endpoints[kind], {
      grant_type: "refresh_token", refresh_token: token.refresh, client_id: clientId!, ...(secret && (kind !== "github" || !this.github.relay) ? { client_secret: secret } : {}),
    }, signal);
    return { ...renewed, token: { ...renewed.token, refresh: renewed.token.refresh ?? token.refresh } };
  }

  async revoke(kind: ConnectorKind, token: ConnectorToken): Promise<void> {
    if (kind !== "gmail") return;
    await this.fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST", body: new URLSearchParams({ token: token.refresh ?? token.access }),
      redirect: "error", signal: AbortSignal.timeout(5000),
    }).then((response) => response.body?.cancel(), () => undefined);
  }

  private async startDevice(kind: "github" | "outlook", write: boolean, signal: AbortSignal): Promise<OAuthFlow> {
    const github = kind === "github";
    const client_id = this.app(kind).clientId!;
    const endpoint = github ? "https://github.com/login/device/code" : this.outlook + "/devicecode";
    const tokenEndpoint = github ? githubToken : this.outlook + "/token";
    const scope = "offline_access User.Read Mail.Read" + (write ? " Mail.Send" : "");
    const device = deviceResponse.parse(await this.form(endpoint, { client_id, ...(!github && { scope }) }, signal));
    const url = new URL(device.verification_uri);
    const sites = github ? ["github.com"] : ["microsoft.com", "www.microsoft.com", "login.microsoftonline.com"];
    if (url.protocol !== "https:" || url.username || url.password || !sites.includes(url.hostname)) {
      throw new ConnectorOAuthError("invalid_verification_url");
    }
    const expiresAt = Date.now() + device.expires_in * 1000;
    const expiry = AbortSignal.any([signal, AbortSignal.timeout(device.expires_in * 1000)]);
    const completion = this.pollDevice(tokenEndpoint, {
      client_id, device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }, device.interval ?? 5, expiry);
    return { url: url.href, userCode: device.user_code, expiresAt, completion };
  }

  private async pollDevice(endpoint: string, fields: Record<string, string>, interval: number, signal: AbortSignal) {
    for (;;) {
      await delay(interval * 1000, undefined, { signal, ref: false });
      try {
        return await this.exchange(endpoint, fields, signal);
      } catch (error) {
        if (!(error instanceof ConnectorOAuthError)) throw error;
        if (error.code === "slow_down") interval += 5;
        else if (error.code !== "authorization_pending") throw error;
      }
    }
  }

  private async startGoogle(write: boolean, signal: AbortSignal): Promise<OAuthFlow> {
    const { clientId, secret } = this.app("gmail");
    const client_id = clientId!;
    const state = randomBytes(32).toString("base64url");
    const code_verifier = randomBytes(48).toString("base64url");
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const expiresAt = Date.now() + 10 * 60_000;
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
    lifetime.throwIfAborted();
    let accept!: (value: string) => void;
    let reject!: (cause: unknown) => void;
    const code = new Promise<string>((resolve, failed) => { accept = resolve; reject = failed; });
    void code.catch(() => {});
    let redirect_uri = "";
    const listener = createServer((request, response) => {
      const expected = new URL(redirect_uri);
      let incoming: URL;
      try { incoming = new URL(request.url ?? "/", expected.origin); }
      catch { response.writeHead(400).end(); return; }
      if (request.method !== "GET" || request.headers.host !== expected.host || incoming.origin !== expected.origin ||
          incoming.pathname !== expected.pathname || incoming.searchParams.get("state") !== state) {
        response.writeHead(400).end("Invalid ENTRA sign-in callback.");
        return;
      }
      const received = incoming.searchParams.get("code");
      if (received && received.length <= 4096) accept(received);
      else reject(new ConnectorOAuthError("access_denied"));
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
        .end("Return to ENTRA to finish connecting Gmail.");
    });
    const stop = () => { listener.close(); listener.closeAllConnections(); };
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    listener.unref();
    const address = listener.address();
    if (!address || typeof address === "string") { stop(); throw new Error("Gmail callback could not listen."); }
    redirect_uri = "http://127.0.0.1:" + address.port + "/oauth/callback";
    const abort = () => { reject(lifetime.reason); stop(); };
    lifetime.addEventListener("abort", abort, { once: true });
    if (lifetime.aborted) abort();
    const completion = code.then((received) => this.exchange(googleToken, {
      grant_type: "authorization_code", client_id, client_secret: secret!,
      redirect_uri, code: received, code_verifier,
    }, lifetime)).finally(() => {
      lifetime.removeEventListener("abort", abort);
      listener.close();
    });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id, redirect_uri, state, code_challenge, code_challenge_method: "S256", response_type: "code",
      scope: write ? gmailRead + " " + gmailSend : gmailRead, access_type: "offline", prompt: "select_account consent",
    }).toString();
    return { url: url.href, expiresAt, completion };
  }

  private async exchange(endpoint: string, fields: Record<string, string>, signal: AbortSignal): Promise<TokenResponse> {
    const { access_token, refresh_token, expires_in, scope } = tokenResponse.parse(await this.form(endpoint, fields, signal));
    return { token: { access: access_token, refresh: refresh_token,
      expiresAt: expires_in && Date.now() + expires_in * 1000 }, scope };
  }

  private async form(endpoint: string, values: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const response = await this.fetch(endpoint, {
      method: "POST", body: new URLSearchParams(values), headers: { Accept: "application/json" },
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const value = await response.json() as { error?: unknown };
    const error = typeof value?.error === "string" && /^[a-z_\d]{1,60}$/u.test(value.error) ? value.error : undefined;
    if (error || !response.ok) throw new ConnectorOAuthError(error ?? "authorization_unavailable");
    return value;
  }
}
