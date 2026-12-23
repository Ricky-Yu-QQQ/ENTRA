export interface ContinuationFacts {
  revoked?: boolean;
  cancelled?: boolean;
  stale?: boolean;
  duplicate?: boolean;
  pendingUser?: boolean;
  pendingApproval?: boolean;
  active?: boolean;
  prerequisite?: boolean;
  paused?: boolean;
}
export function continuationGate(facts: ContinuationFacts) {
  const reasons: string[] = [];
  if (facts.revoked) reasons.push("revoked");
  if (facts.cancelled) reasons.push("cancelled");
  if (facts.stale) reasons.push("stale");
  const reject = reasons.length > 0;
  if (facts.duplicate) reasons.push("duplicate");
  if (facts.pendingUser) reasons.push("input");
  if (facts.pendingApproval) reasons.push("approval");
  if (facts.active) reasons.push("active");
  if (facts.prerequisite) reasons.push("prerequisite");
  if (facts.paused) reasons.push("paused");
  return {
    decision: reject
      ? "reject"
      : facts.duplicate
        ? "duplicate"
        : reasons.length
          ? "hold"
          : "allow",
    reasons,
  };
}
