import { GitHubOperationSchema, ConnectorRepositorySchema, type GitHubRepository } from "@entra/contracts";
import { z } from "zod";

const installation = z.object({
  id: z.number().int().safe().positive(),
  account: z.object({ login: z.string() }).nullable(),
  repository_selection: z.enum(["all", "selected"]),
  permissions: z.record(z.string()),
  suspended_at: z.string().nullish(),
});
const installations = z.object({ total_count: z.number().int(), installations: z.array(installation).max(100) });
const repositories = z.object({ total_count: z.number().int(),
  repositories: z.array(z.object({ full_name: ConnectorRepositorySchema })).max(100) });
type Access = NonNullable<GitHubRepository["appAccess"]>;

// /user/repos can include public forks outside the installation. User push rights
// alone do not establish what a GitHub App user token can write.
export async function repositoryAppAccess(items: GitHubRepository[], get: (path: string) => Promise<unknown>): Promise<GitHubRepository[]> {
  const byOwner = new Map<string, z.infer<typeof installation>>();
  const owners = new Set(items.map(repo => repo.full_name.split("/")[0]!));
  const access = new Map<string, Access>();
  try {
    for (let page = 1; ; page++) {
      const batch = installations.parse(await get("/user/installations?per_page=100&page=" + page));
      for (const entry of batch.installations) {
        const owner = entry.account?.login.toLowerCase();
        if (owner && owners.has(owner)) byOwner.set(owner, entry);
      }
      if (page * 100 >= batch.total_count || byOwner.size === owners.size) break;
      if (!batch.installations.length) throw Error("Incomplete installation list");
    }
    for (const owner of owners) {
      const names = items.filter(repo => repo.full_name.startsWith(owner + "/")).map(repo => repo.full_name);
      const app = byOwner.get(owner);
      if (!app) {
        for (const name of names) access.set(name, { status: "missing", writes: [] });
        continue;
      }
      const writes = GitHubOperationSchema.options.filter(op =>
        app.permissions[op === "issues" ? "issues" : op === "pulls" ? "pull_requests" : "contents"] === "write");
      const remaining = new Set(names);
      if (!app.suspended_at && app.repository_selection === "selected") {
        for (let page = 1; ; page++) {
          const batch = repositories.parse(await get("/user/installations/" + app.id + "/repositories?per_page=100&page=" + page));
          for (const repo of batch.repositories) {
            if (remaining.delete(repo.full_name)) access.set(repo.full_name, { status: "granted", installationId: app.id, writes });
          }
          if (!remaining.size || page * 100 >= batch.total_count) break;
          if (!batch.repositories.length) throw Error("Incomplete repository list");
        }
      }
      const status = app.suspended_at ? "suspended" : app.repository_selection === "all" ? "granted" : "missing";
      for (const name of remaining) access.set(name, { status, installationId: app.id, writes: status === "granted" ? writes : [] });
    }
  } catch {
    // Keep the readable list available, but never infer a grant from a failed lookup.
  }
  return items.map(repo => ({ ...repo, appAccess: access.get(repo.full_name) ?? { status: "unknown", writes: [] } }));
}
