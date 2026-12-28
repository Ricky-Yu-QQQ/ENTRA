import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP } from "node:net";
import { Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Preview = { title?: string; description?: string; image?: string };
const maxHead = 192 * 1024;
const maxImage = 1024 * 1024;

const blockedIPv4Cidrs: readonly [ipaddr.IPv4, number][] = [
  [ipaddr.IPv4.parse("192.0.0.0"), 24],
  [ipaddr.IPv4.parse("192.0.2.0"), 24],
  [ipaddr.IPv4.parse("192.88.99.0"), 24],
  [ipaddr.IPv4.parse("198.18.0.0"), 15],
  [ipaddr.IPv4.parse("198.51.100.0"), 24],
  [ipaddr.IPv4.parse("203.0.113.0"), 24],
];

const blockedIPv6Cidrs: readonly [ipaddr.IPv6, number][] = [
  [ipaddr.IPv6.parse("2001::"), 32],
  [ipaddr.IPv6.parse("2001:2::"), 48],
  [ipaddr.IPv6.parse("2001:10::"), 28],
  [ipaddr.IPv6.parse("2001:20::"), 28],
  [ipaddr.IPv6.parse("2001:db8::"), 32],
  [ipaddr.IPv6.parse("2002::"), 16],
];

export type SafeFetchErrorCode =
  | "invalid_url"
  | "blocked_address"
  | "too_many_redirects"
  | "response_too_large"
  | "timeout"
  | "fetch_failed";

export class SafeFetchError extends Error {
  constructor(
    readonly code: SafeFetchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

export interface SafeFetchOptions {
  signal: AbortSignal;
  maxRedirects: number;
  maxBytes: number;
  accept: string;
  userAgent: string;
  acceptLanguage?: string;
  allowDecompress?: boolean;
  stopAtHeadEnd?: boolean;
}

export interface SafeFetchResponse {
  url: URL;
  statusCode: number;
  headers: IncomingHttpHeaders;
  contentType: string;
  charset: string | undefined;
  data: Buffer;
}

export function publicAddress(address: string): boolean {
  let ip: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    ip = ipaddr.parse(address);
  } catch {
    return false;
  }
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv4) {
    return !blockedIPv4Cidrs.some(([network, prefix]) => ip.match(network, prefix));
  }
  if (!ip.match(ipaddr.IPv6.parse("2000::"), 3)) return false;
  return !blockedIPv6Cidrs.some(([network, prefix]) => ip.match(network, prefix));
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.+$/u, "");
}

export function validateExternalUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new SafeFetchError("invalid_url", "Invalid external URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("invalid_url", "Only http and https URLs are allowed");
  }
  if (url.href.length > 4096) {
    throw new SafeFetchError("invalid_url", "URL exceeds maximum length");
  }
  if (url.username || url.password) {
    throw new SafeFetchError("invalid_url", "Embedded credentials are not allowed");
  }
  if (url.port !== "") {
    throw new SafeFetchError("invalid_url", "Non-default ports are not allowed");
  }
  const host = normalizeHost(url.hostname);
  if (!host) {
    throw new SafeFetchError("invalid_url", "URL hostname is required");
  }
  if (isIP(host)) {
    if (!publicAddress(host)) {
      throw new SafeFetchError("blocked_address", "Non-public address is blocked");
    }
    return url;
  }
  if (!host.includes(".") || /\.(?:local|localhost|internal|home\.arpa)$/iu.test(host)) {
    throw new SafeFetchError("blocked_address", "Internal or local hostname is blocked");
  }
  return url;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

function parseContentType(header: string | undefined): { contentType: string; charset: string | undefined } {
  if (!header) return { contentType: "", charset: undefined };
  const parts = header.split(";");
  const contentType = parts[0]?.trim().toLowerCase() ?? "";
  let charset: string | undefined;
  for (const part of parts.slice(1)) {
    const match = /^\s*charset\s*=\s*"?([^"\s;]+)"?\s*$/iu.exec(part);
    if (match?.[1]) {
      charset = match[1].toLowerCase();
      break;
    }
  }
  return { contentType, charset };
}

function createDecompressor(encoding: string | undefined): Transform | undefined {
  if (!encoding) return undefined;
  const normalized = encoding.split(",")[0]?.trim().toLowerCase();
  if (normalized === "gzip" || normalized === "x-gzip") return createGunzip();
  if (normalized === "deflate") return createInflate();
  if (normalized === "br") return createBrotliDecompress();
  return undefined;
}

