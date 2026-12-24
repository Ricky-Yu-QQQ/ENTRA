import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { AgentCloudIdentity, ConnectorKind } from "@entra/contracts";
import type { DotBridge } from "./bridge.js";
import type { PersonalWorker } from "./personal-worker.js";

export interface DotCloudVerifier {
  workspace: string;
  issuer: string;
  authKey: string;
  principalId: string;
  authEpoch?: string;
}

export function issuerAccountLabel(issuer?: string): string | undefined {
  if (!issuer) return undefined;
  try {
    return new URL(issuer).host || undefined;
  } catch {
    return undefined;
  }
}

export function computeAuthEpoch(secret: string, sessionId: string): string {
  return createHmac("sha256", secret).update("dot-auth-epoch:v1|" + sessionId).digest("hex").slice(0, 24);
}

export function computeMeshPrincipalId(workspace: string, issuer: string, authKey: string): string {
  return "dot:v1:" + createHmac("sha256", authKey).update("dot-principal:v1|" + workspace + "|" + issuer).digest("hex").slice(0, 32);
}

export function computeExternalPrincipalId(owner: string, issuer: string): string {
  return "dot-ext:v1:" + createHash("sha256").update("dot-ext-principal:v1|" + owner + "|" + issuer).digest("hex").slice(0, 32);
}

export function computeMeshProof(
  authKey: string,
  workspace: string,
  hostId: string,
  agentId: string,
  principalId: string,
  issuer: string,
  authEpoch?: string,
): string {
  return createHmac("sha256", authKey)
    .update(JSON.stringify(["dot-proof:v1", workspace, hostId, agentId, principalId, issuer, authEpoch ?? ""]))
    .digest("hex");
}

export function stripCloudProof(identity?: AgentCloudIdentity | null): AgentCloudIdentity | undefined {
  if (!identity) return undefined;
  const { proof: _proof, ...rest } = identity;
  return rest;
}

export function buildLocalDotIdentity(input: {
  hostId: string;
  agentId: string;
  worker?: PersonalWorker;
  workspaceId?: string;
  bridge?: DotBridge;
  includeProof?: boolean;
}): { identity: AgentCloudIdentity; verifier?: DotCloudVerifier } {
  const { hostId, agentId, worker, workspaceId, bridge, includeProof } = input;
  if (worker?.mesh && (!workspaceId || worker.mesh.workspace === workspaceId)) {
    const principalId = computeMeshPrincipalId(worker.mesh.workspace, worker.issuer, worker.mesh.authKey);
    const sessionId = bridge?.oauthSessionId();
    const authEpoch = sessionId ? computeAuthEpoch(worker.mesh.authKey, sessionId) : undefined;
    const proof = includeProof
      ? computeMeshProof(worker.mesh.authKey, worker.mesh.workspace, hostId, agentId, principalId, worker.issuer, authEpoch)
      : undefined;
    const accountLabel = issuerAccountLabel(worker.issuer);
    return {
      identity: {
        principalId,
        source: "dot_worker_mesh",
        status: "verified",
        issuer: worker.issuer,
        ...(accountLabel ? { accountLabel } : {}),
        ...(authEpoch ? { authEpoch } : {}),
        ...(proof ? { proof } : {}),
      },
      verifier: {
        workspace: worker.mesh.workspace,
        issuer: worker.issuer,
        authKey: worker.mesh.authKey,
        principalId,
        authEpoch,
      },
    };
  }
  if (worker) {
    const accountLabel = issuerAccountLabel(worker.issuer);
    return {
      identity: {
        source: "dot_legacy",
        status: "unverified",
        reason: "legacy_binding",
        issuer: worker.issuer,
        ...(accountLabel ? { accountLabel } : {}),
      },
    };
  }
  if (bridge?.issuer) {
    const sessionId = bridge.oauthSessionId();
    const accountLabel = issuerAccountLabel(bridge.issuer);
    if (sessionId) {
      return {
        identity: {
          principalId: computeExternalPrincipalId(bridge.bindingOwner, bridge.issuer),
          source: "dot_external",
          status: "verified",
          issuer: bridge.issuer,
          ...(accountLabel ? { accountLabel } : {}),
          authEpoch: computeAuthEpoch(bridge.bindingOwner, sessionId),
        },
      };
    }
    return {
      identity: {
        source: "dot_external",
        status: "unverified",
        reason: "unverified_source",
        issuer: bridge.issuer,
        ...(accountLabel ? { accountLabel } : {}),
      },
    };
  }
  return {
    identity: {
      source: bridge ? "dot_external" : "dot_legacy",
      status: "unverified",
      reason: bridge ? "unverified_source" : "missing_identity",
    },
  };
}

function equalHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyDotCloudIdentity(input: {
  raw?: AgentCloudIdentity | null;
  hostId: string;
  agentId: string;
  isLocal: boolean;
  verifier?: DotCloudVerifier;
}): AgentCloudIdentity {
  const { raw, hostId, agentId, isLocal, verifier } = input;
  if (!raw) {
    return { source: "dot_legacy", status: "unverified", reason: "missing_identity" };
  }
  const clean = stripCloudProof(raw)!;
  if (isLocal) {
    if (raw.source === "dot_worker_mesh") {
      if (
        !verifier ||
        raw.principalId !== verifier.principalId ||
        raw.issuer !== verifier.issuer ||
        (raw.authEpoch ?? undefined) !== (verifier.authEpoch ?? undefined)
      ) {
        return { ...clean, status: "unverified", reason: "verification_failed" };
      }
      if (raw.proof) {
        const expected = computeMeshProof(
          verifier.authKey,
          verifier.workspace,
          hostId,
          agentId,
          verifier.principalId,
          verifier.issuer,
          verifier.authEpoch,
        );
        if (!equalHex(raw.proof, expected)) {
          return { ...clean, status: "unverified", reason: "verification_failed" };
        }
      }
      return { ...clean, status: "verified", reason: undefined };
    }
    if (raw.source === "dot_external") {
      if (raw.status === "verified" && raw.principalId) {
        return { ...clean, status: "verified", reason: undefined };
      }
      return { ...clean, status: "unverified", reason: raw.reason ?? "unverified_source" };
    }
    return { ...clean, principalId: undefined, status: "unverified", reason: raw.reason ?? "legacy_binding" };
  }

  if (raw.source !== "dot_worker_mesh") {
    return {
      ...clean,
      principalId: undefined,
      status: "unverified",
      reason: raw.source === "dot_legacy" ? "legacy_binding" : "unverified_source",
    };
  }
  if (!verifier || !raw.principalId || !raw.issuer || raw.principalId !== verifier.principalId || raw.issuer !== verifier.issuer) {
    return { ...clean, status: "unverified", reason: "unverified_source" };
  }
  const expected = computeMeshProof(
    verifier.authKey,
    verifier.workspace,
    hostId,
    agentId,
    raw.principalId,
    raw.issuer,
    raw.authEpoch,
  );
  if (!raw.proof || !equalHex(raw.proof, expected)) {
    return { ...clean, status: "unverified", reason: "verification_failed" };
  }
  if ((raw.authEpoch ?? undefined) !== (verifier.authEpoch ?? undefined)) {
    return { ...clean, status: "unverified", reason: "session_mismatch" };
  }
  return { ...clean, status: "verified", reason: undefined };
}

export function deriveConnectorCapabilities(toolNames: readonly string[]): ConnectorKind[] {
  const capabilities = new Set<ConnectorKind>();
  for (const name of toolNames) {
    if (name.startsWith("github_")) capabilities.add("github");
    else if (name.startsWith("gmail_")) capabilities.add("gmail");
    else if (name.startsWith("outlook_")) capabilities.add("outlook");
  }
  return [...capabilities];
}
