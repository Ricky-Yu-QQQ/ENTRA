import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

const random = () => randomBytes(32).toString("base64url");
const redirect = z.string().regex(/^https:\/\/chatgpt\.com\/(connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/);
const auth = z.object({
  response_type: z.literal("code"), client_id: z.string(), redirect_uri: redirect, state: z.string().max(2048),
  code_challenge_method: z.literal("S256"), code_challenge: z.string().regex(/^[\w-]{43}$/),
  resource: z.string().optional(), scope: z.string().optional(),
});

export function installOAuth(app: FastifyInstance, issuer: string, key: string, pin = "", onDisconnect?: () => void, route = "") {
  if (new URL(issuer).origin !== issuer || !issuer.startsWith("https://")) throw Error("Expected a public HTTPS origin");
  let pinExpires = Date.now() + 600_000;
  let session: { id: string; client: string; refresh: string; until: number } | undefined;
  let save: (value: string | null) => void = () => {};
  const resource = issuer + "/mcp";
  const mac = (value: string) => createHmac("sha256", key).update(issuer + "|" + value).digest("base64url");
  const client = (uri: string) => mac("client:" + uri);
  const codes = new Map<string, { request: z.infer<typeof auth>; expires: number }>();
  const clear = () => {
    pin = "";
    codes.clear();
    session = undefined;
    save(null);
    onDisconnect?.();
  };
  function issue(clientId: string, sessionId = random()) {
    const refresh = random();
    const expires = Date.now() + 86400000;
    session = { id: sessionId, client: clientId, refresh: mac("refresh:" + refresh), until: Date.now() + 30 * 86400000 };
    save(JSON.stringify(session));
    return { access_token: expires + "." + mac("access:" + sessionId + ":" + expires), refresh_token: refresh,
      token_type: "Bearer", expires_in: 86400, scope: "chat" };
  }
  const metadata = () => ({ resource, authorization_servers: [issuer], scopes_supported: ["chat"] });
  app.get("/.well-known/oauth-protected-resource", metadata);
  app.get("/.well-known/oauth-protected-resource/mcp", metadata);
  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    registration_endpoint: issuer + "/register", token_endpoint_auth_methods_supported: ["none"],
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    scopes_supported: ["chat"], code_challenge_methods_supported: ["S256"],
  }));
  app.post("/register", async (req, res) => {
    const parsed = z.object({ redirect_uris: z.tuple([redirect]) }).safeParse(req.body);
    if (!parsed.success) return res.code(400).send({ error: "invalid_redirect_uri" });
    const { redirect_uris } = parsed.data;
    return res.code(201).send({ client_id: client(redirect_uris[0]), redirect_uris, token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_, data, done) =>
    done(null, Object.fromEntries(new URLSearchParams(String(data)))));
  app.route({ method: ["GET", "POST"], url: "/authorize", handler: async (req, res) => {
    res.header("cache-control", "no-store").header("referrer-policy", "same-origin")
      .header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    const result = auth.safeParse(req.query);
    if (!result.success || result.data.resource && result.data.resource !== resource ||
        result.data.client_id !== client(result.data.redirect_uri)) return res.code(400).send("Invalid request");
    if (req.method === "GET") return res.type("text/html; charset=utf-8").send(`<!doctype html><meta charset=utf-8>
      <title>ENTRA Dot MCP</title><h1>授权 ChatGPT 订阅并回复 ENTRA Dot 消息</h1>
      <p>仅在你本人从 ChatGPT 发起连接时输入本机授权码。仅授权当前外部 Bot 的消息、进度和关联附件。访问令牌一天有效，可自动续期，闲置 30 天失效。重新连接会替换现有授权。</p>
      <form method="post"><input type="password" name="pin" required autocomplete="off"><button>允许连接</button></form>`);
    const input = z.object({ pin: z.string() }).safeParse(req.body);
    if (req.headers.origin !== issuer || !pin || Date.now() >= pinExpires || !input.success || !timingSafeEqual(Buffer.from(mac(input.data.pin)), Buffer.from(mac(pin))))
      return res.code(403).send("Invalid or used code");
    pin = "";
    codes.clear();
    const code = route + random();
    codes.set(code, { request: result.data, expires: Date.now() + 60000 });
    const target = new URL(result.data.redirect_uri);
    target.searchParams.set("state", result.data.state);
    target.searchParams.set("code", code);
    return res.redirect(target.href, 303);
  } });
  app.post("/token", async (req, res) => {
    res.header("cache-control", "no-store");
    const refresh = z.object({ grant_type: z.literal("refresh_token"), refresh_token: z.string(),
      client_id: z.string(), resource: z.string().optional() }).safeParse(req.body);
    if (refresh.success) {
      const { refresh_token, client_id, resource: requested } = refresh.data;
      if (!session || session.until <= Date.now() || session.client !== client_id ||
          (requested && requested !== resource) || session.refresh !== mac("refresh:" + refresh_token))
        return res.code(400).send({ error: "invalid_grant" });
      return issue(client_id, session.id);
    }
    const data = z.object({ grant_type: z.literal("authorization_code"), code: z.string(), client_id: z.string(),
      redirect_uri: redirect, code_verifier: z.string().min(43).max(128), resource: z.string().optional() }).safeParse(req.body);
    if (!data.success) return res.code(400).send({ error: "invalid_request" });
    const input = data.data;
    const grant = codes.get(input.code);
    codes.delete(input.code);
    if (!grant || grant.expires <= Date.now() || grant.request.client_id !== input.client_id ||
        grant.request.redirect_uri !== input.redirect_uri || (input.resource && input.resource !== resource) ||
        createHash("sha256").update(input.code_verifier).digest("base64url") !== grant.request.code_challenge)
      return res.code(400).send({ error: "invalid_grant" });
    clear();
    return issue(input.client_id);
  });
  return {
    restore(raw: string | null, persist: typeof save) {
      session = raw ? z.object({ id: z.string(), client: z.string(), refresh: z.string(), until: z.number() }).parse(JSON.parse(raw)) : undefined;
      save = persist;
    },
    pairing() {
      codes.clear();
      pin = route + random();
      pinExpires = Date.now() + 600_000;
      return { resource, code: pin, expiresAt: new Date(pinExpires).toISOString() };
    },
    connected: () => !!session && session.until > Date.now(),
    sessionId: () => (session && session.until > Date.now() ? session.id : undefined),
    disconnect: clear,
    authorize(header: string) {
      const match = /^Bearer (\d{13})\.([\w-]{43})$/.exec(header);
      if (!session || !match || Number(match[1]) <= Date.now() || session.until <= Date.now() ||
          !timingSafeEqual(Buffer.from(match[2]), Buffer.from(mac("access:" + session.id + ":" + match[1])))) return 0;
      return Number(match[1]);
    },
  };
}
