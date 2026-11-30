import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyRequest } from "fastify";
import { ServiceError } from "@entra/core";

const sessionCookie = "entra_session";
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const authorityPattern = /^([a-z\d](?:[a-z\d.-]*[a-z\d])?|\[[a-f\d:.]+\])(?::(\d{1,5}))?$/iu;

function parseAuthority(value: string): { hostname: string; authority: string } | undefined {
  const match = authorityPattern.exec(value);
  const url = match && URL.parse(`http://${value}`);
  if (!url) return;
  const { hostname } = url;
  if (!match[1].startsWith("[") && hostname !== match[1].toLowerCase()) return;
  const authority = match[2] === undefined ? hostname : `${hostname}:${Number(match[2])}`;
  return { hostname, authority };
}

export function loadLocalToken(dataDir: string): string {
  const path = join(dataDir, "local-token");
  let fd: number;
  try {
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
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

export class LocalAuth {
  private readonly digest: Buffer;
  private readonly allowedHosts: ReadonlySet<string>;

  constructor(readonly token: string, allowedHosts: readonly string[]) {
    if (!/^[\x21-\x7e]{1,4096}$/u.test(token)) throw new Error("Invalid local access token");
    this.digest = createHash("sha256").update(token).digest();
    this.allowedHosts = new Set(allowedHosts.map((host) => {
      const parsed = parseAuthority(host);
      if (!parsed) throw new Error(`Invalid allowed Host authority: ${host}`);
      return parsed.authority;
    }));
  }

  guard(request: FastifyRequest): void {
    const host = parseAuthority(request.host);
    if ((request.raw.headersDistinct?.host?.length ?? 0) > 1
      || !host || !(loopback.has(host.hostname) || this.allowedHosts.has(host.authority))) {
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

  authenticate(request: FastifyRequest, queryToken?: unknown): boolean {
    const bearer = /^Bearer (\S+)$/iu.exec(request.headers.authorization ?? "")?.[1];
    return this.matches(bearer) || this.matches(queryToken)
      || (request.headers.cookie ?? "").split(";").some((part) => {
        const cookie = part.trim();
        if (!cookie.startsWith(`${sessionCookie}=`)) return false;
        try {
          return this.matches(decodeURIComponent(cookie.slice(sessionCookie.length + 1)));
        } catch {
          return false;
        }
      });
  }

  session(request: FastifyRequest): string | undefined {
    const isLoopback = loopback.has(parseAuthority(request.host)?.hostname ?? "")
      && /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/iu.test(request.ip ?? "");
    if (isLoopback || this.authenticate(request)) {
      return `${sessionCookie}=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Strict`
        + (request.protocol === "https" ? "; Secure" : "");
    }
  }

  private matches(value: unknown): boolean {
    return typeof value === "string" && timingSafeEqual(this.digest, createHash("sha256").update(value).digest());
  }
}
