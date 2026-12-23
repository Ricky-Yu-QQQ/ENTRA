import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { A2uiComponent, A2uiSurface, ProviderCapabilities } from "@entra/contracts";
import { ensureIsolatedHome } from "./env-isolation.js";
import { ProviderRun, dispatch, type RunEvent, type TerminalEvent } from "./provider-run.js";
import { errorMessage } from "./stdio-rpc.js";
import type { AgentInput, AgentProvider, AgentSessionHandle, ApprovalDecision, ProviderEventHandler,
  SessionConfig, Unsubscribe } from "./types.js";

const CAPABILITIES: ProviderCapabilities = {
  nativeSystemPrompt: false, projectInstructions: false, supportsResume: true, supportsSteer: false,
  supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: true,
};

const SAMPLE_DIFF = "diff --git a/notes.md b/notes.md\nnew file mode 100644\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1 @@\n+Reviewed the workspace.\n";

export interface SimulatedProviderOptions {
  id?: string;
  isolatedHomeDir?: string;
  tokenDelayMs?: number;
}

interface SimulatedSession {
  handle: AgentSessionHandle;
  handlers: Set<ProviderEventHandler>;
  closed: boolean;
  turns: number;
  run?: SimulatedRun;
}

class SimulatedRun extends ProviderRun {
  readonly controller = new AbortController();
  done?: Promise<void>;
}

export class SimulatedProviderDriver implements AgentProvider {
  readonly id: string;
  private readonly sessions = new Map<string, SimulatedSession>();
  private home?: Promise<string>;

  constructor(private readonly options: SimulatedProviderOptions = {}) {
    this.id = options.id ?? "simulated";
  }

  async initialize(): Promise<ProviderCapabilities> {
    return { ...CAPABILITIES };
  }

  async createSession(config: SessionConfig): Promise<AgentSessionHandle> {
    this.home ??= this.createHome().catch((error: unknown) => {
      this.home = undefined;
      throw error;
    });
    const home = await this.home;
    const id = config.sessionId ?? randomUUID();
    if (this.sessions.has(id)) throw new Error(`Session already exists: ${id}`);
    const handle: AgentSessionHandle = {
      id, externalSessionId: id, providerId: this.id, workspacePath: config.workspacePath,
      worktreePath: config.worktreePath, isolatedHomeDir: home, supportsResume: true, agentId: config.agentId,
      compactionEpoch: config.compactionEpoch ?? 0,
    };
    this.sessions.set(id, { handle, handlers: new Set(), closed: false, turns: 0 });
    return { ...handle };
  }

  private async createHome(): Promise<string> {
    return ensureIsolatedHome(this.options.isolatedHomeDir ?? await mkdtemp(join(tmpdir(), "entra-simulated-")));
  }

