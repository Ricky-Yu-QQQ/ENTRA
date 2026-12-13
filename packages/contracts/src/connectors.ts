import { z } from "zod";

export const ConnectorKindSchema = z.enum(["github", "gmail", "outlook"]);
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
  nickname: ConnectorNicknameSchema.optional(),
  canWrite: z.boolean(), needsSignIn: z.boolean(),
});
export type ConnectorAccount = z.infer<typeof ConnectorAccountSchema>;

export const ConnectorGrantSchema = z.object({
  connectionId: z.string().uuid(), agentId: z.string().min(1).max(200),
  access: z.enum(["read", "write"]), repositories: z.array(ConnectorRepositorySchema).max(100).default([]),
  githubMobile: z.enum(["off", "manage"]).optional(),
  githubIdentity: z.enum(["user", "bot"]).optional(),
  writeRepositories: z.array(ConnectorRepositorySchema).max(100).optional(),
}).strict();
export type ConnectorGrant = z.infer<typeof ConnectorGrantSchema>;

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
  permissions: z.object({ push: z.boolean().optional() }).optional(),
});
export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>;

export const GitHubDeliverySchema = z.object({
  taskId: z.string().uuid(), connectionId: z.string().uuid(), agentId: z.string(),
  repository: ConnectorRepositorySchema, number: z.number().int().positive(), event: GitHubEventSchema, receivedAt: z.string(),
});
export type GitHubDelivery = z.infer<typeof GitHubDeliverySchema>;

export interface ConnectorSettings {
  github?: { bot: boolean; webhook: boolean; installUrl?: string; rules: GitHubRule[]; deliveries: GitHubDelivery[] };
  accounts: ConnectorAccount[];
  grants: ConnectorGrant[];
  nativeDisabled: ConnectorRuntime[];
  signInAvailable: Record<ConnectorKind, boolean>;
}
