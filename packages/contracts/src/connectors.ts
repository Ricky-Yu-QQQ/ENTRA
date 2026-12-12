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

export interface ConnectorSettings {
  accounts: ConnectorAccount[];
  grants: ConnectorGrant[];
  nativeDisabled: ConnectorRuntime[];
  signInAvailable: Record<ConnectorKind, boolean>;
}
