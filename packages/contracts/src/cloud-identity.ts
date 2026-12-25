import { z } from "zod";
import type { ConnectorKind } from "./connectors.js";

export const CloudIdentitySourceSchema = z.enum(["dot_worker_mesh", "dot_external", "dot_legacy"]);
export type CloudIdentitySource = z.infer<typeof CloudIdentitySourceSchema>;

export const CloudIdentityStatusSchema = z.enum(["verified", "unverified"]);
export type CloudIdentityStatus = z.infer<typeof CloudIdentityStatusSchema>;

export const CloudIdentityReasonSchema = z.enum([
  "missing_identity",
  "legacy_binding",
  "unverified_source",
  "verification_failed",
  "session_mismatch",
]);
export type CloudIdentityReason = z.infer<typeof CloudIdentityReasonSchema>;

export const CloudIdentityHostBindingSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  agentId: z.string(),
  online: z.boolean(),
});
export type CloudIdentityHostBinding = z.infer<typeof CloudIdentityHostBindingSchema>;

export const AgentCloudIdentitySchema = z.object({
  principalId: z.string().min(1).max(128).optional(),
  source: CloudIdentitySourceSchema,
  status: CloudIdentityStatusSchema,
  reason: CloudIdentityReasonSchema.optional(),
  issuer: z.string().url().max(320).optional(),
  accountLabel: z.string().min(1).max(256).optional(),
  authEpoch: z.string().regex(/^[a-f0-9]{24}$/u).optional(),
  proof: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  hosts: z.array(CloudIdentityHostBindingSchema).optional(),
});
export type AgentCloudIdentity = z.infer<typeof AgentCloudIdentitySchema>;

export interface CloudIdentitySubject {
  id: string;
  name: string;
  providerId?: string;
  hostId?: string;
  hostName?: string;
  isLocal?: boolean;
  online?: boolean;
  cloudIdentity?: AgentCloudIdentity | null;
}

export type ResolvedBotIdentity =
  | { kind: "local"; groupKey: string; verified: true }
  | {
      kind: "cloud_verified";
      groupKey: string;
      principalId: string;
      issuer?: string;
      accountLabel?: string;
      authEpoch?: string;
      verified: true;
    }
  | {
      kind: "cloud_unverified";
      groupKey: string;
      reason: CloudIdentityReason;
      issuer?: string;
      accountLabel?: string;
      verified: false;
    };

export function resolveBotIdentity(subject: CloudIdentitySubject): ResolvedBotIdentity {
  if (subject.providerId !== "external-dot-mcp") {
    return { kind: "local", groupKey: `agent:${subject.id}`, verified: true };
  }
  const cloud = subject.cloudIdentity;
  if (cloud?.status === "verified" && cloud.principalId) {
    return {
      kind: "cloud_verified",
      groupKey: `cloud:${cloud.principalId}:${cloud.authEpoch ?? ""}:${cloud.issuer ?? ""}`,
      principalId: cloud.principalId,
      ...(cloud.issuer ? { issuer: cloud.issuer } : {}),
      ...(cloud.accountLabel ? { accountLabel: cloud.accountLabel } : {}),
      ...(cloud.authEpoch ? { authEpoch: cloud.authEpoch } : {}),
      verified: true,
    };
  }
  return {
    kind: "cloud_unverified",
    groupKey: `unverified:${subject.hostId ?? "local"}:${subject.id}`,
    reason: cloud?.reason ?? "missing_identity",
    ...(cloud?.issuer ? { issuer: cloud.issuer } : {}),
    ...(cloud?.accountLabel ? { accountLabel: cloud.accountLabel } : {}),
    verified: false,
  };
}

export function groupBotIdentities<T extends CloudIdentitySubject>(
  items: readonly T[],
): { identity: ResolvedBotIdentity; items: T[] }[] {
  const groups = new Map<string, { identity: ResolvedBotIdentity; items: T[] }>();
  for (const item of items) {
    const identity = resolveBotIdentity(item);
    const existing = groups.get(identity.groupKey);
    if (existing) existing.items.push(item);
    else groups.set(identity.groupKey, { identity, items: [item] });
  }
  return Array.from(groups.values());
}

export function supportsConnectorCapability(
  bot: { providerId?: string; connectorCapabilities?: readonly ConnectorKind[] },
  kind: ConnectorKind,
): boolean {
  if (kind === "outlook") return false;
  if (bot.connectorCapabilities !== undefined) {
    return bot.connectorCapabilities.includes(kind);
  }
  return bot.providerId !== "external-dot-mcp";
}
