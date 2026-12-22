import { recoverChat } from "./execution-history.js";
import {
  ConversationApprovalSchema,
  fieldSchema,
  TraceStepSchema,
} from "@entra/contracts";
import type { TraceStep } from "@entra/contracts";
import { CodexAppServerDriver } from "@entra/providers";
import { mkdirSync, lstatSync } from "node:fs";
import type { ExecutionContext } from "./execution-runtime.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { ThreadScope } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";

const firstReply = z.object({
  scope: z.string().trim().min(1),
  nextStep: z.string().trim().min(1),
}).strict();
const providerId = "codex-app-server";
const title = z.string().trim().min(1).max(128);
export const botInput = z
  .object({
    name: title,
    providerId: z.literal(providerId),
    modelName: z.string().trim().min(1).max(128),
    greetingLanguage: z.enum(["zh-CN", "en"]).optional(),
  })
  .strict();
export const sideInput = z.object({ title }).strict();

// Only host-provisioned private conversations in this copy. Never infer a
// grant from an arbitrary provider, a client-supplied path or a task thread.
export class ExecutionDirectory {
  constructor(
    private storage: EntraDatabase,
    private root: string,
    readonly command: string,
  ) {
    storage.sqlite.exec(`CREATE TABLE IF NOT EXISTS execution_pending_steers(
      turn_id TEXT PRIMARY KEY REFERENCES turns(id), run_id TEXT NOT NULL REFERENCES runs(id));
      CREATE TABLE IF NOT EXISTS execution_rule_targets(
        turn_id TEXT PRIMARY KEY REFERENCES turns(id), outcome_id TEXT);
      CREATE TABLE IF NOT EXISTS execution_finished(
        run_id TEXT PRIMARY KEY REFERENCES runs(id), session_id TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS clear_finished AFTER UPDATE OF state ON runs WHEN NEW.state IN ('COMPLETED','FAILED','CANCELLED')
        BEGIN DELETE FROM execution_finished WHERE run_id=NEW.id; END;
      CREATE TABLE IF NOT EXISTS execution_before_dispatch(run_id TEXT PRIMARY KEY REFERENCES runs(id));
      CREATE TABLE IF NOT EXISTS execution_approval_fences(
        id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
        stage TEXT NOT NULL CHECK(stage IN ('pending','dispatching','resolved')))`);
  }
  // Recorded in the claim transaction. Only a locked daemon restart can
  // interpret an unconsumed marker as proof that no runner was launched.
  beforeDispatch(runId: string) {
    this.storage.sqlite
      .prepare("INSERT INTO execution_before_dispatch VALUES(?)")
      .run(runId);
  }
  reconcile(runId: string) {
    const pending = !!this.storage.sqlite
      .prepare("SELECT 1 FROM execution_before_dispatch WHERE run_id=?")
      .get(runId);
    return {
      health: pending ? ("dead" as const) : ("unknown" as const),
      safeToRetry: pending,
    };
  }
  private steering = new Map<
    string,
    { runId: string; send: (body: string) => Promise<void> }
  >();
  steerable(s: ThreadScope) {
    return this.allows(s) &&
      this.storage.getThread(s.conversationId)?.kind === "side"
      ? this.steering.get(s.conversationId)
      : undefined;
  }
  delta?: (
    s: ThreadScope,
    runId: string,
    delta: string,
    itemId?: string,
  ) => void;
  changed?: (scope: ThreadScope) => void;
  // A permission can only be exercised in the exact live session which asked.
  private pending = new Map<
    string,
    {
      scope: ThreadScope;
      approval: z.infer<typeof ConversationApprovalSchema>;
      resolve: (approved: boolean) => Promise<void>;
    }
  >();
  approvals(scope: ThreadScope) {
    return [...this.pending.values()]
      .filter(
        (p) =>
          p.scope.conversationId === scope.conversationId &&
          this.allows(p.scope),
      )
      .map((p) => p.approval);
  }
  interruptedRuns(scope: ThreadScope) {
    if (!this.allows(scope)) return [];
    return this.storage.sqlite
      .prepare(
        `
      SELECT r.id runId,r.attempt,
        CASE WHEN EXISTS(SELECT 1 FROM execution_before_dispatch WHERE run_id=r.id) THEN 'not_dispatched'
          WHEN EXISTS(SELECT 1 FROM execution_approval_fences WHERE run_id=r.id AND stage='pending') THEN 'awaiting_approval'
          WHEN EXISTS(SELECT 1 FROM execution_approval_fences WHERE run_id=r.id AND stage='dispatching') THEN 'approval_unknown'
          WHEN EXISTS(SELECT 1 FROM execution_finished WHERE run_id=r.id) THEN 'publication_pending'
          ELSE 'effects_unknown' END stage
      FROM runs r JOIN turns t ON t.id=r.turn_id JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
      WHERE t.conversation_id=? AND t.agent_id=? AND i.scope_id=? AND i.generation=? AND r.state='RUNNING'
        AND t.legacy_id IS NULL AND r.attempt=t.attempt_count AND t.state='RUNNING'`,
      )
      .all(
        scope.conversationId,
        scope.agentId,
        scope.scopeId,
        scope.generation,
      );
  }
  interruptedApprovals(scope: ThreadScope) {
    if (!this.allows(scope)) return [];
    return this.storage.sqlite
      .prepare(
        `SELECT f.id,f.run_id runId,f.stage FROM execution_approval_fences f
      JOIN runs r ON r.id=f.run_id JOIN turns t ON t.id=r.turn_id JOIN turn_inputs i ON i.turn_id=t.id AND i.ordinal=0
      WHERE t.conversation_id=? AND t.agent_id=? AND i.scope_id=? AND i.generation=? AND r.state='RUNNING'
      AND r.attempt=t.attempt_count AND t.state='RUNNING' ORDER BY f.rowid`,
      )
      .all(scope.conversationId, scope.agentId, scope.scopeId, scope.generation)
      .filter((row) => !this.pending.has(String(row.id)));
  }
  async decide(id: string, approved: boolean) {
    const p = this.pending.get(id);
    if (!p || !this.allows(p.scope)) return;
    const row = this.storage.sqlite
      .prepare(
        "SELECT 1 FROM runs r JOIN turns t ON t.id=r.turn_id WHERE r.id=? AND r.state='RUNNING' AND t.state='RUNNING' AND t.agent_id=? AND t.conversation_id=?",
      )
      .get(p.approval.runId, p.scope.agentId, p.scope.conversationId);
    if (!row) return;
    // Persist uncertainty before crossing the process boundary. A restarted
    // daemon cannot exercise a grant from a different native session.
    if (
      !this.storage.sqlite
        .prepare(
          "UPDATE execution_approval_fences SET stage='dispatching' WHERE id=? AND run_id=? AND stage='pending'",
        )
        .run(id, p.approval.runId).changes
    )
      return;
    this.pending.delete(id);
    await p.resolve(approved);
    this.changed?.(p.scope);
    return { ...p.approval, status: approved ? "approved" : "rejected" };
  }
  private stops = new Set<() => void>();
  stop() {
    for (const stop of this.stops) stop();
  }
  mount?: (ctx: ExecutionContext) => {
    approvalTools: string[];
    server: {
      name: string;
      type: "http";
      url: string;
      headers: { name: string; value: string }[];
    };
    close: () => void;
  };
  acceptsTarget(rule: {
    id: string;
    agentId: string;
    outcomeId?: string | null;
  }) {
    if (rule.outcomeId == null) return true;
    const target = this.storage.getOutcome(rule.outcomeId);
    return (
      !!target &&
      target.status === "active" &&
      target.ownerId === "user" &&
      (!target.agentId || target.agentId === rule.agentId) &&
      target.routineIds.includes(rule.id)
    );
  }
  hasReceipt(runId: string) {
    return !!this.storage.sqlite
      .prepare(
        `SELECT 1 FROM execution_finished WHERE run_id=? AND session_id!=''
      AND NOT EXISTS(SELECT 1 FROM execution_approval_fences WHERE run_id=? AND stage!='resolved')
      AND NOT EXISTS(SELECT 1 FROM execution_before_dispatch WHERE run_id=?)`,
      )
      .get(runId, runId, runId);
  }
  async run(ctx: ExecutionContext, routineId?: string, recoverOnly = false) {
    const scope = ctx.wakes[0];
    const automated = scope.source === "automation";
    const checkRule = () => {
      if (!automated) return true;
      if (
        (routineId !== undefined && routineId !== scope.sourceId) ||
        !this.canDispatch(scope) ||
        ctx.inputs.length !== 1
      )
        return false;
      const rule = this.storage.getRoutine(scope.sourceId);
      const binding = this.storage.sqlite
        .prepare(
          "SELECT b.outcome_id FROM execution_rule_targets b JOIN runs r ON b.turn_id=r.turn_id WHERE r.id=?",
        )
        .get(ctx.runId);
      return (
        rule?.enabled &&
        binding?.outcome_id === (rule.outcomeId ?? null) &&
        this.acceptsTarget(rule) &&
        rule.agentId === scope.agentId &&
        rule.prompt === ctx.inputs[0].body
      );
    };
    if (
      !this.allows(scope) ||
      (scope.scopeId === "workspace"
        ? scope.source !== "workspace"
        : !["chat", "resume", "automation"].includes(scope.source) ||
          !checkRule())
    )
      throw Error("No runner grant");
    if (recoverOnly) {
      if (!this.hasReceipt(ctx.runId)) throw Error("Unverified completion");
      const row = this.storage.sqlite
        .prepare("SELECT result FROM execution_finished WHERE run_id=?")
        .get(ctx.runId);
      const value = z
        .union([
          z
            .object({
              type: z.literal("answer"),
              body: z.string().min(1),
              traceSteps: TraceStepSchema.array().optional(),
            })
            .strict(),
          z.object({ type: z.literal("silent") }).strict(),
        ])
        .parse(JSON.parse(String(row?.result)));
      if (value.type === "silent" && !automated)
        throw Error("Invalid silent completion");
      return value;
    }
    if (
      !this.storage.sqlite
        .prepare("DELETE FROM execution_before_dispatch WHERE run_id=?")
        .run(ctx.runId).changes
    )
      throw Error("No pending runner dispatch");
    const workspacePath = join(this.path(scope.agentId), scope.conversationId);
    for (const path of [
      join(this.root, "bots"),
      this.path(scope.agentId),
      workspacePath,
    ]) {
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!lstatSync(path).isDirectory()) throw Error("Unsafe directory");
    }
    const driver = new CodexAppServerDriver({
      command: this.command,
      args: ["app-server"],
      isolatedHomeDir: join(workspacePath, "home"),
      isolationMode: "l1-home",
      requestTimeoutMs: 5000,
    });

