import { z } from "zod";
import type { AgentCloudIdentity } from "./cloud-identity.js";

export const ActiveConnectorKindSchema = z.enum(["github", "gmail"]);
export type ActiveConnectorKind = z.infer<typeof ActiveConnectorKindSchema>;
// Persisted accounts and older peers can still carry retired kinds.
export const ConnectorKindSchema = z.enum([...ActiveConnectorKindSchema.options, "outlook"]);
export type ConnectorKind = z.infer<typeof ConnectorKindSchema>;
export const ConnectorRuntimeSchema = z.enum(["codex-app-server", "grok-acp"]);
export type ConnectorRuntime = z.infer<typeof ConnectorRuntimeSchema>;
export const ConnectorRepositorySchema = z.string().trim().max(200)
  .regex(/^[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d_.-]+$/iu)
  .refine((repository) => ![".", ".."].includes(repository.split("/")[1]!))
  .transform((repository) => repository.toLowerCase());

export const ConnectorNicknameSchema = z.string().trim().min(1).max(40).regex(/^[^\p{Cc}]+$/u);
export const ConnectorAccountSchema = z.object({
  id: z.string().uuid(), kind: ConnectorKindSchema, label: z.string().min(1).max(320),
  nickname: ConnectorNicknameSchema.optional(), retired: z.boolean().optional(),
  canWrite: z.boolean(), needsSignIn: z.boolean(),
});
export type ConnectorAccount = z.infer<typeof ConnectorAccountSchema>;

export const GitHubOperationSchema = z.enum(["issues", "pulls", "code", "merge", "deleteBranch"]);
export type GitHubOperation = z.infer<typeof GitHubOperationSchema>;
const writePolicy = z.enum(["deny", "ask", "auto"]);
export const GitHubAccessSchema = z.object({
  repository: ConnectorRepositorySchema,
  issues: writePolicy, pulls: writePolicy, code: writePolicy, merge: writePolicy, deleteBranch: writePolicy.default("deny"),
}).strict();
export type GitHubAccess = z.infer<typeof GitHubAccessSchema>;

export const ConnectorGrantSchema = z.object({
  connectionId: z.string().uuid(), agentId: z.string().min(1).max(200),
  access: z.enum(["read", "write"]), repositories: z.array(ConnectorRepositorySchema).max(100).default([]),
  githubAccess: z.array(GitHubAccessSchema).max(100).optional(),
  autoApproveWrites: z.boolean().optional(),
  githubMobile: z.enum(["off", "manage"]).optional(),
  githubIdentity: z.enum(["user", "bot"]).optional(),
  writeRepositories: z.array(ConnectorRepositorySchema).max(100).optional(),
}).strict();
export type ConnectorGrant = z.infer<typeof ConnectorGrantSchema>;

export function repositoryAccess(repository: string, grant?: ConnectorGrant): GitHubAccess {
  const writable = grant?.access === "write" && (grant.writeRepositories ?? grant.repositories).includes(repository);
  const saved = grant?.githubAccess?.find(rule => rule.repository === repository);
  if (writable && saved) return saved;
  // Legacy grants allowed all writes with approval. Missing entries in a new policy fail closed.
  const mode = !writable || grant?.githubAccess ? "deny" : grant.autoApproveWrites ? "auto" : "ask";
  return { repository, issues: mode, pulls: mode, code: mode, merge: mode, deleteBranch: "deny" };
}

export function writableRepository(rule: GitHubAccess) {
  return GitHubOperationSchema.options.some(op => rule[op] === "ask" || rule[op] === "auto");
}

export interface ConnectorLogin {
  id: string;
  kind: ConnectorKind;
  url: string;
  userCode?: string;
  status: "pending" | "connected" | "failed" | "cancelled";
  account?: ConnectorAccount;
  reason?: "already_connected" | "account_mismatch";
  error?: string;
}

