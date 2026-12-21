// Exact opt-outs only. No version or capability advertisement is required.
export function steerEnabled(runner: "antigravity-acp" | "codex-app-server", capability: "active" | "deferred",
  version: string | undefined): boolean {
  const denied = (process.env.ENTRA_STEER_DENY ?? "").split(",").map(entry => entry.trim());
  const key = runner + ":" + capability + ":";
  return !denied.includes(key + "*") && !denied.includes(key + (version || "unknown"));
}
