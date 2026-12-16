import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Preview = { title?: string; description?: string; image?: string };
const maxHead = 192 * 1024;
const maxImage = 1024 * 1024;

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === "unicast" && (ip instanceof ipaddr.IPv4 || ip.match(ipaddr.IPv6.parse("2000::"), 3));
}

async function read(url: URL, image: boolean, signal: AbortSignal, redirects = 3): Promise<{ url: URL; type: string; data: Buffer }> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      url.href.length > 4096 || !host || (!isIP(host) && (!host.includes(".") || /\.(?:local|localhost|internal)\.?$/i.test(host)))) {
    throw new Error("Unsupported preview URL");
  }
  const addresses = await lookup(host, { all: true, order: "ipv4first" });
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(({ address }) => publicAddress(address))) throw new Error("Non-public address");
  // Pin the approved address for the socket while keeping the URL hostname for TLS and Host.
  const { address, family } = addresses[0];
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      agent: false, signal, family,
      lookup: (_host, _options, done) => done(null, address, family),
      headers: { Accept: image ? "image/*" : "text/html", "User-Agent": "ENTRA-LinkPreview" },
    }, resolve).once("error", reject);
  });
  try {
    const { statusCode, headers } = response;
    if (redirects && headers.location && [301, 302, 303, 307, 308].includes(statusCode ?? 0)) {
      return read(new URL(headers.location, url), image, signal, redirects - 1);
    }
    const type = headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
    if (statusCode !== 200 || (image ? !/^image\/(png|jpeg|gif|webp|avif)$/.test(type) : type !== "text/html")) {
      throw new Error("Unsupported preview content");
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (image && length > maxImage) throw new Error("Image too large");
      chunks.push(chunk);
      if (!image && (length >= maxHead || /<\/head\s*>/i.test(chunk.toString()))) break;
    }
    return { url, type, data: Buffer.concat(chunks).subarray(0, image ? maxImage : maxHead) };
  } finally {
    response.destroy();
  }
}

export function previewMetadata(html: string) {
  const child = (parent: DefaultTreeAdapterTypes.ParentNode, tag: string) =>
    parent.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => "tagName" in node && node.tagName === tag);
  const root = child(parse(html), "html");
  const head = root && child(root, "head");
  const fields = new Map<string, string>();
  for (const node of head?.childNodes ?? []) {
    if (!("tagName" in node)) continue;
    if (node.tagName === "title") {
      const text = node.childNodes[0];
      if (text && "value" in text) fields.set("title", text.value);
    } else if (node.tagName === "meta") {
      const attr = (key: string) => node.attrs.find(a => a.name === key)?.value.trim();
      const name = (attr("property") || attr("name"))?.toLowerCase();
      const value = attr("content");
      if (name && value && !fields.has(name)) fields.set(name, value);
    }
  }
  const field = (key: string) => fields.get("og:" + key) || fields.get("twitter:" + key) || fields.get(key);
  return { title: field("title")?.trim().slice(0, 300), description: field("description")?.slice(0, 600), image: field("image") };
}

export function createLinkPreview() {
  let pending = 0;
  return async (href: string): Promise<Preview> => {
    if (pending >= 4) return {};
    pending++;
    const signal = AbortSignal.timeout(5000);
    const result: Preview = {};
    try {
      const page = await read(new URL(href), false, signal);
      const meta = previewMetadata(page.data.toString("utf8"));
      result.title = meta.title;
      result.description = meta.description;
      if (meta.image) {
        const cover = await read(new URL(meta.image, page.url), true, signal);
        result.image = `data:${cover.type};base64,${cover.data.toString("base64")}`;
      }
    } catch {
      // An unavailable page or image must still leave the original link usable.
    } finally {
      pending--;
    }
    return result;
  };
}
