import { runtimeCapabilities } from "@entra/providers";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  memoryInstructions,
  summaryInstructions,
  type DreamModelProvider,
} from "@entra/cognition";
import type { ConversationRuntime } from "@entra/contracts";
import type { AgentService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { probeCodex, runIsolatedCodex } from "./isolated-codex.js";

export class NativeMemory {
  private probes = new Map<string, Promise<boolean>>();
  constructor(
    private agents: AgentService,
    private db: EntraDatabase,
    private shutdown: AbortSignal,
  ) {
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS background_usage (
 id TEXT PRIMARY KEY, agent TEXT NOT NULL, conversation TEXT NOT NULL, purpose TEXT NOT NULL,
 provider TEXT NOT NULL, model TEXT NOT NULL, started INTEGER NOT NULL, status TEXT NOT NULL,
 input INTEGER, cached INTEGER, output INTEGER);
 UPDATE background_usage SET status='interrupted' WHERE status='running'`);
  }
  usage(start: number, end: number, hidden: (thread: string) => boolean) {
    const rows = this.db.sqlite
      .prepare(
        `SELECT conversation,purpose,provider,model,status,COUNT(*) AS requests,
 SUM(input) AS input,SUM(cached) AS cached,SUM(output) AS output,COUNT(cached) AS covered,
 SUM(CASE WHEN cached IS NOT NULL THEN input END) AS coveredInput
 FROM background_usage WHERE started>=? AND started<? GROUP BY conversation,purpose,provider,model,status`,
      )
      .all(start, end);
    return rows.filter((row) => !hidden(String(row.conversation)));
  }
  private identity(command: string, model: string) {
    const { dev, ino, ctimeMs, size } = statSync(command);
    return JSON.stringify([command, dev, ino, ctimeMs, size, model]);
  }
  async available(model: string) {
    try {
      if (process.platform !== "darwin" || this.shutdown.aborted) return false;
      const login = this.agents.isolatedCodexLogin();
      if (!login) return false;
      const key = this.identity(login.command, model);
      let check = this.probes.get(key);
      if (!check) {
        check = probeCodex(login.command, this.shutdown, model);
        this.probes.set(key, check);
      }
      const verified =
        runtimeCapabilities(
          "codex-app-server",
          {},
          { isolatedProbe: await check },
        ).ephemeralBackgroundRun === "verified";
      if (!verified) this.probes.delete(key);
      return verified && key === this.identity(login.command, model);
    } catch {
      return false;
    }
  }
  provider(
    runtime: ConversationRuntime,
    signal: AbortSignal,
    agent: string,
    conversation: string,
  ): DreamModelProvider {
    const complete = async (
      purpose: "memory_consolidation" | "recovery_summary",
      instructions: string[],
      input: unknown,
    ) => {
      const model = runtime.modelName;
      const login = this.agents.isolatedCodexLogin();
      if (!login || runtime.providerId !== "codex-app-server")
        throw Error("Memory login unavailable");
      const key = this.identity(login.command, model);
      if (
        !(await this.available(model)) ||
        !this.probes.has(key) ||
        key !== this.identity(login.command, model)
      )
        throw Error("Memory isolation unavailable");
      const stop = AbortSignal.any([signal, this.shutdown]);
      stop.throwIfAborted();
      const current = this.db.getAgent(agent);
      if (
        JSON.stringify(current?.memoryRuntime) !== JSON.stringify(runtime) ||
        this.db.getConversation(conversation)?.agentId !== agent
      )
        throw Error("Memory configuration changed");
      const id = randomUUID();
      this.db.sqlite
        .prepare(
          "INSERT INTO background_usage(id,agent,conversation,purpose,provider,model,started,status) VALUES(?,?,?,?,?,?,?,'running')",
        )
        .run(
          id,
          agent,
          conversation,
          purpose,
          runtime.providerId,
          model,
          Date.now(),
        );
      try {
        const { value, usage } = await runIsolatedCodex({
          command: login.command,
          auth: login.snapshot(),
          model,
          effort: runtime.reasoningEffort,
          signal: stop,
          prompt: instructions.join(" ") + "\n" + JSON.stringify(input),
        });
        this.db.sqlite
          .prepare(
            "UPDATE background_usage SET status='completed',input=?,cached=?,output=? WHERE id=?",
          )
          .run(
            usage.input_tokens,
            usage.cached_input_tokens ?? null,
            usage.output_tokens,
            id,
          );
        stop.throwIfAborted();
        return value;
      } catch (error) {
        this.db.sqlite
          .prepare(
            "UPDATE background_usage SET status=? WHERE id=? AND status='running'",
          )
          .run(stop.aborted ? "cancelled" : "failed", id);
        throw error;
      }
    };
    return {
      async proposeChanges(context) {
        if (
          context.destination.scope !== "agent.private" ||
          context.destination.ownerId !== agent
        )
          throw Error("Private memory required");
        const result = (await complete(
          "memory_consolidation",
          memoryInstructions,
          context,
        )) as { proposals?: unknown };
        if (!Array.isArray(result?.proposals)) throw Error("Invalid proposals");
        return result.proposals;
      },
      summarizeThread: (input) =>
        complete("recovery_summary", summaryInstructions, input),
    };
  }
}
