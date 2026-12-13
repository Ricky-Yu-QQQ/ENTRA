import { sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ServiceError } from "@entra/core";
import { z } from "zod";
import type { ConnectorOAuth } from "./connector-auth.js";

type Api = (path: string, access: string, method?: string, body?: unknown) => Promise<unknown>;

// Use the user's access for the permission check. Installation tokens alone can
// have more rights than the connected user. Never issue an administration token.
export async function installationToken(config: ConnectorOAuth["github"], api: Api, userToken: string,
  repository: string, write: boolean, stillAuthorized: () => void) {
  if (!config.bot || !config.keyPath) throw new ServiceError(409, "GitHub App signing is not configured.");
  const path = "/repos/" + repository;
  const repo = z.object({ id: z.number().int().positive(), full_name: z.string(),
    permissions: z.object({ push: z.boolean(), pull: z.boolean() }) }).parse(await api(path, userToken));
  if (repo.full_name.toLowerCase() !== repository || !repo.permissions.pull || (write && !repo.permissions.push)) {
    throw new ServiceError(403, "The connected user lacks GitHub access for this operation.");
  }
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 480, iss: config.id });
  const jwt = payload + "." + sign("RSA-SHA256", Buffer.from(payload), await readFile(config.keyPath)).toString("base64url");
  stillAuthorized();
  const installation = z.object({ id: z.number().int().positive(), permissions: z.record(z.string()) })
    .parse(await api(path + "/installation", jwt));
  const permissions: Record<string, string> = {};
  for (const key of ["contents", "issues", "pull_requests", "actions", "checks", "statuses", "workflows"]) {
    const level = installation.permissions[key];
    if (!level || level === "none") continue;
    if (key === "workflows" && !write) continue;
    permissions[key] = write && level === "write" && !["actions", "checks", "statuses"].includes(key) ? "write" : "read";
  }
  if (!Object.keys(permissions).length) throw new ServiceError(403, "The GitHub App has no repository permissions.");
  stillAuthorized();
  const result = await api("/app/installations/" + installation.id + "/access_tokens", jwt, "POST",
    { repository_ids: [repo.id], permissions });
  stillAuthorized();
  return z.object({ token: z.string().min(1) }).parse(result).token;
}
