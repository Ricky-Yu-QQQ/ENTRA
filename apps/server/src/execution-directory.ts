import type { TraceStep } from "@entra/contracts";
import { CodexAppServerDriver } from "@entra/providers";
import { mkdirSync, lstatSync } from "node:fs";
import type { ExecutionContext } from "./execution-runtime.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { ThreadScope } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";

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
  ) {}
  delta?: (
    s: ThreadScope,
    runId: string,
    delta: string,
    itemId?: string,
  ) => void;
  private stops = new Set<() => void>();
  stop() {
    for (const stop of this.stops) stop();
  }
  async run(ctx: ExecutionContext) {
    const scope = ctx.wakes[0];
    if (!this.allows(scope) || scope.source !== "chat")
      throw Error("No runner grant");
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

    type Result = {
      type: "answer" | "failed";
      body: string;
      traceSteps?: TraceStep[];
    };
    let finish!: (r: Result) => void;
    const result = new Promise<Result>((resolve) => {
      finish = resolve;
    });
    const stop = () => finish({ type: "failed", body: "Interrupted" });
    this.stops.add(stop);
    ctx.signal.addEventListener("abort", stop, { once: true });
    try {
      const session = await driver.createSession({
        workspacePath,
        agentId: scope.agentId,
        modelName: this.storage.getAgent(scope.agentId)!.modelName,
        permissionMode: "read-only",
        disableRuntimeConnectors: true,
      });
      let body = "";
      const steps = new Map<string, TraceStep>();
      await driver.subscribe(session.id, (event) => {
        if (event.runId !== ctx.runId || event.sessionId !== session.id) return;
        if (ctx.signal.aborted) return;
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
          body += event.delta;
          this.delta?.(scope, ctx.runId, event.delta, event.itemId);
        }
        if (event.type === "run_finished" && body)
          finish({ type: "answer", body, traceSteps: [...steps.values()] });
        else if (
          [
            "run_failed",
            "run_cancelled",
            "run_finished",
            "approval_requested",
          ].includes(event.type)
        )
          stop();
      });
      if (ctx.signal.aborted || !this.allows(scope))
        throw Error("Runner grant expired");
      await driver.prompt(session.id, {
        runId: ctx.runId,
        text: String(ctx.inputs[0].body),
      });
      return await result;
    } finally {
      ctx.signal.removeEventListener("abort", stop);
      this.stops.delete(stop);
      await driver.close();
    }
  }
  private path(id: string) {
    return join(this.root, "bots", id);
  }
  allows(s: ThreadScope) {
    const { agentId, conversationId } = s;
    if (
      !z.string().uuid().safeParse(agentId).success ||
      !z.string().uuid().safeParse(conversationId).success ||
      s.generation !== 1 ||
      s.scopeId !== "private"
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
    if (t.kind === "main") return true;
    if (t.kind !== "side" || t.workspaceOrigin !== "user" || !t.parentThreadId)
      return false;
    const parent = this.storage.getThread(t.parentThreadId);
    return (
      parent?.kind === "main" &&
      !parent.archivedAt &&
      parent.spaceId === t.spaceId &&
      this.storage.getConversation(parent.id)?.agentId === agentId
    );
  }
  scopes() {
    return this.storage
      .listConversations()
      .map((c) => ({
        conversationId: c.id,
        agentId: c.agentId,
        generation: 1,
        scopeId: "private",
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
  conversation(agentId: string, title: string, parent?: string) {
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
            parentThreadId: parent,
            spaceId: this.storage.getThread(parent)!.spaceId,
          }
        : undefined,
    );
    return { conversation, thread: this.storage.getThread(id) };
  }
}