export async function fetchSafeExternal(
  input: string | URL,
  options: SafeFetchOptions,
): Promise<SafeFetchResponse> {
  let currentUrl: URL;
  try {
    currentUrl = validateExternalUrl(input);
  } catch (error) {
    if (error instanceof SafeFetchError) throw error;
    throw new SafeFetchError("invalid_url", "Invalid external URL");
  }

  for (let hop = 0; ; hop++) {
    if (options.signal.aborted) {
      throw new SafeFetchError("timeout", "Request timed out");
    }
    const url = validateExternalUrl(currentUrl);
    const host = normalizeHost(url.hostname);
    const literalFamily = isIP(host);
    let addresses: { address: string; family: number }[];
    if (literalFamily) {
      addresses = [{ address: host, family: literalFamily }];
    } else {
      try {
        addresses = await lookup(host, { all: true, order: "ipv4first" });
      } catch (error) {
        if (isAbortError(error, options.signal)) {
          throw new SafeFetchError("timeout", "Request timed out");
        }
        throw new SafeFetchError("fetch_failed", "DNS lookup failed");
      }
    }
    if (options.signal.aborted) {
      throw new SafeFetchError("timeout", "Request timed out");
    }
    if (!addresses.length || !addresses.every(({ address }) => publicAddress(address))) {
      throw new SafeFetchError("blocked_address", "Non-public address is blocked");
    }

    // Pin the approved address for the socket while keeping the URL hostname for TLS SNI and Host.
    const { address, family } = addresses[0]!;
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const headers: Record<string, string> = {
      Accept: options.accept,
      "User-Agent": options.userAgent,
    };
    if (options.acceptLanguage) headers["Accept-Language"] = options.acceptLanguage;
    if (options.allowDecompress) headers["Accept-Encoding"] = "gzip, deflate, br";

    let response: IncomingMessage;
    try {
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = get(
          url,
          {
            agent: false,
            signal: options.signal,
            family,
            lookup: (_host, opts, done) => {
              if (opts && typeof opts === "object" && "all" in opts && opts.all) {
                (done as (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void)(
                  null,
                  [{ address, family }],
                );
              } else {
                done(null, address, family);
              }
            },
            headers,
          },
          resolve,
        );
        req.once("error", reject);
      });
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        throw new SafeFetchError("timeout", "Request timed out");
      }
      throw new SafeFetchError("fetch_failed", "Failed to connect to external host");
    }

    let decompressor: Transform | undefined;
    try {
      const statusCode = response.statusCode ?? 0;
      const location = response.headers.location;
      if (location && [301, 302, 303, 307, 308].includes(statusCode)) {
        if (hop >= options.maxRedirects) {
          throw new SafeFetchError("too_many_redirects", "Too many redirects");
        }
        try {
          currentUrl = validateExternalUrl(new URL(location, url));
        } catch (error) {
          if (error instanceof SafeFetchError) throw error;
          throw new SafeFetchError("invalid_url", "Invalid redirect URL");
        }
        continue;
      }

      const contentEncoding = Array.isArray(response.headers["content-encoding"])
        ? response.headers["content-encoding"][0]
        : response.headers["content-encoding"];
      decompressor = options.allowDecompress ? createDecompressor(contentEncoding) : undefined;
      const { contentType, charset } = parseContentType(
        Array.isArray(response.headers["content-type"])
          ? response.headers["content-type"][0]
          : response.headers["content-type"],
      );

      let wireLength = 0;
      let decodedLength = 0;
      const chunks: Buffer[] = [];
      const limit = options.maxBytes;

      if (decompressor) {
        const activeDecompressor = decompressor;
        const wireGuard = new Readable({ read() {} });
        let wireError: SafeFetchError | undefined;
        response.on("data", (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          wireLength += buf.length;
          if (wireLength > limit) {
            wireError = new SafeFetchError("response_too_large", "Response exceeds maximum size");
            response.destroy(wireError);
            activeDecompressor.destroy(wireError);
            return;
          }
          wireGuard.push(buf);
        });
        response.once("end", () => wireGuard.push(null));
        response.once("error", (err) => {
          if (!wireError) activeDecompressor.destroy(err);
        });
        wireGuard.pipe(activeDecompressor);
        for await (const chunk of activeDecompressor) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          decodedLength += buf.length;
          if (decodedLength > limit) {
            throw new SafeFetchError("response_too_large", "Decompressed response exceeds maximum size");
          }
          chunks.push(buf);
        }
        if (wireError) throw wireError;
      } else {
        for await (const chunk of response) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          wireLength += buf.length;
          if (options.stopAtHeadEnd) {
            chunks.push(buf);
            if (wireLength >= limit || /<\/head\s*>/iu.test(buf.toString())) break;
          } else {
            if (wireLength > limit) {
              throw new SafeFetchError("response_too_large", "Response exceeds maximum size");
            }
            chunks.push(buf);
          }
        }
      }

      return {
        url,
        statusCode,
        headers: response.headers,
        contentType,
        charset,
        data: Buffer.concat(chunks).subarray(0, limit),
      };
    } catch (error) {
      if (error instanceof SafeFetchError) throw error;
      if (isAbortError(error, options.signal)) {
        throw new SafeFetchError("timeout", "Request timed out");
      }
      throw new SafeFetchError("fetch_failed", "Failed reading external response");
    } finally {
      decompressor?.destroy();
      response.destroy();
    }
  }
}

async function read(url: URL, image: boolean, signal: AbortSignal): Promise<{ url: URL; type: string; data: Buffer }> {
  const response = await fetchSafeExternal(url, {
    signal,
    maxRedirects: 3,
    maxBytes: image ? maxImage : maxHead,
    accept: image ? "image/*" : "text/html",
    userAgent: "ENTRA-LinkPreview",
    allowDecompress: false,
    stopAtHeadEnd: !image,
  });
  if (
    response.statusCode !== 200 ||
    (image ? !/^image\/(png|jpeg|gif|webp|avif)$/u.test(response.contentType) : response.contentType !== "text/html")
  ) {
    throw new Error("Unsupported preview content");
  }
  return { url: response.url, type: response.contentType, data: response.data };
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
