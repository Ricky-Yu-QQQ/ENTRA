import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { ProxyAgent, request as tunnel } from "undici";
import { publicAddress } from "../link-preview.js";

export type Subscription = { id: string; url: string; secret: string; expires: number; previous?: string; rotateUntil?: number };

export function sign(sub: Subscription, id: string, body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const keys = [sub.secret];
  if (sub.previous && Date.now() < (sub.rotateUntil ?? 0)) keys.push(sub.previous);
  const signatures = keys.map(key => "v1," + createHmac("sha256", Buffer.from(key.slice(6), "base64"))
    .update([id, timestamp, body].join(".")).digest("base64"));
  return {
    "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "), "X-MCP-Subscription-Id": sub.id,
  };
}

class DestinationError extends Error {
  constructor(readonly reason: "fake_ip" | "restricted" | "dns") { super("Invalid destination"); }
}

export function deliveryFailure(error: unknown) {
  if (error instanceof DestinationError) return error.reason;
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return "timeout";
  return "unconfirmed";
}

function localProxy() {
  const env = process.env;
  const host = "connectors.api.openai.com";
  const excluded = (env.no_proxy ?? env.NO_PROXY ?? "").toLowerCase().split(/[ ,]+/u);
  if (excluded.some(item => {
    const name = item.replace(/:443$/u, "").replace(/^\*?\./u, "");
    return name === "*" || name === host || host.endsWith("." + name);
  })) return;
  const value = env.ENTRA_DOT_HTTPS_PROXY || env.https_proxy || env.HTTPS_PROXY;
  if (value && /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/u.test(value) && URL.canParse(value)) return value;
}

export async function publicDestination(url: URL, signal: AbortSignal) {
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) throw Error("Invalid callback");

  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true, order: "ipv4first" }).catch(() => { throw new DestinationError("dns"); });
  if (addresses.length && addresses.every(a => /^198\.1[89]\./u.test(a.address))) throw new DestinationError("fake_ip");
  if (!addresses.length || !addresses.every(a => publicAddress(a.address))) throw new DestinationError("restricted");
  signal.throwIfAborted();
  return addresses[0];
}

// Reuse verified HTTPS connections across consecutive Dot events. Each request
// still checks the destination and pins the address when opening a new socket.
const deliveryAgent = new Agent({ keepAlive: true, timeout: 30_000, maxFreeSockets: 2 });

export async function deliver(sub: Subscription, id: string, body: string) {
  const url = new URL(sub.url);
  const signal = AbortSignal.timeout(6000);
  let destination;
  try {
    destination = await publicDestination(url, signal);
  } catch (error) {
    // Only the official HTTPS endpoint may use hostname CONNECT. The subscription
    // still has to pass the challenge and TLS verification. Never follow redirects.
    const uri = localProxy();
    if (!uri || deliveryFailure(error) !== "fake_ip" ||
        !/^https:\/\/connectors\.api\.openai\.com\/[^\s\\#]*$/u.test(sub.url)) throw error;
    const dispatcher = new ProxyAgent({ uri, proxyTunnel: true, requestTls: {
      servername: url.hostname, rejectUnauthorized: true,
    } });
    try {
      const response = await tunnel(url, { dispatcher, method: "POST", signal, headers: sign(sub, id, body), body });
      let result = "";
      response.body.setEncoding("utf8");
      for await (const chunk of response.body) {
        result += chunk;
        if (result.length > 8192) throw Error("Oversized response");
      }
      return { status: response.statusCode, body: result };
    } finally { await dispatcher.destroy(); }
  }
  const { address, family } = destination;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(url, {
      agent: deliveryAgent, method: "POST", signal, family, headers: sign(sub, id, body),
      lookup: (_host, _options, done) => done(null, address, family),
    }, res => {
      let result = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => {
        result += chunk;
        if (result.length > 8192) res.destroy(Error("Oversized response"));
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: result }));
    });
    req.on("error", reject).end(body);
  });
}