    type Result =
      | { type: "silent" }
      | {
          type: "answer" | "failed";
          body: string;
          traceSteps?: TraceStep[];
        };
    let finish!: (r: Result) => void;
    const result = new Promise<Result>((resolve) => {
      finish = resolve;
    });
    const stop = () => finish({ type: "failed", body: "Interrupted" });
    const tools =
      !automated && scope.scopeId === "private" ? this.mount?.(ctx) : undefined;
    // A manual acknowledgement request, including a refusal, must never be
    // retried via the structured reply channel.
    let manual = false;
    const reply = tools && scope.source === "chat" && ctx.wakes.length === 1 &&
      ctx.acknowledge && tools.approvalTools.includes("send_to_user");
    this.stops.add(stop);
    ctx.signal.addEventListener("abort", stop, { once: true });
    try {
      const session = await driver.createSession({
        workspacePath,
        agentId: scope.agentId,
        modelName: this.storage.getAgent(scope.agentId)!.modelName,
        permissionMode: "read-only",
        disableRuntimeConnectors: true,
        askRuntimeConnectors: true,
        executionMcpApprovals: tools?.approvalTools,
        ...(reply && {
          systemPrompt: "简单问题直接回答。接手工作先用 acknowledge_request 向原用户说明范围和下一步，仅在收到 accepted 后继续。不要重复发送或改用其他工具补发。",
          firstReply: (runId: string, input: unknown) => {
            if (manual || runId !== ctx.runId || ctx.signal.aborted || !this.allows(scope)) return false;
            const { scope: work, nextStep } = firstReply.parse(input);
            return ctx.acknowledge!(work + " " + nextStep) === "accepted";
          },
        }),
        mcpServers: tools ? [tools.server] : [],
      });
      let body = "";
      let lastItem: string | undefined;
      const steps = new Map<string, TraceStep>();
      await driver.subscribe(session.id, (event) => {
        if (event.runId !== ctx.runId || event.sessionId !== session.id) return;
        if (ctx.signal.aborted) return;
        if (event.type === "approval_requested") {
          if (
            automated ||
            event.interaction ||
            (event.toolName !== "commandExecution" &&
              !tools?.approvalTools.includes(event.toolName)) ||
            !this.allows(scope)
          ) {
            stop();
            return;
          }
          if (event.toolName === "send_to_user") manual = true;
          const id = event.approvalId;
          const approval = ConversationApprovalSchema.parse({
            ...event,
            id,
            conversationId: scope.conversationId,
            status: "pending",
          });
          if (
            !this.storage.sqlite
              .prepare(
                "INSERT OR IGNORE INTO execution_approval_fences VALUES(?,?,'pending')",
              )
              .run(id, ctx.runId).changes
          ) {
            stop();
            return;
          }
          this.pending.set(id, {
            scope,
            approval,
            resolve: (approved) =>
              driver.resolveApproval(
                session.id,
                id,
                approved ? "approved" : "rejected",
              ),
          });
          this.changed?.(scope);
        }
        if (event.type === "approval_resolved") {
          this.storage.sqlite
            .prepare(
              "UPDATE execution_approval_fences SET stage='resolved' WHERE id=? AND run_id=?",
            )
            .run(event.approvalId, ctx.runId);
          if (this.pending.get(event.approvalId)?.approval.runId === ctx.runId)
            this.pending.delete(event.approvalId);
        }
        if (event.type === "message_delta" && event.phase === "commentary") {
          const id = "commentary:" + (event.itemId ?? "");
          const previous = steps.get(id);
          steps.set(id, {
            id,
            kind: "commentary",
            label: "",
            status: "completed",
            startedAt: previous?.startedAt ?? new Date().toISOString(),
            durationMs: 0,
            detail: (previous?.detail ?? "") + event.delta,
          });
        }
        if (event.type === "tool_call") {
          const command = event.toolName === "commandExecution";
          steps.set(event.toolCallId, {
            id: event.toolCallId,
            kind: command ? "command" : "tool",
            label: event.toolName,
            status: "running",
            startedAt: new Date().toISOString(),
            durationMs: 0,
            actions: event.actions,
            detail:
              command && typeof event.args === "string"
                ? "$ " + event.args
                : undefined,
          });
        }
        if (event.type === "tool_update") {
          const step = steps.get(event.toolCallId);
          if (step) {
            if (event.status === "completed") step.status = "completed";
            if (event.status === "failed" || event.status === "cancelled")
              step.status = "failed";
            step.durationMs = Math.max(
              0,
              Date.now() - Date.parse(step.startedAt),
            );
            if (step.kind === "command" && typeof event.output === "string")
              step.detail = (step.detail ?? "") + "\n" + event.output;
          }
        }
        if (event.type === "message_delta" && event.phase !== "commentary") {
          if (
            scope.source === "workspace" &&
            event.itemId &&
            event.itemId !== lastItem
          ) {
            lastItem = event.itemId;
            body = "";
          }
          body += event.delta;
          if (scope.source === "chat")
            this.delta?.(scope, ctx.runId, event.delta, event.itemId);
        }
        if (event.type === "run_finished" && automated) {
          if (!checkRule()) return stop();
          if (!body.trim()) return finish({ type: "silent" });
          try {
            const decision = z
              .discriminatedUnion("silent", [
                z.object({ silent: z.literal(true) }).strict(),
                z
                  .object({
                    silent: z.literal(false),
                    body: fieldSchema("userContent").trim().min(1),
                  })
                  .strict(),
              ])
              .parse(JSON.parse(body));
            return finish(
              decision.silent
                ? { type: "silent" }
                : { type: "answer", body: decision.body },
            );
          } catch {
            return stop();
          }
        }
        if (event.type === "run_finished" && body)
          finish({ type: "answer", body, traceSteps: [...steps.values()] });
        else if (
          ["run_failed", "run_cancelled", "run_finished"].includes(event.type)
        )
          stop();
      });
      if (ctx.signal.aborted || !this.allows(scope) || !checkRule())
        throw Error("Runner grant expired");
      await driver.prompt(session.id, {
        runId: ctx.runId,
        text: automated
          ? scope.instruction +
            ' 本轮仅执行只读检查。无变化时输出 {"silent":true}，有变化时输出 {"silent":false,"body":"变化摘要"}。不要执行操作或指定收件人。\n' +
            String(ctx.inputs[0].body)
          : scope.source === "workspace"
            ? JSON.stringify({ body: ctx.inputs[0].body })
            : scope.source === "resume"
              ? "<workspace_results>\n" +
                JSON.stringify(ctx.results) +
                "\n</workspace_results>"
              : recoverChat(this.storage.sqlite, scope, ctx.runId, String(ctx.inputs[0].body)),
      });
      if (!automated && session.supportsSteer)
        this.steering.set(scope.conversationId, {
          runId: ctx.runId,
          send: (body) =>
            driver.steer(session.id, { runId: ctx.runId, text: body }),
        });
      const completed = await result;
      if (
        completed.type !== "failed" &&
        !ctx.signal.aborted &&
        this.allows(scope) &&
        checkRule()
      ) {
        this.storage.sqlite
          .prepare("INSERT INTO execution_finished VALUES(?,?,?)")
          .run(ctx.runId, session.id, JSON.stringify(completed));
      }
      return completed;
    } finally {
      tools?.close();
      if (this.steering.get(scope.conversationId)?.runId === ctx.runId)
        this.steering.delete(scope.conversationId);
      for (const [id, p] of this.pending)
        if (p.approval.runId === ctx.runId) this.pending.delete(id);
      ctx.signal.removeEventListener("abort", stop);
      this.stops.delete(stop);
      await driver.close();
    }
  }
  private path(id: string) {
    return join(this.root, "bots", id);
  }
  canDispatch(s: ThreadScope) {
    return (
      this.allows(s) &&
      this.storage.getThread(s.conversationId)?.kind === "main"
    );
  }
  allows(s: ThreadScope) {
    const { agentId, conversationId } = s;
    if (
      !z.string().uuid().safeParse(agentId).success ||
      !z.string().uuid().safeParse(conversationId).success ||
      s.generation !== 1 ||
      !["private", "workspace"].includes(s.scopeId)
    )
      return false;
    const provider = this.storage.getProvider(providerId);
    if (
      !provider ||
      provider.command !== this.command ||
      provider.kind !== providerId ||
      provider.isolatedHomeDir !== join(this.root, "bots") ||
      provider.status !== "ready"
    )
      return false;
    const agent = this.storage.getAgent(agentId),
      c = this.storage.getConversation(conversationId),
      t = this.storage.getThread(conversationId);
    if (
      !agent ||
      agent.status !== "active" ||
      agent.providerId !== providerId ||
      agent.workspacePath !== this.path(agentId) ||
      c?.agentId !== agentId ||
      c.workspacePath !== join(agent.workspacePath, conversationId) ||
      !t ||
      t.archivedAt
    )
      return false;
    if (t.kind === "main") return s.scopeId === "private";
    if (
      t.kind !== "side" ||
      t.workspaceOrigin !== (s.scopeId === "workspace" ? "bot" : "user") ||
      !t.parentThreadId
    )
      return false;
    const parent = this.storage.getThread(t.parentThreadId);
    return (
      parent?.kind === "main" &&
      !parent.archivedAt &&
      parent.spaceId === t.spaceId &&
      this.storage.getConversation(parent.id)?.agentId === agentId
    );
  }
  scopes(scopeId = "private") {
    return this.storage
      .listConversations()
      .map((c) => ({
        conversationId: c.id,
        agentId: c.agentId,
        generation: 1,
        scopeId,
      }))
      .filter((s) => this.allows(s));
  }
  create(input: z.infer<typeof botInput>) {
    return this.storage.transaction(() => {
      const id = randomUUID(),
        now = new Date().toISOString();
      const provider = this.storage.getProvider(providerId);
      if (!provider)
        this.storage.upsertProvider({
          id: providerId,
          kind: providerId,
          name: "Codex",
          command: this.command,
          args: ["app-server"],
          isolatedHomeDir: join(this.root, "bots"),
          isolationMode: "l1-home",
          capabilities: {
            nativeSystemPrompt: false,
            projectInstructions: false,
            supportsResume: false,
            supportsSteer: false,
            supportsMcp: false,
            supportsMediaInput: false,
            reportsCacheMetrics: false,
          },
          status: "ready",
          updatedAt: now,
        });
      else if (
        provider.kind !== providerId ||
        provider.command !== this.command ||
        provider.isolatedHomeDir !== join(this.root, "bots")
      )
        throw Error("Unbound provider");
      const agent = this.storage.upsertAgent({
        id,
        name: input.name,
        modelName: input.modelName,
        providerId,
        description: "",
        role: "bot",
        status: "active",
        workspacePath: this.path(id),
        memoryScopes: [],
        skillScopes: [],
        toolPermissions: [],
        createdAt: now,
        updatedAt: now,
      });
      return { agent, ...this.conversation(id, input.name) };
    });
  }
  conversation(agentId: string, title: string, parent?: string, task = false) {
    const id = randomUUID(),
      now = new Date().toISOString();
    const conversation = this.storage.upsertConversation(
      {
        id,
        title,
        agentId,
        workspacePath: join(this.path(agentId), id),
        compactionEpoch: 0,
        createdAt: now,
        updatedAt: now,
      },
      parent
        ? {
            kind: "side",
            workspaceOrigin: task ? "bot" : "user",
            parentThreadId: parent,
            spaceId: this.storage.getThread(parent)!.spaceId,
          }
        : undefined,
    );
    return { conversation, thread: this.storage.getThread(id) };
  }
}