  async prompt(sessionId: string, input: AgentInput): Promise<void> {
    const session = this.session(sessionId);
    if (session.closed) throw new Error("Resume the simulated session first");
    if (session.run) throw new Error(`Session has an active run: ${sessionId}`);
    if (!input.text.trim() || input.attachments?.length) throw new Error("The simulated provider requires a text prompt");
    const run = new SimulatedRun(input.runId);
    run.updateUsage({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    session.run = run;
    run.done = this.simulate(session, run, input.text).then((event) => {
      this.finish(session, run, run.controller.signal.aborted ? { type: "run_cancelled" } : event);
    }, (error: unknown) => {
      this.finish(session, run, run.controller.signal.aborted
        ? { type: "run_cancelled" }
        : { type: "run_failed", error: errorMessage(error) });
    });
  }

  async subscribe(sessionId: string, handler: ProviderEventHandler): Promise<Unsubscribe> {
    const { handlers } = this.session(sessionId);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }

  async resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const run = this.session(sessionId).run;
    if (!run) throw new Error(`No active run for session: ${sessionId}`);
    await run.resolveApproval(approvalId, decision);
  }

  async cancel(sessionId: string): Promise<void> {
    const run = this.session(sessionId).run;
    if (!run) return;
    run.controller.abort();
    run.clearApprovals(true);
    await run.done;
  }

  async resume(sessionId: string): Promise<AgentSessionHandle> {
    const session = this.session(sessionId);
    if (session.run) throw new Error(`Session has an active run: ${sessionId}`);
    session.closed = false;
    return { ...session.handle };
  }

  async close(sessionId?: string): Promise<void> {
    if (sessionId === undefined) {
      await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    await this.cancel(sessionId);
    session.handlers.clear();
  }

  private session(id: string): SimulatedSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown simulated session: ${id}`);
    return session;
  }

  private emit(session: SimulatedSession, run: SimulatedRun, event: RunEvent): void {
    dispatch(session.handlers, session.handle.id, run, event);
  }

  private finish(session: SimulatedSession, run: SimulatedRun, event: TerminalEvent): void {
    run.clearApprovals(false);
    this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
    session.run = undefined;
    this.emit(session, run, event);
  }

  private async simulate(session: SimulatedSession, run: SimulatedRun, text: string): Promise<TerminalEvent> {
    const signal = run.controller.signal;
    const tick = () => delay(this.options.tokenDelayMs ?? 18, undefined, { signal });
    // Restoring an old approval request must never trigger a second approval.
    const current = text.split("</conversation_recovery>\n\nCurrent user request:\n").at(-1)!;
    const matches = (word: string) => (word==="approval"?current:text).toLowerCase().includes(word);
    const inputTokens = 24 + (text.match(/\S+/gu)?.length ?? 0);
    const cachedInputTokens = session.turns++ > 0 ? 24 : 0;
    let outputTokens = 0;
    const emitMetrics = () => {
      run.updateUsage({ inputTokens, cachedInputTokens, outputTokens });
      this.emit(session, run, { type: "trace_metrics", metrics: run.metrics() });
    };
    const stream = async (message: string) => {
      for (const delta of message.match(/\S+\s*/gu) ?? []) {
        await tick();
        const first = run.markText();
        outputTokens += 1;
        this.emit(session, run, { type: "message_delta", delta });
        if (first || outputTokens % 6 === 0) emitMetrics();
      }
    };
    await tick();
    emitMetrics();
    this.emit(session, run, { type: "mode_changed", mode: "default" });
    this.emit(session, run, { type: "plan_updated", plan: [
      { content: "Inspect the workspace", status: "in_progress" }, { content: "Summarize findings", status: "pending" },
    ] });
    await stream("I’ll review the workspace and report what I find. ");
    const toolCallId = randomUUID();
    this.emit(session, run, { type: "tool_call", toolCallId, toolName: "inspect_workspace",
      status: matches("approval") ? "pending" : "running", args: { path: session.handle.worktreePath ?? session.handle.workspacePath } });
    signal.throwIfAborted();
    if (matches("approval")) {
      const approvalId = randomUUID();
      const decision = await new Promise<ApprovalDecision | "cancelled">((resolve) => {
        run.approvals.set(approvalId, resolve);
        this.emit(session, run, { type: "approval_requested", approvalId, toolCallId, toolName: "inspect_workspace",
          summary: "Allow the simulated workspace inspection?", commandOrArgs: "git status --short", riskLevel: "low" });
      });
      signal.throwIfAborted();
      if (decision === "rejected") {
        this.emit(session, run, { type: "tool_update", toolCallId, status: "cancelled" });
        await stream("The workspace inspection was declined.");
        emitMetrics();
        return { type: "run_finished", artifacts: [] };
      }
      this.emit(session, run, { type: "tool_update", toolCallId, status: "running" });
    }
    await tick();
    this.emit(session, run, { type: "tool_update", toolCallId, status: "completed", output: "Simulated workspace inspection complete." });
    this.emit(session, run, { type: "plan_updated", plan: [
      { content: "Inspect the workspace", status: "completed" }, { content: "Summarize findings", status: "in_progress" },
    ] });
    if (matches("diff")) {
      const id = randomUUID();
      const path = join(session.handle.isolatedHomeDir, `${id}.diff`);
      await writeFile(path, SAMPLE_DIFF, { mode: 0o600, flag: "wx" });
      run.artifacts.push({ id, path, name: "Workspace notes.diff", kind: "diff", mimeType: "text/x-diff",
        sizeBytes: Buffer.byteLength(SAMPLE_DIFF), preview: SAMPLE_DIFF, createdAt: new Date().toISOString() });
    }
    signal.throwIfAborted();
    if (/\ba2ui\b/iu.test(text)) {
      this.emit(session, run, { type: "a2ui_surface", surface: sampleRichReview() });
    } else {
      if (matches("form")) this.emit(session, run, { type: "a2ui_surface", surface: sampleForm() });
      if (matches("chart")) this.emit(session, run, { type: "a2ui_surface", surface: sampleChart() });
    }
    await stream("The simulated review is complete. I found one follow-up item and added it to the summary.");
    this.emit(session, run, { type: "plan_updated", plan: [
      { content: "Inspect the workspace", status: "completed" }, { content: "Summarize findings", status: "completed" },
    ] });
    emitMetrics();
    return { type: "run_finished", artifacts: run.artifacts };
  }
}

function sampleForm(): A2uiSurface {
  return {
    surfaceId: randomUUID(), version: "0.9.1", rootId: "review-form", title: "Review notes", submitted: false,
    components: [
      { id: "review-form", type: "Form", props: { actionName: "submit_review" }, children: ["notes", "submit"] },
      { id: "notes", type: "Input", props: { label: "Notes", name: "notes" } },
      { id: "submit", type: "Button", props: { label: "Save", actionName: "submit_review" } },
    ],
  };
}

function sampleChart(): A2uiSurface {
  return {
    surfaceId: randomUUID(), version: "0.9.1", rootId: "review-chart", title: "Workspace review", submitted: false,
    components: [reviewChart()],
  };
}

function reviewChart(): A2uiComponent {
  return {
    id: "review-chart", type: "Chart",
    props: { chartType: "bar", data: [{ label: "Reviewed", value: 4 }, { label: "Follow-up", value: 1 }] },
  };
}

function sampleRichReview(): A2uiSurface {
  const actionName = "submit_review";
  return {
    surfaceId: randomUUID(), version: "0.9.1", rootId: "workspace-review", title: "Workspace review", submitted: false,
    components: [
      { id: "workspace-review", type: "Card", props: {},
        children: ["summary", "findings", "progress", "results", "review-chart", "files", "review-form"] },
      { id: "summary", type: "Text", props: { text: "Four files reviewed. One follow-up needs a decision." } },
      { id: "findings", type: "Markdown", props: { text: "**Follow-up:** Update the setup steps in `README.md`." } },
      { id: "progress", type: "Progress", props: { label: "Review progress", value: 0.8 } },
      { id: "results", type: "Table", props: {
        columns: ["Area", "Status"], rows: [["Documentation", "Needs follow-up"], ["Tests", "Reviewed"]],
      } },
      reviewChart(),
      { id: "files", type: "FileList", props: { files: [
        { name: "README.md", path: "README.md" }, { name: "package.json", path: "package.json" },
      ] } },
      { id: "review-form", type: "Form", props: { actionName }, children: ["notes", "decision", "submit"] },
      { id: "notes", type: "Input", props: { label: "Notes", name: "notes" } },
      { id: "decision", type: "Select", props: { label: "Decision", name: "decision", options: [
        { label: "Request follow-up", value: "follow_up" }, { label: "Mark reviewed", value: "reviewed" },
      ] } },
      { id: "submit", type: "Button", props: { label: "Submit review", actionName } },
    ],
  };
}
