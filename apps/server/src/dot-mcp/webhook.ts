import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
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

export async function publicDestination(url: URL, signal: AbortSignal) {
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) throw Error("Invalid callback");

  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true, order: "ipv4first" });
  if (!addresses.length || !addresses.every(a => publicAddress(a.address))) throw Error("Invalid destination");
  signal.throwIfAborted();
  return addresses[0];
}

// Reuse verified HTTPS connections across consecutive Dot events. Each request
// still checks the destination and pins the address when opening a new socket.
const deliveryAgent = new Agent({ keepAlive: true, timeout: 30_000, maxFreeSockets: 2 });

export async function deliver(sub: Subscription, id: string, body: string) {
  const url = new URL(sub.url);
  const signal = AbortSignal.timeout(6000);
  const { address, family } = await publicDestination(url, signal);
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