export const GitHubEventSchema = z.enum([
  "issue.opened", "issue.closed", "issue.labeled", "pr.opened", "pr.updated", "pr.reviewRequested",
  "pr.reviewSubmitted", "pr.checksFailed", "pr.merged", "comment", "mention", "assigned",
]);
export type GitHubEvent = z.infer<typeof GitHubEventSchema>;
export const GitHubRuleSchema = z.object({
  connectionId: z.string().uuid(), agentId: z.string().min(1).max(200),
  repositories: z.array(ConnectorRepositorySchema).min(1).max(100),
  events: z.array(GitHubEventSchema).min(1).max(12),
  instruction: z.string().trim().min(1).max(2000),
  title: z.string().trim().max(120).optional(), branch: z.string().trim().max(200).optional(),
  baseBranch: z.string().trim().max(200).optional(), labels: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  ignoreBots: z.boolean().default(true), firstTime: z.boolean().default(false),
}).strict();
export type GitHubRule = z.infer<typeof GitHubRuleSchema> & { id: string };
export const GitHubRepositorySchema = z.object({
  full_name: ConnectorRepositorySchema, private: z.boolean(), default_branch: z.string().optional(),
  has_issues: z.boolean().optional(), archived: z.boolean().optional(), disabled: z.boolean().optional(),
  permissions: z.object({ push: z.boolean().optional(), admin: z.boolean().optional() }).optional(),
  appAccess: z.object({
    status: z.enum(["granted", "missing", "unknown", "suspended"]),
    installationId: z.number().int().positive().optional(),
    writes: z.array(GitHubOperationSchema),
  }).optional(),
});
export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>;

export const GitHubDeliverySchema = z.object({
  taskId: z.string().uuid(), connectionId: z.string().uuid(), agentId: z.string(),
  repository: ConnectorRepositorySchema, number: z.number().int().positive(), event: GitHubEventSchema, receivedAt: z.string(),
});
export type GitHubDelivery = z.infer<typeof GitHubDeliverySchema>;

export interface ConnectorBotInfo {
  id: string;
  name: string;
  providerId?: string;
  cloudIdentity?: AgentCloudIdentity;
  connectorCapabilities?: ConnectorKind[];
}

export interface ConnectorSettings {
  workspaceApplications?: ConnectorKind[];
  availableAccounts?: ConnectorAccount[];
  selfHost?: { id: string; name: string };
  localBots?: ConnectorBotInfo[];
  connectorHosts?: { id: string; name: string; accounts: string[]; blocked: string[]; bots: ConnectorBotInfo[] }[];
  github?: { relayUrl?: string; configuredLocally?: boolean; managedAccounts?: string[]; bot: boolean; webhook: boolean; installUrl?: string; rules: GitHubRule[]; deliveries: GitHubDelivery[] };
  accounts: ConnectorAccount[];
  grants: ConnectorGrant[];
  nativeDisabled: ConnectorRuntime[];
  nativeAsk?: ConnectorRuntime[];
  signInAvailable: Record<ActiveConnectorKind, boolean> & { outlook?: boolean };
}

// Allowlist fields used by local rules before forwarding an installation event.
const user = z.object({ login: z.string().min(1).max(100), type: z.string().optional() });
const label = z.object({ name: z.string() });
const item = z.object({
  number: z.number().int().positive(), title: z.string().max(2048).optional(),
  body: z.string().nullish(), author_association: z.string().optional(), merged: z.boolean().optional(),
  labels: z.array(label).optional(), user: user.nullish(),
  head: z.object({ ref: z.string() }).optional(), base: z.object({ ref: z.string() }).optional(),
});
export const GitHubEventPayloadSchema = z.object({
  action: z.string(), repository: z.object({ full_name: ConnectorRepositorySchema }), sender: user,
  label: label.optional(), issue: item.optional(), pull_request: item.optional(), assignee: user.optional(),
  comment: z.object({ body: z.string(), author_association: z.string().optional() }).optional(),
  review: z.object({ body: z.string().nullish(), author_association: z.string().optional() }).optional(),
  check_suite: z.object({ conclusion: z.string().nullable(), head_branch: z.string().nullable(),
    pull_requests: z.array(item).max(100) }).optional(),
});
