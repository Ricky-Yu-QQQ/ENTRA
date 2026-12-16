import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { hostRunnerHome } from "./paths.js";
import { record } from "./stdio-rpc.js";

export const grokSpendingLimit = "Grok API 402 Payment Required · spending-limit: You have run out of credits or need a Grok subscription.";

// ACP sometimes returns only "Internal error". Never pass log text, auth fields,
// or unrelated sessions to the conversation. Only classify a matching terminal event.
export async function grokQuotaFailure(sessionId: string, started: number, ended: number,
  home = hostRunnerHome(homedir(), "grok")): Promise<boolean> {
  if (!sessionId || !Number.isFinite(started) || !Number.isFinite(ended)) return false;
  try {
    const file = await open(join(home, "logs", "unified.jsonl"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return false;
      const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, stat.size - buffer.length);
      for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
        if (!line.includes(sessionId) || !line.includes("turn.terminal_failure")) continue;
        let entry;
        try { entry = record(JSON.parse(line)); } catch { continue; }
        if (entry.sid !== sessionId || entry.msg !== "turn.terminal_failure") continue;
        const at = Date.parse(String(entry.ts));
        if (!(at >= Math.max(started, ended - 5000) && at <= ended)) continue;
        const ctx = record(entry.ctx);
        return ctx.status_code === 402 && typeof ctx.message === "string" && ctx.message.includes("spending-limit");
      }
    } finally { await file.close(); }
  } catch { /* Diagnostics are optional. Keep the original error when unavailable. */ }
  return false;
}
