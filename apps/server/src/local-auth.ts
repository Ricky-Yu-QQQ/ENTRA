import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { FastifyRequest } from "fastify";
import { ServiceError } from "@entra/core";

const sessionCookie = "entra_session";
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const authorityPattern = /^([a-z\d](?:[a-z\d.-]*[a-z\d])?|\[[a-f\d:.]+\])(?::(\d{1,5}))?$/iu;

export type AuthPrincipal = { kind: "admin" } | { kind: "device"; deviceId: string };

export function formatAuthority(hostname: string, port?: number): string {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return port === undefined ? host : `${host}:${port}`;
}

function parseAuthority(value: string): { hostname: string; authority: string } | undefined {
  const match = authorityPattern.exec(value);
  const url = match && URL.parse(`http://${value}`);
  if (!url) return;
  const { hostname } = url;
  if (!match[1].startsWith("[") && hostname !== match[1].toLowerCase()) return;
  const authority = match[2] === undefined ? hostname : `${hostname}:${Number(match[2])}`;
  return { hostname, authority };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1";
}

export function isLocalDebugRequest(request: FastifyRequest, listener: AddressInfo | string | null): boolean {
  if (!listener || typeof listener === "string" || !isLoopbackAddress(listener.address)) return false;
  const { localAddress, remoteAddress } = request.raw.socket;
  const host = parseAuthority(request.host);
  return isLoopbackAddress(localAddress) && isLoopbackAddress(remoteAddress)
    && !!host && loopback.has(host.hostname)
    && (host.authority === formatAuthority(host.hostname, listener.port)
      || (listener.port === 80 && host.authority === host.hostname));
}

export function loadLocalToken(dataDir: string): string {
  const path = join(dataDir, "local-token");
  let fd: number;
  try {
    if (process.platform === "win32" && !lstatSync(path).isFile()) throw new Error("Unsafe local access token file");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const token = randomBytes(32).toString("base64url");
    const temporary = join(dataDir, `.local-token-${randomUUID()}`);
    try {
      writeFileSync(temporary, `${token}\n`, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return token;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error("Unsafe local access token file");
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

export class LocalAuth {
  private readonly digest?: Buffer;
  private readonly allowedHosts: ReadonlySet<string>;
  private tailnetHosts = new Set<string>();
  private embeddedTailnetHost?: string;

  constructor(
    readonly token: string | undefined,
    allowedHosts: readonly string[],
    private readonly verifyDeviceToken: (token: string) => string | undefined,
  ) {
    if (token !== undefined) {
      if (!/^[\x21-\x7e]{1,4096}$/u.test(token)) throw new Error("Invalid local access token");
      this.digest = createHash("sha256").update(token).digest();
    }
    this.allowedHosts = new Set(allowedHosts.map((host) => {
      const parsed = parseAuthority(host);
      if (!parsed) throw new Error(`Invalid allowed Host authority: ${host}`);
      return parsed.authority;
    }));
  }

  updateTailnetHosts(...hostnames: (string | null)[]): void {
    this.tailnetHosts = new Set(hostnames.flatMap((hostname) => {
      const host = hostname && parseAuthority(formatAuthority(hostname));
      return host ? [host.hostname] : [];
    }));
  }

  updateEmbeddedTailnetHost(hostname: string | null): void {
    this.embeddedTailnetHost = hostname ? parseAuthority(formatAuthority(hostname))?.hostname : undefined;
  }

  guard(request: FastifyRequest, port: number): void {
    const host = parseAuthority(request.host);
    const tailnetHost = host && (this.tailnetHosts.has(host.hostname) || host.hostname === this.embeddedTailnetHost)
      && (host.authority === host.hostname || host.authority === formatAuthority(host.hostname, port));
    if ((request.raw.headersDistinct?.host?.length ?? 0) > 1
      || !host || !(loopback.has(host.hostname) || this.allowedHosts.has(host.authority) || tailnetHost)) {
      throw new ServiceError(403, "Host is not allowed");
    }
    const { origin } = request.headers;
    if (origin !== undefined) {
      const match = /^https?:\/\/([^/]+)$/u.exec(origin);
      const protocol = request.protocol ?? "http";
      const expected = new URL(`${protocol}://${host.authority}`).origin;
      if (!match || !parseAuthority(match[1]) || URL.parse(origin)?.origin !== expected) {
        throw new ServiceError(403, "Origin is not allowed");
      }
    }
  }

  authenticate(request: FastifyRequest, queryToken?: unknown): AuthPrincipal | undefined {
    const { authorization } = request.headers;
    if (authorization === undefined && queryToken === undefined) {
      return this.authenticateCookie(request) ? { kind: "admin" } : undefined;
    }
    const token = authorization === undefined ? queryToken : /^Bearer (\S+)$/iu.exec(authorization)?.[1];
    if (typeof token !== "string" || token.length === 0 || token.length > 4096) return;
    if (this.matches(token)) return { kind: "admin" };
    const deviceId = this.verifyDeviceToken(token);
    if (deviceId !== undefined) return { kind: "device", deviceId };
  }

  establishSession(request: FastifyRequest, token: string): string {
    if (!this.matches(token)) throw new ServiceError(401, "Local access token required");
    return `${sessionCookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`
      + (request.protocol === "https" ? "; Secure" : "");
  }

  private authenticateCookie(request: FastifyRequest): boolean {
    return (request.headers.cookie ?? "").split(";").some((part) => {
      const cookie = part.trim();
      if (!cookie.startsWith(`${sessionCookie}=`)) return false;
      try {
        return this.matches(decodeURIComponent(cookie.slice(sessionCookie.length + 1)));
      } catch {
        return false;
      }
    });
  }

  private matches(value: unknown): boolean {
    return !!this.digest && typeof value === "string" && timingSafeEqual(this.digest, createHash("sha256").update(value).digest());
  }
}
