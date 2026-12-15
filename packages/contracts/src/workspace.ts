import { z } from "zod";
import { ApprovalSchema, TaskStatusSchema } from "./schemas.js";

export const WorkspaceHostIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const WorkspaceItemIdSchema = z.string().min(1).max(128).regex(/^[\w.-]+$/u);
export const WorkspaceHostIdentitySchema = z.object({
  id: WorkspaceHostIdSchema,
  name: z.string().trim().min(1).max(128),
  platform: z.enum(["macos", "linux", "other"]),
});
export const WorkspaceHostSchema = WorkspaceHostIdentitySchema.extend({
  online: z.boolean(), reconnecting: z.boolean().optional(),
});
export type WorkspaceHost = z.infer<typeof WorkspaceHostSchema>;

export const WorkspaceTailnetLinkSchema = z.object({
  path: z.enum(["direct", "derp", "peer-relay"]),
  latencyMs: z.number().finite().nonnegative(),
});
export type WorkspaceTailnetLink = z.infer<typeof WorkspaceTailnetLinkSchema>;
export const WorkspaceTailnetConnectionsSchema = z.object({
  hosts: z.record(WorkspaceHostIdSchema, WorkspaceTailnetLinkSchema.nullable()),
});

export function unwrapWorkspaceAddress(input: string): string {
  const value = input.trim();
  const link = /^\[[^\]\r\n]+\]\((https?:\/\/[^\s()]+)\)$/u.exec(value);
  return link?.[1] ?? value;
}

export const WorkspaceInviteSchema = z.object({
  kind: z.literal("entra-workspace"),
  version: z.literal(1),
  endpoint: z.string().max(1024).transform(unwrapWorkspaceAddress).pipe(z.string().min(1).max(320)),
  name: WorkspaceHostIdentitySchema.shape.name,
  serverPubKey: z.string().regex(/^[\w-]{59}$/u),
  pairCode: z.string().regex(/^[\w-]{42}[AEIMQUYcgkosw048]$/u),
  expiresAt: z.string().datetime(),
}).strict();
export type WorkspaceInvite = z.infer<typeof WorkspaceInviteSchema>;

export const WorkspaceTailnetLoginUrlSchema = z.string().max(2048)
  .regex(/^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]+$/u);
export const WorkspaceJoinAttemptSchema = z.object({
  id: z.string().uuid(),
  phase: z.enum(["checking", "preparing_tailnet", "login", "approval", "redeeming", "joined", "failed", "cancelled"]),
  step: z.enum(["direct", "starting", "connecting", "identity", "listening"]).optional(),
  loginUrl: WorkspaceTailnetLoginUrlSchema.optional(),
  failure: z.object({ status: z.number().int(), message: z.string(), code: z.string().optional() }).optional(),
  canSwitchTailnet: z.boolean().optional(),
});
export type WorkspaceJoinAttempt = z.infer<typeof WorkspaceJoinAttemptSchema>;

export const WorkspaceSelectionSchema = z.object({
  hostId: WorkspaceHostIdSchema,
  conversationId: WorkspaceItemIdSchema,
}).strict();
export type WorkspaceSelection = z.infer<typeof WorkspaceSelectionSchema>;
export const WorkspaceApprovalSchema = ApprovalSchema.pick({ id: true, toolName: true, summary: true, commandOrArgs: true, interaction: true });

export const WorkspaceDelegationSchema = z.object({
  id: z.string().uuid(),
  conversationId: WorkspaceItemIdSchema,
  targetHostId: WorkspaceHostIdSchema,
  targetAgentId: WorkspaceItemIdSchema,
  targetName: z.string(),
  targetConversationId: WorkspaceItemIdSchema.optional(),
  targetTaskId: WorkspaceItemIdSchema.optional(),
  message: z.string(),
  status: z.union([z.literal("PENDING_DELIVERY"), TaskStatusSchema]),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive().optional(),
  cancellationPending: z.boolean(),
  approvals: z.array(WorkspaceApprovalSchema).optional(),
  errorMessage: z.string().optional(),
  updatedAt: z.string(),
});
export type WorkspaceDelegation = z.infer<typeof WorkspaceDelegationSchema>;

export function workspaceItemId(hostId: string, id: string): string {
  return `${hostId}~${id}`;
}

export function parseWorkspaceItemId(value: unknown): { hostId: string; id: string } | undefined {
  if (typeof value !== "string") return;
  const separator = value.indexOf("~");
  if (separator !== 64) return;
  const hostId = value.slice(0, separator), id = value.slice(separator + 1);
  if (WorkspaceHostIdSchema.safeParse(hostId).success && WorkspaceItemIdSchema.safeParse(id).success) {
    return { hostId, id };
  }
}
