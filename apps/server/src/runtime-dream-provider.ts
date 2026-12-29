import { runtimeCapabilities } from "@entra/providers";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  memoryInstructions,
  summaryInstructions,
  type DreamChange,
  type DreamModelProvider,
} from "@entra/cognition";
import {
  DreamRunDiagnosticSchema,
  type ConversationRuntime,
  type IsolatedRunErrorCategory,
} from "@entra/contracts";
import type { AgentService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import {
  IsolatedCodexError,
  isolatedDiagnosticFromError,
  probeCodex,
  runIsolatedCodex,
} from "./isolated-codex.js";

const DIAGNOSTIC_COLUMNS = [
  ["error_category", "TEXT"],
  ["exit_code", "INTEGER"],
  ["exit_code_missing", "INTEGER"],
  ["signal", "TEXT"],
  ["signal_missing", "INTEGER"],
  ["signal_unknown", "INTEGER"],
  ["first_termination_cause", "TEXT"],
] as const;

export interface NativeMemoryDeps {
  runIsolatedCodex?: typeof runIsolatedCodex;
  probeCodex?: typeof probeCodex;
  excludedLocalPorts?: () => ReadonlySet<number>;
  platform?: NodeJS.Platform;
}

export interface NativeMemoryStats {
  total: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  interrupted: number;
  byCategory: Partial<Record<IsolatedRunErrorCategory, number>>;
}

export class NativeMemory {
  private probes = new Map<string, Promise<boolean>>();
  private readonly runIsolated: typeof runIsolatedCodex;
  private readonly probe: typeof probeCodex;
  private readonly excludedLocalPorts: () => ReadonlySet<number>;
  private readonly platform: NodeJS.Platform;

  constructor(
    private agents: AgentService,
    private db: EntraDatabase,
    private shutdown: AbortSignal,
    deps: NativeMemoryDeps = {},
  ) {
    this.runIsolated = deps.runIsolatedCodex ?? runIsolatedCodex;
    this.probe = deps.probeCodex ?? probeCodex;
    this.excludedLocalPorts = deps.excludedLocalPorts ?? (() => new Set());
    this.platform = deps.platform ?? process.platform;
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS background_usage (
 id TEXT PRIMARY KEY, agent TEXT NOT NULL, conversation TEXT NOT NULL, purpose TEXT NOT NULL,
 provider TEXT NOT NULL, model TEXT NOT NULL, started INTEGER NOT NULL, status TEXT NOT NULL,
 input INTEGER, cached INTEGER, output INTEGER);
 UPDATE background_usage SET status='interrupted' WHERE status='running'`);
    const info = db.sqlite.prepare?.("PRAGMA table_info(background_usage)");
    if (info) {
      const existing = new Set(
        (info.all() as { name?: unknown }[]).map((row) => String(row.name)),
      );
      for (const [name, type] of DIAGNOSTIC_COLUMNS) {
        if (!existing.has(name)) {
          db.sqlite.exec(`ALTER TABLE background_usage ADD COLUMN ${name} ${type}`);
        }
      }
    }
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
  stats(
    purpose: "memory_consolidation" | "recovery_summary" = "memory_consolidation",
  ): NativeMemoryStats {
    const rows = this.db.sqlite
      .prepare(
        `SELECT status, error_category, COUNT(*) AS count
 FROM background_usage WHERE purpose=? GROUP BY status, error_category`,
      )
      .all(purpose) as {
      status?: unknown;
      error_category?: unknown;
      count?: unknown;
    }[];
    const result: NativeMemoryStats = {
      total: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      byCategory: {},
    };
    for (const row of rows) {
      const count = Number(row.count ?? 0);
      if (!Number.isInteger(count) || count <= 0) continue;
      result.total += count;
      const status = String(row.status);
      if (status === "running") result.running += count;
      else if (status === "completed") result.completed += count;
      else if (status === "failed") result.failed += count;
      else if (status === "cancelled") result.cancelled += count;
      else if (status === "interrupted") result.interrupted += count;
      if (row.error_category !== null && row.error_category !== undefined) {
        const parsed = DreamRunDiagnosticSchema.shape.category.safeParse(
          String(row.error_category),
        );
        if (parsed.success) {
          result.byCategory[parsed.data] =
            (result.byCategory[parsed.data] ?? 0) + count;
        }
      }
    }
    return result;
  }
  private identity(command: string) {
    const { dev, ino, ctimeMs, size } = statSync(command);
    return JSON.stringify([command, dev, ino, ctimeMs, size]);
  }
  async available() {
    try {
      if ((this.platform !== "darwin" && this.platform !== "linux") || this.shutdown.aborted) return false;
      const login = this.agents.isolatedCodexLogin();
      if (!login) return false;
      const key = this.identity(login.command);
      let check = this.probes.get(key);
      if (!check) {
        check = this.probe(login.command, this.shutdown);
        this.probes.set(key, check);
      }
      const verified =
        runtimeCapabilities(
          "codex-app-server",
          {},
          { isolatedProbe: await check },
        ).ephemeralBackgroundRun === "verified";
      if (!verified) this.probes.delete(key);
      return verified && key === this.identity(login.command);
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
      validate?: (value: unknown) => void,
    ) => {
      const model = runtime.modelName;
      const login = this.agents.isolatedCodexLogin();
      if (!login || runtime.providerId !== "codex-app-server")
        throw Error("Memory login unavailable");
      const key = this.identity(login.command);
      if (
        !(await this.available()) ||
        !this.probes.has(key) ||
        key !== this.identity(login.command)
      )
        throw Error("Memory isolation unavailable");
      const stop = AbortSignal.any([signal, this.shutdown]);
      if (stop.aborted) {
        throw new IsolatedCodexError(
          DreamRunDiagnosticSchema.parse({
            category: "cancelled",
            exitCode: null,
            exitCodeMissing: true,
            signal: null,
            signalMissing: true,
            signalUnknown: false,
            firstTerminationCause: "cancelled",
          }),
        );
      }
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
        const { value, usage } = await this.runIsolated({
          command: login.command,
          purpose,
          auth: login.snapshot(),
          model,
          effort: runtime.reasoningEffort,
          signal: stop,
          prompt: instructions.join(" ") + "\n" + JSON.stringify(input),
          excludedLocalPorts: this.excludedLocalPorts(),
        });
        if (stop.aborted) {
          throw new IsolatedCodexError(
            DreamRunDiagnosticSchema.parse({
              category: "cancelled",
              exitCode: 0,
              exitCodeMissing: false,
              signal: null,
              signalMissing: true,
              signalUnknown: false,
              firstTerminationCause: "cancelled",
            }),
          );
        }
        validate?.(value);
        this.db.sqlite
          .prepare(
            "UPDATE background_usage SET status='completed',input=?,cached=?,output=? WHERE id=? AND status='running'",
          )
          .run(
            usage.input_tokens,
            usage.cached_input_tokens ?? null,
            usage.output_tokens,
            id,
          );
        return value;
      } catch (error) {
        const diagnostic = isolatedDiagnosticFromError(error, stop.aborted);
        const status = diagnostic.category === "cancelled" ? "cancelled" : "failed";
        this.db.sqlite
          .prepare(
            `UPDATE background_usage
 SET status=?,error_category=?,exit_code=?,exit_code_missing=?,signal=?,signal_missing=?,signal_unknown=?,first_termination_cause=?
 WHERE id=? AND status='running'`,
          )
          .run(
            status,
            diagnostic.category,
            diagnostic.exitCode,
            diagnostic.exitCodeMissing ? 1 : 0,
            diagnostic.signal,
            diagnostic.signalMissing ? 1 : 0,
            diagnostic.signalUnknown ? 1 : 0,
            diagnostic.firstTerminationCause,
            id,
          );
        throw error instanceof IsolatedCodexError
          ? error
          : new IsolatedCodexError(diagnostic);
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
          (value) => {
            if (!Array.isArray((value as { proposals?: unknown })?.proposals)) {
              throw new IsolatedCodexError(
                DreamRunDiagnosticSchema.parse({
                  category: "invalid_output",
                  exitCode: 0,
                  exitCodeMissing: false,
                  signal: null,
                  signalMissing: true,
                  signalUnknown: false,
                  firstTerminationCause: null,
                }),
              );
            }
          },
        )) as { proposals: readonly DreamChange[] };
        return result.proposals;
      },
      summarizeThread: (input) =>
        complete("recovery_summary", summaryInstructions, input),
    };
  }
}
